// Right-side detail drawer: every Agent field + live event timeline.
// Opened from a desk; seeded from GET /api/agents/:id, then kept live from the
// `agent` and `event` frames already flowing over the socket.

import { state, projectOf } from './store.js';
import { fetchAgent } from './conn.js';
import {
  STATUS_LABEL, vendorMeta, fmtNum, fmtInt, fmtUSD, fmtDur, since, clock, toolIcon, toolLabel, svgUse, esc, basename,
  REASON_LABEL,
} from './fmt.js';

const drawer = document.getElementById('drawer');
const inner = document.getElementById('drawer-inner');
let cb = { onSelect() {}, onClose() {}, onFocusProject() {} };
let currentId = null;
let events = []; // newest last
let seenSeq = new Set();
let lastRender = 0;
let renderTimer = 0;
let loadToken = 0;
let tlEl = null;
let loadState = 'idle';

const EV_ICON = {
  prompt: 't-read', text: 'i-thinking', thinking: 'i-thinking', tool_start: 'i-tool', tool_end: 'i-done',
  tool_error: 'i-error', subagent_start: 't-agent', subagent_end: 't-agent', compact: 't-todo', turn_end: 'i-waiting_user',
  status: 'i-idle', hook: 't-mcp',
};
const EV_LABEL = {
  prompt: 'Prompt', text: 'Reply', thinking: 'Thinking', tool_start: 'Tool', tool_end: 'Tool done', tool_error: 'Error',
  subagent_start: 'Subagent', subagent_end: 'Subagent done', compact: 'Compact', turn_end: 'Turn end', status: 'Status', hook: 'Hook',
};

export function initDrawer(callbacks) {
  cb = { ...cb, ...callbacks };
  inner.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    if (act === 'close') cb.onClose();
    else if (act === 'agent') cb.onSelect(t.dataset.id);
    else if (act === 'project') cb.onFocusProject(t.dataset.id);
  });
  setInterval(() => { if (currentId) renderLive(); }, 1000);
}

export function openDrawer(id) {
  if (currentId !== id) {
    currentId = id;
    events = [];
    seenSeq = new Set();
    tlEl = null;
    loadState = 'loading';
    const token = ++loadToken;
    fetchAgent(id).then((detail) => {
      if (token !== loadToken) return;
      loadState = 'ok';
      if (detail && Array.isArray(detail.events)) addEvents(detail.events, true);
      // the detail may be fresher than our copy (or we may lack it entirely)
      if (detail && detail.id && !state.agents.has(detail.id)) {
        const { events: _e, ...agent } = detail;
        state.agents.set(agent.id, agent);
      }
      render(true);
    }).catch(() => { if (token === loadToken) { loadState = 'error'; render(true); } });
  }
  drawer.setAttribute('aria-hidden', 'false');
  document.body.classList.add('drawer-open');
  render(true);
}

export function closeDrawer() {
  currentId = null;
  loadToken++;
  drawer.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('drawer-open');
}

export const drawerAgentId = () => currentId;

/** Store subscriber. */
export function renderDrawer(c) {
  if (!currentId) return;
  const mine = c.events.filter((e) => e.agentId === currentId);
  if (mine.length) addEvents(mine, false);
  if (c.agents.has(currentId) || c.removed.has(currentId) || c.reset) scheduleRender();
}

function addEvents(list, initial) {
  const fresh = [];
  for (const e of list) {
    if (e.seq != null && seenSeq.has(e.seq)) continue;
    if (e.seq != null) seenSeq.add(e.seq);
    fresh.push(e);
  }
  if (!fresh.length) return;
  events.push(...fresh);
  events.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  if (events.length > 300) events.splice(0, events.length - 300);
  if (tlEl && !initial) {
    // live append without re-rendering the drawer
    const empty = tlEl.querySelector('.tl-empty');
    if (empty) empty.remove();
    for (const e of fresh) {
      tlEl.insertAdjacentHTML('afterbegin', eventRow(e, true));
    }
    while (tlEl.children.length > 300) tlEl.lastElementChild.remove();
    const cnt = inner.querySelector('.tl-count');
    if (cnt) cnt.textContent = events.length;
  }
}

function scheduleRender() {
  const now = Date.now();
  const wait = Math.max(0, 250 - (now - lastRender));
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => render(false), wait);
}

function kv(label, value, mono) {
  if (value == null || value === '') value = '<span class="na">—</span>';
  return `<div class="kv"><dt>${esc(label)}</dt><dd${mono ? ' class="mono"' : ''}>${value}</dd></div>`;
}

function render(full) {
  lastRender = Date.now();
  const a = state.agents.get(currentId);
  if (!a) {
    inner.innerHTML = `<div class="dr-head"><button class="dr-close" data-act="close" aria-label="Close">×</button></div>
      <div class="dr-gone">${loadState === 'loading' ? 'Loading…' : 'This agent has left the floor.'}</div>`;
    tlEl = null;
    return;
  }
  const keepScroll = inner.scrollTop;
  const p = projectOf(a.projectId);
  const vm = vendorMeta(a.vendor);
  const t = a.tokens || {};
  const tokTotal = (t.input || 0) + (t.output || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0) + (t.thinking || 0);
  const parent = a.parentId ? state.agents.get(a.parentId) : null;
  const kids = [...state.agents.values()].filter((x) => x.parentId === a.id).sort((x, y) => (state.firstSeen.get(x.id) || 0) - (state.firstSeen.get(y.id) || 0));

  const segs = [['input', 'Input', t.input], ['cacheRead', 'Cache read', t.cacheRead], ['cacheWrite', 'Cache write', t.cacheWrite], ['output', 'Output', t.output], ['thinking', 'Thinking', t.thinking]];
  const tokBar = tokTotal
    ? `<div class="stack">${segs.map(([k, , n]) => (n ? `<i class="tk-${k}" style="flex:${n}"></i>` : '')).join('')}</div>
       <div class="tk-legend">${segs.map(([k, l, n]) => `<span><i class="tk-${k}"></i>${l} <b>${fmtNum(n || 0)}</b></span>`).join('')}</div>`
    : '<p class="na">No token usage recorded yet.</p>';

  let ctx = '<p class="na">Context size unknown.</p>';
  if (a.contextTokens) {
    const pct = a.contextLimit ? Math.min(100, (a.contextTokens / a.contextLimit) * 100) : null;
    ctx = `<div class="ctxbar${pct != null && pct >= 80 ? ' hi' : ''}"><i style="width:${pct ?? 0}%"></i></div>
      <div class="ctx-legend"><b>${fmtInt(a.contextTokens)}</b> ${a.contextLimit ? `of ${fmtInt(a.contextLimit)} tokens · <b>${pct.toFixed(0)}%</b>` : 'tokens (limit unknown)'}</div>`;
  }

  const tools = Object.entries(a.tools || {}).sort((x, y) => y[1] - x[1]);
  const tmax = tools.length ? tools[0][1] : 1;
  const hist = tools.length
    ? `<div class="hist">${tools.slice(0, 14).map(([n, c]) => `<div class="hrow"><span class="hn">${svgUse(toolIcon(n))}${esc(toolLabel(n))}</span><span class="hb"><i style="width:${(c / tmax) * 100}%"></i></span><span class="hc">${c}</span></div>`).join('')}${tools.length > 14 ? `<div class="na">+${tools.length - 14} more</div>` : ''}</div>`
    : '<p class="na">No tool calls yet.</p>';

  const files = (a.filesTouched || []);
  const filesHtml = files.length
    ? `<ul class="files">${files.map((f) => `<li title="${esc(f)}"><span class="fb">${esc(basename(f))}</span><span class="fd">${esc(f.slice(0, Math.max(0, f.length - basename(f).length)))}</span></li>`).join('')}</ul>`
    : '<p class="na">No files touched yet.</p>';

  const agentLink = (x) => `<button class="alink st-${esc(x.status)}" data-act="agent" data-id="${esc(x.id)}">${svgUse('i-' + x.status, 'ic sg')}<span>${esc(x.title || x.agentType || x.id)}</span><em>${esc(x.agentType || x.kind)}</em></button>`;

  const now = Date.now();
  const cur = a.currentTool;
  const why = [];
  if (a.status === 'waiting_user' && a.waitingReason) why.push(`<b>${esc(REASON_LABEL[a.waitingReason] || a.waitingReason)}</b>`);
  if (a.statusDetail) why.push(esc(a.statusDetail));
  const srcNote = a.statusSource ? `<span class="na" title="Where this status came from: transcript = inferred from the log file, hook = reported live by a Claude Code hook">via ${esc(a.statusSource)}</span>` : '';
  const pend = typeof a.pendingTools === 'number' ? a.pendingTools : 0;
  const nowHtml = `
    ${why.length ? `<div class="dr-why">${why.join(' · ')} ${srcNote}</div>` : ''}
    ${a.lastError && (a.status === 'error' || a.counts?.errors) ? `<div class="quote bad"><label>${a.status === 'error' ? 'Error' : 'Last error'}${a.lastErrorAt ? ' · ' + since(a.lastErrorAt, now) + ' ago' : ''}</label>${esc(a.lastError)}</div>` : ''}
    ${pend > 1 ? `<div class="pend"><label>${pend} tool calls in flight (parallel)</label></div>` : ''}
    ${cur ? `<div class="now-tool">${svgUse(toolIcon(cur.name))}<b>${esc(toolLabel(cur.name))}</b><span class="mono">${esc(cur.summary || '')}</span><em>${cur.startedAt ? since(cur.startedAt, now) : ''}</em></div>` : ''}
    ${a.lastText ? `<div class="quote"><label>Last reply</label>${esc(a.lastText)}</div>` : ''}
    ${a.lastUserPrompt ? `<div class="quote user"><label>Last prompt</label>${esc(a.lastUserPrompt)}</div>` : ''}
    ${!cur && !a.lastText && !a.lastUserPrompt ? '<p class="na">Nothing to show yet.</p>' : ''}`;

  inner.innerHTML = `
    <div class="dr-head st-${esc(a.status)}">
      <div class="dr-status">${svgUse('i-' + a.status, 'ic sg')}<span>${esc(STATUS_LABEL[a.status] || a.status)}</span><em class="live-since">for ${since(a.statusSince, now)}</em></div>
      <button class="dr-close" data-act="close" aria-label="Close drawer" title="Close (Esc)">×</button>
      <h2>${esc(a.title || a.id)}</h2>
      <div class="dr-tags">
        <span class="vtag v-${esc(a.vendor)}"><b>${esc(vm.letter)}</b>${esc(vm.label)}</span>
        <span class="tag">${esc(a.kind === 'subagent' ? (a.agentType || 'subagent') : 'session')}</span>
        ${a.model ? `<span class="tag mono">${esc(a.model)}</span>` : ''}
        ${a.effort ? `<span class="tag">effort ${esc(a.effort)}</span>` : ''}
        <button class="tag link" data-act="project" data-id="${esc(a.projectId)}" title="Focus project">${esc(p.name)}</button>
      </div>
      ${a.description && a.description !== a.title ? `<p class="dr-desc">${esc(a.description)}</p>` : ''}
    </div>

    <section><h3>Now</h3>${nowHtml}</section>

    <section class="cards">
      <div class="card"><label>Cost</label><b>${a.costUSD != null ? fmtUSD(a.costUSD) : '—'}</b></div>
      <div class="card"><label>Tokens</label><b>${fmtNum(tokTotal)}</b></div>
      <div class="card"><label>Turns</label><b>${fmtInt(a.counts?.turns)}</b></div>
      <div class="card"><label>Tool calls</label><b>${fmtInt(a.counts?.toolCalls)}</b></div>
      <div class="card${a.counts?.errors ? ' bad' : ''}"><label>Errors</label><b>${fmtInt(a.counts?.errors)}</b></div>
      <div class="card"><label>Compactions</label><b>${fmtInt(a.counts?.compactions)}</b></div>
      <div class="card"><label>Subagents</label><b>${fmtInt(a.counts?.subagents)}</b></div>
      ${a.linesAdded || a.linesRemoved ? `<div class="card"><label>Lines</label><b><span class="add">+${fmtInt(a.linesAdded)}</span> <span class="rem">−${fmtInt(a.linesRemoved)}</span></b></div>` : ''}
      <div class="card"><label>Running</label><b>${fmtDur(now - Date.parse(a.startedAt))}</b></div>
    </section>

    <section><h3>Context window</h3>${ctx}</section>
    <section><h3>Tokens</h3>${tokBar}</section>

    <section><h3>Identity</h3><dl class="kvs">
      ${kv('Model', a.model && esc(a.model), true)}
      ${kv('Effort', a.effort && esc(a.effort))}
      ${kv('Entrypoint', a.entrypoint && esc(a.entrypoint))}
      ${kv('Version', a.version && esc(a.version), true)}
      ${kv('Permission mode', a.permissionMode && esc(a.permissionMode))}
      ${kv('Branch', (a.gitBranch || p.gitBranch) && esc(a.gitBranch || p.gitBranch), true)}
      ${kv('Worktree', a.worktree && esc(a.worktree), true)}
      ${kv('Project', esc(p.path || a.projectId), true)}
      ${kv('Agent type', a.agentType && esc(a.agentType))}
      ${kv('Session', esc(a.sessionId), true)}
      ${kv('Agent id', esc(a.id), true)}
      ${kv('Started', `${clock(a.startedAt)} <span class="na">(${since(a.startedAt, now)} ago)</span>`)}
      ${kv('Last activity', `${clock(a.lastActivity)} <span class="na">(${since(a.lastActivity, now)} ago)</span>`)}
      ${kv('Data source', esc(a.source || ''))}
      ${kv('Context limit', a.contextLimit && `${fmtNum(a.contextLimit)} <span class="na">(${esc(a.contextLimitSource || 'unknown source')})</span>`)}
      ${kv('Depth', a.depth ? String(a.depth) + (a.spawnedBy && a.spawnedBy !== a.parentId ? ` <span class="na">spawned by ${esc(a.spawnedBy)}</span>` : '') : '')}
    </dl></section>

    ${parent || kids.length ? `<section><h3>Family</h3>
      ${parent ? `<div class="fam-label">Parent</div>${agentLink(parent)}` : ''}
      ${kids.length ? `<div class="fam-label">Subagents (${kids.length})</div>${kids.map(agentLink).join('')}` : ''}
    </section>` : (a.parentId ? `<section><h3>Family</h3><p class="na">Parent ${esc(a.parentId)} is not on the floor.</p></section>` : '')}

    <section><h3>Tool histogram</h3>${hist}</section>
    <section><h3>Files touched <span class="cnt">${files.length}</span></h3>${filesHtml}</section>

    <section class="timeline"><h3>Timeline <span class="cnt tl-count">${events.length}</span>${loadState === 'loading' ? '<span class="na"> loading…</span>' : ''}${loadState === 'error' ? '<span class="na"> (history unavailable — live only)</span>' : ''}</h3>
      <ol class="tl" id="tl">${events.length ? events.slice().reverse().map((e) => eventRow(e)).join('') : '<li class="tl-empty na">No events yet. New activity appears here live.</li>'}</ol>
    </section>`;
  tlEl = inner.querySelector('#tl');
  if (!full) inner.scrollTop = keepScroll;
  else inner.scrollTop = 0;
}

function eventRow(e, fresh) {
  const ic = e.kind === 'tool_start' && e.tool ? toolIcon(e.tool) : (EV_ICON[e.kind] || 'i-idle');
  return `<li class="ev ev-${esc(e.kind)}${fresh ? ' fresh' : ''}"><time>${esc(clock(e.ts))}</time>${svgUse(ic)}<span class="ek">${esc(EV_LABEL[e.kind] || e.kind)}</span><span class="es">${esc(e.summary || '')}</span></li>`;
}

/** 1 Hz refresh of relative times in the header without a full re-render. */
function renderLive() {
  const a = state.agents.get(currentId);
  const el = inner.querySelector('.live-since');
  if (a && el) el.textContent = 'for ' + since(a.statusSince);
}
