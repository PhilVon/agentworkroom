// Shared helpers: formatting, DOM, status/vendor vocabularies.

export const STATUS = {
  // rank: lower = busier (sort first). icon + short label so status never relies on colour alone.
  tool:         { rank: 0, icon: '▶', label: 'TOOL',  long: 'Running tool' },
  thinking:     { rank: 1, icon: '◐', label: 'THINK', long: 'Thinking' },
  waiting_user: { rank: 2, icon: '⏸', label: 'WAIT',  long: 'Waiting for you' },
  error:        { rank: 3, icon: '✕', label: 'ERROR', long: 'Error' },
  idle:         { rank: 4, icon: '○', label: 'IDLE',  long: 'Idle' },
  done:         { rank: 5, icon: '✓', label: 'DONE',  long: 'Done' },
};
export const STATUS_ORDER = ['tool', 'thinking', 'waiting_user', 'error', 'idle', 'done'];
export const statusInfo = (s) => STATUS[s] || { rank: 6, icon: '?', label: String(s || '?').toUpperCase().slice(0, 6), long: String(s) };
export const isActive = (s) => s !== 'idle' && s !== 'done';

const VENDORS = {
  claude: { abbr: 'CL', name: 'Claude', color: '#d97757' },
  codex:  { abbr: 'CX', name: 'Codex',  color: '#19c39c' },
  gemini: { abbr: 'GM', name: 'Gemini', color: '#7b9cff' },
};
export function vendorInfo(v) {
  if (VENDORS[v]) return VENDORS[v];
  const s = String(v || '?');
  let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return { abbr: s.slice(0, 2).toUpperCase(), name: s, color: `hsl(${h % 360} 55% 62%)` };
}

export const EVENT_GLYPH = {
  prompt: '›', text: '‹', thinking: '…', tool_start: '▶', tool_end: '✓', tool_error: '✕',
  subagent_start: '+', subagent_end: '−', compact: '⇣', turn_end: '■', status: '•', hook: '⚑',
};

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function fmtNum(n) {
  if (n == null || !isFinite(n)) return '–';
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(a >= 1e10 ? 0 : 1) + 'B';
  if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
  if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'k';
  return String(Math.round(n));
}
export const fmtUSD = (n) => (n == null || !isFinite(n) ? '–' : n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);

export function fmtDur(ms) {
  if (!isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${String(m % 60).padStart(2, '0')}`;
  return `${Math.floor(h / 24)}d`;
}
export const ago = (iso) => fmtDur(Date.now() - Date.parse(iso));
export function hms(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '--:--:--' : d.toTimeString().slice(0, 8);
}

export function shortModel(m) {
  if (!m) return '';
  return String(m).replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/^models\//, '');
}

export function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

export function setText(el, v) {
  const s = String(v ?? '');
  if (el.textContent !== s) el.textContent = s;
}

export function sparkPath(values, w, h) {
  if (!values.length) return '';
  const max = Math.max(1, ...values);
  const step = values.length > 1 ? w / (values.length - 1) : w;
  let d = '';
  for (let i = 0; i < values.length; i++) {
    const x = (i * step).toFixed(1);
    const y = (h - 1 - (values[i] / max) * (h - 2)).toFixed(1);
    d += (i ? 'L' : 'M') + x + ' ' + y;
  }
  return d;
}

export const SVGNS = 'http://www.w3.org/2000/svg';
export function sparkSvg(w, h, cls = 'spark') {
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  const area = document.createElementNS(SVGNS, 'path');
  area.setAttribute('class', 'spark-area');
  const line = document.createElementNS(SVGNS, 'path');
  line.setAttribute('class', 'spark-line');
  svg.append(area, line);
  svg._w = w; svg._h = h;
  return svg;
}
export function drawSpark(svg, values) {
  const d = sparkPath(values, svg._w, svg._h);
  const [area, line] = svg.childNodes;
  if (!d) { line.setAttribute('d', ''); area.setAttribute('d', ''); return; }
  line.setAttribute('d', d);
  area.setAttribute('d', `${d}L${svg._w} ${svg._h}L0 ${svg._h}Z`);
}

export function ctxInfo(a) {
  const used = a.contextTokens;
  const lim = a.contextLimit;
  if (used == null) return { pct: null, text: 'ctx –', known: false };
  if (!lim) return { pct: null, text: `ctx ${fmtNum(used)}`, known: false };
  const pct = Math.min(100, (used / lim) * 100);
  return { pct, text: `${Math.round(pct)}%`, known: true, used, lim };
}

export function eventLine(ev) {
  const g = EVENT_GLYPH[ev.kind] || '·';
  return { glyph: g, tool: ev.tool || '', summary: ev.summary || ev.kind };
}
