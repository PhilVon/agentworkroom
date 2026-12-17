// Floor layout. Two levels, both "sticky" so the floor never reshuffles under you:
//
//  1. Inside a cubicle block, desks sit on a grid. A *pod* is one session plus its
//     subagents: the parent desk at the pod's left, subagent desks attached to its
//     right (SUB_COLS wide, wrapping into extra rows). Pods remember their grid origin;
//     a new pod takes the first free spot (including holes left by departed pods).
//     Subagents remember their seat index inside the pod; freed seats are reused.
//  2. Blocks are packed on the floor with a skyline (bottom-left) packer in stable
//     first-seen order. The packing width is chosen to best fill the viewport and only
//     changes with hysteresis, so growth nudges neighbours but never shuffles them.

export const DESK_W = 188;
export const DESK_H = 174;
export const GAP = 14; // gap between desk cells (inside a pod the plate bridges it)
export const CX = DESK_W + GAP;
export const CY = DESK_H + GAP;
export const PAD = 16;
export const HEAD = 58; // nameplate band at the top of a block
export const AISLE = 40; // floor aisle between blocks
export const SUB_COLS = 3;
const MAX_COLS = 9;

const podSeatMem = new Map(); // rootId → Map(subId → seatIdx)
const blockMem = new Map(); // projectId → { cols, origins: Map(rootId → {c,r}) }
let floorWidthMem = 0;

export function resetSticky() {
  podSeatMem.clear();
  blockMem.clear();
  floorWidthMem = 0;
}

/**
 * @param {Array<{id:string, order:number, pods:Array<{rootId:string, order:number, subs:Array<{id:string, order:number}>}>}>} projects
 * @param {{w:number,h:number}} view
 */
export function computeLayout(projects, view) {
  const blocks = [];
  const liveRoots = new Set();
  const liveProjects = new Set();

  for (const proj of projects.slice().sort((a, b) => a.order - b.order)) {
    liveProjects.add(proj.id);
    const pods = proj.pods.slice().sort((a, b) => a.order - b.order).map((p) => {
      liveRoots.add(p.rootId);
      return shapePod(p);
    });
    blocks.push(placeBlock(proj.id, pods));
  }
  // forget departed things so the memory cannot grow without bound
  for (const k of podSeatMem.keys()) if (!liveRoots.has(k)) podSeatMem.delete(k);
  for (const k of blockMem.keys()) if (!liveProjects.has(k)) blockMem.delete(k);

  const packed = packFloor(blocks, view);
  return packed;
}

function shapePod(p) {
  let seats = podSeatMem.get(p.rootId);
  if (!seats) podSeatMem.set(p.rootId, (seats = new Map()));
  const present = new Set(p.subs.map((s) => s.id));
  for (const id of seats.keys()) if (!present.has(id)) seats.delete(id);
  const used = new Set(seats.values());
  for (const s of p.subs.slice().sort((a, b) => a.order - b.order)) {
    if (seats.has(s.id)) continue;
    let i = 0;
    while (used.has(i)) i++;
    seats.set(s.id, i);
    used.add(i);
  }
  const n = used.size ? Math.max(...used) + 1 : 0;
  const w = 1 + Math.min(n, SUB_COLS);
  const h = Math.max(1, Math.ceil(n / SUB_COLS));
  const subSeats = [];
  for (const [id, idx] of seats) subSeats.push({ id, c: 1 + (idx % SUB_COLS), r: Math.floor(idx / SUB_COLS) });
  return { rootId: p.rootId, w, h, subSeats, subs: p.subs };
}

function placeBlock(projectId, pods) {
  let mem = blockMem.get(projectId);
  const desks = pods.reduce((s, p) => s + p.w * p.h, 0);
  const maxPodW = pods.reduce((m, p) => Math.max(m, p.w), 1);
  const needed = Math.min(MAX_COLS, Math.max(maxPodW, Math.round(Math.sqrt(desks * 1.7))));
  if (!mem) blockMem.set(projectId, (mem = { cols: needed, origins: new Map() }));
  if (needed > mem.cols || needed < mem.cols - 2 || maxPodW > mem.cols) {
    mem.cols = Math.max(needed, maxPodW);
    mem.origins.clear();
  }
  const cols = mem.cols;
  const occ = new Set();
  const fits = (c, r, w, h) => {
    if (c < 0 || c + w > cols) return false;
    for (let y = r; y < r + h; y++) for (let x = c; x < c + w; x++) if (occ.has(x + ',' + y)) return false;
    return true;
  };
  const take = (c, r, w, h) => { for (let y = r; y < r + h; y++) for (let x = c; x < c + w; x++) occ.add(x + ',' + y); };

  const placed = new Map();
  // pass 1: pods keep their remembered spot when they still fit
  for (const p of pods) {
    const o = mem.origins.get(p.rootId);
    if (o && fits(o.c, o.r, p.w, p.h)) { take(o.c, o.r, p.w, p.h); placed.set(p.rootId, o); }
  }
  // pass 2: newcomers (and pods that outgrew their spot) take the first free spot
  for (const p of pods) {
    if (placed.has(p.rootId)) continue;
    let spot = null;
    for (let r = 0; !spot; r++) for (let c = 0; c + p.w <= cols && !spot; c++) if (fits(c, r, p.w, p.h)) spot = { c, r };
    take(spot.c, spot.r, p.w, p.h);
    placed.set(p.rootId, spot);
  }
  // Too sparse after departures? Repack once (top-left), accepting a one-off move.
  let rows = 0;
  for (const p of pods) rows = Math.max(rows, placed.get(p.rootId).r + p.h);
  if (pods.length && desks < cols * rows * 0.45 && rows > 2) {
    mem.origins.clear();
    return placeBlock(projectId, pods);
  }
  mem.origins = placed;

  let usedCols = 1;
  for (const p of pods) usedCols = Math.max(usedCols, placed.get(p.rootId).c + p.w);
  const widthCols = Math.max(usedCols, Math.min(cols, 2));
  const outPods = [];
  const seats = new Map(); // agentId → {x, y, rootId, isRoot}
  for (const p of pods) {
    const o = placed.get(p.rootId);
    const px = PAD + o.c * CX;
    const py = HEAD + PAD + o.r * CY;
    outPods.push({ rootId: p.rootId, x: px, y: py, w: p.w * CX - GAP, h: p.h * CY - GAP, cols: p.w, rows: p.h, hasSubs: p.subSeats.length > 0 });
    seats.set(p.rootId, { x: px, y: py, rootId: p.rootId, isRoot: true });
    for (const s of p.subSeats) seats.set(s.id, { x: px + s.c * CX, y: py + s.r * CY, rootId: p.rootId, isRoot: false });
  }
  return {
    id: projectId,
    w: PAD * 2 + widthCols * CX - GAP,
    h: HEAD + PAD * 2 + Math.max(1, rows) * CY - GAP,
    pods: outPods,
    seats,
  };
}

function skyline(blocks, W) {
  // segments: [{x, w, y}] covering [0, W)
  let sky = [{ x: 0, w: W, y: 0 }];
  const out = new Map();
  let maxX = 0; let maxY = 0;
  for (const b of blocks) {
    const bw = b.w + AISLE; const bh = b.h + AISLE;
    let best = null;
    for (let i = 0; i < sky.length; i++) {
      const x = sky[i].x;
      if (x + bw > W + 0.5 && x !== 0) continue;
      let y = 0; let j = i; let span = 0;
      while (span < bw && j < sky.length) { y = Math.max(y, sky[j].y); span += sky[j].w; j++; }
      if (span < bw && x !== 0) continue;
      if (!best || y < best.y - 0.5 || (Math.abs(y - best.y) <= 0.5 && x < best.x)) best = { x, y };
    }
    out.set(b.id, { x: best.x, y: best.y });
    maxX = Math.max(maxX, best.x + b.w); maxY = Math.max(maxY, best.y + b.h);
    // raise skyline over [best.x, best.x + bw)
    const x0 = best.x; const x1 = best.x + bw; const ny = best.y + bh;
    const next = [];
    for (const s of sky) {
      const s0 = s.x; const s1 = s.x + s.w;
      if (s1 <= x0 || s0 >= x1) { next.push(s); continue; }
      if (s0 < x0) next.push({ x: s0, w: x0 - s0, y: s.y });
      if (s1 > x1) next.push({ x: x1, w: s1 - x1, y: s.y });
    }
    next.push({ x: x0, w: Math.max(bw, 0), y: ny });
    next.sort((a, b) => a.x - b.x);
    // merge neighbours with equal height
    sky = [];
    for (const s of next) {
      const last = sky[sky.length - 1];
      if (last && Math.abs(last.y - s.y) < 0.5 && Math.abs(last.x + last.w - s.x) < 0.5) last.w += s.w;
      else sky.push({ ...s });
    }
  }
  return { pos: out, width: maxX, height: maxY };
}

function packFloor(blocks, view) {
  if (!blocks.length) return { blocks: [], width: 0, height: 0 };
  const vw = Math.max(320, view.w - 48); const vh = Math.max(240, view.h - 48);
  const R = vw / vh;
  const area = blocks.reduce((s, b) => s + (b.w + AISLE) * (b.h + AISLE), 0);
  const minW = blocks.reduce((m, b) => Math.max(m, b.w + AISLE), 0);
  const score = (W) => {
    const r = skyline(blocks, W);
    return { W, r, k: Math.min(vw / Math.max(1, r.width), vh / Math.max(1, r.height)) };
  };
  let best = null;
  for (const f of [0.75, 0.9, 1, 1.12, 1.25, 1.4, 1.6, 1.85, 2.2]) {
    const W = Math.max(minW, Math.sqrt(area * R) * f);
    const s = score(W);
    if (!best || s.k > best.k * 1.001) best = s;
  }
  // hysteresis: keep the previous packing width unless the new one is clearly better
  if (floorWidthMem >= minW) {
    const prev = score(floorWidthMem);
    if (prev.k >= best.k * 0.86) best = prev;
  }
  floorWidthMem = best.W;
  const out = blocks.map((b) => ({ ...b, ...best.r.pos.get(b.id) }));
  return { blocks: out, width: best.r.width, height: best.r.height };
}
