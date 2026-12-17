#!/usr/bin/env node
// AgentWorkroom — Team ALPHA floor UI dev server.
// Serves ../ (the static UI) and a synthetic, contract-shaped live feed:
//   GET /api/floor, GET /api/agents/:id, GET /api/health, WS /ws
// Zero dependencies (WebSocket handshake + framing implemented inline).
// All data is invented. Nothing here reads any real transcript.
//
//   node dev/mock-server.mjs [--port 4791] [--agents 20] [--empty] [--flaky] [--seed 7]
//
//   --agents N   target number of live agents (sessions + subagents), e.g. 100
//   --empty[=S]  start with an empty floor; agents arrive after S seconds (default 20)
//   --flaky      drop every WS connection every ~25 s (exercise reconnect)
//   --frozen     generate the floor but do not animate it (stable screenshots)

import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return def;
  const a = argv[i];
  if (a.includes('=')) return a.split('=').slice(1).join('=');
  const nx = argv[i + 1];
  return nx && !nx.startsWith('--') ? nx : true;
};
const PORT = Number(arg('port', process.env.AGENTWORKROOM_PORT || 4791));
const TARGET = Number(arg('agents', 20));
const EMPTY_ARG = arg('empty', false);
const EMPTY = !!EMPTY_ARG;
const EMPTY_S = EMPTY_ARG === true ? 20 : Number(EMPTY_ARG) || 20;
const FLAKY = !!arg('flaky', false);
const FROZEN = !!arg('frozen', false);
let seed = Number(arg('seed', 7));

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ---------- deterministic-ish RNG ----------
function rnd() {
  // mulberry32
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const between = (a, b) => a + rnd() * (b - a);
const ibetween = (a, b) => Math.floor(between(a, b + 1));
const chance = (p) => rnd() < p;
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const shortId = () => randomUUID();

// ---------- synthetic world ----------
const PROJECT_DEFS = [
  { name: 'aurora-api', branch: 'feat/pagination' },
  { name: 'pixel-forge', branch: 'main' },
  { name: 'ledger-sync', branch: 'fix/rounding-drift' },
  { name: 'docs-site', branch: 'main' },
  { name: 'wasm-raytracer', branch: 'perf/bvh' },
  { name: 'infra-terraform', branch: 'chore/provider-bump' },
  { name: 'mobile-checkout', branch: 'release/3.2' },
  { name: 'search-indexer', branch: 'feat/vector-shards' },
  { name: 'design-tokens', branch: 'main' },
  { name: 'telemetry-gateway', branch: 'feat/otlp' },
  { name: 'cli-toolkit', branch: 'refactor/args' },
  { name: 'game-of-life-gpu', branch: 'main' },
];

const VENDORS = {
  claude: {
    weight: 0.6,
    models: [['claude-opus-4-5', 200000], ['claude-sonnet-4-5', 200000], ['claude-haiku-4-5', 200000]],
    entry: ['cli', 'cli', 'claude-desktop', 'sdk'],
    version: '2.1.12',
    effort: ['low', 'medium', 'high', 'high', 'xhigh'],
    perm: ['default', 'acceptEdits', 'plan', 'bypassPermissions'],
    tools: ['Bash', 'Bash', 'Read', 'Read', 'Read', 'Edit', 'Edit', 'Write', 'Grep', 'Glob', 'TodoWrite', 'WebFetch', 'WebSearch', 'mcp__github__create_pull_request', 'mcp__playwright__browser_snapshot'],
    agentTool: 'Agent',
    price: { in: 3 / 1e6, out: 15 / 1e6, cr: 0.3 / 1e6, cw: 3.75 / 1e6 },
  },
  codex: {
    weight: 0.25,
    models: [['gpt-5.1-codex', 272000], ['gpt-5.1-codex-mini', 272000]],
    entry: ['codex-cli', 'codex-vscode'],
    version: '0.64.0',
    effort: ['low', 'medium', 'high'],
    perm: ['on-request', 'never', 'untrusted'],
    tools: ['shell', 'shell', 'shell', 'apply_patch', 'apply_patch', 'update_plan', 'view_image'],
    agentTool: 'spawn_agent',
    price: { in: 1.25 / 1e6, out: 10 / 1e6, cr: 0.125 / 1e6, cw: 0 },
  },
  gemini: {
    weight: 0.15,
    models: [['gemini-2.5-pro', 1048576], ['gemini-2.5-flash', 1048576]],
    entry: ['gemini-cli'],
    version: '0.18.2',
    effort: [undefined],
    perm: ['default', 'auto_edit', 'yolo'],
    tools: ['run_shell_command', 'read_file', 'read_file', 'replace', 'write_file', 'glob', 'search_file_content', 'google_web_search'],
    agentTool: null,
    price: { in: 1.25 / 1e6, out: 10 / 1e6, cr: 0.31 / 1e6, cw: 0 },
  },
};

const TITLES = [
  'Fix flaky auth integration tests', 'Add cursor pagination to /orders', 'Refactor render loop into systems',
  'Migrate config loader to zod', 'Investigate memory leak in worker pool', 'Write ADR for event sourcing',
  'Bump providers and fix plan drift', 'Port shader to WGSL', 'Add retry with jitter to sync client',
  'Tidy up README and examples', 'Implement dark mode tokens', 'Speed up cold start by 30%',
  'Triage failing CI on windows', 'Add OTLP exporter', 'Split monolith routes file', 'Draft release notes 3.2',
  'Replace moment with Temporal', 'Profile BVH build', 'Harden input validation', 'Add e2e checkout test',
];
const SUB_TYPES = ['Explore', 'Explore', 'general-purpose', 'Plan', 'code-reviewer', 'test-runner'];
const SUB_DESCS = [
  'Find all usages of parseConfig', 'Review migration plan for gaps', 'Locate flaky test sources',
  'Map the routing layer', 'Survey error handling patterns', 'Check bundle size regressions',
  'Audit dependency licenses', 'Summarise open TODOs', 'Trace the auth token refresh path',
  'Compare two caching strategies', 'Search for N+1 queries', 'Verify Windows path handling',
];
const FILES = [
  'src/server.ts', 'src/routes/orders.ts', 'src/routes/users.ts', 'src/lib/config.ts', 'src/lib/retry.ts',
  'src/render/loop.ts', 'src/render/shader.wgsl', 'test/auth.spec.ts', 'test/e2e/checkout.spec.ts',
  'package.json', 'README.md', 'docs/adr/0007-event-sourcing.md', 'infra/main.tf', 'infra/providers.tf',
  'src/workers/pool.ts', 'src/sync/client.ts', 'src/tokens/colors.json', 'Cargo.toml', 'src/bvh.rs',
];
const COMMANDS = [
  'npm test -- --run', 'npm run build', 'git status --short', 'git diff --stat', 'pnpm lint --fix',
  'cargo bench --bench bvh', 'terraform plan -out=tfplan', 'node scripts/seed.mjs', 'npx tsc --noEmit',
  'rg -n "TODO" src', 'npm run e2e -- --project=chromium', 'go test ./...', 'python -m pytest -x -q',
];
const PATTERNS = ['parseConfig\\(', 'TODO|FIXME', '**/*.spec.ts', 'useEffect', 'class .*Pool', 'src/**/*.wgsl'];
const URLS = ['https://developer.mozilla.org/en-US/docs/Web/API/WebSocket', 'zod discriminated union', 'terraform aws provider 6 changelog', 'WGSL storage buffer alignment'];
const TEXTS = [
  'I found the root cause: the retry loop never resets its backoff.', 'Tests pass locally; running the full suite now.',
  'The plan is ready. Want me to proceed with step 2?', 'I need your call on whether to keep the legacy endpoint.',
  'Refactor done. 14 files changed, no behaviour change.', 'Two approaches are viable; summarising trade-offs.',
];
const PROMPTS = [
  'yes go ahead', 'can you also add a test for the empty case?', 'keep the old API for now', 'looks good, commit it',
  'try the second approach', 'what failed?',
];

function toolSummary(vendor, name) {
  if (/^(Bash|shell|run_shell_command)$/.test(name)) return pick(COMMANDS);
  if (/^(Read|Edit|Write|read_file|write_file|replace|apply_patch)$/.test(name)) return pick(FILES);
  if (/^(Grep|Glob|glob|search_file_content)$/.test(name)) return pick(PATTERNS);
  if (/^(WebFetch|WebSearch|google_web_search)$/.test(name)) return pick(URLS);
  if (name === 'TodoWrite' || name === 'update_plan') return `${ibetween(3, 7)} items, ${ibetween(0, 3)} done`;
  if (name.startsWith('mcp__')) { const [, s, t] = name.split('__'); return `${s} › ${t}`; }
  if (name === 'view_image') return 'screenshots/before.png';
  return name;
}

const projects = new Map(); // id -> Project
const agents = new Map(); // id -> Agent (+ private _sim)
const events = new Map(); // agentId -> AgentEvent[]
let seq = 0;
const projectOrder = [];

function projectFor(def) {
  const path = `d:/development/${def.name}`;
  if (!projects.has(path)) {
    projects.set(path, { id: path, name: def.name, path: `D:\\Development\\${def.name}`, gitBranch: def.branch, agentIds: [], activeCount: 0, lastActivity: iso() });
    projectOrder.push(path);
    broadcastProject(projects.get(path));
  }
  return projects.get(path);
}

function pickVendor() {
  const r = rnd(); let acc = 0;
  for (const [v, d] of Object.entries(VENDORS)) { acc += d.weight; if (r < acc) return v; }
  return 'claude';
}

function newAgent({ vendor, kind, parent, project, startStatus }) {
  const V = VENDORS[vendor];
  const [model, limit] = parent ? [parent.model, parent.contextLimit] : pick(V.models);
  const sessionId = parent ? parent.sessionId : shortId();
  const sub = kind === 'subagent';
  const agentType = sub ? pick(SUB_TYPES) : undefined;
  const id = sub ? `${vendor}:${sessionId}:a${shortId().slice(0, 12).replace(/-/g, '')}` : `${vendor}:${sessionId}`;
  const now = Date.now();
  const ctx = ibetween(14000, 60000);
  const a = {
    id, vendor, kind, sessionId, projectId: project.id,
    parentId: sub ? parent.id : undefined,
    title: sub ? pick(SUB_DESCS) : pick(TITLES),
    agentType, description: sub ? undefined : undefined,
    model, effort: sub ? parent.effort : pick(V.effort), entrypoint: sub ? parent.entrypoint : pick(V.entry),
    version: V.version, permissionMode: sub ? parent.permissionMode : pick(V.perm),
    gitBranch: project.gitBranch,
    worktree: !sub && chance(0.15) ? `${project.path}\\.claude\\worktrees\\${shortId().slice(0, 6)}` : undefined,
    status: startStatus || 'thinking', statusSince: iso(now - ibetween(0, 20) * 1000),
    currentTool: undefined, lastText: undefined, lastUserPrompt: sub ? undefined : pick(PROMPTS),
    startedAt: iso(now - ibetween(30, sub ? 300 : 5400) * 1000), lastActivity: iso(now),
    counts: { turns: sub ? 1 : ibetween(1, 30), toolCalls: ibetween(0, 120), errors: ibetween(0, 2), compactions: chance(0.1) ? 1 : 0, subagents: 0 },
    tools: {},
    tokens: { input: ibetween(2000, 40000), output: ibetween(2000, 90000), cacheRead: ibetween(50000, 4e6), cacheWrite: ibetween(5000, 200000), thinking: ibetween(0, 30000) },
    contextTokens: ctx, contextLimit: limit, costUSD: 0,
    filesTouched: [],
    source: vendor === 'claude' ? pick(['transcript', 'both']) : 'transcript',
    _sim: { next: Date.now() + between(500, 4000), steps: sub ? ibetween(5, 18) : 0, waitingOn: null, doneAt: 0 },
  };
  if (sub) a.description = a.title;
  // seed a plausible histogram
  for (let i = 0; i < a.counts.toolCalls; i++) { const t = pick(V.tools); a.tools[t] = (a.tools[t] || 0) + 1; }
  for (let i = 0; i < ibetween(0, 8); i++) touch(a, pick(FILES));
  recost(a);
  agents.set(id, a);
  if (!project.agentIds.includes(id)) project.agentIds.push(id);
  if (parent) parent.counts.subagents++;
  return a;
}

function touch(a, f) {
  const i = a.filesTouched.indexOf(f);
  if (i >= 0) a.filesTouched.splice(i, 1);
  a.filesTouched.unshift(f);
  if (a.filesTouched.length > 50) a.filesTouched.length = 50;
}

function recost(a) {
  const p = VENDORS[a.vendor]?.price || VENDORS.claude.price;
  const t = a.tokens;
  a.costUSD = +(t.input * p.in + (t.output + t.thinking) * p.out + t.cacheRead * p.cr + t.cacheWrite * p.cw).toFixed(4);
}

function publicAgent(a) {
  const { _sim, ...rest } = a;
  return rest;
}

function pushEvent(a, kind, summary, tool) {
  const ev = { seq: ++seq, ts: iso(), agentId: a.id, kind, summary: String(summary).slice(0, 200) };
  if (tool) ev.tool = tool;
  let list = events.get(a.id);
  if (!list) events.set(a.id, (list = []));
  list.push(ev);
  if (list.length > 300) list.splice(0, list.length - 300);
  broadcast({ t: 'event', event: ev });
  return ev;
}

const REASONS = ['turn_end', 'turn_end', 'turn_end', 'permission', 'question', 'plan'];
const REASON_DETAIL = { permission: 'permission prompt: Bash', question: 'asked you a question', plan: 'plan awaiting approval' };
function setStatus(a, status) {
  if (a.status !== status) {
    a.status = status;
    a.statusSince = iso();
    // contract extensions: why is it your move?
    if (status === 'waiting_user') {
      a.waitingReason = a.kind === 'subagent' ? 'turn_end' : pick(REASONS);
      a.statusDetail = REASON_DETAIL[a.waitingReason];
      if (!a.statusDetail) delete a.statusDetail;
    } else { delete a.waitingReason; delete a.statusDetail; }
    a.statusSource = 'transcript';
  }
  a.lastActivity = iso();
  dirty.add(a.id);
}

// ---------- state machine ----------
let tokenWindow = []; // [ts, tokens]
let toolWindow = []; // ts
let costToday = 0;

function addTokens(a, inp, out, cr, cw, th) {
  a.tokens.input += inp; a.tokens.output += out; a.tokens.cacheRead += cr; a.tokens.cacheWrite += cw; a.tokens.thinking += th;
  const before = a.costUSD;
  recost(a);
  costToday += a.costUSD - before;
  tokenWindow.push([Date.now(), inp + out + cr + cw + th]);
  a.contextTokens = Math.min(a.contextLimit, (a.contextTokens || 0) + inp + cw + Math.round(out * 0.6));
  if (a.contextTokens > a.contextLimit * 0.86) {
    a.counts.compactions++;
    pushEvent(a, 'compact', `Context compacted ${fmtK(a.contextTokens)} → ${fmtK(Math.round(a.contextLimit * 0.18))}`);
    a.contextTokens = Math.round(a.contextLimit * 0.18);
  }
}
const fmtK = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

function step(a, now) {
  const s = a._sim;
  if (now < s.next) return;
  const V = VENDORS[a.vendor];
  const sub = a.kind === 'subagent';
  switch (a.status) {
    case 'thinking': {
      addTokens(a, ibetween(200, 3000), ibetween(80, 1800), ibetween(8000, 90000), ibetween(0, 6000), a.vendor === 'claude' ? ibetween(0, 1500) : 0);
      if (sub && s.steps <= 0) {
        a.lastText = pick(TEXTS);
        pushEvent(a, 'text', a.lastText);
        setStatus(a, 'done');
        s.doneAt = now;
        const parent = agents.get(a.parentId);
        if (parent) pushEvent(parent, 'subagent_end', `${a.agentType}: ${a.title}`);
        return;
      }
      const r = rnd();
      if (r < 0.035) {
        a.counts.errors++;
        pushEvent(a, 'tool_error', pick(['API error: overloaded (529), retrying', 'Command exited with code 1', 'Edit failed: old_string not found']));
        setStatus(a, 'error');
        s.next = now + between(2500, 7000);
        return;
      }
      if (!sub && r < 0.17) {
        a.lastText = pick(TEXTS);
        a.counts.turns++;
        pushEvent(a, 'text', a.lastText);
        pushEvent(a, 'turn_end', 'Turn ended — waiting for input');
        setStatus(a, 'waiting_user');
        s.next = now + between(6000, 45000);
        return;
      }
      // spawn a subagent?
      const liveSubs = [...agents.values()].filter((x) => x.parentId === a.id && x.status !== 'done').length;
      if (!sub && V.agentTool && liveSubs < 6 && agents.size < TARGET * 1.15 && chance(0.12)) {
        const child = newAgent({ vendor: a.vendor, kind: 'subagent', parent: a, project: projects.get(a.projectId) });
        startTool(a, V.agentTool, `${child.agentType}: ${child.title}`);
        s.waitingOn = child.id;
        pushEvent(a, 'subagent_start', `${child.agentType}: ${child.title}`, V.agentTool);
        pushEvent(child, 'prompt', child.title);
        broadcastAgent(child);
        child._sim.next = now + between(400, 1500);
        s.next = now + 1500; // re-checked until the child is done
        return;
      }
      const tool = pick(V.tools);
      startTool(a, tool, toolSummary(a.vendor, tool));
      s.next = now + (/Bash|shell|run_shell/.test(tool) ? between(1500, 11000) : between(500, 3500));
      return;
    }
    case 'tool': {
      if (s.waitingOn) {
        const c = agents.get(s.waitingOn);
        if (c && c.status !== 'done') { s.next = now + 800; return; }
        s.waitingOn = null;
      }
      const t = a.currentTool;
      if (t) {
        if (/Read|Edit|Write|read_file|write_file|replace|apply_patch/.test(t.name)) touch(a, t.summary);
        pushEvent(a, 'tool_end', `${t.name} ✓ ${t.summary}`, t.name);
      }
      a.currentTool = undefined;
      if (sub) s.steps--;
      setStatus(a, 'thinking');
      s.next = now + between(1200, 5500);
      return;
    }
    case 'waiting_user': {
      if (sub) { setStatus(a, 'thinking'); return; }
      if (chance(0.2)) { setStatus(a, 'idle'); s.next = now + between(15000, 60000); return; }
      a.lastUserPrompt = pick(PROMPTS);
      pushEvent(a, 'prompt', a.lastUserPrompt);
      setStatus(a, 'thinking');
      s.next = now + between(1500, 5000);
      return;
    }
    case 'idle': {
      if (chance(0.35)) {
        setStatus(a, 'done');
        pushEvent(a, 'status', 'Session ended');
        s.doneAt = now;
        return;
      }
      a.lastUserPrompt = pick(PROMPTS);
      pushEvent(a, 'prompt', a.lastUserPrompt);
      setStatus(a, 'thinking');
      s.next = now + between(1500, 5000);
      return;
    }
    case 'error': {
      pushEvent(a, 'status', 'Retrying after error');
      setStatus(a, 'thinking');
      s.next = now + between(1500, 4000);
      return;
    }
    case 'done':
      return;
  }
}

function startTool(a, name, summary) {
  a.currentTool = { name, summary, startedAt: iso() };
  a.tools[name] = (a.tools[name] || 0) + 1;
  a.counts.toolCalls++;
  toolWindow.push(Date.now());
  pushEvent(a, 'tool_start', `${name}: ${summary}`, name);
  setStatus(a, 'tool');
}

function spawnSession(now, status) {
  const pdef = pick(PROJECT_DEFS.slice(0, Math.max(3, Math.min(PROJECT_DEFS.length, Math.round(TARGET / 3.3)))));
  const project = projectFor(pdef);
  const a = newAgent({ vendor: pickVendor(), kind: 'session', project, startStatus: status });
  pushEvent(a, 'prompt', a.title);
  a._sim.next = now + between(800, 3000);
  return a;
}

function removeAgent(a) {
  agents.delete(a.id);
  events.delete(a.id);
  const p = projects.get(a.projectId);
  if (p) {
    p.agentIds = p.agentIds.filter((x) => x !== a.id);
    if (!p.agentIds.length) {
      projects.delete(p.id);
      projectOrder.splice(projectOrder.indexOf(p.id), 1);
      broadcast({ t: 'project_removed', id: p.id });
    } else dirtyProjects.add(p.id);
  }
  broadcast({ t: 'agent_removed', id: a.id });
}

function seedWorld() {
  const now = Date.now();
  const statuses = ['thinking', 'tool', 'tool', 'waiting_user', 'idle', 'thinking'];
  while (agents.size < TARGET * 0.8) {
    const st = pick(statuses);
    const a = spawnSession(now, st === 'tool' ? 'thinking' : st);
    if (st === 'tool') startTool(a, pick(VENDORS[a.vendor].tools), '');
    if (a.currentTool) a.currentTool.summary = toolSummary(a.vendor, a.currentTool.name);
    if (st === 'waiting_user') { a.lastText = pick(TEXTS); a.status = 'thinking'; setStatus(a, 'waiting_user'); }
    // seed a short history so desk tickers have something to show from the first frame
    { const T = VENDORS[a.vendor].tools; pushEvent(a, 'prompt', pick(PROMPTS)); const t1 = pick(T); pushEvent(a, 'tool_start', t1 + ': ' + toolSummary(a.vendor, t1), t1); pushEvent(a, 'tool_end', t1, t1); pushEvent(a, 'text', pick(TEXTS)); }
    const V = VENDORS[a.vendor];
    if (V.agentTool && chance(0.45)) {
      const k = ibetween(1, chance(0.25) ? 5 : 3);
      for (let i = 0; i < k && agents.size < TARGET; i++) {
        const c = newAgent({ vendor: a.vendor, kind: 'subagent', parent: a, project: projects.get(a.projectId), startStatus: pick(['thinking', 'thinking', 'done']) });
        if (c.status === 'done') c._sim.doneAt = now - 2000;
        else if (chance(0.5)) { startTool(c, pick(V.tools), ''); c.currentTool.summary = toolSummary(c.vendor, c.currentTool.name); }
      }
      a.currentTool = { name: V.agentTool, summary: 'Delegated to subagents', startedAt: iso(now - 15000) };
      a.status = 'tool';
      a._sim.waitingOn = [...agents.values()].find((x) => x.parentId === a.id && x.status !== 'done')?.id || null;
    }
  }
  seq += 0;
}

// ---------- stats / snapshot ----------
function computeProjects() {
  for (const p of projects.values()) {
    let active = 0; let last = 0;
    for (const id of p.agentIds) {
      const a = agents.get(id);
      if (!a) continue;
      if (a.status !== 'idle' && a.status !== 'done') active++;
      last = Math.max(last, Date.parse(a.lastActivity));
    }
    p.activeCount = active;
    if (last) p.lastActivity = iso(last);
  }
}

function stats() {
  const now = Date.now();
  tokenWindow = tokenWindow.filter(([t]) => now - t < 60000);
  toolWindow = toolWindow.filter((t) => now - t < 60000);
  const byVendor = {}; const byStatus = {};
  let active = 0;
  const activeProjects = new Set();
  for (const a of agents.values()) {
    byVendor[a.vendor] = (byVendor[a.vendor] || 0) + 1;
    byStatus[a.status] = (byStatus[a.status] || 0) + 1;
    if (a.status !== 'idle' && a.status !== 'done') { active++; activeProjects.add(a.projectId); }
  }
  return {
    agentsTotal: agents.size, agentsActive: active, projectsActive: activeProjects.size,
    tokensPerMin: tokenWindow.reduce((s, [, n]) => s + n, 0), toolCallsPerMin: toolWindow.length,
    costUSDToday: +costToday.toFixed(2), byVendor, byStatus,
  };
}

function floor() {
  computeProjects();
  return {
    projects: projectOrder.map((id) => projects.get(id)).filter(Boolean),
    agents: [...agents.values()].map(publicAgent),
    stats: stats(),
    generatedAt: iso(),
    idleAfterS: 120,
    recentEvents: [...events.values()].flatMap((l) => l.slice(-4)),
  };
}

// ---------- WS ----------
const clients = new Set();
const dirty = new Set();
const dirtyProjects = new Set();

function wsFrame(str) {
  const payload = Buffer.from(str);
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.from([0x81, len]); }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}
function broadcast(msg) {
  if (!clients.size) return;
  const buf = wsFrame(JSON.stringify(msg));
  for (const c of clients) if (!c.destroyed) c.write(buf);
}
function broadcastAgent(a) { broadcast({ t: 'agent', agent: publicAgent(a) }); }
function broadcastProject(p) { broadcast({ t: 'project', project: p }); }

function handleUpgrade(req, socket) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  clients.add(socket);
  socket.write(wsFrame(JSON.stringify({ t: 'snapshot', floor: floor() })));
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const op = buf[0] & 0x0f;
      let len = buf[1] & 0x7f; let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const masked = buf[1] & 0x80;
      const total = off + (masked ? 4 : 0) + len;
      if (buf.length < total) return;
      let payload = buf.subarray(off + (masked ? 4 : 0), total);
      if (masked) { const m = buf.subarray(off, off + 4); payload = Buffer.from(payload.map((b, i) => b ^ m[i % 4])); }
      buf = buf.subarray(total);
      if (op === 0x8) { try { socket.end(Buffer.from([0x88, 0])); } catch {} clients.delete(socket); return; }
      if (op === 0x9) socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
    }
  });
  const drop = () => clients.delete(socket);
  socket.on('close', drop); socket.on('error', drop); socket.on('end', drop);
}

// ---------- HTTP ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const started = Date.now();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  if (url.pathname === '/api/floor') return json(200, floor());
  if (url.pathname === '/api/health') return json(200, { ok: true, uptimeS: Math.round((Date.now() - started) / 1000), sources: [{ vendor: 'mock', root: '(synthetic)', ok: true, filesWatched: agents.size }] });
  const m = url.pathname.match(/^\/api\/agents\/(.+)$/);
  if (m) {
    const a = agents.get(decodeURIComponent(m[1]));
    if (!a) return json(404, { error: 'not found' });
    return json(200, { ...publicAgent(a), events: events.get(a.id) || [] });
  }
  if (req.method === 'POST' && url.pathname === '/hook/claude') { res.writeHead(204); return res.end(); }
  // static
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = normalize(join(WEB_ROOT, p));
  if (!file.startsWith(WEB_ROOT)) { res.writeHead(403); return res.end(); }
  try {
    const st = await stat(file);
    if (!st.isFile()) throw new Error();
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(await readFile(file));
  } catch { res.writeHead(404); res.end('not found'); }
});
server.on('upgrade', handleUpgrade);

// ---------- loop ----------
function tick() {
  const now = Date.now();
  for (const a of [...agents.values()]) {
    if (a.status === 'done') {
      if (a._sim.doneAt && now - a._sim.doneAt > (a.kind === 'subagent' ? 22000 : 30000)) {
        // a session only leaves once its subagents are gone
        const kids = [...agents.values()].some((x) => x.parentId === a.id);
        if (!kids) removeAgent(a);
      }
      continue;
    }
    step(a, now);
  }
  // keep the floor populated
  const live = [...agents.values()].filter((a) => a.status !== 'done').length;
  if (seeded && live < TARGET * 0.85 && chance(0.25)) {
    const a = spawnSession(now);
    broadcastAgent(a);
  }
  // flush coalesced upserts
  for (const id of dirty) {
    const a = agents.get(id);
    if (a) { broadcastAgent(a); dirtyProjects.add(a.projectId); }
  }
  dirty.clear();
  if (dirtyProjects.size) {
    computeProjects();
    for (const id of dirtyProjects) { const p = projects.get(id); if (p) broadcastProject(p); }
    dirtyProjects.clear();
  }
}

let seeded = !EMPTY;
if (!EMPTY) seedWorld();
else setTimeout(() => { seeded = true; seedWorld(); for (const a of agents.values()) broadcastAgent(a); computeProjects(); for (const p of projects.values()) broadcastProject(p); }, EMPTY_S * 1000);

if (!FROZEN) setInterval(tick, 250);
setInterval(() => broadcast({ t: 'stats', stats: stats() }), 1000);
if (FLAKY) setInterval(() => { for (const c of clients) c.destroy(); clients.clear(); }, 25000);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock] AgentWorkroom floor UI on http://127.0.0.1:${PORT}/  (target ${TARGET} agents${EMPTY ? ', empty start' : ''}${FLAKY ? ', flaky ws' : ''}${FROZEN ? ', frozen' : ''})`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
