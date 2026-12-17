// HTTP + WebSocket transport with exponential backoff. Works with any contract engine.
// Optional `?token=` (KanAgentBan-style localhost token) is forwarded if present.

const params = new URLSearchParams(location.search);
const token = params.get('token') || sessionStorage.getItem('awr_token') || '';
if (params.get('token')) {
  sessionStorage.setItem('awr_token', token);
  params.delete('token');
  const q = params.toString();
  history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
}
const base = new URL('.', location.href); // relative to the page, so a sub-path mount works too

export async function api(path) {
  const res = await fetch(new URL(path.replace(/^\//, ''), base), {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

/**
 * connect({ onMessage, onState }) — onState(state, info) where state is
 * 'connecting' | 'live' | 'retrying' and info = { attempt, inMs }.
 */
export function connect({ onMessage, onState }) {
  let attempt = 0, ws = null, timer = null, stopped = false, lastMsgAt = 0;

  const open = () => {
    clearTimeout(timer);
    onState('connecting', { attempt });
    const u = new URL('ws', base);
    u.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    if (token) u.searchParams.set('token', token);
    try { ws = new WebSocket(u); } catch { return retry(); }
    ws.onopen = () => { attempt = 0; lastMsgAt = Date.now(); onState('live', {}); };
    ws.onmessage = (e) => {
      lastMsgAt = Date.now();
      let m; try { m = JSON.parse(e.data); } catch { return; }
      onMessage(m);
    };
    ws.onclose = () => { ws = null; if (!stopped) retry(); };
    ws.onerror = () => { try { ws && ws.close(); } catch {} };
  };

  const retry = () => {
    attempt++;
    const inMs = Math.min(15000, 500 * 2 ** Math.min(attempt - 1, 5)) * (0.75 + Math.random() * 0.5);
    onState('retrying', { attempt, inMs, at: Date.now() + inMs });
    timer = setTimeout(open, inMs);
  };

  // If the tab was hidden/asleep and the socket silently died, reconnect promptly on return.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !ws && !stopped) { attempt = 0; open(); }
  });

  open();
  return {
    reconnectNow() { if (ws) return; attempt = 0; open(); },
    get lastMsgAt() { return lastMsgAt; },
    stop() { stopped = true; clearTimeout(timer); ws && ws.close(); },
  };
}
