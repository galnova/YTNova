import { app, BrowserWindow, ipcMain, dialog } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import fs from 'fs';
import dotenv from 'dotenv';

dotenv.config();
process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let ttsVoice = 'Microsoft Zira Desktop';
let speechQueue = [];
let isSpeaking = false;
let isMuted = false;
let pollingTimer = null;
let currentChatId = null;
let nextPageToken = null;
let seenMessageIds = new Set();
let activeApiKey = '';
let activeSource = '';
let pollErrorStreak = 0;
let userMessageStreaks = new Map();
let userCooldowns = new Map();

const MIN_POLL_MS = 2000;
const MAX_BACKOFF_MS = 30000;
const SPAM_REPEAT_THRESHOLD = 5;
const SPAM_COOLDOWN_MS = 60000;

// Drops a chat message once the same viewer sends the same text five times
// in a row, then ignores everything from them for a minute so one spammer
// (repeated share links, copy-pasted messages, etc.) can't dominate the
// feed or TTS queue.
function isSpamSuppressed(item, message) {
  const authorId = item?.authorDetails?.channelId || item?.authorDetails?.displayName || 'unknown';
  const now = Date.now();

  const cooldownUntil = userCooldowns.get(authorId);
  if (cooldownUntil) {
    if (now < cooldownUntil) return true;
    userCooldowns.delete(authorId);
    userMessageStreaks.delete(authorId);
  }

  const streak = userMessageStreaks.get(authorId);
  if (streak && streak.message === message) {
    streak.count += 1;
  } else {
    userMessageStreaks.set(authorId, { message, count: 1 });
  }

  if (userMessageStreaks.get(authorId).count >= SPAM_REPEAT_THRESHOLD) {
    userCooldowns.set(authorId, now + SPAM_COOLDOWN_MS);
    userMessageStreaks.delete(authorId);
    return true;
  }

  return false;
}

function safePsString(str = '') {
  return String(str)
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/'/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// A persistent PowerShell process is reused for every utterance instead of
// spawning a new powershell.exe per line (each spawn costs ~300-500ms of
// startup overhead, which piles up fast during active chat).
let ttsProcess = null;
let ttsReady = null;

function startTtsProcess() {
  if (ttsProcess) return ttsProcess;
  ttsProcess = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
    windowsHide: true,
  });
  ttsReady = new Promise((resolve) => {
    ttsProcess.stdin.write(
      'Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer;\n'
    );
    resolve();
  });
  ttsProcess.on('error', (err) => {
    console.error('TTS process error:', err);
    ttsProcess = null;
  });
  ttsProcess.on('exit', () => {
    ttsProcess = null;
    ttsReady = null;
  });
  return ttsProcess;
}

function stopTtsProcess() {
  if (ttsProcess) {
    try {
      ttsProcess.stdin.write('exit\n');
      ttsProcess.kill();
    } catch (e) {}
    ttsProcess = null;
    ttsReady = null;
  }
}

async function speak(text) {
  const safe = safePsString(text);
  if (!safe) return;
  const proc = startTtsProcess();
  await ttsReady;
  proc.stdin.write(`$s.SelectVoice('${safePsString(ttsVoice)}'); $s.Speak('${safe}');\n`);
}

async function processQueue() {
  if (isSpeaking || speechQueue.length === 0) return;
  isSpeaking = true;
  try {
    const item = speechQueue.shift();
    if (item) await speak(item);
  } catch (err) {
    console.error('Queue error:', err);
  } finally {
    isSpeaking = false;
    processQueue();
  }
}

function enqueueSpeech(text) {
  if (isMuted) return;
  if (speechQueue.length >= 8) {
    speechQueue.splice(0, speechQueue.length - 7);
  }
  speechQueue.push(text);
  processQueue();
}

function clearPolling() {
  if (pollingTimer) {
    clearTimeout(pollingTimer);
    pollingTimer = null;
  }
  currentChatId = null;
  nextPageToken = null;
  seenMessageIds = new Set();
  pollErrorStreak = 0;
  userMessageStreaks = new Map();
  userCooldowns = new Map();
}

function sendStatus(win, connected) {
  if (win) {
    win.webContents.send('youtube-status', { connected });
  }
}

function sendEvent(win, payload) {
  if (win) {
    win.webContents.send('youtube-event', payload);
  }
}

function normalizeType(item) {
  const snippet = item?.snippet || {};
  if (snippet.superChatDetails) return 'superchat';
  if (snippet.membershipGiftingDetails) return 'membership';
  return 'chat';
}

function getDisplayMessage(item) {
  const snippet = item?.snippet || {};
  const author = item?.authorDetails?.displayName || 'viewer';
  if (snippet.superChatDetails) {
    const amount = snippet.superChatDetails.amountDisplayString || 'a Super Chat';
    return `${author} sent ${amount}`;
  }
  if (snippet.membershipGiftingDetails) {
    return `${author} gifted a membership`;
  }
  return snippet.displayMessage || snippet.textMessageDetails?.messageText || 'New message';
}

function shouldSkip(item) {
  const id = String(item?.id || '');
  if (!id) return true;
  if (seenMessageIds.has(id)) return true;
  seenMessageIds.add(id);
  if (seenMessageIds.size > 4000) {
    const first = seenMessageIds.values().next().value;
    if (first) seenMessageIds.delete(first);
  }
  return false;
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Request failed with ${response.status}`);
  }
  return response.json();
}

async function resolveLiveChatId(apiKey, source) {
  const trimmed = String(source || '').trim();
  if (!trimmed) throw new Error('Enter a YouTube channel URL, video URL, or channel ID.');

  const videoMatch = trimmed.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
  if (videoMatch) {
    const videoId = videoMatch[1];
    const data = await fetchJson(`https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${videoId}&key=${apiKey}`);
    const video = data.items?.[0];
    const liveChatId = video?.liveStreamingDetails?.activeLiveChatId;
    if (!liveChatId) throw new Error('That video is not currently hosting a live chat.');
    return { liveChatId, mode: 'video' };
  }

  const channelMatch = trimmed.match(/\/channel\/([^/?]+)/i);
  const handleMatch = trimmed.match(/\/@([^/?]+)/i);
  const inputId = channelMatch?.[1] || handleMatch?.[1] || trimmed;

  const searchUrl = new URL('https://www.googleapis.com/youtube/v3/search');
  searchUrl.searchParams.set('part', 'snippet');
  searchUrl.searchParams.set('eventType', 'live');
  searchUrl.searchParams.set('type', 'video');
  searchUrl.searchParams.set('maxResults', '1');
  searchUrl.searchParams.set('key', apiKey);

  if (inputId && inputId.includes('UC')) {
    searchUrl.searchParams.set('channelId', inputId);
  } else if (inputId) {
    searchUrl.searchParams.set('q', inputId);
  }

  const searchData = await fetchJson(searchUrl.toString());
  const videoId = searchData.items?.[0]?.id?.videoId;
  if (!videoId) throw new Error('No active stream was found for that source.');

  const data = await fetchJson(`https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${videoId}&key=${apiKey}`);
  const video = data.items?.[0];
  const liveChatId = video?.liveStreamingDetails?.activeLiveChatId;
  if (!liveChatId) throw new Error('No active live chat was found for that source.');
  return { liveChatId, mode: 'channel' };
}

async function pollLiveChat(win, apiKey, liveChatId) {
  if (!liveChatId || !apiKey) return MIN_POLL_MS;

  const params = new URLSearchParams({
    liveChatId,
    part: 'snippet,authorDetails',
    maxResults: '2000',
    key: apiKey,
  });

  if (nextPageToken) params.set('pageToken', nextPageToken);

  try {
    const data = await fetchJson(`https://www.googleapis.com/youtube/v3/liveChat/messages?${params.toString()}`);
    const items = data.items || [];

    for (const item of items) {
      if (shouldSkip(item)) continue;
      const type = normalizeType(item);
      const message = getDisplayMessage(item);
      const author = item?.authorDetails?.displayName || 'viewer';

      if (type === 'chat' && isSpamSuppressed(item, message)) continue;

      const payload = {
        type,
        user: author,
        message: `${author}: ${message}`,
        rawMessage: message,
      };

      sendEvent(win, payload);

      if (type === 'chat') {
        enqueueSpeech(`${author} says ${message}`);
      } else if (type === 'superchat') {
        enqueueSpeech(`Thank you ${author} for the super chat!`);
      } else if (type === 'membership') {
        enqueueSpeech(`Thank you ${author} for the membership gift!`);
      }
    }

    nextPageToken = data.nextPageToken || null;
    pollErrorStreak = 0;

    if (data.offlineAt) {
      sendEvent(win, { type: 'status', message: 'The live stream has ended.' });
      disconnectYouTube(win, true);
      return null;
    }

    // Honor YouTube's own suggested cadence instead of a blind fixed
    // interval — it accounts for chat volume and keeps us inside quota.
    return Math.max(data.pollingIntervalMillis || MIN_POLL_MS, MIN_POLL_MS);
  } catch (err) {
    console.error('Live chat polling error:', err);
    pollErrorStreak += 1;
    sendEvent(win, { type: 'error', message: `Polling error: ${err.message}` });
    return Math.min(MIN_POLL_MS * 2 ** pollErrorStreak, MAX_BACKOFF_MS);
  }
}

function scheduleNextPoll(win, apiKey, liveChatId, delayMs) {
  if (delayMs == null) return;
  pollingTimer = setTimeout(async () => {
    const nextDelay = await pollLiveChat(win, apiKey, liveChatId);
    scheduleNextPoll(win, apiKey, liveChatId, nextDelay);
  }, delayMs);
}

async function connectYouTube(win, options = {}) {
  clearPolling();
  speechQueue = [];
  isSpeaking = false;
  activeApiKey = options.apiKey || process.env.YOUTUBE_API_KEY || '';
  activeSource = options.source || '';

  if (!activeApiKey) {
    sendEvent(win, { type: 'error', message: 'Add a YouTube Data API key first.' });
    sendStatus(win, false);
    return;
  }

  try {
    const { liveChatId } = await resolveLiveChatId(activeApiKey, activeSource);
    currentChatId = liveChatId;
    sendStatus(win, true);
    sendEvent(win, { type: 'status', message: 'Connected to YouTube live chat.' });

    const firstDelay = await pollLiveChat(win, activeApiKey, currentChatId);
    scheduleNextPoll(win, activeApiKey, currentChatId, firstDelay);
  } catch (err) {
    console.error('Connect error:', err);
    sendEvent(win, { type: 'error', message: `Failed to connect: ${err.message}` });
    sendStatus(win, false);
  }
}

function disconnectYouTube(win, notify = true) {
  clearPolling();
  speechQueue = [];
  isSpeaking = false;
  if (notify && win) sendStatus(win, false);
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 780,
    minWidth: 900,
    minHeight: 700,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.resolve(__dirname, 'preload.cjs'),
    },
  });

  if (!app.isPackaged) {
    win.loadURL('http://localhost:5174');
    win.webContents.openDevTools();
  } else {
    win.loadFile(path.join(__dirname, 'dist', 'index.html'));
  }
}

ipcMain.on('speak-text', (_event, text) => enqueueSpeech(text));
ipcMain.on('set-voice', (_event, voice) => {
  if (voice === 'Zira') ttsVoice = 'Microsoft Zira Desktop';
  if (voice === 'David') ttsVoice = 'Microsoft David Desktop';
});
ipcMain.on('set-mute', (_event, value) => {
  isMuted = !!value;
});
ipcMain.on('connect-youtube', (_event, options) => {
  const win = BrowserWindow.getFocusedWindow();
  if (win) connectYouTube(win, options);
});
ipcMain.on('disconnect-youtube', (_event) => {
  const win = BrowserWindow.getFocusedWindow();
  disconnectYouTube(win, true);
});

const SOUND_EXTENSIONS = new Set(['.mp3', '.wav']);

ipcMain.handle('list-sounds', async () => {
  const soundsDir = path.join(__dirname, 'sounds');
  try {
    const entries = await fs.promises.readdir(soundsDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && SOUND_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
      .map((entry) => `sounds/${entry.name}`)
      .sort();
  } catch (e) {
    console.error('Could not list sounds folder:', e.message);
    return [];
  }
});

ipcMain.handle('read-sound', async (_event, filePath) => {
  try {
    const fullPath = path.isAbsolute(filePath) ? filePath : path.join(__dirname, filePath);
    return await fs.promises.readFile(fullPath);
  } catch (e) {
    console.error('Sound file not found:', e.message);
    return null;
  }
});

ipcMain.handle('dialog:openFile', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    properties: ['openFile'],
    filters: [{ name: 'Audio Files', extensions: ['mp3', 'wav'] }],
  });
  if (canceled) return null;
  return filePaths[0];
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  clearPolling();
  stopTtsProcess();
  if (process.platform !== 'darwin') app.quit();
});
