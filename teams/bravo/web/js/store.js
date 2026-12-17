// Client-side state mirror of the contract feed + derived rates. No DOM here.
import { isActive } from './util.js';

const MAX_AGENT_EVENTS = 300;
const MAX_FEED = 120;
export const RATE_BUCKETS = 30;        // sparkline: 30 buckets…
export const RATE_BUCKET_MS = 2000;    // …of 2 s = last 60 s

export const state = {
  agents: new Map(),
  projects: new Map(),     // includes placeholder projects for agents whose project frame hasn't arrived
  stats: null,
  feed: [],
  events: new Map(),       // agentId -> AgentEvent[] (chronological)
  rates: new Map(),        // agentId -> { last, series: number[] } tokens per bucket
  generatedAt: null,
  msgCount: 0,
};

// Dirty tracking consumed by the renderer each animation frame.
export const dirty = {
  agents: new Set(),   // desk contents changed
  tickers: new Set(),  // agent event ticker changed
  projects: new Set(), // nameplate changed
  structure: false,    // membership / parentage / filter change: re-place DOM nodes
  header: false,
  feed: false,
  statusChanged: false,
  newEvents: [],      // for the drawer timeline + floor feed
};

const tokenTotal = (a) => {
  const t = a.tokens || {};
  // Rate excludes cache reads (re-reads of the same prefix every request would swamp it).
  return (t.input || 0) + (t.output || 0) + (t.cacheWrite || 0);
};

function ensureProject(id) {
  if (!id || state.projects.has(id)) return;
  const name = String(id).split('/').filter(Boolean).pop() || id;
  state.projects.set(id, { id, name, path: id, agentIds: [], activeCount: 0, lastActivity: new Date(0).toISOString(), _placeholder: true });
  dirty.structure = true;
}

export function applySnapshot(floor) {
  state.agents.clear();
  state.projects.clear();
  for (const p of floor.projects || []) state.projects.set(p.id, p);
  for (const a of floor.agents || []) {
    state.agents.set(a.id, a);
    ensureProject(a.projectId);
    const r = state.rates.get(a.id);
    if (!r) state.rates.set(a.id, { last: tokenTotal(a), series: [] });
  }
  for (const id of [...state.rates.keys()]) if (!state.agents.has(id)) state.rates.delete(id);
  for (const id of [...state.events.keys()]) if (!state.agents.has(id)) state.events.delete(id);
  state.stats = floor.stats || null;
  state.generatedAt = floor.generatedAt;
  dirty.structure = true; dirty.header = true;
  for (const id of state.agents.keys()) { dirty.agents.add(id); dirty.tickers.add(id); }
  for (const id of state.projects.keys()) dirty.projects.add(id);
}

export function applyMessage(m) {
  state.msgCount++;
  switch (m.t) {
    case 'snapshot': applySnapshot(m.floor); break;
    case 'agent': {
      const a = m.agent, prev = state.agents.get(a.id);
      state.agents.set(a.id, a);
      ensureProject(a.projectId);
      if (!prev || prev.projectId !== a.projectId || prev.parentId !== a.parentId) dirty.structure = true;
      if (!prev) state.rates.set(a.id, { last: tokenTotal(a), series: [] });
      if (!prev || prev.status !== a.status) { dirty.header = true; dirty.statusChanged = true; }
      dirty.agents.add(a.id);
      dirty.projects.add(a.projectId);
      if (prev && prev.projectId !== a.projectId) dirty.projects.add(prev.projectId);
      break;
    }
    case 'agent_removed': {
      const a = state.agents.get(m.id);
      state.agents.delete(m.id); state.events.delete(m.id); state.rates.delete(m.id);
      if (a) dirty.projects.add(a.projectId);
      dirty.structure = true; dirty.header = true;
      break;
    }
    case 'project': {
      const prev = state.projects.get(m.project.id);
      state.projects.set(m.project.id, m.project);
      if (!prev) dirty.structure = true;
      dirty.projects.add(m.project.id);
      break;
    }
    case 'project_removed':
      state.projects.delete(m.id); dirty.structure = true; break;
    case 'event': addEvent(m.event, true); break;
    case 'stats': state.stats = m.stats; dirty.header = true; break;
  }
}

export function addEvent(ev, live) {
  let arr = state.events.get(ev.agentId);
  if (!arr) { arr = []; state.events.set(ev.agentId, arr); }
  const last = arr[arr.length - 1];
  if (!last || ev.seq > last.seq) arr.push(ev);
  else {
    if (arr.some((e) => e.seq === ev.seq)) return;
    let i = arr.length; while (i > 0 && arr[i - 1].seq > ev.seq) i--;
    arr.splice(i, 0, ev);
  }
  if (arr.length > MAX_AGENT_EVENTS) arr.splice(0, arr.length - MAX_AGENT_EVENTS);
  dirty.tickers.add(ev.agentId);
  if (live) {
    state.feed.push(ev);
    if (state.feed.length > MAX_FEED) state.feed.splice(0, state.feed.length - MAX_FEED);
    dirty.feed = true;
    dirty.newEvents.push(ev);
  }
}

export function seedEvents(agentId, events) {
  for (const ev of events || []) addEvent(ev, false);
  dirty.tickers.add(agentId);
}

/** Last n ticker lines for a desk; tool_start + its tool_end collapse into one line. */
export function tickerLines(agentId, n = 3) {
  const arr = state.events.get(agentId);
  if (!arr || !arr.length) return [];
  const out = [];
  for (let i = Math.max(0, arr.length - n * 4); i < arr.length; i++) {
    const ev = arr[i];
    if (ev.kind === 'status') continue;
    const prev = out[out.length - 1];
    if ((ev.kind === 'tool_end' || ev.kind === 'tool_error') && prev && prev.kind === 'tool_start' && prev.tool === ev.tool) {
      out[out.length - 1] = { ...ev, summary: ev.summary || prev.summary };
      continue;
    }
    out.push(ev);
  }
  return out.slice(-n);
}

/** Sample token totals into rate buckets. Called every RATE_BUCKET_MS. */
export function sampleRates() {
  for (const [id, a] of state.agents) {
    let r = state.rates.get(id);
    if (!r) { r = { last: tokenTotal(a), series: [] }; state.rates.set(id, r); }
    const tot = tokenTotal(a);
    r.series.push(Math.max(0, tot - r.last));
    r.last = tot;
    if (r.series.length > RATE_BUCKETS) r.series.shift();
  }
}

/** tokens/min over the sampled window. */
export function agentRate(id) {
  const r = state.rates.get(id);
  if (!r || !r.series.length) return 0;
  const sum = r.series.reduce((x, y) => x + y, 0);
  return sum * (60000 / (r.series.length * RATE_BUCKET_MS));
}
export function agentSeries(id) {
  return state.rates.get(id)?.series || [];
}

export function projectAgents(pid) {
  const out = [];
  for (const a of state.agents.values()) if (a.projectId === pid) out.push(a);
  return out;
}

export function computeStats() {
  const s = state.stats || {};
  const byVendor = {}, byStatus = {};
  let active = 0;
  const activeProjects = new Set();
  let rate = 0;
  for (const a of state.agents.values()) {
    byVendor[a.vendor] = (byVendor[a.vendor] || 0) + 1;
    byStatus[a.status] = (byStatus[a.status] || 0) + 1;
    if (isActive(a.status)) { active++; activeProjects.add(a.projectId); }
    rate += agentRate(a.id);
  }
  return {
    agentsTotal: state.agents.size,
    agentsActive: active,
    projectsActive: activeProjects.size,
    projectsTotal: new Set([...state.agents.values()].map((a) => a.projectId)).size,
    tokensPerMin: s.tokensPerMin ?? rate,
    toolCallsPerMin: s.toolCallsPerMin,
    costUSDToday: s.costUSDToday,
    byVendor, byStatus,
  };
}
