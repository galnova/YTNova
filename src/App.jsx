import { useEffect, useMemo, useRef, useState } from 'react';
import '@fortawesome/fontawesome-free/css/all.min.css';

const defaultState = {
  apiKey: '',
  source: '',
  voice: 'Zira',
  muted: false,
};

function loadExtraSounds() {
  const saved = localStorage.getItem('ytnova-sounds');
  if (!saved) return [];
  try {
    const parsed = JSON.parse(saved);
    // Older versions stored { superchat, membership } instead of a list —
    // fold those in as extras too so nobody's existing picks vanish.
    return Array.isArray(parsed) ? parsed : Object.values(parsed).filter(Boolean);
  } catch {
    return [];
  }
}

async function playSoundFile(path, onError) {
  if (!path) {
    onError?.('No sound file path set.');
    return;
  }
  if (!window.electronAPI?.readSound) {
    onError?.('Sound bridge unavailable — fully quit and restart the app (npm start), not just refresh.');
    return;
  }
  const bytes = await window.electronAPI.readSound(path);
  if (!bytes) {
    onError?.(`Could not find "${path}".`);
    return;
  }
  const blob = new Blob([bytes], { type: 'audio/mpeg' });
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  audio.onended = () => URL.revokeObjectURL(url);
  try {
    await audio.play();
  } catch (err) {
    onError?.(`Playback failed: ${err.message}`);
    URL.revokeObjectURL(url);
  }
}

function playRandomSound(pool, onError) {
  if (!pool || pool.length === 0) {
    onError?.('No sound files added.');
    return;
  }
  const path = pool[Math.floor(Math.random() * pool.length)];
  playSoundFile(path, onError);
}

function App() {
  const [form, setForm] = useState(() => {
    const saved = localStorage.getItem('ytnova-config');
    return saved ? JSON.parse(saved) : defaultState;
  });
  const [folderSounds, setFolderSounds] = useState([]);
  const [extraSounds, setExtraSounds] = useState(loadExtraSounds);
  const [menuOpen, setMenuOpen] = useState(false);
  const [soundError, setSoundError] = useState('');
  const [newSoundPath, setNewSoundPath] = useState('');
  const [connected, setConnected] = useState(false);
  const [events, setEvents] = useState([]);
  const [error, setError] = useState('');
  const [stats, setStats] = useState({ chat: 0, superchat: 0, membership: 0 });
  const [isBusy, setIsBusy] = useState(false);

  useEffect(() => {
    localStorage.setItem('ytnova-config', JSON.stringify(form));
  }, [form]);

  useEffect(() => {
    localStorage.setItem('ytnova-sounds', JSON.stringify(extraSounds));
  }, [extraSounds]);

  const refreshFolderSounds = async () => {
    const list = await window.electronAPI?.listSounds?.();
    if (list) setFolderSounds(list);
  };

  // Re-scan the sounds/ folder on mount and every time the drawer is
  // opened, so files dropped in while the app is running join the
  // rotation without needing a restart.
  useEffect(() => {
    refreshFolderSounds();
  }, []);
  useEffect(() => {
    if (menuOpen) refreshFolderSounds();
  }, [menuOpen]);

  const soundPool = useMemo(
    () => [...new Set([...folderSounds, ...extraSounds])],
    [folderSounds, extraSounds]
  );

  // Kept in refs (rather than effect deps) so the IPC listeners below are
  // registered once instead of re-subscribing on every keystroke/toggle.
  const mutedRef = useRef(form.muted);
  const soundsRef = useRef(soundPool);
  useEffect(() => {
    mutedRef.current = form.muted;
  }, [form.muted]);
  useEffect(() => {
    soundsRef.current = soundPool;
  }, [soundPool]);

  useEffect(() => {
    const eventHandler = (data) => {
      if (!data) return;
      if (data.type === 'error') {
        setError(data.message || data.msg || 'Something went wrong.');
      } else {
        setError('');
      }

      if (data.type === 'status') {
        setIsBusy(false);
        return;
      }

      setEvents((prev) => [data, ...prev].slice(0, 40));
      if (data.type === 'superchat') {
        setStats((prev) => ({ ...prev, superchat: prev.superchat + 1 }));
        if (!mutedRef.current) playRandomSound(soundsRef.current);
      } else if (data.type === 'membership') {
        setStats((prev) => ({ ...prev, membership: prev.membership + 1 }));
        if (!mutedRef.current) playRandomSound(soundsRef.current);
      } else if (data.type === 'chat') {
        setStats((prev) => ({ ...prev, chat: prev.chat + 1 }));
      }
    };

    const statusHandler = (data) => {
      setConnected(Boolean(data?.connected));
      if (!data?.connected) setIsBusy(false);
    };

    const listener1 = window.electronAPI?.onYouTubeEvent?.(eventHandler);
    const listener2 = window.electronAPI?.onYouTubeStatus?.(statusHandler);

    return () => {
      window.electronAPI?.removeYouTubeEvent?.(listener1);
      window.electronAPI?.removeYouTubeStatus?.(listener2);
    };
  }, []);

  const addExtraSound = (path) => {
    const trimmed = path.trim();
    if (!trimmed || soundPool.includes(trimmed)) return;
    setExtraSounds((prev) => [...prev, trimmed]);
  };

  const removeExtraSound = (path) => {
    setExtraSounds((prev) => prev.filter((p) => p !== path));
  };

  const browseForSound = async () => {
    const picked = await window.electronAPI?.chooseSoundFile?.();
    if (picked) addExtraSound(picked);
  };

  const summaryCards = useMemo(
    () => [
      { label: 'Chats', value: stats.chat, icon: 'fa-comment' },
      { label: 'Super Chats', value: stats.superchat, icon: 'fa-star' },
      { label: 'Memberships', value: stats.membership, icon: 'fa-gem' },
    ],
    [stats]
  );

  const handleConnect = () => {
    setIsBusy(true);
    setError('');
    window.electronAPI?.connectYouTube?.({
      apiKey: form.apiKey.trim(),
      source: form.source.trim(),
    });
  };

  const handleDisconnect = () => {
    setIsBusy(false);
    window.electronAPI?.disconnectYouTube?.();
  };

  const toggleVoice = () => {
    const next = form.voice === 'Zira' ? 'David' : 'Zira';
    setForm((prev) => ({ ...prev, voice: next }));
    window.electronAPI?.setVoice?.(next);
  };

  const toggleMute = () => {
    const next = !form.muted;
    setForm((prev) => ({ ...prev, muted: next }));
    window.electronAPI?.setMute?.(next);
  };

  const sendTest = () => {
    window.electronAPI?.speak?.('Testing the live chat overlay.');
    setEvents((prev) => [{ type: 'chat', user: 'Test', message: 'Test: Hello from YTNova', rawMessage: 'Hello from YTNova' }, ...prev].slice(0, 20));
  };

  return (
    <div className="app-shell">
      <header className="hero">
        <button className="hamburger" onClick={() => setMenuOpen(true)} aria-label="Open sound settings">
          <i className="fas fa-bars" />
        </button>
        <div>
          <p className="eyebrow">YouTube Live Companion</p>
          <h1>YTNova</h1>
          <p className="subtext">A faster, calmer way to monitor live chat and spotlight exciting moments.</p>
        </div>
        <div className={`status-pill ${connected ? 'connected' : 'disconnected'}`}>
          <i className="fas fa-circle" /> {connected ? 'Live' : 'Offline'}
        </div>
      </header>

      {menuOpen ? (
        <div className="drawer-overlay" onClick={() => setMenuOpen(false)}>
          <aside className="drawer" onClick={(e) => e.stopPropagation()}>
            <button
              className="drawer-close"
              onClick={() => setMenuOpen(false)}
              aria-label="Close sound settings"
            >
              <i className="fas fa-xmark" />
            </button>
            <div className="drawer-header">
              <h2>Gift Sounds</h2>
            </div>
            {soundError ? <div className="error-banner">{soundError}</div> : null}
            <p className="drawer-note">
              One of these plays at random for every Super Chat and Membership Gift. Drop more
              .mp3/.wav files into the app's <code>sounds/</code> folder any time — they join the
              rotation automatically the next time you open this menu.
            </p>
            {soundPool.length === 0 ? (
              <div className="empty-state">No sound files found yet.</div>
            ) : (
              soundPool.map((path) => (
                <div className="sound-row" key={path}>
                  <span>{path.split(/[\\/]/).pop()}</span>
                  <div className="sound-row-buttons">
                    <button
                      className="secondary"
                      onClick={() => {
                        setSoundError('');
                        playSoundFile(path, setSoundError);
                      }}
                    >
                      Test
                    </button>
                    {extraSounds.includes(path) ? (
                      <button className="ghost" onClick={() => removeExtraSound(path)}>Remove</button>
                    ) : null}
                  </div>
                </div>
              ))
            )}
            <div className="sound-row">
              <span>Add a file from elsewhere</span>
              <input
                type="text"
                value={newSoundPath}
                onChange={(e) => setNewSoundPath(e.target.value)}
                placeholder="C:\path\to\file.mp3"
              />
              <div className="sound-row-buttons">
                <button className="ghost" onClick={browseForSound}>Browse</button>
                <button
                  className="secondary"
                  onClick={() => {
                    addExtraSound(newSoundPath);
                    setNewSoundPath('');
                  }}
                >
                  Add
                </button>
              </div>
            </div>
          </aside>
        </div>
      ) : null}

      <section className="panel controls-panel">
        <label>
          <span>YouTube Data API Key</span>
          <input
            type="password"
            value={form.apiKey}
            onChange={(e) => setForm((prev) => ({ ...prev, apiKey: e.target.value }))}
            placeholder="AIza..."
          />
        </label>

        <label>
          <span>Channel, video URL, or channel ID</span>
          <input
            type="text"
            value={form.source}
            onChange={(e) => setForm((prev) => ({ ...prev, source: e.target.value }))}
            placeholder="https://www.youtube.com/watch?v=..."
          />
        </label>

        <div className="button-row">
          <button className="primary" onClick={handleConnect} disabled={isBusy}>
            {isBusy ? 'Connecting…' : connected ? 'Reconnect' : 'Connect'}
          </button>
          <button className="secondary" onClick={handleDisconnect} disabled={!connected && !isBusy}>
            Disconnect
          </button>
          <button className="ghost" onClick={toggleVoice}>
            Voice: {form.voice}
          </button>
          <button className="ghost" onClick={toggleMute}>
            {form.muted ? 'Unmute' : 'Mute'}
          </button>
        </div>

        {error ? <div className="error-banner">{error}</div> : null}
      </section>

      <section className="panel stats-panel">
        {summaryCards.map((card) => (
          <div key={card.label} className="stat-card">
            <i className={`fas ${card.icon}`} />
            <div>
              <strong>{card.value}</strong>
              <span>{card.label}</span>
            </div>
          </div>
        ))}
      </section>

      <section className="panel feed-panel">
        <div className="feed-header">
          <h2>Live Feed</h2>
          <button className="secondary" onClick={sendTest}>Send test</button>
        </div>
        <div className="event-list">
          {events.length === 0 ? (
            <div className="empty-state">Waiting for live events…</div>
          ) : (
            events.map((event, index) => (
              <div key={`${event.user}-${index}`} className={`event-item ${event.type || 'chat'}`}>
                <div className="event-title">
                  <i className={`fas ${event.type === 'superchat' ? 'fa-star' : event.type === 'membership' ? 'fa-gem' : 'fa-comment'}`} />
                  <strong>{event.user || 'Viewer'}</strong>
                </div>
                <div>{event.message || event.rawMessage || 'New event'}</div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

export default App;
