// Header strip (floor KPIs), status/vendor chips (= legend + filters),
// connection indicator, hover tooltip and the empty state.

import { state, localCounts, projectOf, isEarlier } from './store.js';
import {
  STATUSES, STATUS_LABEL, ACTIVE, vendorMeta, fmtNum, fmtInt, fmtUSD, fmtDur, since, shortModel, toolIcon, toolLabel, svgUse, esc, setText,
  REASON_LABEL, REASON_SHORT, eventLine,
} from './fmt.js';

const $ = (id) => document.getElementById(id);
const CHIP_LABEL = { thinking: 'Thinking', tool: 'Tool', waiting_user: 'Your move', error: 'Error', idle: 'Idle', done: 'Done' };

// ------------------------------------------------------------ connection

let connTimer = 0;
export function setConn(stateName, info = {}) {
  const el = $('conn');
  const txt = el.querySelector('.conn-text');
  clearInterval(connTimer);
  el.className = 'conn ' + stateName;
  if (stateName === 'live') { txt.textContent = 'live'; el.title = 'Connected — streaming updates'; }
  else if (stateName === 'connecting') { txt.textContent = info.attempt ? 'reconnecting…' : 'connecting…'; }
  else if (stateName === 'retry') {
    const upd = () => {
      const s = Math.max(0, Math.ceil((info.at - Date.now()) / 1000));
      txt.textContent = `offline · retry in ${s}s`;
    };
    upd();
    connTimer = setInterval(upd, 500);
    el.title = 'Lost connection to the engine. Click to retry now.';
  }
  document.body.classList.toggle('offline', stateName !== 'live');
}

// ------------------------------------------------------------ KPIs

function spark(id, key) {
  const svg = $(id);
  const pl = svg.querySelector('polyline');
  const h = state.statsHist;
  if (h.length < 2) { pl.setAttribute('points', ''); return; }
  const max = Math.max(1, ...h.map((x) => x[key]));
  const n = h.length;
  pl.setAttribute('points', h.map((x, i) => `${((i / (n - 1)) * 60).toFixed(1)},${(17 - (x[key] / max) * 15).toFixed(1)}`).join(' '));
}

export function renderStats() {
  const lc = localCounts();
  const s = state.stats || {};
  setText($('k-active'), fmtInt(lc.active));
  setText($('k-total'), ` / ${fmtInt(lc.total)}`);
  setText($('k-projects'), fmtInt(lc.projectsActive));
  setText($('k-projects-of'), ` / ${fmtInt(lc.projectsAll)}`);
  setText($('k-tpm'), s.tokensPerMin != null ? fmtNum(s.tokensPerMin) : '–');
  setText($('k-cpm'), s.toolCallsPerMin != null ? fmtInt(s.toolCallsPerMin) : '–');
  setText($('k-cost'), s.costUSDToday != null ? fmtUSD(s.costUSDToday) : '–');
  renderWaiting(lc);
  spark('s-tpm', 'tpm');
  spark('s-cpm', 'cpm');
  renderChips(lc);
  renderStatusBar(lc);
}

/** Bravo's "waiting on you" KPI + tab-title count: the one number that needs you. */
function renderWaiting(lc) {
  const waiting = [...state.agents.values()].filter((a) => a.status === 'waiting_user');
  const n = waiting.length;
  setText($('k-wait'), fmtInt(n));
  const by = {};
  for (const a of waiting) { const r = a.waitingReason || 'turn_end'; by[r] = (by[r] || 0) + 1; }
  const urgent = (by.permission || 0) + (by.question || 0) + (by.plan || 0);
  setText($('k-wait-why'), urgent ? ` · ${urgent} blocked` : '');
  const k = $('kpi-wait');
  k.classList.toggle('alert', urgent > 0);
  k.classList.toggle('some', n > 0);
  const why = Object.entries(by).map(([r, c]) => `${REASON_LABEL[r] || r}: ${c}`).join(' · ');
  k.title = (why ? why + '. ' : 'Nobody is waiting on you. ') + 'Click or press W to jump to the next one.';
  const title = (lc.active || n ? `(${lc.active} active${n ? ' · ' + n + ' waiting' : ''}) ` : '') + 'AgentWorkroom';
  if (document.title !== title) document.title = title;
}

// ------------------------------------------------------------ floor feed (from Bravo)

const FEED_LINES = 4;
let feedPaused = false;
let feedOpen = () => {};
const feedTimes = [];
export function initFeed(onOpen) {
  feedOpen = onOpen;
  const f = $('feed');
  f.addEventListener('pointerenter', () => { feedPaused = true; f.classList.add('paused'); });
  f.addEventListener('pointerleave', () => { feedPaused = false; f.classList.remove('paused'); renderFeed(true); });
  $('feed-list').addEventListener('click', (e) => { const li = e.target.closest('[data-id]'); if (li) feedOpen(li.dataset.id); });
  setInterval(() => renderFeedRate(), 2000);
}
export function toggleFeedPause() { feedPaused = !feedPaused; $('feed').classList.toggle('paused', feedPaused); if (!feedPaused) renderFeed(true); }
export function noteFeedEvents(n) { const t = Date.now(); for (let i = 0; i < n; i++) feedTimes.push(t); }
function renderFeedRate() {
  const cut = Date.now() - 60000;
  while (feedTimes.length && feedTimes[0] < cut) feedTimes.shift();
  setText($('feed-rate'), feedTimes.length ? feedTimes.length + ' ev/min' : '');
}
let feedSig = '';
export function renderFeed(force) {
  if (feedPaused && !force) return;
  const items = state.feed.slice(-FEED_LINES).reverse();
  const sig = items.map((e) => e.seq ?? e.ts).join(',');
  if (sig === feedSig && !force) return;
  feedSig = sig;
  $('feed-list').innerHTML = items.map((e) => {
    const a = state.agents.get(e.agentId);
    const who = a ? (a.title || a.agentType || a.id) : e.agentId;
    const l = eventLine(e);
    const t = new Date(e.ts);
    const hh = isFinite(t) ? t.toTimeString().slice(0, 8) : '';
    return `<li data-id="${esc(e.agentId)}" class="lg-${esc(l.kind)}" title="${esc(who)}: ${esc((l.tool ? l.tool + ' ' : '') + l.text)}"><time>${hh}</time><b>${esc(l.g)}</b><span class="fw">${esc(who)}</span><span class="fx">${l.tool ? '<em>' + esc(l.tool) + '</em> ' : ''}${esc(l.text)}</span></li>`;
  }).join('');
}

function renderStatusBar(lc) {
  const bar = $('statusbar');
  const total = lc.total || 1;
  const html = STATUSES.map((s) => {
    const n = lc.byStatus[s] || 0;
    return n ? `<i class="sb-${s}" style="flex:${n}" title="${STATUS_LABEL[s]}: ${n}"></i>` : '';
  }).join('');
  if (bar._html !== html) { bar.innerHTML = html || '<i class="sb-empty" style="flex:1"></i>'; bar._html = html; }
  bar.title = STATUSES.filter((s) => lc.byStatus[s]).map((s) => `${STATUS_LABEL[s]}: ${lc.byStatus[s]}`).join(' · ') || 'No agents';
  void total;
}

// ------------------------------------------------------------ filter chips

let onFilter = () => {};
const knownVendors = new Set(['claude', 'codex', 'gemini']);

export function initFilters(cb) {
  onFilter = cb;
  const q = $('q');
  let t = 0;
  q.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => { state.filters.q = q.value.trim().toLowerCase(); onFilter(); }, 120);
  });
  $('vendor-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-vendor]');
    if (!b) return;
    toggleSet(state.filters.offVendors, b.dataset.vendor, e.altKey || e.metaKey, [...knownVendors]);
    onFilter();
  });
  $('status-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-status]');
    if (!b) return;
    toggleSet(state.filters.offStatuses, b.dataset.status, e.altKey || e.metaKey, STATUSES);
    onFilter();
  });
  $('hide-quiet').addEventListener('click', () => { toggleQuiet(); });
  $('show-history').addEventListener('click', () => { toggleHistory(); });
}

export function toggleHistory() {
  state.filters.history = !state.filters.history;
  localStorage.setItem('aw.history', state.filters.history ? '1' : '0');
  onFilter();
}

export function toggleQuiet() {
  const off = state.filters.offStatuses;
  const on = off.has('idle') && off.has('done');
  if (on) { off.delete('idle'); off.delete('done'); } else { off.add('idle'); off.add('done'); }
  onFilter();
}

/** Click toggles one; Alt/⌘-click solos it (or un-solos). */
function toggleSet(off, key, solo, all) {
  if (solo) {
    const onlyThis = all.every((k) => (k === key ? !off.has(k) : off.has(k)));
    off.clear();
    if (!onlyThis) for (const k of all) if (k !== key) off.add(k);
    return;
  }
  if (off.has(key)) off.delete(key); else off.add(key);
}

function renderChips(lc) {
  for (const v of Object.keys(lc.byVendor)) knownVendors.add(v);
  const vHtml = [...knownVendors].map((v) => {
    const m = vendorMeta(v);
    const n = lc.byVendor[v] || 0;
    const off = state.filters.offVendors.has(v);
    return `<button class="chip vchip v-${esc(v)}${off ? ' off' : ''}" data-vendor="${esc(v)}" aria-pressed="${!off}" title="${esc(m.label)}: ${n} agents — click to toggle, Alt-click to solo"><b class="vb">${esc(m.letter)}</b>${esc(m.label)}<span class="n">${n}</span></button>`;
  }).join('');
  const vc = $('vendor-chips');
  if (vc._html !== vHtml) { vc.innerHTML = vHtml; vc._html = vHtml; }

  const sHtml = STATUSES.map((s) => {
    const n = lc.byStatus[s] || 0;
    const off = state.filters.offStatuses.has(s);
    return `<button class="chip schip st-${s}${off ? ' off' : ''}" data-status="${s}" aria-pressed="${!off}" title="${STATUS_LABEL[s]}: ${n} — click to toggle, Alt-click to solo">${svgUse('i-' + s, 'ic sg')}<span class="lbl">${CHIP_LABEL[s]}</span><span class="n">${n}</span></button>`;
  }).join('');
  const sc = $('status-chips');
  if (sc._html !== sHtml) { sc.innerHTML = sHtml; sc._html = sHtml; }

  const quiet = state.filters.offStatuses.has('idle') && state.filters.offStatuses.has('done');
  const hh = $('show-history');
  let earlier = 0;
  const now = Date.now();
  for (const a of state.agents.values()) if (isEarlier(a, now)) earlier++;
  hh.classList.toggle('on', state.filters.history);
  hh.setAttribute('aria-pressed', String(state.filters.history));
  const hn = hh.querySelector('.n');
  if (hn.textContent !== String(earlier)) hn.textContent = String(earlier);
  const hq = $('hide-quiet');
  hq.classList.toggle('on', quiet);
  hq.setAttribute('aria-pressed', String(quiet));
}

// ------------------------------------------------------------ tooltip

const tip = $('tooltip');
let tipId = null;
let tipX = 0; let tipY = 0; let tipRaf = 0;

let tipPinned = false;
/** Keep the tooltip open regardless of pointer movement (screenshot demo only). */
export function pinTip(on) { tipPinned = on; }
export function hoverAgent(id, e) {
  if (tipPinned && e && !e.pinned) return;
  if (e) { tipX = e.clientX; tipY = e.clientY; }
  if (id === null) { tipId = null; tip.classList.add('hidden'); return; }
  if (id !== undefined && id !== tipId) { tipId = id; renderTip(); tip.classList.remove('hidden'); }
  if (!tipRaf) tipRaf = requestAnimationFrame(placeTip);
}
export function refreshTip(changedIds) { if (tipId && (!changedIds || changedIds.has(tipId))) renderTip(); }
export function hideTip() { tipId = null; tip.classList.add('hidden'); }

function placeTip() {
  tipRaf = 0;
  const r = tip.getBoundingClientRect();
  let x = tipX + 16; let y = tipY + 18;
  if (x + r.width > innerWidth - 8) x = tipX - r.width - 14;
  if (y + r.height > innerHeight - 8) y = tipY - r.height - 12;
  tip.style.transform = `translate(${Math.max(4, x)}px, ${Math.max(4, y)}px)`;
}

function renderTip() {
  const a = state.agents.get(tipId);
  if (!a) { hideTip(); return; }
  const p = projectOf(a.projectId);
  const t = a.tokens || {};
  const tot = (t.input || 0) + (t.output || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0) + (t.thinking || 0);
  const vm = vendorMeta(a.vendor);
  const ctx = a.contextTokens && a.contextLimit ? Math.round((a.contextTokens / a.contextLimit) * 100) + '%' : '—';
  const cur = a.currentTool;
  tip.innerHTML = `
    <div class="tt-head st-${esc(a.status)}">${svgUse('i-' + a.status, 'ic sg')}<b>${esc(STATUS_LABEL[a.status] || a.status)}</b><span>${since(a.statusSince)}</span></div>
    <div class="tt-title">${esc(a.title || a.id)}</div>
    ${whyLine(a)}
    ${cur ? `<div class="tt-tool">${svgUse(toolIcon(cur.name))}<b>${esc(toolLabel(cur.name))}</b> <span class="mono">${esc(cur.summary || '')}</span></div>` : ''}
    ${!cur && a.lastText ? `<div class="tt-text">${esc(a.lastText)}</div>` : ''}
    <dl>
      <dt>Agent</dt><dd><span class="vtag v-${esc(a.vendor)}"><b>${esc(vm.letter)}</b>${esc(vm.label)}</span> ${esc(a.kind === 'subagent' ? (a.agentType || 'subagent') : 'session')}</dd>
      <dt>Model</dt><dd class="mono">${esc(shortModel(a.model) || '—')}${a.effort ? ` · ${esc(a.effort)}` : ''}</dd>
      <dt>Project</dt><dd>${esc(p.name)}${a.gitBranch ? ` <span class="mono dim">${esc(a.gitBranch)}</span>` : ''}</dd>
      <dt>Tokens</dt><dd>${fmtNum(tot)} · ctx ${ctx}${a.costUSD != null ? ` · ${fmtUSD(a.costUSD)}` : ''}</dd>
      <dt>Activity</dt><dd>${fmtInt(a.counts?.turns)} turns · ${fmtInt(a.counts?.toolCalls)} tools${a.counts?.errors ? ` · <span class="bad">${a.counts.errors} err</span>` : ''}</dd>
      <dt>Running</dt><dd>${fmtDur(Date.now() - Date.parse(a.startedAt))}</dd>
    </dl>
    <div class="tt-foot">Click for detail</div>`;
}

function whyLine(a) {
  const bits = [];
  if (a.status === 'waiting_user' && a.waitingReason) bits.push('<b>' + esc(REASON_LABEL[a.waitingReason] || a.waitingReason) + '</b>');
  if (a.statusDetail) bits.push(esc(a.statusDetail));
  if (a.status === 'error' && a.lastError) bits.push('<span class="bad">' + esc(a.lastError) + '</span>');
  return bits.length ? '<div class="tt-why">' + bits.join(' · ') + '</div>' : '';
}

// ------------------------------------------------------------ empty state

export function renderEmpty(deskCount, connected) {
  const el = $('empty');
  const total = state.agents.size;
  if (deskCount > 0) { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  const title = $('empty-title'); const text = $('empty-text');
  if (!state.synced) {
    setText(title, connected ? 'Loading the floor…' : 'Waiting for the engine');
    setText(text, connected ? 'Fetching a snapshot.' : 'The AgentWorkroom server is not reachable yet. This page reconnects by itself.');
    el.dataset.kind = 'connecting';
  } else if (total === 0) {
    setText(title, 'The floor is quiet');
    setText(text, 'No AI coding agents are running right now. Desks appear here the moment a session starts.');
    el.dataset.kind = 'quiet';
  } else {
    setText(title, 'No desks match your filters');
    setText(text, `${total} agent${total === 1 ? '' : 's'} hidden by the current search or filters. Press Esc to clear them.`);
    el.dataset.kind = 'filtered';
  }
}

export { ACTIVE };
