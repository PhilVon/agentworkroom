import { EventEmitter } from "node:events";
import type {
  Agent, AgentDetail, AgentEvent, AgentEventKind, AgentStatus, CurrentTool, Floor, FloorStats, Project, ServerMessage,
  TokenCounts, WaitingReason,
} from "./types.js";
import { LruMap, Ring, baseName, normalizePath, oneLine, projectRootOf, relPath, summarizeTool } from "./util.js";

export interface StoreOptions {
  /** waiting_user / error → idle after this much silence (contract default 120 s). */
  idleAfterS: number;
  /** thinking → idle after this much silence (long thinking blocks are written only when complete). */
  thinkingStaleS: number;
  /** an outstanding tool → idle after this much silence (a long build is not an idle agent). */
  toolStaleS: number;
  /** agents whose last activity is older than this are evicted. */
  windowHours: number;
  /** hard cap on agents kept (oldest inactive evicted first). */
  maxAgents: number;
  /** ring size per agent. */
  eventsPerAgent: number;
  /** broadcast coalescing interval (250 ms → ≤ 4 agent frames/s/agent). */
  flushMs: number;
  /** events per agent included in the snapshot's recentEvents. */
  recentPerAgent: number;
  /** injectable clock for tests. */
  now?: () => number;
}

export const DEFAULT_STORE_OPTIONS: StoreOptions = {
  idleAfterS: 120,
  thinkingStaleS: 600,
  toolStaleS: 1800,
  windowHours: 24,
  maxAgents: 600,
  eventsPerAgent: 300,
  flushMs: 250,
  recentPerAgent: 4,
};

const ACTIVE: ReadonlySet<AgentStatus> = new Set(["thinking", "tool", "waiting_user", "error"]);
const FILE_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit", "write_file", "replace"]);
export const SUBAGENT_TOOLS = new Set(["agent", "task"]);
/** Tools whose outstanding call means the agent is waiting on the human (inferable from the transcript alone). */
const HUMAN_TOOLS: Record<string, { reason: WaitingReason; detail: string }> = {
  askuserquestion: { reason: "question", detail: "asked you a question" },
  exitplanmode: { reason: "plan", detail: "plan awaiting approval" },
};

export interface PendingTool { id: string; name: string; summary: string; startedAt: string }

/** A timestamped status claim. Transcript records and hooks each keep their newest; the newer one wins. */
export interface Signal {
  status: AgentStatus;
  ts: number;
  detail?: string;
  reason?: WaitingReason;
  tool?: CurrentTool;
}

export interface Effective {
  status: AgentStatus;
  since: number;
  detail?: string;
  reason?: WaitingReason;
  source: "transcript" | "hook" | "decay";
  tool?: CurrentTool;
}

export interface StatusOpts {
  detail?: string;
  reason?: WaitingReason;
  /** a hook (server receive time) rather than a transcript record */
  hook?: boolean;
  tool?: CurrentTool;
}

/** Internal per-agent record. `a` is the contract object sent to clients as-is. */
export class AgentRec {
  events: Ring<AgentEvent>;
  pending = new Map<string, PendingTool>();
  usageByMsg = new LruMap<string, TokenCounts>(64);
  /** newest status-bearing transcript record */
  base: Signal = { status: "waiting_user", ts: 0, detail: "no activity yet", reason: "input" };
  /** newest status-bearing hook */
  hook?: Signal;
  /** explicit end (SessionEnd / SubagentStop hook, meta.finished); a newer record reopens */
  endedAt?: number;
  lastActivityMs = 0;
  cwd?: string;
  childIds = new Set<string>();
  /** parent side: Agent/Task tool_use id → child agent id */
  toolUseToChild = new Map<string, string>();
  /** meta.spawnDepth when known */
  spawnDepth?: number;
  sinceMs = 0;
  /** Agent/Task tool calls issued */
  spawnCalls = 0;
  private sig = "";
  /** Adapter-private scratch space. */
  x: Record<string, unknown> = {};
  sawTranscript = false;
  sawHook = false;
  constructor(public a: Agent, eventsCap: number) {
    this.events = new Ring<AgentEvent>(eventsCap);
  }
  /** returns true when the derived view changed */
  setSig(s: string): boolean {
    if (s === this.sig) return false;
    this.sig = s;
    return true;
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

/** Sliding-window rate counter (5 s buckets over 60 s by default). */
export class RateWindow {
  private buckets = new Map<number, number>();
  constructor(private readonly windowMs = 60_000, private readonly bucketMs = 5_000) {}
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

function fmtQuiet(s: number): string {
  if (s < 120) return `${Math.round(s)}s`;
  if (s < 7200) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

export function fmtDur(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${Math.round(s % 60)}s`;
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
  private vendorTokenRate = new Map<string, RateWindow>();
  private vendorToolRate = new Map<string, RateWindow>();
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
    this.relink();
    this.dirtyAgents.clear();
    this.dirtyProjects.clear();
    this.queuedEvents = [];
    this.sweep();
    this.timers.push(setInterval(() => this.flush(), this.opts.flushMs));
    this.timers.push(setInterval(() => this.tick(), 1000));
    this.timers.push(setInterval(() => this.evict(), 5000));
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
      status: "waiting_user",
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
    rec.sinceMs = rec.lastActivityMs;
    this.agents.set(a.id, rec);
    if (a.parentId) {
      const p = this.agents.get(a.parentId);
      if (p) this.linkChild(p, rec.a.id);
    }
    for (const other of this.agents.values()) if (other.a.parentId === a.id) rec.childIds.add(other.a.id);
    this.lineage(rec);
    this.apply(rec);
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
    if (rec.a.parentId) {
      const p = this.agents.get(rec.a.parentId);
      if (p?.childIds.delete(id)) this.apply(p);
    }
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
        if (cwd && normalizePath(cwd) !== pr.p.id && !rec.a.worktree) {
          const { worktree } = projectRootOf(cwd);
          if (worktree || !normalizePath(cwd).toLowerCase().startsWith(pr.p.id.toLowerCase())) rec.a.worktree = cwd;
        }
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
    // subagents always sit in their session's block
    for (const cid of rec.childIds) {
      const c = this.agents.get(cid);
      if (c && c.a.kind === "subagent" && c.a.projectId !== id) this.assignProject(c, id, name, pathStr);
    }
  }

  // ---------------------------------------------------------------- tree

  /** Register a parent → child link (optionally via the spawning tool_use id). */
  linkChild(parent: AgentRec, childId: string, toolUseId?: string): void {
    let changed = false;
    if (!parent.childIds.has(childId)) {
      parent.childIds.add(childId);
      changed = true;
    }
    if (toolUseId && parent.toolUseToChild.get(toolUseId) !== childId) {
      parent.toolUseToChild.set(toolUseId, childId);
      if (parent.toolUseToChild.size > 400) parent.toolUseToChild.delete(parent.toolUseToChild.keys().next().value as string);
      changed = true;
    }
    if (changed) {
      this.apply(parent);
      this.markDirty(parent);
    }
  }

  /** Re-link parents/children discovered in arbitrary order (called after backfill). */
  relink(): void {
    for (const rec of this.agents.values()) {
      const pid = rec.a.parentId;
      if (!pid) continue;
      const p = this.agents.get(pid);
      if (!p) continue;
      const tu = rec.a.parentToolUseId;
      const spawner = rec.a.spawnedBy ? this.agents.get(rec.a.spawnedBy) : undefined;
      this.linkChild(p, rec.a.id, spawner ? undefined : tu);
      if (spawner && tu) spawner.toolUseToChild.set(tu, rec.a.id);
      if (!rec.a.projectId && p.a.projectId) this.setCwd(rec, undefined, { inheritProjectId: p.a.projectId });
    }
    for (const rec of this.agents.values()) {
      this.lineage(rec);
      this.apply(rec);
    }
  }

  /** rootId / depth from the parent chain (bounded walk). */
  lineage(rec: AgentRec): void {
    let root = rec;
    for (let i = 0; i < 8 && root.a.parentId; i++) {
      const p = this.agents.get(root.a.parentId);
      if (!p) break;
      root = p;
    }
    const rootId = root === rec && rec.a.parentId ? rec.a.parentId : root.a.id;
    let depth = 0;
    if (rec.spawnDepth !== undefined) depth = rec.spawnDepth;
    else {
      let cur: AgentRec | undefined = rec;
      for (let i = 0; i < 8 && cur; i++) {
        const up: string | undefined = cur.a.spawnedBy ?? cur.a.parentId;
        if (!up) break;
        depth++;
        cur = this.agents.get(up);
      }
    }
    if (rec.a.rootId !== rootId || rec.a.depth !== depth) {
      rec.a.rootId = rootId;
      rec.a.depth = depth;
      this.markDirty(rec);
    }
  }

  // ---------------------------------------------------------------- status

  /**
   * Record a status claim. Transcript records and hooks each keep their newest claim; the effective
   * status is whichever is newer (hooks are instant, transcripts are the truth once written), then
   * decays to idle by time. Records older than the current claim are ignored (out-of-order splits).
   */
  setStatus(rec: AgentRec, status: AgentStatus, ts: string, o: StatusOpts = {}): void {
    const ms = Date.parse(ts) || this.now();
    const sig: Signal = { status, ts: ms };
    if (o.detail) sig.detail = o.detail;
    if (o.reason) sig.reason = o.reason;
    if (o.tool) sig.tool = o.tool;
    if (o.hook) {
      rec.hook = sig;
      if (status !== "done" && rec.endedAt !== undefined && ms > rec.endedAt) rec.endedAt = undefined;
    } else {
      if (ms < rec.base.ts) return;
      rec.base = sig;
      // a newer transcript record after an explicit end means the session was resumed
      if (rec.endedAt !== undefined && ms > rec.endedAt && status !== "done") rec.endedAt = undefined;
    }
    this.apply(rec);
  }

  /** Is any outstanding tool a subagent launch whose child is still working? */
  private waitingOnLiveChild(rec: AgentRec, now: number, depth: number): string | undefined {
    for (const p of rec.pending.values()) {
      if (!SUBAGENT_TOOLS.has(p.name.toLowerCase())) continue;
      const childId = rec.toolUseToChild.get(p.id);
      const child = childId ? this.agents.get(childId) : undefined;
      if (!child) continue;
      const s = this.derive(child, now, depth + 1).status;
      if (s !== "idle" && s !== "done") return child.a.title || child.a.agentType || "subagent";
    }
    return undefined;
  }

  private liveChildren(rec: AgentRec, now: number, depth: number): number {
    if (!rec.childIds.size || depth > 4) return 0;
    let live = 0;
    for (const id of rec.childIds) {
      const c = this.agents.get(id);
      if (!c) continue;
      const s = this.derive(c, now, depth + 1).status;
      if (s === "thinking" || s === "tool") live++;
    }
    return live;
  }

  private withChildren(detail: string | undefined, rec: AgentRec, now: number, depth: number): string | undefined {
    const live = this.liveChildren(rec, now, depth);
    if (!live) return detail;
    const note = `${live} subagent${live > 1 ? "s" : ""} working`;
    return detail ? `${detail}; ${note}` : note;
  }

  private latestPending(rec: AgentRec): PendingTool | undefined {
    let best: PendingTool | undefined;
    for (const p of rec.pending.values()) if (!best || p.startedAt >= best.startedAt) best = p;
    return best;
  }

  /** Pure derivation of the live status at `now`. */
  derive(rec: AgentRec, now = this.now(), depth = 0): Effective {
    if (rec.endedAt !== undefined) {
      const byHook = rec.hook?.status === "done" && rec.hook.ts >= rec.base.ts;
      return {
        status: "done",
        since: rec.endedAt,
        source: byHook ? "hook" : "transcript",
        detail: (byHook ? rec.hook!.detail : undefined) ?? (rec.a.kind === "subagent" ? "finished" : "session ended"),
      };
    }
    let cur: Signal & { source: "transcript" | "hook" };
    if (rec.hook && rec.hook.ts >= rec.base.ts) cur = { ...rec.hook, source: "hook" };
    else cur = { ...rec.base, source: "transcript" };
    if (cur.status === "done") return { status: "done", since: cur.ts, detail: cur.detail, source: cur.source };

    let tool: CurrentTool | undefined = cur.status === "tool" ? cur.tool : undefined;
    if (cur.status === "tool" && !tool) {
      const p = this.latestPending(rec);
      if (p) tool = { name: p.name, summary: p.summary, startedAt: p.startedAt, id: p.id };
    }
    // An outstanding AskUserQuestion / ExitPlanMode is the human's move, not a running tool.
    if (cur.status === "tool") {
      for (const p of rec.pending.values()) {
        const h = HUMAN_TOOLS[p.name.toLowerCase()];
        if (h) {
          cur = { ...cur, status: "waiting_user", reason: h.reason, detail: h.detail };
          tool = undefined;
          break;
        }
      }
    }

    const last = Math.max(rec.lastActivityMs, cur.ts);
    const quietS = (now - last) / 1000;
    const limit = cur.status === "thinking" ? this.opts.thinkingStaleS : cur.status === "tool" ? this.opts.toolStaleS : this.opts.idleAfterS;
    if (quietS > limit) {
      if (cur.status === "tool" && depth < 8) {
        const child = this.waitingOnLiveChild(rec, now, depth);
        if (child) return { status: "tool", since: cur.ts, detail: `waiting on subagent: ${oneLine(child, 60)}`, source: cur.source, tool };
      }
      const was = cur.status === "waiting_user" && cur.reason ? `waiting_user: ${cur.reason}` : cur.status;
      return {
        status: "idle",
        since: last + limit * 1000,
        source: "decay",
        detail: this.withChildren(`quiet ${fmtQuiet(quietS)} (was ${was})`, rec, now, depth),
        reason: cur.status === "waiting_user" ? cur.reason : undefined,
      };
    }
    let detail = cur.detail;
    if (cur.status === "waiting_user") detail = this.withChildren(detail, rec, now, depth);
    else if (cur.status === "tool" && depth < 8 && tool && SUBAGENT_TOOLS.has(tool.name.toLowerCase())) {
      const child = this.waitingOnLiveChild(rec, now, depth);
      if (child) detail = `waiting on subagent: ${oneLine(child, 60)}`;
    }
    return {
      status: cur.status,
      since: cur.ts || rec.lastActivityMs,
      detail,
      reason: cur.status === "waiting_user" ? cur.reason : undefined,
      source: cur.source,
      tool: cur.status === "tool" ? tool : undefined,
    };
  }

  /** Write the derived status into the contract object; marks dirty when anything visible changed. */
  apply(rec: AgentRec, now = this.now()): boolean {
    const eff = this.derive(rec, now);
    const a = rec.a;
    if (a.status !== eff.status) rec.sinceMs = eff.since;
    a.status = eff.status;
    a.statusSince = new Date(rec.sinceMs || eff.since).toISOString();
    setOpt(a, "statusDetail", eff.detail);
    a.statusSource = eff.source;
    setOpt(a, "waitingReason", eff.reason);
    setOpt(a, "currentTool", eff.tool);
    setOpt(a, "pendingTools", rec.pending.size || undefined);
    setOpt(a, "childIds", rec.childIds.size ? [...rec.childIds] : undefined);
    a.counts.subagents = Math.max(rec.spawnCalls, rec.childIds.size);
    const t = eff.tool;
    const sig = `${eff.status}|${a.statusSince}|${eff.detail ?? ""}|${eff.reason ?? ""}|${eff.source}|${t ? `${t.id}|${t.name}|${t.summary}` : ""}|${rec.pending.size}|${rec.childIds.size}`;
    if (rec.setSig(sig)) {
      this.markDirty(rec);
      return true;
    }
    return false;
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
    this.event(rec, "prompt", text, ts);
    this.touch(rec, ts);
    this.setStatus(rec, "thinking", ts);
  }

  toolStart(rec: AgentRec, callId: string, name: string, input: unknown, ts: string, summaryOverride?: string): void {
    const id = callId || `anon-${this.seq}`;
    if (rec.pending.has(id)) return; // split/duplicate record
    const summary = summaryOverride ?? summarizeTool(name, input, rec.cwd);
    rec.pending.set(id, { id, name, summary, startedAt: ts });
    if (rec.pending.size > 64) rec.pending.delete(rec.pending.keys().next().value as string);
    rec.a.counts.toolCalls++;
    rec.a.tools[name] = (rec.a.tools[name] ?? 0) + 1;
    const ms = Date.parse(ts);
    this.toolRate.add(ms, 1, this.now());
    vrate(this.vendorToolRate, rec.a.vendor).add(ms, 1, this.now());
    const lower = name.toLowerCase();
    if (SUBAGENT_TOOLS.has(lower)) rec.spawnCalls++;
    if (FILE_TOOLS.has(lower) && input && typeof input === "object") {
      const fp = (input as Record<string, unknown>).file_path ?? (input as Record<string, unknown>).notebook_path;
      if (typeof fp === "string") this.fileTouched(rec, fp);
    }
    this.event(rec, "tool_start", summary ? `${name}: ${summary}` : name, ts, name);
    this.touch(rec, ts);
    this.setStatus(rec, "tool", ts);
  }

  toolEnd(rec: AgentRec, callId: string, ts: string, isError: boolean, detail?: string): void {
    const p = rec.pending.get(callId);
    rec.pending.delete(callId);
    const name = p?.name ?? "tool";
    if (isError) {
      rec.a.counts.errors++;
      rec.a.lastError = oneLine(`${name}: ${detail || "failed"}`, 200);
      rec.a.lastErrorAt = ts;
      this.event(rec, "tool_error", `${name} failed${detail ? `: ${detail}` : ""}`, ts, name);
    } else {
      const dur = p ? Date.parse(ts) - Date.parse(p.startedAt) : NaN;
      this.event(rec, "tool_end", `${name}${detail ? `: ${detail}` : " done"}${Number.isFinite(dur) && dur >= 0 ? ` (${fmtDur(dur)})` : ""}`, ts, name);
    }
    this.touch(rec, ts);
    if (rec.pending.size) this.setStatus(rec, "tool", ts);
    else if (isError) this.setStatus(rec, "error", ts, { detail: `${name} failed` });
    else this.setStatus(rec, "thinking", ts);
  }

  text(rec: AgentRec, text: string, ts: string): void {
    if (!text.trim()) return;
    rec.a.lastText = oneLine(text, 240);
    this.event(rec, "text", text, ts);
    this.touch(rec, ts);
    if (rec.pending.size === 0) this.setStatus(rec, "thinking", ts);
  }

  thinking(rec: AgentRec, text: string, ts: string): void {
    this.event(rec, "thinking", text || "thinking", ts);
    this.touch(rec, ts);
    if (rec.pending.size === 0) this.setStatus(rec, "thinking", ts);
  }

  /** Model finished its turn. Sessions wait for the human; subagents are done. */
  turnEnd(rec: AgentRec, ts: string, summary = "turn ended", detail?: string, emit = true): void {
    rec.pending.clear();
    if (emit) this.event(rec, "turn_end", summary, ts);
    this.touch(rec, ts);
    if (rec.a.kind === "subagent") this.setStatus(rec, "done", ts, { detail: detail ?? "final answer returned" });
    else this.setStatus(rec, "waiting_user", ts, { detail: detail ?? "turn ended", reason: "turn_end" });
  }

  /** The human's move for a specific reason (interrupt, approval request, question). */
  waiting(rec: AgentRec, ts: string, reason: WaitingReason, detail: string, clearPending = false): void {
    if (clearPending) rec.pending.clear();
    this.event(rec, "status", detail, ts);
    this.touch(rec, ts);
    this.setStatus(rec, "waiting_user", ts, { reason, detail });
  }

  error(rec: AgentRec, summary: string, ts: string): void {
    rec.a.counts.errors++;
    rec.a.lastError = oneLine(summary, 200);
    rec.a.lastErrorAt = ts;
    this.event(rec, "status", `error: ${summary}`, ts);
    this.touch(rec, ts);
    this.setStatus(rec, "error", ts, { detail: oneLine(summary, 80) });
  }

  compact(rec: AgentRec, summary: string, ts: string): void {
    rec.a.counts.compactions++;
    this.event(rec, "compact", summary, ts);
    this.touch(rec, ts);
  }

  /** Explicit end (meta.finished, SubagentStop, SessionEnd). A newer record reopens the agent. */
  done(rec: AgentRec, ts: string, summary = "finished", viaHook = false): void {
    const ms = Date.parse(ts) || this.now();
    rec.pending.clear();
    if (rec.endedAt === undefined && rec.a.status !== "done") {
      this.event(rec, rec.a.kind === "subagent" ? "subagent_end" : "status", summary, ts);
    }
    rec.endedAt = Math.max(ms, rec.lastActivityMs);
    if (viaHook) rec.hook = { status: "done", ts: ms, detail: summary };
    this.apply(rec);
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

  private rate(rec: AgentRec, n: number, ts: string): void {
    const ms = Date.parse(ts);
    this.tokenRate.add(ms, n, this.now());
    vrate(this.vendorTokenRate, rec.a.vendor).add(ms, n, this.now());
  }

  /** Add token usage. Rates count everything except cache reads (which dwarf real work). */
  addTokens(rec: AgentRec, d: Partial<TokenCounts>, ts: string): void {
    const t = rec.a.tokens;
    t.input += d.input ?? 0;
    t.output += d.output ?? 0;
    t.cacheRead += d.cacheRead ?? 0;
    t.cacheWrite += d.cacheWrite ?? 0;
    t.thinking += d.thinking ?? 0;
    this.rate(rec, (d.input ?? 0) + (d.output ?? 0) + (d.cacheWrite ?? 0), ts);
    this.markDirty(rec);
  }

  /** Set cumulative totals (vendors that report running totals); the delta feeds rates. */
  setTokenTotals(rec: AgentRec, totals: TokenCounts, ts: string): void {
    const t = rec.a.tokens;
    const d = Math.max(0, totals.input - t.input) + Math.max(0, totals.output - t.output) + Math.max(0, totals.cacheWrite - t.cacheWrite);
    rec.a.tokens = { ...totals };
    this.rate(rec, d, ts);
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

  /** Once a second: time-based decay and child-dependent status can change without any new record. */
  tick(): void {
    const now = this.now();
    for (const rec of this.agents.values()) {
      if (rec.endedAt !== undefined && rec.a.status === "done") continue;
      this.apply(rec, now);
    }
    this.flush();
    this.emitStats();
  }

  /** Status refresh for everything + eviction (used at startup). */
  sweep(): void {
    const now = this.now();
    for (const rec of this.agents.values()) this.apply(rec, now);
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
    pr.p.agentIds = [...pr.ids].sort();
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
    let waiting = 0;
    let cost = 0;
    let haveCost = false;
    const today = new Date(now).toDateString();
    const activeProjects = new Set<string>();
    for (const rec of this.agents.values()) {
      const a = rec.a;
      byVendor[a.vendor] = (byVendor[a.vendor] ?? 0) + 1;
      byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
      if (a.status === "waiting_user") waiting++;
      if (ACTIVE.has(a.status)) {
        active++;
        activeProjects.add(a.projectId);
      }
      if (a.costTodayUSD !== undefined && a.costDay === today) {
        cost += a.costTodayUSD;
        haveCost = true;
      }
    }
    const per = (m: Map<string, RateWindow>, round: (n: number) => number) => {
      const o: Record<string, number> = {};
      for (const [v, w] of m) {
        const n = round(w.perMinute(now));
        if (n) o[v] = n;
      }
      return o;
    };
    const s: FloorStats = {
      agentsTotal: this.agents.size,
      agentsActive: active,
      projectsActive: activeProjects.size,
      tokensPerMin: Math.round(this.tokenRate.perMinute(now)),
      toolCallsPerMin: Math.round(this.toolRate.perMinute(now)),
      byVendor,
      byStatus,
      tokensPerMinByVendor: per(this.vendorTokenRate, Math.round),
      toolCallsPerMinByVendor: per(this.vendorToolRate, Math.round),
      waitingCount: waiting,
    };
    if (haveCost) s.costUSDToday = Math.round(cost * 100) / 100;
    return s;
  }

  recentEvents(): AgentEvent[] {
    const out: AgentEvent[] = [];
    const n = this.opts.recentPerAgent;
    for (const rec of this.agents.values()) {
      const arr = rec.events.toArray();
      for (let i = Math.max(0, arr.length - n); i < arr.length; i++) out.push(arr[i]);
    }
    return out.sort((x, y) => x.seq - y.seq);
  }

  floor(): Floor {
    return {
      projects: [...this.projects.values()].map((p) => this.projectView(p)),
      agents: [...this.agents.values()].map((r) => r.a),
      stats: this.stats(),
      generatedAt: new Date(this.now()).toISOString(),
      recentEvents: this.recentEvents(),
      idleAfterS: this.opts.idleAfterS,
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
    // a child's change can change its parent's derived status ("waiting on subagent", "N working")
    for (const id of [...this.dirtyAgents]) {
      const r = this.agents.get(id);
      const p = r?.a.parentId ? this.agents.get(r.a.parentId) : undefined;
      if (p) this.apply(p);
      const s = r?.a.spawnedBy ? this.agents.get(r.a.spawnedBy) : undefined;
      if (s) this.apply(s);
    }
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

function vrate(m: Map<string, RateWindow>, vendor: string): RateWindow {
  let w = m.get(vendor);
  if (!w) m.set(vendor, (w = new RateWindow()));
  return w;
}

function setOpt<K extends keyof Agent>(a: Agent, k: K, v: Agent[K] | undefined): void {
  if (v === undefined || v === "") delete a[k];
  else a[k] = v;
}
