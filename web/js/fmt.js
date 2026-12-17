// Formatting + small shared helpers. Pure functions, no DOM state.

export const STATUSES = ['thinking', 'tool', 'waiting_user', 'error', 'idle', 'done'];
export const STATUS_LABEL = {
  thinking: 'Thinking', tool: 'Running tool', waiting_user: 'Your move', idle: 'Idle', done: 'Done', error: 'Error',
};
export const STATUS_SHORT = {
  thinking: 'THINKING', tool: 'TOOL', waiting_user: 'WAITING', idle: 'IDLE', done: 'DONE', error: 'ERROR',
};
export const ACTIVE = (s) => s !== 'idle' && s !== 'done';

export const VENDOR_META = {
  claude: { letter: 'C', label: 'Claude' },
  codex: { letter: 'X', label: 'Codex' },
  gemini: { letter: 'G', label: 'Gemini' },
};
export const vendorMeta = (v) => VENDOR_META[v] || { letter: (v || '?').slice(0, 1).toUpperCase(), label: v || 'unknown' };

export function fmtNum(n) {
  if (n == null || !isFinite(n)) return '–';
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(a >= 1e10 ? 0 : 1) + 'B';
  if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
  if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'k';
  return String(Math.round(n));
}
export const fmtInt = (n) => (n == null ? '–' : Math.round(n).toLocaleString('en-US'));
export function fmtUSD(n) {
  if (n == null || !isFinite(n)) return '–';
  if (n < 0.01 && n > 0) return '<$0.01';
  if (n >= 1000) return '$' + fmtNum(n);
  return '$' + n.toFixed(2);
}

/** "8s", "3m", "2h 5m", "3d" */
export function fmtDur(ms) {
  if (ms == null || !isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
  return Math.floor(h / 24) + 'd';
}
export const since = (iso, now = Date.now()) => (iso ? fmtDur(now - Date.parse(iso)) : '–');
export function clock(iso) {
  if (!iso) return '–';
  const d = new Date(iso);
  return d.toLocaleTimeString('en-GB', { hour12: false });
}

/** Compact model label for the desk: "opus-4-5", "gpt-5.1-codex", "2.5-pro". */
export function shortModel(m) {
  if (!m) return '';
  return m.replace(/^claude-/, '').replace(/^gemini-/, 'gemini ').replace(/-\d{8}$/, '').replace(/\[1m\]$/, ' 1M');
}

/** Tool name → sprite id. Covers Claude, Codex and Gemini tool vocabularies. */
export function toolIcon(name = '') {
  const n = name.toLowerCase();
  if (n.startsWith('mcp__') || n.includes('›')) return 't-mcp';
  if (/^(bash|shell|run_shell_command|exec_command|powershell|local_shell|killshell|bashoutput)$/.test(n)) return 't-terminal';
  if (/^(read|read_file|read_many_files|notebookread|view)$/.test(n)) return 't-read';
  if (/^(edit|write|multiedit|notebookedit|apply_patch|write_file|replace|str_replace)/.test(n)) return 't-edit';
  if (/^(grep|glob|search_file_content|ls|list_directory|toolsearch)$/.test(n) || n.includes('grep') || n.includes('glob')) return 't-search';
  if (/^(agent|task|spawn_agent|workflow)/.test(n)) return 't-agent';
  if (/web|fetch|search|url/.test(n)) return 't-web';
  if (/todo|plan/.test(n)) return 't-todo';
  if (/image|screenshot/.test(n)) return 't-image';
  return 't-gear';
}
/** Friendly tool label: MCP tools become "server › tool". */
export function toolLabel(name = '') {
  if (name.startsWith('mcp__')) {
    const parts = name.split('__');
    return parts.length >= 3 ? `${parts[1]} › ${parts.slice(2).join('__')}` : name;
  }
  return name;
}

export const svgUse = (id, cls = 'ic') => `<svg class="${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

/** Assign textContent only when it changed (avoids layout churn). */
export function setText(el, v) {
  v = v == null ? '' : String(v);
  if (el.textContent !== v) el.textContent = v;
}

export function basename(p = '') {
  const parts = String(p).split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

/** waitingReason → short monitor label (the bell glyph + yellow + this text: never colour alone). */
export const REASON_SHORT = {
  permission: 'PERMISSION', question: 'QUESTION', plan: 'PLAN REVIEW', turn_end: 'YOUR MOVE', interrupted: 'INTERRUPTED', input: 'READY',
};
export const REASON_LABEL = {
  permission: 'Permission prompt', question: 'Asked you a question', plan: 'Plan awaiting approval', turn_end: 'Turn ended',
  interrupted: 'Interrupted', input: 'Ready for input',
};
/** Monitor status label: waiting desks say *why* it is your move. */
export function statusShort(a) {
  if (a.status === 'waiting_user' && a.waitingReason) return REASON_SHORT[a.waitingReason] || 'YOUR MOVE';
  return STATUS_SHORT[a.status] || String(a.status || '').toUpperCase();
}
/** Text glyph per event kind (desk ticker, feed, timeline). */
export const EVENT_GLYPH = {
  prompt: '›', text: '‹', thinking: '…', tool_start: '▸', tool_done: '✓', tool_end: '✓', tool_error: '✕',
  subagent_start: '⑂', subagent_end: '⑂', compact: '⇣', turn_end: '■', status: '•', hook: '↯',
};
/** One ticker line for an event (tool start+end collapsed by the store). */
export function eventLine(e) {
  const g = EVENT_GLYPH[e.kind] || '·';
  let text = e.summary || '';
  if (e.tool && (e.kind === 'tool_start' || e.kind === 'tool_done' || e.kind === 'tool_error')) {
    const lbl = toolLabel(e.tool);
    if (text.startsWith(e.tool + ':')) text = text.slice(e.tool.length + 1).trim();
    else if (text.startsWith(e.tool)) text = text.slice(e.tool.length).trim();
    return { g, tool: lbl, text, kind: e.kind };
  }
  return { g, tool: '', text, kind: e.kind };
}
/** The single most useful line about *why* a desk is in its state (falls back to the last reply). */
export function detailLine(a) {
  if (a.status === 'error') return a.lastError || a.statusDetail || a.lastText || 'Last tool/API call failed';
  if (a.status === 'waiting_user') {
    if (a.waitingReason && a.waitingReason !== 'turn_end' && a.statusDetail) return cap(a.statusDetail);
    return a.lastText || a.statusDetail || 'Turn ended — your move';
  }
  if (a.status === 'tool' && a.statusDetail) return cap(a.statusDetail);
  if (a.status === 'thinking') return a.lastText || a.lastUserPrompt || 'Generating…';
  if (a.status === 'done') return a.lastText || a.statusDetail || 'Finished';
  return a.lastText || a.statusDetail || a.lastUserPrompt || '';
}
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
