// AgentWorkroom — Team BRAVO "Ops floor" UI. Wiring: transport → store → rAF-batched renderers.
import { state, dirty, applyMessage, applySnapshot, sampleRates, seedEvents, RATE_BUCKET_MS } from './store.js';
import { connect, api } from './conn.js';
import {
  filters, filtersActive, renderStructure, renderAgent, renderTicker, renderPlate, tickElapsed,
  renderRates, setSelected, measureFloor, RESORT_MS,
} from './floor.js';
import { initHeader, renderHeader, renderFeed, setConn, noteEvents } from './header.js';
import { initDrawer, openDrawer, closeDrawer, renderDrawer, appendTimeline, drawerId, tickDrawer } from './drawer.js';
import { STATUS_ORDER, statusInfo, vendorInfo, esc } from './util.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const perf = { frames: 0, ms: 0, worst: 0, msgs: 0, lastMsgs: 0, structMs: 0 };

// ---------------------------------------------------------------- preferences
const PREF_KEY = 'awr_bravo_prefs';
const prefs = (() => { try { return JSON.parse(localStorage.getItem(PREF_KEY)) || {}; } catch { return {}; } })();
function savePrefs() {
  localStorage.setItem(PREF_KEY, JSON.stringify({
    density: document.body.dataset.density,
    vendors: [...filters.vendors], statuses: [...filters.statuses], hideIdle: filters.hideIdle, project: filters.project,
  }));
}
document.body.dataset.density = params.get('density') || prefs.density || 'comfortable';
filters.vendors = new Set(prefs.vendors || []);
filters.statuses = new Set(prefs.statuses || []);
filters.hideIdle = !!prefs.hideIdle;
filters.project = prefs.project || '';
if (params.has('q')) filters.q = params.get('q');

// ---------------------------------------------------------------- render loop
let rafPending = false;
let forceResort = false;
function schedule() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(flush);
}

const parts = {};
const timed = (k, fn) => { const t = performance.now(); fn(); parts[k] = (parts[k] || 0) + performance.now() - t; };

function flush() {
  rafPending = false;
  const t0 = performance.now();
  const statusAffectsFilter = dirty.statusChanged && (filters.hideIdle || filters.statuses.size);
  if (dirty.structure || statusAffectsFilter || forceResort) {
    const t1 = performance.now();
    const r = renderStructure({ resort: forceResort, animate: forceResort });
    perf.structMs = performance.now() - t1;
    parts.structure = (parts.structure || 0) + perf.structMs;
    forceResort = false;
    dirty.structure = false;
    updateEmpty(r);
    timed('filters', renderFilterOptions);
  }
  dirty.statusChanged = false;
  timed('desks', () => { for (const id of dirty.agents) renderAgent(id); });
  timed('tickers', () => { for (const id of dirty.tickers) renderTicker(id); });
  timed('plates', () => { for (const pid of dirty.projects) renderPlate(pid); });
  const open = drawerId();
  timed('drawer', () => {
    if (open && dirty.agents.has(open)) renderDrawer(false);
    if (open && dirty.newEvents.some((e) => e.agentId === open)) appendTimeline();
  });
  if (dirty.newEvents.length) noteEvents(dirty.newEvents.length);
  dirty.agents.clear(); dirty.tickers.clear(); dirty.projects.clear(); dirty.newEvents.length = 0;
  timed('header', () => { if (dirty.header) { renderHeader(); dirty.header = false; } });
  timed('feed', () => { if (dirty.feed) { renderFeed(); dirty.feed = false; } });
  const dt = performance.now() - t0;
  perf.frames++; perf.ms += dt; perf.worst = Math.max(perf.worst, dt);
}

// Periodic jobs: elapsed timers (1 s), rate buckets (2 s), busy re-sort (10 s).
setInterval(() => { tickElapsed(); tickDrawer(); renderFeed(); }, 1000);
setInterval(() => { sampleRates(); renderRates(); dirty.header = true; schedule(); }, RATE_BUCKET_MS);
setInterval(() => { forceResort = true; schedule(); }, RESORT_MS);

// ---------------------------------------------------------------- transport
let gotSnapshot = false;
const conn = connect({
  onMessage(m) {
    perf.msgs++;
    applyMessage(m);
    if (m.t === 'snapshot') { gotSnapshot = true; forceResort = true; seedTickers(); }
    schedule();
  },
  async onState(st, info) {
    setConn(st, info);
    document.body.classList.toggle('offline', st === 'retrying');
    // Degraded mode: keep the floor fresh over HTTP while the socket is down.
    if (st === 'retrying' && info.attempt >= 2) {
      try { applySnapshot(await api('/api/floor')); schedule(); } catch {}
    }
  },
});
$('conn').addEventListener('click', () => conn.reconnectNow());
$('help-btn').addEventListener('click', () => { $('help').hidden = !$('help').hidden; });

/** Fill desk tickers with each agent's recent history (bounded concurrency, active agents first). */
let seedRun = 0;
async function seedTickers() {
  const run = ++seedRun;
  const ids = [...state.agents.values()]
    .sort((a, b) => statusInfo(a.status).rank - statusInfo(b.status).rank)
    .map((a) => a.id).filter((id) => !(state.events.get(id) || []).length);
  let i = 0;
  const worker = async () => {
    while (i < ids.length && run === seedRun) {
      const id = ids[i++];
      if (!state.agents.has(id)) continue;
      try {
        const d = await api(`/api/agents/${encodeURIComponent(id)}`);
        seedEvents(id, (d.events || []).slice(-12));
        schedule();
      } catch { /* agent may have left; ignore */ }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

// ---------------------------------------------------------------- drawer + selection
function openAgent(id) {
  setSelected(id);
  openDrawer(id);
  if (location.hash !== `#agent=${encodeURIComponent(id)}`) history.replaceState(null, '', `#agent=${encodeURIComponent(id)}`);
}
function closeAgent() {
  setSelected(null);
  closeDrawer();
  history.replaceState(null, '', location.pathname + location.search);
}
initDrawer({ onOpen: openAgent, onClose: closeAgent });
initHeader(openAgent);

$('floor').addEventListener('click', (e) => {
  const d = e.target.closest('.desk');
  if (d) openAgent(d.dataset.id);
});
$('floor').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    const d = e.target.closest('.desk');
    if (d) { e.preventDefault(); openAgent(d.dataset.id); }
  }
});

// ---------------------------------------------------------------- toolbar / filters
const search = $('search');
search.value = filters.q;
search.addEventListener('input', () => { filters.q = search.value.trim(); refilter(); });

function refilter() { dirty.structure = true; savePrefs(); syncToolbar(); schedule(); }

function chip(group, key, label, icon, active, style = '') {
  return `<button class="fchip ${group === 'status' ? 's-' + esc(key) : ''}${active ? ' on' : ''}" data-group="${group}" data-key="${esc(key)}" aria-pressed="${active}"${style}><em>${esc(icon)}</em>${esc(label)}</button>`;
}

let lastOptKey = '';
function renderFilterOptions() {
  const vendors = [...new Set([...state.agents.values()].map((a) => a.vendor))].sort();
  for (const v of filters.vendors) if (!vendors.includes(v)) vendors.push(v);
  const projs = [...state.projects.values()].filter((p) => [...state.agents.values()].some((a) => a.projectId === p.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const key = vendors.join() + '|' + projs.map((p) => p.id).join() + '|' + [...filters.vendors, ...filters.statuses, filters.hideIdle, filters.project].join();
  if (key === lastOptKey) return;
  lastOptKey = key;
  $('f-vendor').innerHTML = vendors.map((v) => { const vi = vendorInfo(v); return chip('vendor', v, vi.name, vi.abbr, filters.vendors.has(v), ` style="--vc:${vi.color}"`); }).join('');
  $('f-status').innerHTML = STATUS_ORDER.map((s) => chip('status', s, statusInfo(s).label.toLowerCase(), statusInfo(s).icon, filters.statuses.has(s))).join('');
  const sel = $('f-project');
  sel.innerHTML = `<option value="">All projects (${projs.length})</option>` + projs.map((p) => `<option value="${esc(p.id)}"${p.id === filters.project ? ' selected' : ''}>${esc(p.name)}</option>`).join('');
  sel.value = filters.project;
}

$('filters').addEventListener('click', (e) => {
  const b = e.target.closest('.fchip');
  if (!b) return;
  const set = b.dataset.group === 'vendor' ? filters.vendors : filters.statuses;
  set.has(b.dataset.key) ? set.delete(b.dataset.key) : set.add(b.dataset.key);
  lastOptKey = ''; renderFilterOptions(); refilter();
});
$('f-project').addEventListener('change', (e) => { filters.project = e.target.value; refilter(); });
$('f-hide').addEventListener('change', (e) => { filters.hideIdle = e.target.checked; refilter(); });
$('f-clear').addEventListener('click', clearFilters);
$('density').addEventListener('click', () => {
  document.body.dataset.density = document.body.dataset.density === 'compact' ? 'comfortable' : 'compact';
  savePrefs(); syncToolbar(); measureFloor(); dirty.structure = true; forceResort = true; schedule();
});
$('filter-toggle').addEventListener('click', () => toggleFilterPanel());

function clearFilters() {
  filters.q = ''; search.value = ''; filters.vendors.clear(); filters.statuses.clear(); filters.hideIdle = false; filters.project = '';
  lastOptKey = ''; renderFilterOptions(); refilter();
}
function toggleFilterPanel(force) {
  const open = force ?? !document.body.classList.contains('filters-open');
  document.body.classList.toggle('filters-open', open);
  $('filter-toggle').setAttribute('aria-expanded', open);
  if (open) $('filters').querySelector('button,select,input')?.focus();
}
function syncToolbar() {
  $('f-hide').checked = filters.hideIdle;
  const n = filters.vendors.size + filters.statuses.size + (filters.hideIdle ? 1 : 0) + (filters.project ? 1 : 0) + (filters.q ? 1 : 0);
  $('f-count').textContent = n ? String(n) : '';
  $('f-clear').hidden = !n;
  $('density').textContent = document.body.dataset.density === 'compact' ? '▤ compact' : '▥ comfortable';
  $('density').setAttribute('aria-pressed', document.body.dataset.density === 'compact');
}
syncToolbar();
if (filtersActive() && !filters.q) toggleFilterPanel(true);

function updateEmpty({ visibleDesks }) {
  const empty = $('empty');
  if (!gotSnapshot) { empty.dataset.mode = 'loading'; empty.hidden = false; return; }
  if (state.agents.size === 0) { empty.dataset.mode = 'none'; empty.hidden = false; }
  else if (visibleDesks === 0) { empty.dataset.mode = 'filtered'; empty.hidden = false; }
  else empty.hidden = true;
  $('shown').textContent = `${visibleDesks} of ${state.agents.size} desks`;
}
$('empty').addEventListener('click', (e) => { if (e.target.closest('[data-clear]')) clearFilters(); });

// ---------------------------------------------------------------- keyboard
document.addEventListener('keydown', (e) => {
  const typing = e.target.matches('input, select, textarea');
  if (e.key === 'Escape') {
    if (typing) { e.target.blur(); if (e.target === search && search.value) { search.value = ''; filters.q = ''; refilter(); } return; }
    if (drawerId()) return closeAgent();
    if (document.body.classList.contains('filters-open')) return toggleFilterPanel(false);
    $('help').hidden = true;
    return;
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); search.focus(); search.select(); }
  else if (e.key === 'f') { e.preventDefault(); toggleFilterPanel(); }
  else if (e.key === 'd') $('density').click();
  else if (e.key === 'h') { filters.hideIdle = !filters.hideIdle; refilter(); }
  else if (e.key === '?') $('help').hidden = !$('help').hidden;
  else if (e.key === 'p') $('perf').hidden = !$('perf').hidden;
});

// ---------------------------------------------------------------- layout + deep links
new ResizeObserver(() => { if (measureFloor()) { dirty.structure = true; schedule(); } }).observe($('floor'));
measureFloor();
const hashId = () => { const m = location.hash.match(/^#agent=(.+)$/); return m ? decodeURIComponent(m[1]) : null; };
if (hashId()) openAgent(hashId());
window.addEventListener('hashchange', () => { const id = hashId(); id ? openAgent(id) : closeAgent(); });
if (params.get('filters') === 'open') toggleFilterPanel(true);
if (params.get('help') === '1') $('help').hidden = false;

// ---------------------------------------------------------------- perf HUD (press p, or ?perf=1)
if (params.get('perf')) $('perf').hidden = false;
setInterval(() => {
  const el = $('perf');
  if (el.hidden) { perf.frames = perf.ms = perf.worst = 0; perf.lastMsgs = perf.msgs; return; }
  const avg = perf.frames ? perf.ms / perf.frames : 0;
  el.textContent = `${state.agents.size} agents · ${document.querySelectorAll('.desk').length} desks in DOM · ` +
    `${((perf.msgs - perf.lastMsgs) / 2).toFixed(0)} msg/s · ${(perf.frames / 2).toFixed(0)} flush/s · ` +
    `avg ${avg.toFixed(2)} ms · worst ${perf.worst.toFixed(1)} ms · last re-layout ${perf.structMs.toFixed(1)} ms` +
    (params.get('perf') === '2' ? ' · ' + Object.entries(parts).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(' ') : '');
  for (const k in parts) parts[k] = 0;
  perf.frames = perf.ms = perf.worst = 0; perf.lastMsgs = perf.msgs;
}, 2000);

updateEmpty({ visibleDesks: 0 });
window.__awr = { state, filters, perf };
