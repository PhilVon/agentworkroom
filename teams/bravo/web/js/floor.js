// The office floor: project cubicle blocks → workstations (session desk + satellite subagent desks).
// Keyed DOM, targeted updates, ordering re-computed at most every RESORT_MS, FLIP-animated.
import { state, tickerLines, agentRate, agentSeries, RATE_BUCKETS } from './store.js';
import {
  statusInfo, vendorInfo, isActive, esc, fmtNum, fmtDur, shortModel, h, setText,
  sparkSvg, drawSpark, ctxInfo, EVENT_GLYPH,
} from './util.js';

export const RESORT_MS = 10000;

const floorEl = document.getElementById('floor');
const deskEls = new Map();     // agentId -> desk element
const blockEls = new Map();    // projectId -> block element
const stationEls = new Map();  // session agentId -> station element
let order = { blocks: [], stations: new Map(), sats: new Map() };
let lastResort = 0;
let floorCols = 4;
let selectedId = null;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

export const filters = { q: '', vendors: new Set(), statuses: new Set(), hideIdle: false, project: '' };

// ---------------------------------------------------------------- matching
function agentMatches(a) {
  if (filters.vendors.size && !filters.vendors.has(a.vendor)) return false;
  if (filters.statuses.size && !filters.statuses.has(a.status)) return false;
  if (filters.hideIdle && !isActive(a.status)) return false;
  if (filters.project && a.projectId !== filters.project) return false;
  if (filters.q) {
    const p = state.projects.get(a.projectId);
    const hay = [a.title, a.agentType, a.description, a.model, a.id, a.vendor, a.gitBranch, a.status,
      a.currentTool?.name, a.currentTool?.summary, p?.name, p?.path].join(' ').toLowerCase();
    for (const term of filters.q.toLowerCase().split(/\s+/)) if (term && !hay.includes(term)) return false;
  }
  return true;
}
export const filtersActive = () =>
  !!(filters.q || filters.vendors.size || filters.statuses.size || filters.hideIdle || filters.project);

// ---------------------------------------------------------------- grouping + ordering
function groupProject(pid) {
  // Returns [{ parent, kids[] }] — subagents whose parent is present sit at that parent's station.
  const all = [];
  for (const a of state.agents.values()) if (a.projectId === pid) all.push(a);
  const byId = new Map(all.map((a) => [a.id, a]));
  const stations = new Map();
  for (const a of all) {
    const pa = a.kind === 'subagent' && a.parentId && byId.get(a.parentId);
    if (pa) continue;
    stations.set(a.id, { parent: a, kids: [] });
  }
  for (const a of all) {
    const st = a.kind === 'subagent' && a.parentId && stations.get(a.parentId);
    if (st) st.kids.push(a);
  }
  return stations;
}

const stationRank = (st) => Math.min(statusInfo(st.parent.status).rank, ...st.kids.map((k) => statusInfo(k.status).rank));
const ts = (iso) => Date.parse(iso) || 0;

function blockScore(pid, stations) {
  let active = 0, busy = 0, last = 0;
  for (const st of stations.values()) for (const a of [st.parent, ...st.kids]) {
    if (isActive(a.status)) active++;
    if (a.status === 'tool' || a.status === 'thinking') busy++;
    last = Math.max(last, ts(a.lastActivity));
  }
  return { active, busy, last };
}

function sortAll(groups) {
  const scores = new Map([...groups].map(([pid, st]) => [pid, blockScore(pid, st)]));
  order.blocks = [...groups.keys()].sort((x, y) => {
    const a = scores.get(x), b = scores.get(y);
    return (b.busy > 0) - (a.busy > 0) || b.active - a.active || b.last - a.last || x.localeCompare(y);
  });
  order.stations = new Map();
  order.sats = new Map();
  for (const [pid, stations] of groups) {
    const list = [...stations.values()];
    list.sort((a, b) => stationRank(a) - stationRank(b) || ts(a.parent.startedAt) - ts(b.parent.startedAt));
    order.stations.set(pid, list.map((s) => s.parent.id));
    for (const st of list) {
      const kids = [...st.kids].sort((a, b) => (isActive(b.status) - isActive(a.status)) || ts(a.startedAt) - ts(b.startedAt));
      order.sats.set(st.parent.id, kids.map((k) => k.id));
    }
  }
}

/** Keep cached order for known keys; append new ones (in natural order) at the end. */
function stableOrder(cached, current) {
  const set = new Set(current);
  const out = (cached || []).filter((k) => set.has(k));
  const seen = new Set(out);
  for (const k of current) if (!seen.has(k)) out.push(k);
  return out;
}

// ---------------------------------------------------------------- desk DOM
function createDesk(a, sat) {
  const el = h('article', 'desk' + (sat ? ' sat' : ''));
  el.tabIndex = 0;
  el.dataset.id = a.id;
  el.setAttribute('role', 'button');
  const r = (el._r = {});
  const mon = h('div', 'monitor');
  const scr = h('div', 'screen');
  const head = h('div', 'scr-head');
  r.led = h('span', 'led');
  r.slabel = h('span', 'slabel');
  r.el = h('span', 'el');
  r.vb = h('span', 'vb');
  head.append(r.led, r.slabel, r.el, r.vb);
  r.tick = h('div', 'tick');
  r.lines = [];
  const nLines = sat ? 1 : 3;
  for (let i = 0; i < nLines; i++) {
    const ln = h('div', 'tl');
    ln._g = h('span', 'tg'); ln._t = h('span', 'tt'); ln._s = h('span', 'ts');
    ln.append(ln._g, ln._t, ln._s);
    r.tick.append(ln); r.lines.push(ln);
  }
  scr.append(head, r.tick);
  mon.append(scr);
  const surf = h('div', 'surface');
  const row1 = h('div', 'row1');
  r.kind = h('span', 'kindtag');
  r.ttl = h('span', 'ttl');
  row1.append(r.kind, r.ttl);
  const row2 = h('div', 'row2');
  r.model = h('span', 'chip model');
  r.flags = h('span', 'flags');
  r.tools = h('span', 'stat tools');
  row2.append(r.model, r.flags, r.tools);
  const row3 = h('div', 'row3');
  r.ctx = h('span', 'ctx'); r.ctxFill = h('i'); r.ctx.append(r.ctxFill);
  r.ctxt = h('span', 'ctxt');
  r.rate = h('span', 'rate');
  r.spark = sparkSvg(sat ? 40 : 64, 14);
  row3.append(r.ctx, r.ctxt, r.spark, r.rate);
  surf.append(row1, row2, row3);
  el.append(mon, surf);
  deskEls.set(a.id, el);
  if (a.id === selectedId) el.classList.add('sel');
  updateDesk(el, a);
  updateTicker(el, a);
  return el;
}

function updateDesk(el, a) {
  const r = el._r, si = statusInfo(a.status), vi = vendorInfo(a.vendor);
  if (el._status !== a.status) {
    if (el._status) {
      // Alternate between two identical keyframe names to restart the flash without forcing layout.
      const f = el.classList.contains('flash-a') ? 'flash-b' : 'flash-a';
      el.classList.remove('s-' + el._status, 'flash-a', 'flash-b');
      el.classList.add(f);
    }
    el.classList.add('s-' + a.status);
    el._status = a.status;
  }
  setText(r.led, si.icon);
  setText(r.slabel, si.label);
  setText(r.el, fmtDur(Date.now() - Date.parse(a.statusSince)));
  setText(r.vb, vi.abbr);
  r.vb.style.color = vi.color;
  setText(r.kind, a.kind === 'subagent' ? (a.agentType || 'subagent') : entryLabel(a));
  setText(r.ttl, a.title || a.description || a.id);
  el.title = `${a.title || a.id}\n${vi.name} · ${si.long}${a.currentTool ? ` · ${a.currentTool.name}: ${a.currentTool.summary}` : ''}`;
  const m = [shortModel(a.model), a.effort].filter(Boolean).join(' · ');
  setText(r.model, m || '—');
  let flags = '';
  if (a.counts?.errors) flags += `✕${a.counts.errors} `;
  if (a.counts?.compactions) flags += `⇣${a.counts.compactions} `;
  if (a.kind === 'session' && a.counts?.subagents) flags += `⑂${a.counts.subagents}`;
  setText(r.flags, flags.trim());
  r.flags.classList.toggle('has-err', !!a.counts?.errors);
  setText(r.tools, `⚒${fmtNum(a.counts?.toolCalls || 0)}`);
  const c = ctxInfo(a);
  r.ctxFill.style.width = c.pct == null ? '0%' : c.pct.toFixed(1) + '%';
  r.ctx.classList.toggle('unk', !c.known);
  r.ctx.classList.toggle('hot', c.pct != null && c.pct >= 80);
  r.ctx.classList.toggle('warm', c.pct != null && c.pct >= 60 && c.pct < 80);
  setText(r.ctxt, c.text);
  r.ctx.title = c.known ? `Context ${fmtNum(c.used)} / ${fmtNum(c.lim)} tokens` : 'Context window size unknown';
}

const ENTRY = { 'claude-desktop': 'desktop', 'claude-vscode': 'vscode', 'sdk-ts': 'sdk', 'sdk-py': 'sdk' };
function entryLabel(a) { const e = a.entrypoint || a.vendor; return ENTRY[e] || e; }

function seedLinesFromAgent(a) {
  // Truthful placeholder until events arrive: derived from the Agent record itself.
  const out = [];
  if (a.lastUserPrompt) out.push({ kind: 'prompt', summary: a.lastUserPrompt });
  if (a.lastText) out.push({ kind: 'text', summary: a.lastText });
  if (a.currentTool) out.push({ kind: 'tool_start', tool: a.currentTool.name, summary: a.currentTool.summary });
  if (!out.length && a.kind === 'subagent') out.push({ kind: 'subagent_start', summary: [a.agentType, a.description || a.title].filter(Boolean).join(': ') });
  return out;
}

function updateTicker(el, a) {
  const r = el._r;
  let lines = tickerLines(a.id, r.lines.length);
  if (!lines.length) lines = seedLinesFromAgent(a).slice(-r.lines.length);
  // Satellite: prefer the running tool, else last line.
  if (r.lines.length === 1 && a.currentTool) lines = [{ kind: 'tool_start', tool: a.currentTool.name, summary: a.currentTool.summary }];
  const pad = r.lines.length - lines.length;
  for (let i = 0; i < r.lines.length; i++) {
    const ln = r.lines[i], ev = lines[i - pad];
    if (!ev) { setText(ln._g, ''); setText(ln._t, ''); setText(ln._s, ''); ln.className = 'tl empty'; continue; }
    const running = ev.kind === 'tool_start' && i === r.lines.length - 1 && a.status === 'tool';
    ln.className = `tl k-${ev.kind}${running ? ' run' : ''}`;
    setText(ln._g, EVENT_GLYPH[ev.kind] || '·');
    setText(ln._t, ev.tool || '');
    setText(ln._s, ev.summary === ev.tool ? '' : (ev.summary || ev.kind));
  }
}

// ---------------------------------------------------------------- block DOM
function createBlock(pid) {
  const el = h('section', 'block');
  el.dataset.pid = pid;
  const r = (el._r = {});
  const plate = h('header', 'plate');
  const top = h('div', 'plate-top');
  r.name = h('span', 'pname');
  r.branch = h('span', 'branch');
  r.vb = h('span', 'vbadges');
  r.occ = h('span', 'occ');
  top.append(r.name, r.branch, r.vb, r.occ);
  const bot = h('div', 'plate-bot');
  r.path = h('span', 'ppath');
  r.rate = h('span', 'prate');
  r.spark = sparkSvg(56, 12, 'spark pspark');
  bot.append(r.path, r.spark, r.rate);
  plate.append(top, bot);
  r.desks = h('div', 'desks');
  el.append(plate, r.desks);
  blockEls.set(pid, el);
  return el;
}

function updatePlate(pid) {
  const el = blockEls.get(pid);
  if (!el) return;
  const p = state.projects.get(pid) || { id: pid, name: pid, path: pid };
  const r = el._r;
  const agents = [];
  for (const a of state.agents.values()) if (a.projectId === pid) agents.push(a);
  setText(r.name, p.name || pid);
  const branch = p.gitBranch || agents.find((a) => a.gitBranch)?.gitBranch || '';
  setText(r.branch, branch ? `⎇ ${branch}` : '');
  r.branch.hidden = !branch;
  setText(r.path, p.path || pid);
  r.path.title = p.path || pid;
  const vc = {};
  let active = 0;
  for (const a of agents) { vc[a.vendor] = (vc[a.vendor] || 0) + 1; if (isActive(a.status)) active++; }
  const key = Object.entries(vc).sort().map(([v, n]) => v + n).join();
  if (r.vb._key !== key) {
    r.vb._key = key;
    r.vb.innerHTML = Object.entries(vc).sort((x, y) => y[1] - x[1]).map(([v, n]) => {
      const vi = vendorInfo(v);
      return `<span class="vbadge" style="--vc:${vi.color}" title="${esc(vi.name)}: ${n}">${esc(vi.abbr)}<b>${n}</b></span>`;
    }).join('');
  }
  setText(r.occ, `${active}/${agents.length} active`);
  r.occ.classList.toggle('none', active === 0);
  el.classList.toggle('quiet', active === 0);
}

function updateBlockRate(pid) {
  const el = blockEls.get(pid);
  if (!el) return;
  let rate = 0, maxLen = 0;
  const series = new Array(RATE_BUCKETS).fill(0);
  for (const a of state.agents.values()) {
    if (a.projectId !== pid) continue;
    rate += agentRate(a.id);
    const s = agentSeries(a.id), off = RATE_BUCKETS - s.length;
    maxLen = Math.max(maxLen, s.length);
    for (let i = 0; i < s.length; i++) series[off + i] += s[i];
  }
  series.splice(0, RATE_BUCKETS - maxLen);
  setText(el._r.rate, `${fmtNum(rate)} tok/m`);
  el._r.rate.classList.toggle('zero', rate < 1);
  drawSpark(el._r.spark, series);
}

// ---------------------------------------------------------------- structure pass
function stationSpan(nKids) { return nKids === 0 ? 1 : nKids <= 4 ? 2 : 3; }

function blockCols(units, maxSpan) {
  const want = units <= 3 ? units : units <= 6 ? 3 : units <= 12 ? 4 : 5;
  return Math.max(1, Math.min(floorCols, Math.max(want, maxSpan)));
}

export function measureFloor() {
  const density = document.body.dataset.density;
  const unit = density === 'compact' ? 206 : 252;
  const gap = 12;
  const w = floorEl.clientWidth - 24;
  const cols = Math.max(1, Math.floor((w + gap) / (unit + gap)));
  if (cols !== floorCols) {
    floorCols = cols;
    floorEl.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    return true;
  }
  return false;
}

function snapshotRects() {
  if (reduceMotion) return null;
  const m = new Map();
  for (const el of blockEls.values()) if (el.isConnected) m.set(el, el.getBoundingClientRect());
  for (const el of deskEls.values()) if (el.isConnected) m.set(el, el.getBoundingClientRect());
  return m;
}
function playFlip(before) {
  if (!before) return;
  // Read every new rect first (one layout), then write transforms — never interleave.
  const moves = [];
  for (const [el, r0] of before) {
    if (!el.isConnected) continue;
    const r1 = el.getBoundingClientRect();
    const dx = r0.left - r1.left, dy = r0.top - r1.top;
    if ((Math.abs(dx) < 1 && Math.abs(dy) < 1) || Math.abs(dy) > 2000) continue;
    moves.push([el, dx, dy]);
  }
  if (!moves.length) return;
  for (const [el, dx, dy] of moves) {
    el.style.transition = 'none';
    el.style.transform = `translate(${dx}px, ${dy}px)`;
  }
  requestAnimationFrame(() => {
    for (const [el] of moves) {
      el.style.transition = 'transform 420ms cubic-bezier(.2,.7,.2,1)';
      el.style.transform = '';
    }
    setTimeout(() => { for (const [el] of moves) el.style.transition = ''; }, 460);
  });
}

/**
 * Rebuild placement (not contents) of blocks/stations/desks.
 * force=true re-sorts by busyness (called on a ≤10 s cadence).
 */
export function renderStructure({ resort = false, animate = false } = {}) {
  const groups = new Map();
  const pids = new Set();
  for (const a of state.agents.values()) pids.add(a.projectId);
  for (const pid of pids) groups.set(pid, groupProject(pid));

  const now = Date.now();
  const sig = () => order.blocks.join() + '|' + [...order.stations.values()].join() + '|' + [...order.sats.values()].join();
  let reordered = false;
  if (resort || now - lastResort >= RESORT_MS || !order.blocks.length) {
    const prev = sig();
    sortAll(groups); lastResort = now;
    reordered = sig() !== prev;
  }
  // FLIP only when the busy-sort actually moved something (reads layout twice; skip otherwise).
  const before = animate && reordered ? snapshotRects() : null;

  const blockOrder = stableOrder(order.blocks, [...groups.keys()]);
  order.blocks = blockOrder;
  const liveDesks = new Set(), liveStations = new Set(), liveBlocks = new Set();
  const frag = [];
  let visibleDesks = 0;

  for (const pid of blockOrder) {
    const stations = groups.get(pid);
    const stOrder = stableOrder(order.stations.get(pid), [...stations.keys()]);
    order.stations.set(pid, stOrder);
    const placed = [];
    let units = 0, maxSpan = 1;
    for (const sid of stOrder) {
      const st = stations.get(sid);
      const kidOrder = stableOrder(order.sats.get(sid), st.kids.map((k) => k.id));
      order.sats.set(sid, kidOrder);
      const kidsVis = kidOrder.map((id) => state.agents.get(id)).filter(agentMatches);
      const parentMatch = agentMatches(st.parent);
      if (!parentMatch && !kidsVis.length) continue;
      const span = stationSpan(kidsVis.length);
      units += span; maxSpan = Math.max(maxSpan, span);
      placed.push({ st, kidsVis, parentMatch, span });
    }
    if (!placed.length) continue;
    liveBlocks.add(pid);
    let bel = blockEls.get(pid);
    if (!bel) { bel = createBlock(pid); updatePlate(pid); updateBlockRate(pid); bel.classList.add('enter'); }
    const cols = blockCols(units, maxSpan);
    bel.style.gridColumn = `span ${cols}`;
    bel._r.desks.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    const stEls = [];
    for (const { st, kidsVis, parentMatch, span } of placed) {
      const sid = st.parent.id;
      liveStations.add(sid);
      let sel = stationEls.get(sid);
      if (!sel) {
        sel = h('div', 'station');
        sel._sats = h('div', 'sats');
        stationEls.set(sid, sel);
      }
      const s = Math.min(span, cols);
      sel.style.gridColumn = `span ${s}`;
      sel.classList.toggle('has-sats', kidsVis.length > 0);
      sel.classList.toggle('wide-sats', s >= 3);
      let pel = deskEls.get(sid);
      if (!pel || pel.classList.contains('sat')) { pel?.remove(); pel = createDesk(st.parent, false); pel.classList.add('enter'); }
      pel._ctxOnly = !parentMatch;
      pel.classList.toggle('ctx-only', !parentMatch);
      liveDesks.add(sid); visibleDesks += parentMatch ? 1 : 0;
      const satEls = [];
      for (const k of kidsVis) {
        let kel = deskEls.get(k.id);
        if (!kel || !kel.classList.contains('sat')) { kel?.remove(); kel = createDesk(k, true); kel.classList.add('enter'); }
        liveDesks.add(k.id); visibleDesks++;
        satEls.push(kel);
      }
      syncChildren(sel._sats, satEls);
      syncChildren(sel, kidsVis.length ? [pel, sel._sats] : [pel]);
      stEls.push(sel);
    }
    syncChildren(bel._r.desks, stEls);
    frag.push(bel);
  }
  syncChildren(floorEl, frag);

  for (const [id, el] of deskEls) if (!liveDesks.has(id)) { if (!state.agents.has(id)) deskEls.delete(id); el.remove(); }
  for (const [id, el] of stationEls) if (!liveStations.has(id)) { stationEls.delete(id); el.remove(); }
  for (const [id, el] of blockEls) if (!liveBlocks.has(id)) { if (!pids.has(id)) blockEls.delete(id); el.remove(); }
  // Drop cached desks of agents that are gone.
  for (const id of [...deskEls.keys()]) if (!state.agents.has(id)) deskEls.delete(id);

  playFlip(before);
  setTimeout(() => { for (const el of floorEl.querySelectorAll('.enter')) el.classList.remove('enter'); }, 600);
  return { visibleDesks, blocks: liveBlocks.size };
}

/** Make parent's element children exactly `want`, moving only what's out of place. */
function syncChildren(parent, want) {
  let cur = parent.firstChild;
  for (const el of want) {
    if (cur === el) { cur = cur.nextSibling; continue; }
    parent.insertBefore(el, cur);
  }
  while (cur) { const n = cur.nextSibling; parent.removeChild(cur); cur = n; }
}

// ---------------------------------------------------------------- targeted updates
export function renderAgent(id) {
  const el = deskEls.get(id), a = state.agents.get(id);
  if (el && a) updateDesk(el, a);
}
export function renderTicker(id) {
  const el = deskEls.get(id), a = state.agents.get(id);
  if (el && a) updateTicker(el, a);
}
export function renderPlate(pid) { updatePlate(pid); }

export function tickElapsed() {
  const now = Date.now();
  for (const [id, el] of deskEls) {
    if (!el.isConnected) continue;
    const a = state.agents.get(id);
    if (a) setText(el._r.el, fmtDur(now - Date.parse(a.statusSince)));
  }
}

export function renderRates() {
  for (const [id, el] of deskEls) {
    if (!el.isConnected) continue;
    const rate = agentRate(id);
    setText(el._r.rate, rate >= 1 ? `${fmtNum(rate)}/m` : '0/m');
    el._r.rate.classList.toggle('zero', rate < 1);
    drawSpark(el._r.spark, agentSeries(id));
  }
  for (const pid of blockEls.keys()) updateBlockRate(pid);
}

export function setSelected(id) {
  if (selectedId && deskEls.get(selectedId)) deskEls.get(selectedId).classList.remove('sel');
  selectedId = id;
  if (id && deskEls.get(id)) deskEls.get(id).classList.add('sel');
}

export function deskCount() { return deskEls.size; }
