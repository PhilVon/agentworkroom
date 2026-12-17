// Connection to the engine: GET /api/*, WS /ws with exponential backoff + jitter.
// If the page was opened with ?token=… (engines may use a per-run localhost token),
// it is forwarded to every API call and the socket URL. Nothing else leaves the page.

const params = new URLSearchParams(location.search);
const TOKEN = params.get('token');

function withToken(path) {
  if (!TOKEN) return path;
  return path + (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(TOKEN);
}

export async function getJSON(path) {
  const headers = TOKEN ? { 'x-agentworkroom-token': TOKEN } : {};
  const res = await fetch(withToken(path), { headers, cache: 'no-store' });
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
  return res.json();
}

export const fetchFloor = () => getJSON('/api/floor');
export const fetchAgent = (id) => getJSON('/api/agents/' + encodeURIComponent(id));

/**
 * Keeps a socket open forever. onState(state, info) where state ∈
 * 'connecting' | 'live' | 'retry' ; info.inMs for retry countdown.
 */
export function connect({ onMessage, onState }) {
  let ws = null;
  let attempt = 0;
  let retryTimer = 0;
  let lastFrameAt = 0;
  let stopped = false;

  const url = () => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return withToken(`${proto}//${location.host}/ws`);
  };

  function open() {
    clearTimeout(retryTimer);
    onState('connecting', { attempt });
    try { ws = new WebSocket(url()); } catch { schedule(); return; }
    ws.onopen = () => { attempt = 0; lastFrameAt = Date.now(); onState('live', {}); };
    ws.onmessage = (e) => {
      lastFrameAt = Date.now();
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg && typeof msg.t === 'string') onMessage(msg);
    };
    ws.onclose = () => { ws = null; if (!stopped) schedule(); };
    ws.onerror = () => { try { ws && ws.close(); } catch {} };
  }

  function schedule() {
    attempt++;
    const base = Math.min(15000, 500 * 2 ** Math.min(attempt - 1, 5));
    const inMs = Math.round(base * (0.75 + Math.random() * 0.5));
    onState('retry', { inMs, attempt, at: Date.now() + inMs });
    retryTimer = setTimeout(open, inMs);
  }

  // No idle watchdog: a quiet floor may legitimately send nothing for minutes,
  // and the contract does not promise heartbeats. Browser close events suffice.

  // Reconnect immediately when the tab comes back or the network returns.
  const nudge = () => { if (!ws && !stopped) { attempt = 0; open(); } };
  window.addEventListener('online', nudge);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) nudge(); });

  open();
  return { retryNow: nudge, stop() { stopped = true; clearTimeout(retryTimer); ws && ws.close(); } };
}
