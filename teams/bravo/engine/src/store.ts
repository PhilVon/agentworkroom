import { EventEmitter } from "node:events";
import type {
  Agent, AgentDetail, AgentEvent, AgentEventKind, AgentStatus, Floor, FloorStats, Project, ServerMessage, TokenCounts,
} from "./types.js";
import { LruMap, Ring, baseName, normalizePath, oneLine, projectRootOf, relPath, summarizeTool } from "./util.js";

export interface StoreOptions {
  idleAfterS: number;       // non-tool statuses → idle after this much silence
  toolStaleS: number;       // an outstanding tool with no activity → idle after this long
  windowHours: number;      // agents whose last activity is older than this are evicted
  maxAgents: number;        // hard cap (oldest inactive evicted first)
  eventsPerAgent: number;   // ring size per agent
  flushMs: number;          // broadcast coalescing interval (250 ms → ≤4 frames/s/agent)
  now?: () => number;       // injectable clock for tests
}

export const DEFAULT_STORE_OPTIONS: StoreOptions = {
  idleAfterS: 120,
  toolStaleS: 600,
  windowHours: 24,
  maxAgents: 600,
  eventsPerAgent: 300,
  flushMs: 250,
};

const ACTIVE: ReadonlySet<AgentStatus> = new Set(["thinking", "tool", "waiting_user", "error"]);
const FILE_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit", "write_file", "replace"]);
const SUBAGENT_TOOLS = new Set(["agent", "task"]);

export interface PendingTool { name: string; summary: string; startedAt: string }

/** Internal per-agent record. `a` is the contract object sent to clients as-is. */
export class AgentRec {
  events: Ring<AgentEvent>;
  pending = new Map<string, PendingTool>();
  usageByMsg = new LruMap<string, TokenCounts>(64);
  hookHoldMs = 0;           // hook-set status wins over transcript records older than this
  lastActivityMs = 0;
  cwd?: string;
  /** Adapter-private scratch space. */
  x: Record<string, unknown> = {};
  sawTranscript = false;
  sawHook = false;
  constructor(public a: Agent, eventsCap: number) {
    this.events = new Ring<AgentEvent>(eventsCap);
  }
}

interface ProjectRec { p: Project; ids: Set<string> }

export interface AgentInit {
  id: string;
  vendor: string;
  kind: "session" | "subagent";
  sessionId: string;
  parentId?: string;
  ts: string;
  via?: "transcript" | "hook";
}

/** Sliding-window rate counter (10 s buckets over 5 min). */
export class RateWindow {
  private buckets = new Map<number, number>();
  constructor(private readonly windowMs = 300_000, private readonly bucketMs = 10_000) {}
  add(tsMs: number, n: number, nowMs: number): void {
    if (!n || tsMs < nowMs - this.windowMs || tsMs > nowMs + 60_000) return;
    const b = Math.floor(tsMs / this.bucketMs);
    this.buckets.set(b, (this.buckets.get(b) ?? 0) + n);
  }
  perMinute(nowMs: number): number {
    const minB = Math.floor((nowMs - this.windowMs) / this.bucketMs);
    let sum = 0;
    for (const [b, v] of this.buckets) {
      if (b < minB) this.buckets.delete(b);
      else sum += v;
    }
    return sum / (this.windowMs / 60_000);
  }
}

export class Store extends EventEmitter {
  readonly opts: StoreOptions;
  readonly agents = new Map<string, AgentRec>();
  readonly projects = new Map<string, ProjectRec>();
  readonly knownCwds = new Set<string>();
  private seq = 0;
  private dirtyAgents = new Set<string>();
  private dirtyProjects = new Set<string>();
  private queuedEvents: AgentEvent[] = [];
  private lastStatsJson = "";
  private timers: NodeJS.Timeout[] = [];
  readonly tokenRate = new RateWindow();
  readonly toolRate = new RateWindow();
  /** When false (initial backfill), nothing is broadcast; clients get a snapshot later. */
  live = false;

  constructor(opts: Partial<StoreOptions> = {}) {
    super();
    this.opts = { ...DEFAULT_STORE_OPTIONS, ...opts };
    this.setMaxListeners(100);
  }

  now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  // ---------------------------------------------------------------- lifecycle

  start(): void {
    this.live = true;
    this.dirtyAgents.clear();
    this.dirtyProjects.clear();
    this.queuedEvents = [];
    this.sweep();
    this.timers.push(setInterval(() => this.flush(), this.opts.flushMs));
    this.timers.push(setInterval(() => this.emitStats(), 1000));
    this.timers.push(setInterval(() => this.sweep(), 5000));
    for (const t of this.timers) t.unref();
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  // ---------------------------------------------------------------- agents

  get(id: string): AgentRec | undefined {
    return this.agents.get(id);
  }

  getOrCreate(init: AgentInit): AgentRec {
    let rec = this.agents.get(init.id);
    if (rec) {
      if (init.via === "hook") this.markSource(rec, "hook");
      else if (init.via !== undefined) this.markSource(rec, "transcript");
      return rec;
    }
    const a: Agent = {
      id: init.id,
      vendor: init.vendor,
      kind: init.kind,
      parentId: init.parentId,
      sessionId: init.sessionId,
      projectId: "",
      title: "",
      status: "thinking",
      statusSince: init.ts,
      startedAt: init.ts,
      lastActivity: init.ts,
      counts: { turns: 0, toolCalls: 0, errors: 0, compactions: 0, subagents: 0 },
      tools: {},
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 },
      filesTouched: [],
      source: init.via === "hook" ? "hook" : "transcript",
    };
    if (a.parentId === undefined) delete a.parentId;
    rec = new AgentRec(a, this.opts.eventsPerAgent);
    if (init.via === "hook") rec.sawHook = true;
    else rec.sawTranscript = true;
    rec.lastActivityMs = Date.parse(init.ts) || this.now();
    this.agents.set(a.id, rec);
    this.markDirty(rec);
    return rec;
  }

  private markSource(rec: AgentRec, via: "transcript" | "hook"): void {
    if (via === "hook") rec.sawHook = true;
    else rec.sawTranscript = true;
    const src = rec.sawHook && rec.sawTranscript ? "both" : rec.sawHook ? "hook" : "transcript";
    if (rec.a.source !== src) {
      rec.a.source = src;
      this.markDirty(rec);
    }
  }

  removeAgent(id: string): void {
    const rec = this.agents.get(id);
    if (!rec) return;
    this.agents.delete(id);
    this.dirtyAgents.delete(id);
    const pr = this.projects.get(rec.a.projectId);
    if (pr) {
      pr.ids.delete(id);
      if (pr.ids.size === 0) {
        this.projects.delete(pr.p.id);
        this.dirtyProjects.delete(pr.p.id);
        if (this.live) this.send({ t: "project_removed", id: pr.p.id });
      } else this.dirtyProjects.add(pr.p.id);
    }
    if (this.live) this.send({ t: "agent_removed", id });
  }

  markDirty(rec: AgentRec): void {
    this.dirtyAgents.add(rec.a.id);
    if (rec.a.projectId) this.dirtyProjects.add(rec.a.projectId);
  }

  /** Assign the agent to the project derived from cwd (worktrees fold into their repo). */
  setCwd(rec: AgentRec, cwd: string | undefined, opts: { inheritProjectId?: string } = {}): void {
    if (!cwd && !opts.inheritProjectId) return;
    if (cwd) {
      rec.cwd = cwd;
      if (!this.knownCwds.has(cwd)) {
        this.knownCwds.add(cwd);
        this.emit("cwd", cwd);
      }
    }
    if (opts.inheritProjectId) {
      const pr = this.projects.get(opts.inheritProjectId);
      if (pr) {
        if (cwd && normalizePath(cwd) !== pr.p.id && !rec.a.worktree) rec.a.worktree = cwd;
        this.assignProject(rec, pr.p.id, pr.p.name, pr.p.path);
        return;
      }
    }
    if (!cwd) return;
    const { root, worktree } = projectRootOf(cwd);
    if (worktree && !rec.a.worktree) rec.a.worktree = worktree;
    this.assignProject(rec, normalizePath(root), baseName(root), root);
  }

  assignProject(rec: AgentRec, id: string, name: string, pathStr: string): void {
    if (rec.a.projectId === id) return;
    const old = this.projects.get(rec.a.projectId);
    if (old) {
      old.ids.delete(rec.a.id);
      if (old.ids.size === 0) {
        this.projects.delete(old.p.id);
        if (this.live) this.send({ t: "project_removed", id: old.p.id });
      } else this.dirtyProjects.add(old.p.id);
    }
    let pr = this.projects.get(id);
    if (!pr) {
      pr = { p: { id, name, path: pathStr, agentIds: [], activeCount: 0, lastActivity: rec.a.lastActivity }, ids: new Set() };
      this.projects.set(id, pr);
    }
    pr.ids.add(rec.a.id);
    rec.a.projectId = id;
    this.markDirty(rec);
  }

  // ---------------------------------------------------------------- semantic updates (used by adapters + hooks)

  touch(rec: AgentRec, ts: string): void {
    const ms = Date.parse(ts);
    if (ms > rec.lastActivityMs) {
      rec.lastActivityMs = ms;
      rec.a.lastActivity = new Date(ms).toISOString();
    }
    this.markDirty(rec);
  }

  setStatus(rec: AgentRec, status: AgentStatus, ts: string, fromHook = false): void {
    const ms = Date.parse(ts) || this.now();
    if (!fromHook && rec.hookHoldMs && ms < rec.hookHoldMs) return;
    if (fromHook) rec.hookHoldMs = ms;
    if (rec.a.status !== status) {
      rec.a.status = status;
      rec.a.statusSince = new Date(ms).toISOString();
      this.markDirty(rec);
    }
  }

  event(rec: AgentRec, kind: AgentEventKind, summary: string, ts: string, tool?: string): AgentEvent {
    const ev: AgentEvent = { seq: ++this.seq, ts, agentId: rec.a.id, kind, summary: oneLine(summary, 200) };
    if (tool) ev.tool = tool;
    rec.events.push(ev);
    if (this.live) this.queuedEvents.push(ev);
    return ev;
  }

  prompt(rec: AgentRec, text: string, ts: string, countTurn = true): void {
    if (countTurn) rec.a.counts.turns++;
    rec.a.lastUserPrompt = oneLine(text, 240);
    rec.pending.clear();
    delete rec.a.currentTool;
    this.event(rec, "prompt", text, ts);
    this.setStatus(rec, "thinking", ts);
    this.touch(rec, ts);
  }

  toolStart(rec: AgentRec, callId: string, name: string, input: unknown, ts: string, summaryOverride?: string): void {
    const summary = summaryOverride ?? summarizeTool(name, input, rec.cwd);
    const p: PendingTool = { name, summary, startedAt: ts };
    rec.pending.set(callId || `anon-${this.seq}`, p);
    if (rec.pending.size > 64) rec.pending.delete(rec.pending.keys().next().value as string);
    rec.a.counts.toolCalls++;
    rec.a.tools[name] = (rec.a.tools[name] ?? 0) + 1;
    rec.a.currentTool = { ...p };
    this.toolRate.add(Date.parse(ts), 1, this.now());
    if (SUBAGENT_TOOLS.has(name.toLowerCase())) rec.a.counts.subagents++;
    const lower = name.toLowerCase();
    if (FILE_TOOLS.has(lower) && input && typeof input === "object") {
      const fp = (input as Record<string, unknown>).file_path ?? (input as Record<string, unknown>).notebook_path;
      if (typeof fp === "string") this.fileTouched(rec, fp);
    }
    this.event(rec, "tool_start", summary ? `${name}: ${summary}` : name, ts, name);
    this.setStatus(rec, "tool", ts);
    this.touch(rec, ts);
  }

  toolEnd(rec: AgentRec, callId: string, ts: string, isError: boolean, detail?: string): void {
    const p = rec.pending.get(callId);
    rec.pending.delete(callId);
    const name = p?.name ?? "tool";
    if (isError) rec.a.counts.errors++;
    this.event(rec, isError ? "tool_error" : "tool_end", detail ? `${name}: ${detail}` : name, ts, name);
    if (rec.pending.size === 0) {
      delete rec.a.currentTool;
      this.setStatus(rec, isError ? "error" : "thinking", ts);
    } else {
      const next = [...rec.pending.values()].pop()!;
      rec.a.currentTool = { ...next };
    }
    this.touch(rec, ts);
  }

  text(rec: AgentRec, text: string, ts: string): void {
    if (!text.trim()) return;
    rec.a.lastText = oneLine(text, 240);
    this.event(rec, "text", text, ts);
    if (rec.pending.size === 0) this.setStatus(rec, "thinking", ts);
    this.touch(rec, ts);
  }

  thinking(rec: AgentRec, text: string, ts: string): void {
    this.event(rec, "thinking", text || "thinking", ts);
    if (rec.pending.size === 0) this.setStatus(rec, "thinking", ts);
    this.touch(rec, ts);
  }

  /** Model finished its turn. Sessions wait for the human; subagents are done. */
  turnEnd(rec: AgentRec, ts: string, summary = "turn ended"): void {
    rec.pending.clear();
    delete rec.a.currentTool;
    this.event(rec, "turn_end", summary, ts);
    this.setStatus(rec, rec.a.kind === "subagent" ? "done" : "waiting_user", ts);
    this.touch(rec, ts);
  }

  error(rec: AgentRec, summary: string, ts: string): void {
    rec.a.counts.errors++;
    this.event(rec, "status", `error: ${summary}`, ts);
    this.setStatus(rec, "error", ts);
    this.touch(rec, ts);
  }

  compact(rec: AgentRec, summary: string, ts: string): void {
    rec.a.counts.compactions++;
    this.event(rec, "compact", summary, ts);
    this.touch(rec, ts);
  }

  done(rec: AgentRec, ts: string, summary = "finished"): void {
    rec.pending.clear();
    delete rec.a.currentTool;
    if (rec.a.status !== "done") this.event(rec, rec.a.kind === "subagent" ? "subagent_end" : "status", summary, ts);
    this.setStatus(rec, "done", ts, true);
    this.markDirty(rec);
  }

  fileTouched(rec: AgentRec, file: string): void {
    const rel = relPath(file, rec.cwd);
    if (!rel) return;
    const ft = rec.a.filesTouched;
    const i = ft.indexOf(rel);
    if (i === ft.length - 1 && i >= 0) return;
    if (i >= 0) ft.splice(i, 1);
    ft.push(rel);
    if (ft.length > 50) ft.splice(0, ft.length - 50);
    this.markDirty(rec);
  }

  /** Add token usage. Rates count everything except cache reads (which dwarf real work). */
  addTokens(rec: AgentRec, d: Partial<TokenCounts>, ts: string): void {
    const t = rec.a.tokens;
    t.input += d.input ?? 0;
    t.output += d.output ?? 0;
    t.cacheRead += d.cacheRead ?? 0;
    t.cacheWrite += d.cacheWrite ?? 0;
    t.thinking += d.thinking ?? 0;
    const rate = (d.input ?? 0) + (d.output ?? 0) + (d.cacheWrite ?? 0);
    this.tokenRate.add(Date.parse(ts), rate, this.now());
    this.markDirty(rec);
  }

  /** Set cumulative totals (vendors that report running totals); the delta feeds rates. */
  setTokenTotals(rec: AgentRec, totals: TokenCounts, ts: string): void {
    const t = rec.a.tokens;
    const d: TokenCounts = {
      input: Math.max(0, totals.input - t.input),
      output: Math.max(0, totals.output - t.output),
      cacheRead: Math.max(0, totals.cacheRead - t.cacheRead),
      cacheWrite: Math.max(0, totals.cacheWrite - t.cacheWrite),
      thinking: Math.max(0, totals.thinking - t.thinking),
    };
    rec.a.tokens = { ...totals };
    this.tokenRate.add(Date.parse(ts), d.input + d.output + d.cacheWrite, this.now());
    this.markDirty(rec);
  }

  /** Usage keyed by API message id: counts each message once even when split across records or re-reported. */
  addMessageUsage(rec: AgentRec, msgId: string | undefined, u: TokenCounts, ts: string): void {
    if (!msgId) {
      this.addTokens(rec, u, ts);
      return;
    }
    const prev = rec.usageByMsg.get(msgId);
    if (!prev) {
      rec.usageByMsg.set(msgId, { ...u });
      this.addTokens(rec, u, ts);
      return;
    }
    const d: TokenCounts = {
      input: Math.max(0, u.input - prev.input),
      output: Math.max(0, u.output - prev.output),
      cacheRead: Math.max(0, u.cacheRead - prev.cacheRead),
      cacheWrite: Math.max(0, u.cacheWrite - prev.cacheWrite),
      thinking: Math.max(0, u.thinking - prev.thinking),
    };
    rec.usageByMsg.set(msgId, {
      input: Math.max(u.input, prev.input), output: Math.max(u.output, prev.output),
      cacheRead: Math.max(u.cacheRead, prev.cacheRead), cacheWrite: Math.max(u.cacheWrite, prev.cacheWrite),
      thinking: Math.max(u.thinking, prev.thinking),
    });
    if (d.input || d.output || d.cacheRead || d.cacheWrite || d.thinking) this.addTokens(rec, d, ts);
  }

  // ---------------------------------------------------------------- sweeps

  /** Idle inference + window/cap eviction. Cheap: O(agents). */
  sweep(): void {
    const now = this.now();
    for (const rec of this.agents.values()) {
      const st = rec.a.status;
      if (st === "idle" || st === "done") continue;
      const quiet = now - rec.lastActivityMs;
      const limit = (st === "tool" ? this.opts.toolStaleS : this.opts.idleAfterS) * 1000;
      if (quiet > limit) {
        rec.a.status = "idle";
        rec.a.statusSince = new Date(rec.lastActivityMs + limit).toISOString();
        rec.hookHoldMs = 0;
        delete rec.a.currentTool;
        this.markDirty(rec);
      }
    }
    this.evict(now);
  }

  evict(now = this.now()): void {
    const cutoff = now - this.opts.windowHours * 3600_000;
    for (const rec of [...this.agents.values()]) {
      if (rec.lastActivityMs < cutoff) this.removeAgent(rec.a.id);
    }
    if (this.agents.size > this.opts.maxAgents) {
      const order = [...this.agents.values()].sort((x, y) => {
        const ax = ACTIVE.has(x.a.status) ? 1 : 0;
        const ay = ACTIVE.has(y.a.status) ? 1 : 0;
        return ax - ay || x.lastActivityMs - y.lastActivityMs;
      });
      let excess = this.agents.size - this.opts.maxAgents;
      for (const rec of order) {
        if (excess <= 0) break;
        if (!this.agents.has(rec.a.id)) continue;
        this.removeAgent(rec.a.id);
        excess--;
      }
    }
  }

  // ---------------------------------------------------------------- views

  projectView(pr: ProjectRec): Project {
    let active = 0;
    let last = "";
    let branch: string | undefined;
    let branchTs = "";
    for (const id of pr.ids) {
      const r = this.agents.get(id);
      if (!r) continue;
      if (ACTIVE.has(r.a.status)) active++;
      if (r.a.lastActivity > last) last = r.a.lastActivity;
      if (r.a.gitBranch && r.a.lastActivity >= branchTs && !r.a.worktree) {
        branch = r.a.gitBranch;
        branchTs = r.a.lastActivity;
      }
    }
    pr.p.agentIds = [...pr.ids];
    pr.p.activeCount = active;
    pr.p.lastActivity = last || pr.p.lastActivity;
    if (branch) pr.p.gitBranch = branch;
    return pr.p;
  }

  stats(): FloorStats {
    const now = this.now();
    const byVendor: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    let active = 0;
    let cost = 0;
    let haveCost = false;
    const today = new Date(now).toDateString();
    const activeProjects = new Set<string>();
    for (const rec of this.agents.values()) {
      const a = rec.a;
      byVendor[a.vendor] = (byVendor[a.vendor] ?? 0) + 1;
      byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
      if (ACTIVE.has(a.status)) {
        active++;
        activeProjects.add(a.projectId);
      }
      if (a.costUSD !== undefined && a.kind === "session" && new Date(rec.lastActivityMs).toDateString() === today) {
        cost += a.costUSD;
        haveCost = true;
      }
    }
    const s: FloorStats = {
      agentsTotal: this.agents.size,
      agentsActive: active,
      projectsActive: activeProjects.size,
      tokensPerMin: Math.round(this.tokenRate.perMinute(now)),
      toolCallsPerMin: Math.round(this.toolRate.perMinute(now) * 10) / 10,
      byVendor,
      byStatus,
    };
    if (haveCost) s.costUSDToday = Math.round(cost * 100) / 100;
    return s;
  }

  floor(): Floor {
    return {
      projects: [...this.projects.values()].map((p) => this.projectView(p)),
      agents: [...this.agents.values()].map((r) => r.a),
      stats: this.stats(),
      generatedAt: new Date(this.now()).toISOString(),
    };
  }

  detail(id: string): AgentDetail | undefined {
    const rec = this.agents.get(id);
    if (!rec) return undefined;
    return { ...rec.a, events: rec.events.toArray() };
  }

  // ---------------------------------------------------------------- broadcast

  private send(m: ServerMessage): void {
    this.emit("msg", m);
  }

  /** Emit queued events, then coalesced agent/project upserts. Called every flushMs. */
  flush(): void {
    if (!this.live) return;
    const evs = this.queuedEvents;
    this.queuedEvents = [];
    for (const e of evs) this.send({ t: "event", event: e });
    for (const id of this.dirtyAgents) {
      const r = this.agents.get(id);
      if (r) this.send({ t: "agent", agent: r.a });
    }
    this.dirtyAgents.clear();
    for (const id of this.dirtyProjects) {
      const pr = this.projects.get(id);
      if (pr) this.send({ t: "project", project: this.projectView(pr) });
    }
    this.dirtyProjects.clear();
  }

  emitStats(): void {
    if (!this.live) return;
    const s = this.stats();
    const j = JSON.stringify(s);
    if (j === this.lastStatsJson) return;
    this.lastStatsJson = j;
    this.send({ t: "stats", stats: s });
  }
}
