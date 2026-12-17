// The office floor: cubicle blocks (projects) with desks (agents), pan/zoom,
// focus. Rendering is targeted: layout only reruns when the *structure* changes
// (who is on the floor, which pod/project they sit in, filter results); otherwise
// only the desks whose agent changed get their text/classes patched.

import { state, rootOf, matchesFilters, projectOf } from './store.js';
import { computeLayout, resetSticky, DESK_W, GAP } from './layout.js';
import {
  STATUS_SHORT, ACTIVE, vendorMeta, fmtNum, fmtDur, shortModel, toolIcon, toolLabel, setText, esc,
  statusShort, detailLine, eventLine, REASON_LABEL,
} from './fmt.js';

const viewport = document.getElementById('viewport');
const world = document.getElementById('world');

const blocks = new Map(); // projectId → block refs
const desks = new Map(); // agentId → desk refs
let layout = { blocks: [], width: 0, height: 0 };
let structureSig = null;
let cb = { onSelect() {}, onHover() {}, onFocus() {}, onLayout() {} };

// view transform
const view = { x: 0, y: 0, k: 1 };
let autoFit = true;

// ---------------------------------------------------------------- init

export function initFloor(callbacks) {
  cb = { ...cb, ...callbacks };
  setupPanZoom();
  new ResizeObserver(() => { relayout(true); }).observe(viewport);
  setInterval(tickClocks, 1000);

  viewport.addEventListener('click', (e) => {
    if (dragMoved) return;
    const plate = e.target.closest('.nameplate');
    if (plate) { cb.onFocus(plate.parentElement.dataset.pid); return; }
    const desk = e.target.closest('.desk');
    if (desk) { cb.onSelect(desk.dataset.id); return; }
  });
  viewport.addEventListener('dblclick', (e) => {
    const block = e.target.closest('.block');
    if (block && !e.target.closest('.desk')) cb.onFocus(block.dataset.pid);
  });
  viewport.addEventListener('pointerover', (e) => {
    const desk = e.target.closest('.desk');
    if (desk) { cb.onHover(desk.dataset.id, e); highlightPod(desk.dataset.id, true); }
  });
  viewport.addEventListener('pointerout', (e) => {
    const desk = e.target.closest('.desk');
    if (desk && !desk.contains(e.relatedTarget)) { cb.onHover(null, e); highlightPod(desk.dataset.id, false); }
  });
  viewport.addEventListener('pointermove', (e) => { if (e.target.closest('.desk')) cb.onHover(undefined, e); });
}

// ---------------------------------------------------------------- render

/** Store subscriber. */
export function renderFloor(c) {
  if (c.reset || c.filters) structureSig = null;
  const changed = relayout(false);
  // Patch the desks whose agent changed (relayout patches everything it creates).
  const touchedBlocks = new Set();
  for (const id of c.agents) {
    const d = desks.get(id);
    const a = state.agents.get(id);
    if (d && a) { patchDesk(d, a); touchedBlocks.add(d.pid); }
  }
  for (const ev of c.events) {
    const d = desks.get(ev.agentId);
    if (d && (ev.kind === 'tool_start' || ev.kind === 'prompt' || ev.kind === 'subagent_start')) pulse(d);
  }
  if (c.projects || c.agents.size || changed) {
    for (const [pid, b] of blocks) if (changed || touchedBlocks.has(pid) || c.projects) patchBlock(b);
  }
  if (!changed) for (const pid of touchedBlocks) { const b = blocks.get(pid); if (b) drawLinks(b); }
}

/** Visible agents grouped as projects → pods → subagents. */
function gather() {
  const byRoot = new Map(); // rootId → {root, subs: []}
  for (const a of state.agents.values()) {
    const r = rootOf(a);
    let g = byRoot.get(r.id);
    if (!g) byRoot.set(r.id, (g = { root: r, subs: [] }));
    if (a !== r) g.subs.push(a);
  }
  const projects = new Map();
  const visible = new Map(); // agentId → 'show' | 'ghost'
  for (const g of byRoot.values()) {
    const subsVis = g.subs.filter(matchesFilters);
    const rootVis = matchesFilters(g.root);
    if (!rootVis && !subsVis.length) continue;
    visible.set(g.root.id, rootVis ? 'show' : 'ghost');
    for (const s of subsVis) visible.set(s.id, 'show');
    const pid = g.root.projectId;
    let p = projects.get(pid);
    if (!p) projects.set(pid, (p = { id: pid, order: state.projFirstSeen.get(pid) || 1e9, pods: [] }));
    p.pods.push({
      rootId: g.root.id,
      order: state.firstSeen.get(g.root.id) || 1e9,
      subs: subsVis.map((s) => ({ id: s.id, order: state.firstSeen.get(s.id) || 1e9 })),
    });
  }
  return { projects: [...projects.values()], visible };
}

function viewSize() { return { w: viewport.clientWidth, h: viewport.clientHeight }; }

/** Recompute layout if structure changed (or force). Returns true if it ran. */
function relayout(force) {
  const g = gather();
  const sig = g.projects.map((p) => p.id + '[' + p.pods.map((pd) => pd.rootId + (g.visible.get(pd.rootId) === 'ghost' ? '~' : '') + '(' + pd.subs.map((s) => s.id).join(',') + ')').join('|') + ']').join('/');
  if (!force && sig === structureSig) return false;
  structureSig = sig;
  layout = computeLayout(g.projects, viewSize());

  const liveBlocks = new Set();
  const liveDesks = new Set();
  for (const lb of layout.blocks) {
    liveBlocks.add(lb.id);
    let b = blocks.get(lb.id);
    if (!b) { b = createBlock(lb.id); blocks.set(lb.id, b); world.appendChild(b.el); }
    b.layout = lb;
    b.el.style.transform = `translate(${lb.x}px, ${lb.y}px)`;
    b.el.style.width = lb.w + 'px';
    b.el.style.height = lb.h + 'px';
    // pod plates
    const livePlates = new Set();
    for (const pod of lb.pods) {
      livePlates.add(pod.rootId);
      let pl = b.plates.get(pod.rootId);
      if (!pl) { pl = document.createElement('div'); pl.className = 'pod-plate'; b.podLayer.appendChild(pl); b.plates.set(pod.rootId, pl); }
      pl.classList.toggle('has-subs', pod.hasSubs);
      pl.style.transform = `translate(${pod.x - 7}px, ${pod.y - 7}px)`;
      pl.style.width = pod.w + 14 + 'px';
      pl.style.height = pod.h + 14 + 'px';
    }
    for (const [rid, pl] of b.plates) if (!livePlates.has(rid)) { pl.remove(); b.plates.delete(rid); }
    // desks
    for (const [aid, seat] of lb.seats) {
      liveDesks.add(aid);
      const a = state.agents.get(aid);
      if (!a) continue;
      let d = desks.get(aid);
      if (!d) {
        d = createDesk(a);
        desks.set(aid, d);
        d.el.classList.add('entering');
        b.deskLayer.appendChild(d.el);
        setTimeout(() => d.el.classList.remove('entering'), 30);
      } else if (d.pid !== lb.id) {
        b.deskLayer.appendChild(d.el);
      }
      d.pid = lb.id;
      d.seat = seat;
      const tf = `translate(${seat.x}px, ${seat.y}px)`;
      if (d.tf !== tf) { d.el.style.transform = tf; d.tf = tf; }
      d.el.classList.toggle('ghost', g.visible.get(aid) === 'ghost');
      d.el.classList.toggle('sub', !seat.isRoot);
      patchDesk(d, a);
    }
  }
  for (const [aid, d] of desks) {
    if (liveDesks.has(aid)) continue;
    desks.delete(aid);
    d.el.classList.add('leaving');
    setTimeout(() => d.el.remove(), 320);
  }
  for (const [pid, b] of blocks) {
    if (liveBlocks.has(pid)) continue;
    blocks.delete(pid);
    b.el.classList.add('leaving');
    setTimeout(() => b.el.remove(), 320);
  }
  for (const b of blocks.values()) { patchBlock(b); drawLinks(b); }
  applyFocusDim();
  markSelected();
  if (autoFit) fit(true);
  cb.onLayout({ blocks: layout.blocks.length, desks: liveDesks.size });
  return true;
}

export function invalidate() { structureSig = null; relayout(true); }
export function resetSeating() { resetSticky(); invalidate(); }

// ---------------------------------------------------------------- blocks

function createBlock(pid) {
  const el = document.createElement('section');
  el.className = 'block';
  el.dataset.pid = pid;
  el.innerHTML = `
    <div class="wall-gap" aria-hidden="true"></div>
    <header class="nameplate" title="Click to focus this project">
      <div class="np-row1"><span class="np-name"></span><span class="np-count"><b class="np-active"></b><span class="np-of"></span></span></div>
      <div class="np-row2"><svg class="ic"><use href="#i-branch"/></svg><span class="np-branch"></span><span class="np-path"></span></div>
    </header>
    <div class="pod-layer"></div>
    <svg class="links" aria-hidden="true"></svg>
    <div class="desk-layer"></div>`;
  return {
    el, pid,
    name: el.querySelector('.np-name'), active: el.querySelector('.np-active'), of: el.querySelector('.np-of'),
    branch: el.querySelector('.np-branch'), path: el.querySelector('.np-path'), plate: el.querySelector('.nameplate'),
    podLayer: el.querySelector('.pod-layer'), deskLayer: el.querySelector('.desk-layer'), links: el.querySelector('.links'),
    plates: new Map(), layout: null, linkSig: '',
  };
}

function patchBlock(b) {
  const p = projectOf(b.pid);
  let active = 0; let total = 0; let branch = p.gitBranch; let anyWaiting = false; let anyError = false;
  for (const [aid] of b.layout.seats) {
    const a = state.agents.get(aid);
    if (!a) continue;
    total++;
    if (ACTIVE(a.status)) active++;
    if (a.status === 'waiting_user') anyWaiting = true;
    if (a.status === 'error') anyError = true;
    if (!branch && a.gitBranch) branch = a.gitBranch;
  }
  setText(b.name, p.name || b.pid);
  setText(b.active, active);
  setText(b.of, ` / ${total} active`);
  setText(b.branch, branch || 'no branch');
  setText(b.path, p.path && p.path !== p.name ? p.path : '');
  b.plate.title = `${p.path || b.pid}\nClick to focus this project`;
  b.el.classList.toggle('quiet', active === 0);
  b.el.classList.toggle('attn', anyWaiting);
  b.el.classList.toggle('err', anyError);
}

function drawLinks(b) {
  const lb = b.layout;
  if (!lb) return;
  const parts = [];
  for (const [aid, seat] of lb.seats) {
    if (seat.isRoot) continue;
    const root = lb.seats.get(seat.rootId);
    if (!root) continue;
    const a = state.agents.get(aid);
    const st = a ? a.status : 'idle';
    const y0 = root.y + 40; const y1 = seat.y + 40;
    const x0 = root.x + DESK_W; const xg = seat.x - GAP / 2;
    const d = `M${x0} ${y0}H${xg}V${y1}H${seat.x}`;
    parts.push(`<path class="ln ln-${st}${ACTIVE(st) ? '' : ' idle-ish'}" d="${d}"/><circle class="port ln-${st}" cx="${seat.x}" cy="${y1}" r="3.5"/>`);
  }
  const sig = parts.join('');
  if (sig === b.linkSig) return;
  b.linkSig = sig;
  b.links.setAttribute('width', lb.w);
  b.links.setAttribute('height', lb.h);
  b.links.innerHTML = sig;
}

// ---------------------------------------------------------------- desks

function createDesk(a) {
  const el = document.createElement('article');
  el.className = 'desk';
  el.dataset.id = a.id;
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.innerHTML = `
    <div class="monitor"><div class="screen">
      <div class="scr-top"><svg class="ic sg"><use href="#i-idle"/></svg><span class="sl"></span><span class="el"></span></div>
      <div class="scr-tool"><svg class="ic ti"><use href="#t-gear"/></svg><span class="tn"></span></div>
      <div class="ticker"><span class="tk"></span></div>
    </div></div>
    <div class="desk-meta"><span class="vb"></span><span class="ttl"></span></div>
    <div class="desk-sub"><svg class="ic sa"><use href="#t-agent"/></svg><span class="md"></span><span class="tok"></span><span class="ctx" title="Context window"><i></i></span></div>
    <ol class="log" aria-label="Recent activity"><li></li><li></li><li></li></ol>
    <svg class="done-check" aria-hidden="true"><use href="#i-done"/></svg>`;
  const q = (s) => el.querySelector(s);
  return {
    el, id: a.id, pid: a.projectId, tf: '', seat: null,
    sgUse: q('.sg use'), sl: q('.sl'), elapsed: q('.el'), tool: q('.scr-tool'), tiUse: q('.ti use'), tn: q('.tn'),
    tk: q('.tk'), log: [...el.querySelectorAll('.log li')], vb: q('.vb'), ttl: q('.ttl'), md: q('.md'), tok: q('.tok'), ctx: q('.ctx'), ctxBar: q('.ctx i'),
    v: {}, tickFlip: false, pulseFlip: false,
  };
}

function setCls(d, key, val) {
  if (d.v[key] === val) return;
  if (d.v[key]) d.el.classList.remove(d.v[key]);
  if (val) d.el.classList.add(val);
  d.v[key] = val;
}

function patchDesk(d, a) {
  const v = d.v;
  setCls(d, 'st', 'st-' + safeCls(a.status));
  setCls(d, 'vendor', 'v-' + safeCls(a.vendor));
  if (v.glyph !== a.status) { d.sgUse.setAttribute('href', '#i-' + (STATUS_SHORT[a.status] ? a.status : 'idle')); v.glyph = a.status; }
  setText(d.sl, statusShort(a));

  const t = a.currentTool;
  const hasTool = !!(t && t.name && (a.status === 'tool' || a.status === 'error'));
  d.el.classList.toggle('notool', !hasTool);
  let ticker;
  if (hasTool) {
    const ic = toolIcon(t.name);
    if (v.ti !== ic) { d.tiUse.setAttribute('href', '#' + ic); v.ti = ic; }
    setText(d.tn, toolLabel(t.name));
    ticker = t.summary && t.summary !== toolLabel(t.name) ? t.summary : '';
    // a synchronous Agent call / long tool: the engine says why ("waiting on subagent: …")
    if (a.statusDetail && /subagent|working/.test(a.statusDetail)) ticker = a.statusDetail;
    if (a.status === 'error' && a.lastError) ticker = a.lastError;
  } else ticker = detailLine(a);
  if (v.ticker !== ticker) {
    d.tk.textContent = ticker;
    d.tk.title = ticker;
    if (v.ticker !== undefined) { d.tickFlip = !d.tickFlip; d.tk.className = 'tk ' + (d.tickFlip ? 'tick-a' : 'tick-b'); }
    v.ticker = ticker;
  }

  const vm = vendorMeta(a.vendor);
  setText(d.vb, vm.letter);
  if (v.vbTitle !== vm.label) { d.vb.title = vm.label; v.vbTitle = vm.label; }
  setText(d.ttl, a.title || a.description || a.agentType || a.id);
  const label = a.kind === 'subagent' ? (a.agentType || 'subagent') : shortModel(a.model) || a.vendor;
  setText(d.md, label);
  const tk = a.tokens || {};
  const tot = (tk.input || 0) + (tk.output || 0) + (tk.cacheRead || 0) + (tk.cacheWrite || 0) + (tk.thinking || 0);
  setText(d.tok, tot ? fmtNum(tot) + ' tok' : '');
  if (a.contextTokens && a.contextLimit) {
    const pct = Math.min(100, Math.round((a.contextTokens / a.contextLimit) * 100));
    if (v.ctx !== pct) {
      d.ctxBar.style.width = pct + '%';
      d.ctx.classList.toggle('hi', pct >= 80);
      d.ctx.title = `Context ${pct}% (${fmtNum(a.contextTokens)} / ${fmtNum(a.contextLimit)})`;
      d.ctx.hidden = false;
      v.ctx = pct;
    }
  } else if (v.ctx !== -1) { d.ctx.hidden = true; v.ctx = -1; }
  patchLog(d, a.id);
  updateElapsed(d, a, Date.now());
  const why = a.status === 'waiting_user' && a.waitingReason ? ' (' + (REASON_LABEL[a.waitingReason] || a.waitingReason) + ')' : '';
  const aria = `${a.title || a.id}: ${a.status}${why}${a.statusDetail ? ', ' + a.statusDetail : ''}`;
  if (v.aria !== aria) { d.el.setAttribute('aria-label', aria); v.aria = aria; }
}

/** Bravo-style 3-line activity log under the desk (visible at close zoom). */
function patchLog(d, id) {
  const r = state.recent.get(id);
  const sig = r && r.length ? r.map((e) => e.seq ?? e.ts).join(',') + r[r.length - 1].kind : '';
  if (d.v.log === sig) return;
  d.v.log = sig;
  for (let i = 0; i < 3; i++) {
    const li = d.log[i];
    const e = r && r[r.length - 3 + i];
    if (!e) { li.textContent = ''; li.className = ''; li.removeAttribute('title'); continue; }
    const l = eventLine(e);
    li.className = 'lg-' + l.kind;
    li.innerHTML = `<b>${esc(l.g)}</b>${l.tool ? '<em>' + esc(l.tool) + '</em> ' : ''}${esc(l.text)}`;
    li.title = (l.tool ? l.tool + ' ' : '') + l.text;
  }
}

const safeCls = (s) => String(s || 'x').replace(/[^a-z0-9_-]/gi, '_');

function updateElapsed(d, a, now) {
  let ms;
  if (a.status === 'tool' && a.currentTool?.startedAt) ms = now - Date.parse(a.currentTool.startedAt);
  else ms = now - Date.parse(a.statusSince || a.lastActivity);
  setText(d.elapsed, isFinite(ms) ? fmtDur(ms) : '');
}

function tickClocks() {
  const now = Date.now();
  for (const d of desks.values()) {
    const a = state.agents.get(d.id);
    if (a) updateElapsed(d, a, now);
  }
}

function pulse(d) {
  d.pulseFlip = !d.pulseFlip;
  d.el.classList.remove(d.pulseFlip ? 'pulse-b' : 'pulse-a');
  d.el.classList.add(d.pulseFlip ? 'pulse-a' : 'pulse-b');
}

function highlightPod(aid, on) {
  const d = desks.get(aid);
  const b = d && blocks.get(d.pid);
  if (!b || !d.seat) return;
  const pl = b.plates.get(d.seat.rootId);
  if (pl) pl.classList.toggle('hl', on);
}

// ---------------------------------------------------------------- selection / focus

export function markSelected() {
  for (const d of desks.values()) d.el.classList.toggle('selected', d.id === state.selected);
}

function applyFocusDim() {
  for (const [pid, b] of blocks) b.el.classList.toggle('dimmed', !!state.focusProject && pid !== state.focusProject);
}

export function focusProject(pid) {
  state.focusProject = pid && blocks.has(pid) ? pid : null;
  applyFocusDim();
  autoFit = true;
  fit(true);
  return state.focusProject;
}

export function revealAgent(id) {
  const d = desks.get(id);
  const b = d && blocks.get(d.pid);
  if (!d || !b) return;
  const x = b.layout.x + d.seat.x + DESK_W / 2; const y = b.layout.y + d.seat.y + 60;
  const { w, h } = viewSize();
  const sx = view.x + x * view.k; const sy = view.y + y * view.k;
  const drawerW = document.body.classList.contains('drawer-open') ? 440 : 0;
  if (sx < 40 || sx > w - drawerW - 40 || sy < 40 || sy > h - 40) {
    view.x = (w - drawerW) / 2 - x * view.k; view.y = h / 2 - y * view.k;
    autoFit = false;
    apply(true);
  }
}

// ---------------------------------------------------------------- pan / zoom

let dragMoved = false;

function apply(anim) {
  world.classList.toggle('anim', !!anim);
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
  const k = view.k;
  viewport.classList.toggle('lod-mid', k < 0.62 && k >= 0.4);
  viewport.classList.toggle('lod-far', k < 0.4);
  viewport.style.setProperty('--k', k.toFixed(3));
  document.getElementById('z-fit').classList.toggle('on', autoFit);
}

export function fit(anim) {
  const { w, h } = viewSize();
  const drawerW = document.body.classList.contains('drawer-open') && w > 1100 ? 440 : 0;
  let rx = 0; let ry = 0; let rw = layout.width; let rh = layout.height;
  const fb = state.focusProject && layout.blocks.find((b) => b.id === state.focusProject);
  if (fb) { rx = fb.x; ry = fb.y; rw = fb.w; rh = fb.h; }
  if (!rw || !rh) { view.x = 0; view.y = 0; view.k = 1; apply(anim); return; }
  const pad = 28;
  const k = Math.max(0.12, Math.min(fb ? 1.35 : 1.1, (w - drawerW - pad * 2) / rw, (h - pad * 2) / rh));
  view.k = k;
  view.x = (w - drawerW - rw * k) / 2 - rx * k;
  view.y = Math.max(pad, (h - rh * k) / 2) - ry * k;
  apply(anim);
}

export function zoomBy(f, cx, cy) {
  const { w, h } = viewSize();
  if (cx == null) { cx = w / 2; cy = h / 2; }
  const k = Math.max(0.12, Math.min(2.5, view.k * f));
  view.x = cx - ((cx - view.x) * k) / view.k;
  view.y = cy - ((cy - view.y) * k) / view.k;
  view.k = k;
  autoFit = false;
  apply(false);
}

export function setAutoFit() { autoFit = true; fit(true); }
export function refitIfAuto() { if (autoFit) fit(true); }

function setupPanZoom() {
  viewport.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = viewport.getBoundingClientRect();
    const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
    if (e.ctrlKey || !e.shiftKey) zoomBy(Math.exp(-dy * 0.0016), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  let start = null;
  viewport.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    dragMoved = false;
    start = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, id: e.pointerId };
  });
  window.addEventListener('pointermove', (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x; const dy = e.clientY - start.y;
    if (!dragMoved && Math.hypot(dx, dy) < 5) return;
    if (!dragMoved) { dragMoved = true; viewport.classList.add('panning'); viewport.setPointerCapture?.(e.pointerId); }
    view.x = start.vx + dx; view.y = start.vy + dy;
    autoFit = false;
    apply(false);
  });
  const end = () => {
    if (!start) return;
    start = null;
    viewport.classList.remove('panning');
    setTimeout(() => { dragMoved = false; }, 0);
  };
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}

export function deskCount() { return desks.size; }
export function hasBlock(pid) { return blocks.has(pid); }
export { esc };
