// Client-side model of the floor. Mutations mark what changed; subscribers are
// flushed once per animation frame with a change summary, so a burst of WS
// frames costs one render pass and only the touched desks are updated.

import { ACTIVE } from './fmt.js';

export const state = {
  agents: new Map(), // id → Agent
  projects: new Map(), // id → Project
  stats: null,
  statsHist: [], // [{tpm, cpm}] last 60
  firstSeen: new Map(), // agentId → n (stable seating order)
  projFirstSeen: new Map(),
  filters: { q: '', offVendors: new Set(), offStatuses: new Set(), history: localStorage.getItem('aw.history') === '1' },
  focusProject: null,
  selected: null,
  synced: false, // received at least one snapshot
  recent: new Map(), // agentId → last 3 events (desk ticker), tool start+end collapsed
  feed: [], // last 60 events floor-wide (header feed)
  idleAfterS: 120,
};

let seenCounter = 0;
const pending = { agents: new Set(), removed: new Set(), projects: false, stats: false, events: [], reset: false, filters: false, feed: false };
const subs = [];
let raf = 0;

export function subscribe(fn) { subs.push(fn); }

function schedule() {
  if (raf) return;
  raf = requestAnimationFrame(flush);
}
function flush() {
  raf = 0;
  const c = {
    agents: new Set(pending.agents), removed: new Set(pending.removed), projects: pending.projects,
    stats: pending.stats, events: pending.events.splice(0), reset: pending.reset, filters: pending.filters, feed: pending.feed,
  };
  pending.agents.clear(); pending.removed.clear();
  pending.projects = pending.stats = pending.reset = pending.filters = pending.feed = false;
  const t0 = performance.now();
  for (const fn of subs) {
    try { fn(c); } catch (err) { console.error('[floor] subscriber failed', err); }
  }
  const dt = performance.now() - t0;
  perf.flushes++; perf.totalMs += dt; if (dt > perf.maxMs) perf.maxMs = dt;
}
/** Render cost counters (read via window.__floor.perf in devtools). */
export const perf = { flushes: 0, totalMs: 0, maxMs: 0 };
export const requestFlush = (what = {}) => { Object.assign(pending, what); schedule(); };

function note(agent) {
  if (!state.firstSeen.has(agent.id)) state.firstSeen.set(agent.id, ++seenCounter);
  if (agent.projectId && !state.projFirstSeen.has(agent.projectId)) state.projFirstSeen.set(agent.projectId, ++seenCounter);
}

// Defensive normalisation: engines may omit optional sub-objects.
function norm(a) {
  a.counts ||= { turns: 0, toolCalls: 0, errors: 0, compactions: 0, subagents: 0 };
  a.tokens ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 };
  a.tools ||= {};
  a.filesTouched ||= [];
  a.projectId ||= 'unknown';
  a.status ||= 'idle';
  return a;
}

const TICKER_LINES = 3;
/** Remember an event for its desk's ticker and the floor feed. A tool_end/tool_error collapses onto its tool_start. */
function noteEvent(ev) {
  if (!ev || !ev.agentId) return false;
  let r = state.recent.get(ev.agentId);
  if (!r) state.recent.set(ev.agentId, (r = []));
  if (ev.seq != null && r.some((x) => x.seq === ev.seq)) return false;
  const last = r[r.length - 1];
  if ((ev.kind === 'tool_end' || ev.kind === 'tool_error') && last && last.kind === 'tool_start' && last.tool === ev.tool) {
    r[r.length - 1] = { ...last, kind: ev.kind === 'tool_error' ? 'tool_error' : 'tool_done', seq: ev.seq, endSummary: ev.summary };
  } else {
    r.push(ev);
    if (r.length > TICKER_LINES) r.shift();
  }
  state.feed.push(ev);
  if (state.feed.length > 60) state.feed.shift();
  return true;
}

export function applySnapshot(floor) {
  const incoming = new Set();
  if (typeof floor.idleAfterS === 'number') state.idleAfterS = floor.idleAfterS;
  if (Array.isArray(floor.recentEvents)) {
    state.recent.clear();
    state.feed = [];
    for (const ev of floor.recentEvents.slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))) noteEvent(ev);
    pending.feed = true;
  }
  for (const p of floor.projects || []) {
    state.projects.set(p.id, p);
    if (!state.projFirstSeen.has(p.id)) state.projFirstSeen.set(p.id, ++seenCounter);
  }
  // order snapshot agents by start time so first-time seating is deterministic
  const list = (floor.agents || []).slice().sort((a, b) => (Date.parse(a.startedAt) || 0) - (Date.parse(b.startedAt) || 0));
  for (const a of list) {
    norm(a);
    incoming.add(a.id);
    note(a);
    state.agents.set(a.id, a);
    pending.agents.add(a.id);
  }
  for (const id of [...state.agents.keys()]) {
    if (!incoming.has(id)) { state.agents.delete(id); state.firstSeen.delete(id); pending.removed.add(id); }
  }
  const pids = new Set((floor.projects || []).map((p) => p.id));
  for (const id of [...state.projects.keys()]) if (!pids.has(id) && ![...state.agents.values()].some((a) => a.projectId === id)) state.projects.delete(id);
  if (floor.stats) setStats(floor.stats, true);
  state.synced = true;
  pending.projects = true;
  pending.reset = true;
  schedule();
}

export function upsertAgent(a) {
  norm(a);
  note(a);
  state.agents.set(a.id, a);
  pending.agents.add(a.id);
  pending.removed.delete(a.id);
  schedule();
}
export function removeAgent(id) {
  if (state.agents.delete(id)) { state.firstSeen.delete(id); state.recent.delete(id); pending.removed.add(id); schedule(); }
}
export function upsertProject(p) {
  state.projects.set(p.id, p);
  if (!state.projFirstSeen.has(p.id)) state.projFirstSeen.set(p.id, ++seenCounter);
  pending.projects = true;
  schedule();
}
export function removeProject(id) {
  state.projects.delete(id);
  pending.projects = true;
  schedule();
}
export function pushEvent(ev) {
  if (noteEvent(ev)) { pending.agents.add(ev.agentId); pending.feed = true; }
  pending.events.push(ev);
  if (pending.events.length > 2000) pending.events.splice(0, 1000);
  schedule();
}
export function setStats(s, quiet) {
  state.stats = s;
  state.statsHist.push({ tpm: s.tokensPerMin || 0, cpm: s.toolCallsPerMin || 0 });
  if (state.statsHist.length > 60) state.statsHist.shift();
  pending.stats = true;
  if (!quiet) schedule();
}

export function handleMessage(msg) {
  switch (msg.t) {
    case 'snapshot': applySnapshot(msg.floor || {}); break;
    case 'agent': if (msg.agent) upsertAgent(msg.agent); break;
    case 'agent_removed': removeAgent(msg.id); break;
    case 'project': if (msg.project) upsertProject(msg.project); break;
    case 'project_removed': removeProject(msg.id); break;
    case 'event': if (msg.event) pushEvent(msg.event); break;
    case 'stats': if (msg.stats) setStats(msg.stats); break;
    default: break; // unknown frames are ignored (forward compatible)
  }
}

// ---------- derived ----------

export function projectOf(id) {
  return state.projects.get(id) || { id, name: id === 'unknown' ? 'Unknown project' : id.split('/').filter(Boolean).pop() || id, path: id, agentIds: [], activeCount: 0 };
}

/** Root session for a subagent (walks parentId; stops at a missing parent). */
export function rootOf(a) {
  let cur = a;
  const guard = new Set([a.id]);
  while (cur.parentId) {
    const p = state.agents.get(cur.parentId);
    if (!p || guard.has(p.id)) break;
    guard.add(p.id);
    cur = p;
  }
  return cur;
}

/** Finished/idle agents quiet for longer than this leave the floor unless "Earlier" is on. */
export const HISTORY_MS = 60 * 60 * 1000;
export function isEarlier(a, now = Date.now()) {
  return (a.status === 'done' || a.status === 'idle') && now - Date.parse(a.lastActivity) > HISTORY_MS;
}

export function matchesFilters(a) {
  const f = state.filters;
  if (!f.history && isEarlier(a)) return false;
  if (f.offVendors.has(a.vendor)) return false;
  if (f.offStatuses.has(a.status)) return false;
  if (f.q) {
    const p = state.projects.get(a.projectId);
    const hay = [a.title, a.agentType, a.description, a.model, a.vendor, a.id, a.gitBranch, a.currentTool?.name, a.currentTool?.summary, p?.name, a.status, a.statusDetail, a.waitingReason, a.status === 'waiting_user' ? 'your move waiting' : '']
      .filter(Boolean).join(' ').toLowerCase();
    if (!f.q.split(/\s+/).every((w) => hay.includes(w))) return false;
  }
  return true;
}

/** Local stats (always consistent with what's on the floor; server stats add rates/cost). */
export function localCounts() {
  const byStatus = {}; const byVendor = {};
  let active = 0;
  const projectsActive = new Set(); const projectsAll = new Set();
  for (const a of state.agents.values()) {
    byStatus[a.status] = (byStatus[a.status] || 0) + 1;
    byVendor[a.vendor] = (byVendor[a.vendor] || 0) + 1;
    projectsAll.add(a.projectId);
    if (ACTIVE(a.status)) { active++; projectsActive.add(a.projectId); }
  }
  return { byStatus, byVendor, active, total: state.agents.size, projectsActive: projectsActive.size, projectsAll: projectsAll.size };
}
