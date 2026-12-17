#!/usr/bin/env node
// Team BRAVO — synthetic contract feed + static server for developing the floor UI.
// Plain Node ≥ 22, zero dependencies (tiny RFC 6455 server-push WebSocket built in).
// All data is SYNTHETIC. Serves ../ (the UI) and implements /api/floor, /api/agents/:id,
// /api/health, POST /hook/claude and /ws exactly per docs/02-contract.md.
//
//   node mock-server.mjs [--port 4792] [--agents 20] [--seed 7] [--empty] [--speed 1]
//   Dev helpers: GET /__dev/drop  (close all sockets → test reconnect)
//                GET /__dev/pause?s=10  (stop serving + simulating for s seconds)

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ------------------------------------------------------------------ args
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return def;
  const a = argv[i];
  if (a.includes('=')) return a.split('=').slice(1).join('=');
  const n = argv[i + 1];
  return n && !n.startsWith('--') ? n : true;
};
const PORT = Number(arg('port', 4792));
const TARGET = arg('empty', false) ? 0 : Number(arg('agents', 20));
const SPEED = Number(arg('speed', 1));
const IDLE_AFTER_MS = 75_000;
let rngState = Number(arg('seed', 7)) >>> 0;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ------------------------------------------------------------------ PRNG + helpers
function rand() { // mulberry32
  rngState = (rngState + 0x6d2b79f5) >>> 0;
  let t = rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const ri = (a, b) => Math.floor(a + rand() * (b - a + 1));
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const chance = (p) => rand() < p;
const hex = (n) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('');
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${pick(['8', '9', 'a', 'b'])}${hex(3)}-${hex(12)}`;
let now = Date.now();
const iso = (t = now) => new Date(t).toISOString();
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// ------------------------------------------------------------------ synthetic world
const PROJECT_SEEDS = [
  ['atlas-api', 'feature/rate-limits', ['src/server.ts', 'src/routes/orders.ts', 'src/middleware/ratelimit.ts', 'src/db/pool.ts', 'test/orders.spec.ts', 'package.json', 'README.md']],
  ['pixel-forge', 'shaders-v2', ['engine/render/pipeline.rs', 'engine/render/bloom.wgsl', 'engine/assets/loader.rs', 'Cargo.toml', 'examples/sprites.rs']],
  ['ledger-sync', 'main', ['sync/worker.py', 'sync/reconcile.py', 'sync/models.py', 'tests/test_reconcile.py', 'pyproject.toml']],
  ['docs-site', 'content/q4-refresh', ['content/guide/install.md', 'content/guide/config.md', 'astro.config.mjs', 'src/components/Nav.astro']],
  ['ml-playground', 'exp/lora-sweep', ['train/lora.py', 'train/config.yaml', 'notebooks/eval.ipynb', 'data/prepare.py']],
  ['infra-terraform', 'main', ['modules/vpc/main.tf', 'modules/eks/variables.tf', 'envs/staging/main.tf', '.github/workflows/plan.yml']],
  ['mobile-shell', 'fix/deeplinks', ['app/src/main/Navigation.kt', 'ios/App/Router.swift', 'shared/deeplink.ts']],
  ['kanban-board', 'main', ['server/src/store.ts', 'web/app.js', 'web/style.css', 'server/test/store.test.ts']],
  ['game-jam-24', 'polish', ['Assets/Scripts/Player.cs', 'Assets/Scripts/EnemyAI.cs', 'ProjectSettings/Input.asset']],
  ['data-pipeline', 'airflow-3', ['dags/daily_rollup.py', 'plugins/s3_sensor.py', 'docker-compose.yml']],
  ['auth-gateway', 'oidc-refresh', ['cmd/gateway/main.go', 'internal/oidc/refresh.go', 'internal/oidc/refresh_test.go']],
  ['design-tokens', 'v3', ['tokens/color.json', 'scripts/build.mjs', 'dist/tokens.css']],
];
const TASKS = [
  'Add rate limiting to order endpoints', 'Fix flaky reconcile test', 'Refactor render pipeline bloom pass',
  'Write install guide for Windows', 'Sweep LoRA rank 8/16/32', 'Plan EKS node group upgrade', 'Deep links open wrong tab',
  'Speed up board load with indexes', 'Tune enemy patrol behaviour', 'Migrate DAGs to Airflow 3', 'OIDC token refresh race',
  'Generate CSS vars from tokens', 'Investigate memory leak in worker', 'Review PR #412', 'Bump deps and fix breakages',
  'Add e2e test for checkout', 'Explain caching layer', 'Port script to TypeScript', 'Draft release notes',
];
const SUB_TASKS = {
  claude: [['Explore', 'Find all callers of createOrder'], ['Explore', 'Map the auth middleware chain'], ['general-purpose', 'Write unit tests for limiter'],
    ['Plan', 'Plan migration steps'], ['code-reviewer', 'Review diff for regressions'], ['general-purpose', 'Update docs for new flag'], ['Explore', 'Locate shader hot-reload code']],
  codex: [['worker', 'Run test matrix'], ['explorer', 'Survey config loading'], ['worker', 'Apply lint fixes']],
  gemini: [['codebase_investigator', 'Investigate build failure']],
};
const MODELS = {
  claude: [['claude-opus-4-5', 200000, ['high', 'medium', 'xhigh']], ['claude-sonnet-4-5', 200000, ['high', 'medium']], ['claude-haiku-4-5', 200000, ['low', 'medium']]],
  codex: [['gpt-5.1-codex', 272000, ['medium', 'high']], ['gpt-5.1-codex-mini', 272000, ['low', 'medium']]],
  gemini: [['gemini-2.5-pro', 1048576, [undefined]], ['gemini-2.5-flash', 1048576, [undefined]]],
};
const PRICE = { // $/Mtok: in, out, cacheRead, cacheWrite (rough, synthetic)
  'claude-opus-4-5': [5, 25, 0.5, 6.25], 'claude-sonnet-4-5': [3, 15, 0.3, 3.75], 'claude-haiku-4-5': [1, 5, 0.1, 1.25],
  'gpt-5.1-codex': [1.25, 10, 0.125, 0], 'gpt-5.1-codex-mini': [0.25, 2, 0.025, 0], 'gemini-2.5-pro': [1.25, 10, 0.31, 0], 'gemini-2.5-flash': [0.3, 2.5, 0.075, 0],
};
const BASH = ['npm test', 'npm run build', 'git status --short', 'git diff --stat', 'rg -n "TODO" src', 'pytest -q tests/test_reconcile.py', 'cargo build --release',
  'terraform plan -out=tfplan', 'go test ./internal/...', 'ls -la', 'node scripts/build.mjs', 'npx tsc --noEmit', 'docker compose ps'];
const GREPS = ['createOrder', 'refreshToken\\(', 'TODO|FIXME', 'useEffect', 'class .*Limiter', 'bloom'];
const URLS = ['https://docs.python.org/3/library/asyncio.html', 'https://developer.mozilla.org/en-US/docs/Web/API/WebSocket', 'https://registry.terraform.io/providers/hashicorp/aws'];
const QUERIES = ['airflow 3 migration breaking changes', 'wgsl bloom threshold', 'oidc refresh token rotation race'];
const TEXTS = ['I found the issue: the limiter key ignores the tenant id.', 'Tests pass locally; running the full suite now.', 'The reconcile job double-counts refunds when retries overlap.',
  'Here is the plan: 1) add index 2) backfill 3) switch reads.', 'Done. Summary of changes below.', 'I need a decision: keep v2 API compatibility or break it?',
  'Build is green. Two warnings remain in the loader.', 'The flaky test depends on wall-clock time; I will inject a clock.'];
const PROMPTS = ['yes go ahead', 'keep compatibility, add a flag', 'can you also add tests?', 'looks good, commit it', 'try the other approach', 'why is this slower now?', 'continue'];

function toolFor(vendor, proj) {
  const f = () => pick(proj._files);
  if (vendor === 'codex') return pick([['shell', pick(BASH)], ['shell', pick(BASH)], ['apply_patch', f()], ['read_file', f()], ['update_plan', '3 steps'], ['web_search', pick(QUERIES)]]);
  if (vendor === 'gemini') return pick([['run_shell_command', pick(BASH)], ['read_file', f()], ['replace', f()], ['write_file', f()], ['search_file_content', pick(GREPS)], ['glob', '**/*.ts'], ['google_web_search', pick(QUERIES)]]);
  return pick([['Bash', pick(BASH)], ['Bash', pick(BASH)], ['Read', f()], ['Read', f()], ['Edit', f()], ['Edit', f()], ['Write', f()], ['Grep', pick(GREPS)],
    ['Glob', 'src/**/*.ts'], ['WebFetch', pick(URLS)], ['WebSearch', pick(QUERIES)], ['TodoWrite', '4 todos'], ['mcp__kanban__board_list', 'kanban › board_list']]);
}
const toolLabel = (n) => n.startsWith('mcp__') ? n.split('__').slice(1).join(' › ') : n;

const projects = new Map();
const agents = new Map();      // id -> agent (contract shape)
const sim = new Map();         // id -> private sim state
const events = new Map();      // id -> AgentEvent[]
let seq = 0;
let costRetired = 3.17;        // "earlier today" baseline
const tokenLog = [];           // [t, delta]
const toolLog = [];            // t
const dirtyAgents = new Set(), dirtyProjects = new Set();
const outbox = [];

function makeProjects() {
  const n = TARGET === 0 ? 0 : Math.max(6, Math.min(30, Math.round(TARGET / 3.4)));
  for (let i = 0; i < n; i++) {
    const [base, branch, files] = PROJECT_SEEDS[i % PROJECT_SEEDS.length];
    const name = i < PROJECT_SEEDS.length ? base : `${base}-${Math.floor(i / PROJECT_SEEDS.length) + 1}`;
    const p = `d:/development/${name}`;
    projects.set(p, { id: p, name, path: `D:/Development/${name}`, gitBranch: branch, agentIds: [], activeCount: 0, lastActivity: iso(), _files: files, _w: 0.4 + rand() * 1.6 });
  }
}

function emit(a, kind, tool, summary) {
  const ev = { seq: ++seq, ts: iso(), agentId: a.id, kind, ...(tool ? { tool: toolLabel(tool) } : {}), summary: clip(String(summary).replace(/\s+/g, ' '), 200) };
  let arr = events.get(a.id); if (!arr) events.set(a.id, (arr = []));
  arr.push(ev); if (arr.length > 300) arr.shift();
  outbox.push({ t: 'event', event: ev });
  a.lastActivity = ev.ts;
  touch(a);
}
function touch(a) { dirtyAgents.add(a.id); dirtyProjects.add(a.projectId); }
function setStatus(a, s) {
  if (a.status !== s) { a.status = s; a.statusSince = iso(); }
  touch(a);
}

function newAgent({ project, vendor, parent }) {
  const sessionId = parent ? parent.sessionId : uuid();
  const agentId = parent ? hex(16) : null;
  const [model, limit, efforts] = parent && chance(0.6) ? MODELS[vendor].find((m) => m[0] === parent.model) || pick(MODELS[vendor]) : pick(MODELS[vendor]);
  const sub = parent ? pick(SUB_TASKS[vendor] || SUB_TASKS.claude) : null;
  const id = parent ? `${vendor}:${sessionId}:${agentId}` : `${vendor}:${sessionId}`;
  const a = {
    id, vendor, kind: parent ? 'subagent' : 'session', ...(parent ? { parentId: parent.id } : {}), sessionId, projectId: project.id,
    title: parent ? sub[1] : pick(TASKS), ...(parent ? { agentType: sub[0], description: sub[1] } : {}),
    model, ...(pick(efforts) ? { effort: pick(efforts) } : {}),
    entrypoint: vendor === 'claude' ? pick(['cli', 'cli', 'claude-desktop', 'sdk']) : vendor === 'codex' ? pick(['cli', 'vscode']) : 'cli',
    version: vendor === 'claude' ? '2.1.' + ri(30, 48) : vendor === 'codex' ? '0.6' + ri(0, 9) + '.0' : '0.1' + ri(5, 9) + '.2',
    permissionMode: vendor === 'claude' ? pick(['default', 'acceptEdits', 'plan', 'bypassPermissions']) : vendor === 'codex' ? pick(['on-request', 'never']) : 'default',
    gitBranch: project.gitBranch, ...(parent && chance(0.2) ? { worktree: `.claude/worktrees/agent-${agentId.slice(0, 6)}` } : {}),
    status: 'thinking', statusSince: iso(), startedAt: iso(), lastActivity: iso(),
    counts: { turns: 0, toolCalls: 0, errors: 0, compactions: 0, subagents: 0 },
    tools: {}, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 },
    contextTokens: ri(9000, 24000), ...(vendor === 'gemini' && chance(0.5) ? {} : { contextLimit: limit }),
    costUSD: 0, filesTouched: [], source: vendor === 'claude' ? pick(['transcript', 'both']) : 'transcript',
  };
  if (!parent) a.lastUserPrompt = clip(a.title + ' — ' + pick(['please', 'and add tests', 'keep it minimal', 'see the issue']), 240);
  agents.set(id, a);
  sim.set(id, { until: now + ri(800, 3000), steps: parent ? ri(4, 14) : ri(25, 90), kids: new Set(), parentSim: parent ? sim.get(parent.id) : null });
  project.agentIds.push(id);
  emit(a, parent ? 'subagent_start' : 'prompt', null, parent ? `${a.agentType}: ${a.title}` : a.lastUserPrompt);
  outbox.push({ t: 'project', project: projectOut(project) });
  return a;
}

function addTokens(a, out, inp, write, think) {
  const t = a.tokens, read = a.contextTokens;
  t.output += out; t.input += inp; t.cacheWrite += write; t.cacheRead += read; t.thinking += think;
  const pr = PRICE[a.model] || [1, 5, 0.1, 1];
  const c = (inp * pr[0] + out * pr[1] + read * pr[2] + write * pr[3]) / 1e6;
  a.costUSD = Math.round((a.costUSD + c) * 1e4) / 1e4;
  tokenLog.push([now, out + inp + write]); // excl. cache reads, like the UI's per-desk rate
  a.contextTokens += out + ri(200, 1500);
  if (a.contextLimit && a.contextTokens > a.contextLimit * 0.92) {
    a.contextTokens = Math.round(a.contextLimit * (0.12 + rand() * 0.1));
    a.counts.compactions++;
    emit(a, 'compact', null, `compacted context → ${Math.round(a.contextTokens / 1000)}k tokens`);
  }
}

function step(a, s) {
  const p = projects.get(a.projectId);
  switch (a.status) {
    case 'thinking': {
      a.counts.turns++;
      addTokens(a, ri(150, 2600), ri(3, 60), ri(300, 6000), a.vendor === 'claude' ? ri(0, 1800) : 0);
      if (chance(0.25)) emit(a, 'thinking', null, pick(['Considering the failure mode…', 'Weighing two approaches…', 'Checking assumptions about the schema…']));
      const canSpawn = a.kind === 'session' && a.vendor !== 'gemini' && s.kids.size < 3 && agents.size < TARGET * 1.25;
      if (canSpawn && chance(a.vendor === 'claude' ? 0.13 : 0.06)) {
        const n = chance(0.35) ? ri(2, 3) : 1;
        a.currentTool = { name: a.vendor === 'claude' ? 'Agent' : 'spawn_agent', summary: `${n} subagent${n > 1 ? 's' : ''}`, startedAt: iso() };
        a.tools[a.currentTool.name] = (a.tools[a.currentTool.name] || 0) + 1;
        a.counts.toolCalls++; toolLog.push(now);
        for (let i = 0; i < n; i++) {
          const k = newAgent({ project: p, vendor: a.vendor, parent: a });
          s.kids.add(k.id); a.counts.subagents++;
          emit(a, 'tool_start', a.currentTool.name, k.title);
        }
        setStatus(a, 'tool'); s.waitKids = true; s.until = Infinity;
        return;
      }
      if (s.steps <= 0) { // finished
        a.lastText = clip(pick(TEXTS), 240); emit(a, 'text', null, a.lastText);
        if (a.kind === 'subagent') {
          setStatus(a, 'done'); delete a.currentTool;
          const par = agents.get(a.parentId);
          if (par) emit(par, 'subagent_end', null, `${a.agentType}: ${a.title} — done`);
          if (s.parentSim) { s.parentSim.kids.delete(a.id); if (!s.parentSim.kids.size) s.parentSim.until = now + ri(300, 1200); }
          s.removeAt = now + ri(60_000, 150_000);
        } else {
          emit(a, 'turn_end', null, 'session finished'); setStatus(a, 'done'); s.removeAt = now + ri(60_000, 120_000);
        }
        s.until = Infinity; return;
      }
      if (a.kind === 'session' && chance(0.07)) {
        a.lastText = clip(pick(TEXTS), 240); emit(a, 'text', null, a.lastText); emit(a, 'turn_end', null, 'turn complete');
        setStatus(a, 'waiting_user'); s.until = now + (chance(0.25) ? ri(40_000, 110_000) : ri(4000, 25_000)); return;
      }
      const [name, summary] = toolFor(a.vendor, p);
      a.currentTool = { name: toolLabel(name), summary, startedAt: iso() };
      a.tools[toolLabel(name)] = (a.tools[toolLabel(name)] || 0) + 1;
      a.counts.toolCalls++; toolLog.push(now); s.steps--;
      if (/^(Read|Edit|Write|read_file|apply_patch|replace|write_file)$/.test(name)) {
        a.filesTouched = [summary, ...a.filesTouched.filter((f) => f !== summary)].slice(0, 50);
      }
      emit(a, 'tool_start', name, summary);
      setStatus(a, 'tool');
      s.until = now + (/Bash|shell|run_shell|Web/.test(name) ? ri(1200, 9000) : ri(400, 2600));
      return;
    }
    case 'tool': {
      if (s.waitKids) { if (s.kids.size) { s.until = Infinity; return; } s.waitKids = false; }
      const t = a.currentTool;
      if (t && chance(0.05)) {
        a.counts.errors++;
        emit(a, 'tool_error', t.name, `${t.summary} — ${pick(['exit code 1', 'ENOENT', 'timeout after 120s', 'permission denied'])}`);
        delete a.currentTool; setStatus(a, 'error'); s.until = now + ri(1500, 5000); return;
      }
      if (t) emit(a, 'tool_end', t.name, t.summary);
      delete a.currentTool;
      setStatus(a, 'thinking'); s.until = now + ri(700, 4500); return;
    }
    case 'error': setStatus(a, 'thinking'); s.until = now + ri(800, 3000); return;
    case 'waiting_user': {
      if (now - Date.parse(a.statusSince) > IDLE_AFTER_MS || chance(0.12)) {
        if (chance(0.5)) { setStatus(a, 'idle'); s.until = now + ri(20_000, 140_000); return; }
      }
      a.lastUserPrompt = clip(pick(PROMPTS), 240); emit(a, 'prompt', null, a.lastUserPrompt);
      setStatus(a, 'thinking'); s.until = now + ri(900, 4000); return;
    }
    case 'idle': {
      if (chance(0.25)) { emit(a, 'turn_end', null, 'session ended'); setStatus(a, 'done'); s.removeAt = now + ri(40_000, 90_000); s.until = Infinity; return; }
      a.lastUserPrompt = clip(pick(PROMPTS), 240); emit(a, 'prompt', null, a.lastUserPrompt);
      setStatus(a, 'thinking'); s.until = now + ri(900, 4000); return;
    }
  }
}

function projectOut(p) {
  const ids = p.agentIds.filter((id) => agents.has(id));
  p.agentIds = ids;
  let last = 0;
  for (const id of ids) last = Math.max(last, Date.parse(agents.get(id).lastActivity));
  return {
    id: p.id, name: p.name, path: p.path, gitBranch: p.gitBranch, agentIds: ids,
    activeCount: ids.filter((id) => !['idle', 'done'].includes(agents.get(id).status)).length,
    lastActivity: last ? iso(last) : p.lastActivity,
  };
}

function maybeSpawnSession() {
  if (!projects.size) return;
  const live = [...agents.values()].filter((a) => a.status !== 'done').length;
  if (live >= TARGET * 0.85 || !chance(0.08 + (live < TARGET * 0.5 ? 0.5 : 0))) return;
  const ps = [...projects.values()];
  const tot = ps.reduce((x, p) => x + p._w, 0);
  let r = rand() * tot, p = ps[0];
  for (const q of ps) { r -= q._w; if (r <= 0) { p = q; break; } }
  const vendor = rand() < 0.62 ? 'claude' : rand() < 0.72 ? 'codex' : 'gemini';
  newAgent({ project: p, vendor });
}

function tick() {
  maybeSpawnSession();
  for (const [id, a] of [...agents]) {
    const s = sim.get(id);
    if (s.removeAt && now >= s.removeAt) {
      costRetired += a.costUSD || 0;
      agents.delete(id); sim.delete(id); events.delete(id);
      outbox.push({ t: 'agent_removed', id });
      dirtyAgents.delete(id); dirtyProjects.add(a.projectId);
      continue;
    }
    if (now >= s.until) step(a, s);
  }
}

function stats() {
  const cut = now - 60_000;
  while (tokenLog.length && tokenLog[0][0] < cut) tokenLog.shift();
  while (toolLog.length && toolLog[0] < cut) toolLog.shift();
  const byVendor = {}, byStatus = {};
  let active = 0, cost = costRetired;
  const ap = new Set();
  for (const a of agents.values()) {
    byVendor[a.vendor] = (byVendor[a.vendor] || 0) + 1;
    byStatus[a.status] = (byStatus[a.status] || 0) + 1;
    if (a.status !== 'idle' && a.status !== 'done') { active++; ap.add(a.projectId); }
    cost += a.costUSD || 0;
  }
  return {
    agentsTotal: agents.size, agentsActive: active, projectsActive: ap.size,
    tokensPerMin: tokenLog.reduce((x, [, d]) => x + d, 0),
    toolCallsPerMin: toolLog.length, costUSDToday: Math.round(cost * 100) / 100, byVendor, byStatus,
  };
}
const floor = () => ({
  projects: [...projects.values()].filter((p) => p.agentIds.some((id) => agents.has(id))).map(projectOut),
  agents: [...agents.values()], stats: stats(), generatedAt: iso(),
});

// ------------------------------------------------------------------ warm-up: simulate the last 3 minutes silently
makeProjects();
{
  const real = Date.now();
  now = real - 180_000;
  while (now < real) { tick(); now += 250; }
  now = real;
  outbox.length = 0; dirtyAgents.clear(); dirtyProjects.clear();
}

// ------------------------------------------------------------------ WebSocket (server-push subset of RFC 6455)
const clients = new Set();
function frame(str, op = 0x1) {
  const p = Buffer.from(str);
  let hdr;
  if (p.length < 126) hdr = Buffer.from([0x80 | op, p.length]);
  else if (p.length < 65536) { hdr = Buffer.alloc(4); hdr[0] = 0x80 | op; hdr[1] = 126; hdr.writeUInt16BE(p.length, 2); }
  else { hdr = Buffer.alloc(10); hdr[0] = 0x80 | op; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(p.length), 2); }
  return Buffer.concat([hdr, p]);
}
function send(sock, obj) {
  if (sock.destroyed) return;
  if (sock.writableLength > 8 * 1024 * 1024) { sock.destroy(); clients.delete(sock); return; }
  sock.write(frame(JSON.stringify(obj)));
}
let paused = 0;

const server = http.createServer((req, res) => {
  if (Date.now() < paused) { req.socket.destroy(); return; }
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  if (url.pathname === '/api/floor') return json(200, floor());
  if (url.pathname.startsWith('/api/agents/')) {
    const id = decodeURIComponent(url.pathname.slice('/api/agents/'.length));
    const a = agents.get(id);
    return a ? json(200, { ...a, events: events.get(id) || [] }) : json(404, { error: 'not found' });
  }
  if (url.pathname === '/api/health') return json(200, { ok: true, uptimeS: Math.round(process.uptime()), sources: [{ vendor: 'mock', root: '(synthetic)', ok: true, filesWatched: 0, note: 'Team BRAVO mock feed' }] });
  if (url.pathname === '/hook/claude' && req.method === 'POST') { req.resume(); res.writeHead(204); return res.end(); }
  if (url.pathname === '/__dev/drop') { for (const c of clients) c.destroy(); clients.clear(); return json(200, { dropped: true }); }
  if (url.pathname === '/__dev/pause') {
    const s = Number(url.searchParams.get('s') || 10);
    json(200, { pausedFor: s });
    setTimeout(() => { paused = Date.now() + s * 1000; for (const c of clients) c.destroy(); clients.clear(); }, 50);
    return;
  }
  // static
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(ROOT, '.' + rel);
  if (!file.startsWith(ROOT + path.sep) && file !== ROOT) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2' }[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(buf);
  });
});

server.on('upgrade', (req, sock) => {
  const url = new URL(req.url, 'http://x');
  const key = req.headers['sec-websocket-key'];
  if (url.pathname !== '/ws' || !key || Date.now() < paused) return sock.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sock.setNoDelay(true);
  clients.add(sock);
  sock.on('data', (buf) => {
    const op = buf[0] & 0x0f;
    if (op === 0x8) { try { sock.end(frame('', 0x8)); } catch {} clients.delete(sock); }
    else if (op === 0x9) { // ping → pong with same (unmasked) payload
      const len = buf[1] & 0x7f, mask = buf.subarray(2, 6), data = Buffer.from(buf.subarray(6, 6 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      sock.write(Buffer.concat([Buffer.from([0x8a, data.length]), data]));
    }
  });
  sock.on('close', () => clients.delete(sock));
  sock.on('error', () => clients.delete(sock));
  send(sock, { t: 'snapshot', floor: floor() });
});

// ------------------------------------------------------------------ live loop
const lastSent = new Map();
setInterval(() => {
  if (Date.now() < paused) return;
  now = Date.now();
  for (let i = 0; i < SPEED; i++) tick();
  // flush: events first (already queued), then coalesced agent/project upserts (≤ 4/s/agent)
  const msgs = outbox.splice(0);
  for (const id of [...dirtyAgents]) {
    const a = agents.get(id);
    if (!a) { dirtyAgents.delete(id); continue; }
    if (now - (lastSent.get(id) || 0) < 250) continue;
    lastSent.set(id, now); dirtyAgents.delete(id);
    msgs.push({ t: 'agent', agent: a });
  }
  for (const pid of dirtyProjects) { const p = projects.get(pid); if (p) msgs.push({ t: 'project', project: projectOut(p) }); }
  dirtyProjects.clear();
  for (const c of clients) for (const m of msgs) send(c, m);
}, 250);
setInterval(() => { if (Date.now() >= paused) { const st = { t: 'stats', stats: stats() }; for (const c of clients) send(c, st); } }, 1000);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`AgentWorkroom BRAVO mock → http://127.0.0.1:${PORT}/  (${agents.size} agents, ${projects.size} projects, target ${TARGET})`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const c of clients) c.destroy(); server.close(); process.exit(0); });
