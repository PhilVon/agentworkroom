// Bootstrap: wire store ⇄ socket ⇄ views, keyboard shortcuts.

import { state, subscribe, handleMessage, applySnapshot, requestFlush, perf } from './store.js';
import { connect, fetchFloor } from './conn.js';
import {
  initFloor, renderFloor, invalidate, focusProject, zoomBy, setAutoFit, markSelected, revealAgent, deskCount, refitIfAuto,
} from './floor.js';
import { initDrawer, openDrawer, closeDrawer, renderDrawer, drawerAgentId } from './drawer.js';
import {
  setConn, renderStats, initFilters, hoverAgent, refreshTip, hideTip, renderEmpty, toggleQuiet, toggleHistory, pinTip, initFeed, renderFeed, noteFeedEvents, toggleFeedPause,
} from './hud.js';
import { projectOf } from './store.js';

let connected = false;

// ?still — disable transitions (headless screenshot tools freeze them mid-flight).
if (new URLSearchParams(location.search).has('still')) document.documentElement.classList.add('still');

function select(id) {
  state.selected = id;
  if (id) { openDrawer(id); revealAgent(id); } else closeDrawer();
  markSelected();
}

function setFocus(pid) {
  const got = focusProject(state.focusProject === pid ? null : pid);
  const pill = document.getElementById('focus-pill');
  pill.classList.toggle('hidden', !got);
  if (got) document.getElementById('focus-name').textContent = projectOf(got).name;
}

initFloor({
  onSelect: (id) => select(state.selected === id ? null : id),
  onHover: hoverAgent,
  onFocus: setFocus,
  onLayout: () => renderEmpty(deskCount(), connected),
});
initDrawer({
  onSelect: (id) => select(id),
  onClose: () => select(null),
  onFocusProject: (pid) => setFocus(pid),
});
initFilters(() => { hideTip(); requestFlush({ filters: true }); });
initFeed((id) => { if (state.agents.has(id)) select(id); });

subscribe((c) => {
  renderFloor(c);
  if (c.stats || c.agents.size || c.removed.size || c.reset || c.filters) renderStats();
  renderDrawer(c);
  refreshTip(c.agents);
  if (c.removed.has(state.selected)) markSelected();
  if (state.focusProject && c.reset) setFocus(state.focusProject);
  renderEmpty(deskCount(), connected);
  if (c.events.length) noteFeedEvents(c.events.length);
  if (c.feed || c.reset) renderFeed();
});

// First paint from HTTP (fast, also works if WS is blocked), then live over WS.
fetchFloor().then((f) => { if (!state.synced) applySnapshot(f); }).catch(() => {});

const conn = connect({
  onMessage: handleMessage,
  onState: (s, info) => { connected = s === 'live'; setConn(s, info); renderEmpty(deskCount(), connected); },
});
document.getElementById('conn').addEventListener('click', () => conn.retryNow());

// controls
document.getElementById('z-in').onclick = () => zoomBy(1.25);
document.getElementById('z-out').onclick = () => zoomBy(0.8);
document.getElementById('z-fit').onclick = () => setAutoFit();
document.getElementById('focus-clear').onclick = () => setFocus(null);
document.getElementById('kpi-wait').onclick = () => nextWaiting();
document.getElementById('help-btn').onclick = () => toggleHelp();
document.getElementById('help').addEventListener('click', (e) => { if (e.target.id === 'help') toggleHelp(false); });

const REASON_RANK = { permission: 0, question: 1, plan: 2, interrupted: 3, input: 4, turn_end: 5 };
/** W: cycle through agents waiting on you — blocked ones (permission/question/plan) first, longest wait first. */
function nextWaiting() {
  const w = [...state.agents.values()].filter((a) => a.status === 'waiting_user')
    .sort((a, b) => (REASON_RANK[a.waitingReason] ?? 5) - (REASON_RANK[b.waitingReason] ?? 5) || Date.parse(a.statusSince) - Date.parse(b.statusSince));
  if (!w.length) return;
  const i = w.findIndex((a) => a.id === state.selected);
  select(w[(i + 1) % w.length].id);
}
/** J/K: step through desks in floor order (only visible, filtered-in desks). */
function stepDesk(dir) {
  const ids = [...document.querySelectorAll('#world .desk:not(.ghost):not(.leaving)')].map((d) => d.dataset.id);
  if (!ids.length) return;
  const i = ids.indexOf(state.selected);
  select(ids[i < 0 ? 0 : (i + dir + ids.length) % ids.length]);
}
const help = document.getElementById('help');
function toggleHelp(on = help.classList.contains('hidden')) {
  help.classList.toggle('hidden', !on);
  if (on) help.querySelector('.help-card').focus?.();
}

// keyboard
const q = document.getElementById('q');
window.addEventListener('keydown', (e) => {
  const typing = e.target === q || e.target.tagName === 'INPUT';
  if (e.key === 'Escape') {
    if (!help.classList.contains('hidden')) { toggleHelp(false); return; }
    if (typing && q.value) { q.value = ''; state.filters.q = ''; requestFlush({ filters: true }); return; }
    if (typing) { q.blur(); return; }
    if (drawerAgentId()) { select(null); return; }
    if (state.focusProject) { setFocus(null); return; }
    if (state.filters.offStatuses.size || state.filters.offVendors.size || state.filters.q) {
      state.filters.offStatuses.clear(); state.filters.offVendors.clear(); state.filters.q = ''; q.value = '';
      requestFlush({ filters: true });
    }
    return;
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); q.focus(); q.select(); }
  else if (e.key === 'f' || e.key === 'F') setAutoFit();
  else if (e.key === '+' || e.key === '=') zoomBy(1.25);
  else if (e.key === '-' || e.key === '_') zoomBy(0.8);
  else if (e.key === 'h' || e.key === 'H') toggleQuiet();
  else if (e.key === 'e' || e.key === 'E') toggleHistory();
  else if (e.key === 'w' || e.key === 'W') nextWaiting();
  else if (e.key === 'j' || e.key === 'J') stepDesk(1);
  else if (e.key === 'k' || e.key === 'K') stepDesk(-1);
  else if (e.key === 'p' || e.key === 'P') toggleFeedPause();
  else if (e.key === '?') toggleHelp();
  else if (e.key === 'Enter' && e.target.classList?.contains('desk')) select(e.target.dataset.id);
});

// refit when the drawer opens/closes (it overlays the right side)
let drawerWasOpen = false;
new MutationObserver(() => {
  const open = document.body.classList.contains('drawer-open');
  if (open !== drawerWasOpen) { drawerWasOpen = open; refitIfAuto(); }
}).observe(document.body, { attributes: true, attributeFilter: ['class'] });

// header height → CSS var so the drawer sits under the chrome
const chrome = () => document.documentElement.style.setProperty('--chrome-h', document.querySelector('.filterbar').getBoundingClientRect().bottom + 'px');
new ResizeObserver(chrome).observe(document.querySelector('.topbar'));
window.addEventListener('resize', chrome);
chrome();

// Debug hook for perf checks (harmless): window.__floor.state
window.__floor = { state, invalidate, perf };

// Screenshot helpers for headless capture (no effect unless the URL asks):
//   ?demo=drawer  open the busiest session with subagents
//   ?demo=tip     show the hover tooltip on a running desk
//   ?demo=focus   focus the largest project
const demo = new URLSearchParams(location.search).get('demo');
if (demo) {
  const pickBusy = () => {
    const all = [...state.agents.values()];
    const kids = (a) => all.filter((x) => x.parentId === a.id).length;
    return all.filter((a) => a.kind === 'session').sort((a, b) => kids(b) - kids(a) || (b.status === 'tool') - (a.status === 'tool'))[0];
  };
  let tries = 0;
  const run = () => {
    const a = pickBusy();
    if (!a || deskCount() === 0) { if (++tries < 40) setTimeout(run, 300); return; }
    if (demo === 'drawer') select(a.id);
    if (demo === 'tip') {
      const el = document.querySelector(`.desk[data-id="${CSS.escape(a.id)}"]`);
      const r = el.getBoundingClientRect();
      hoverAgent(a.id, { clientX: r.right - 30, clientY: r.top + 40, pinned: true });
      pinTip(true);
    }
    if (demo === 'focus') {
      const counts = {};
      for (const x of state.agents.values()) counts[x.projectId] = (counts[x.projectId] || 0) + 1;
      setFocus(Object.entries(counts).sort((p, q) => q[1] - p[1])[0][0]);
    }
  };
  setTimeout(run, 1200);
}
// Agents age into "earlier" with no message from the server: re-evaluate once a minute.
setInterval(() => requestFlush({ filters: true }), 60_000);
