import type { Agent, AgentCounts, AgentEvent, AgentStatus, AgentTokens, CurrentTool, Vendor } from "./types.js";
import { iso, oneLine, relPath, toolSummary } from "./util.js";

export interface StatusOpts {
  /** waiting_user / error → idle after this many seconds without activity (contract default 120). */
  idleAfterS: number;
  /** thinking with no new record for this long → idle (long extended-thinking blocks are written only when complete). */
  thinkingStaleS: number;
  /** an outstanding tool with no activity for this long → idle (killed process / abandoned prompt). */
  toolStaleS: number;
}

export const DEFAULT_STATUS_OPTS: StatusOpts = { idleAfterS: 120, thinkingStaleS: 600, toolStaleS: 1800 };

export interface Outstanding {
  id: string;
  name: string;
  summary: string;
  startedAt: number;
}

export interface BaseStatus {
  status: AgentStatus;
  ts: number;
  detail?: string;
}

export interface HookStatus extends BaseStatus {
  tool?: CurrentTool;
}

export interface Effective {
  status: AgentStatus;
  since: number;
  detail?: string;
  source: "transcript" | "hook" | "decay";
  currentTool?: CurrentTool;
}

export type EventSink = (a: AgentState, kind: AgentEvent["kind"], summary: string, ts: number, tool?: string) => void;
export type RateSink = (kind: "tokens" | "tools", n: number, ts: number) => void;

const MAX_FILES = 50;
const MAX_EVENTS = 300;

/** Agent id → AgentState lookup, used to keep a parent "tool" while its synchronous subagent works. */
export type Lookup = (id: string) => AgentState | undefined;

/**
 * Mutable per-agent state. Adapters feed it records; `effective()` derives the live status.
 * Status inference is deliberately conservative: every status must be justified by the
 * newest status-bearing record (or hook), with time-based decay to `idle`.
 */
export class AgentState {
  readonly id: string;
  readonly vendor: Vendor;
  readonly kind: "session" | "subagent";
  readonly sessionId: string;
  parentId?: string;
  projectId = "";
  cwd?: string;

  customTitle?: string;
  agentName?: string;
  firstPrompt?: string;
  agentType?: string;
  description?: string;
  model?: string;
  effort?: string;
  entrypoint?: string;
  version?: string;
  permissionMode?: string;
  gitBranch?: string;
  worktree?: string;
  parentToolUseId?: string;
  spawnDepth?: number;
  /** nested subagents: the agent whose Agent tool_use spawned this one (parentId stays the session) */
  spawnedBy?: string;
  linesAdded?: number;
  linesRemoved?: number;

  base: BaseStatus;
  hook?: HookStatus;
  /** Explicit end (SessionEnd hook, meta.finished, Codex subagent task_complete). */
  endedAt?: number;

  outstanding = new Map<string, Outstanding>();
  /** usage per API message id, so split records are counted once */
  usageByMsg = new Map<string, AgentTokens>();
  tokens: AgentTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 };
  contextTokens?: number;
  contextLimit?: number;
  costUSD?: number;
  counts: AgentCounts = { turns: 0, toolCalls: 0, errors: 0, compactions: 0, subagents: 0 };
  tools: Record<string, number> = {};
  files: string[] = [];
  lastText?: string;
  lastUserPrompt?: string;
  startedAt: number;
  lastActivity: number;
  fromTranscript = false;
  private hasActivity = false;
  fromHook = false;
  childIds = new Set<string>();
  /** parent side: Agent/Task tool_use id → child agent id */
  toolUseToChild = new Map<string, string>();
  events: AgentEvent[] = [];

  /** last emitted effective status (for statusSince) */
  lastEff?: Effective;
  dirty = true;
  /** set while replaying a file on startup: suppress live broadcast */
  replaying = false;

  constructor(
    init: { id: string; vendor: Vendor; kind: "session" | "subagent"; sessionId: string; parentId?: string; ts: number },
    private sink: EventSink = () => {},
    private rate: RateSink = () => {},
  ) {
    this.id = init.id;
    this.vendor = init.vendor;
    this.kind = init.kind;
    this.sessionId = init.sessionId;
    this.parentId = init.parentId;
    this.startedAt = init.ts;
    this.lastActivity = init.ts;
    // ts 0: any real record, however old, supersedes the placeholder status
    this.base = { status: "waiting_user", ts: 0, detail: "no activity yet" };
  }

  setSinks(sink: EventSink, rate: RateSink): void {
    this.sink = sink;
    this.rate = rate;
  }

  // ---------- generic mutators used by adapters ----------

  touch(ts: number): void {
    if (!this.hasActivity) {
      // the creation time was only a placeholder; the first real timestamp defines the agent
      this.hasActivity = true;
      this.startedAt = ts;
      this.lastActivity = ts;
    }
    if (ts > this.lastActivity) this.lastActivity = ts;
    if (ts < this.startedAt) this.startedAt = ts;
    this.dirty = true;
  }

  setBase(status: AgentStatus, ts: number, detail?: string): void {
    // records can arrive slightly out of order across split writes; newest wins
    if (ts < this.base.ts) return;
    this.base = { status, ts, detail };
    // a newer transcript record after an explicit end means the session was resumed
    if (this.endedAt !== undefined && ts > this.endedAt && status !== "done") this.endedAt = undefined;
    this.dirty = true;
  }

  event(kind: AgentEvent["kind"], summary: string, ts: number, tool?: string): void {
    this.sink(this, kind, oneLine(summary, 200), ts, tool);
  }

  pushEvent(ev: AgentEvent): void {
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
  }

  /** Replace the usage recorded for an API message id (dedupes split records). */
  setUsage(messageId: string | undefined, u: AgentTokens, ts: number): void {
    const key = messageId || `anon-${ts}-${this.usageByMsg.size}`;
    const prev = this.usageByMsg.get(key);
    const delta: AgentTokens = {
      input: u.input - (prev?.input ?? 0),
      output: u.output - (prev?.output ?? 0),
      cacheRead: u.cacheRead - (prev?.cacheRead ?? 0),
      cacheWrite: u.cacheWrite - (prev?.cacheWrite ?? 0),
      thinking: u.thinking - (prev?.thinking ?? 0),
    };
    this.usageByMsg.set(key, u);
    this.tokens.input += delta.input;
    this.tokens.output += delta.output;
    this.tokens.cacheRead += delta.cacheRead;
    this.tokens.cacheWrite += delta.cacheWrite;
    this.tokens.thinking += delta.thinking;
    const n = delta.input + delta.output + delta.cacheWrite;
    if (n > 0) this.rate("tokens", n, ts);
    this.dirty = true;
  }

  toolStart(id: string, name: string, input: unknown, ts: number): Outstanding {
    const existing = this.outstanding.get(id);
    if (existing) return existing; // split/duplicate record
    const o: Outstanding = { id, name, summary: toolSummary(name, input, this.projectId), startedAt: ts };
    this.outstanding.set(id, o);
    this.counts.toolCalls++;
    this.tools[name] = (this.tools[name] ?? 0) + 1;
    this.rate("tools", 1, ts);
    this.event("tool_start", o.summary ? `${name}: ${o.summary}` : name, ts, name);
    this.dirty = true;
    return o;
  }

  /** Returns the resolved tool (if it was outstanding). */
  toolEnd(id: string, isError: boolean, ts: number, errText?: string): Outstanding | undefined {
    const o = this.outstanding.get(id);
    if (o) this.outstanding.delete(id);
    if (isError) {
      this.counts.errors++;
      this.event("tool_error", `${o?.name ?? "tool"} failed${errText ? ": " + errText : ""}`, ts, o?.name);
    } else if (o) {
      const dur = ts - o.startedAt;
      this.event("tool_end", `${o.name} done${dur >= 0 ? ` (${fmtDur(dur)})` : ""}`, ts, o.name);
    }
    this.dirty = true;
    return o;
  }

  addFile(file: string): void {
    if (!file) return;
    const rel = relPath(file, this.projectId);
    const i = this.files.indexOf(rel);
    if (i >= 0) this.files.splice(i, 1);
    this.files.unshift(rel);
    if (this.files.length > MAX_FILES) this.files.length = MAX_FILES;
    this.dirty = true;
  }

  // ---------- derivation ----------

  latestOutstanding(): Outstanding | undefined {
    let best: Outstanding | undefined;
    for (const o of this.outstanding.values()) if (!best || o.startedAt >= best.startedAt) best = o;
    return best;
  }

  /** Is any outstanding tool a subagent launch whose child is still working? */
  private waitingOnLiveChild(now: number, opts: StatusOpts, lookup: Lookup, depth: number): boolean {
    for (const o of this.outstanding.values()) {
      const childId = this.toolUseToChild.get(o.id);
      if (!childId) continue;
      const child = lookup(childId);
      if (!child) continue;
      const s = child.effective(now, opts, lookup, depth + 1).status;
      if (s !== "idle" && s !== "done") return true;
    }
    return false;
  }

  effective(now: number, opts: StatusOpts, lookup: Lookup, depth = 0): Effective {
    if (this.endedAt !== undefined) {
      const byHook = this.hook?.status === "done" && this.hook.ts >= this.base.ts;
      return {
        status: "done",
        since: this.endedAt,
        source: byHook ? "hook" : "transcript",
        detail: (byHook ? this.hook!.detail : undefined) ?? (this.kind === "subagent" ? "finished" : "session ended"),
      };
    }
    // Newest signal wins: hooks are instant, transcript records are the truth once written.
    let cur: { status: AgentStatus; ts: number; detail?: string; source: "transcript" | "hook" };
    let tool: CurrentTool | undefined;
    if (this.hook && this.hook.ts >= this.base.ts) {
      cur = { status: this.hook.status, ts: this.hook.ts, detail: this.hook.detail, source: "hook" };
      if (this.hook.status === "tool") tool = this.hook.tool;
    } else {
      cur = { status: this.base.status, ts: this.base.ts, detail: this.base.detail, source: "transcript" };
    }
    if (cur.status === "tool" && !tool) {
      const o = this.latestOutstanding();
      if (o) tool = { name: o.name, summary: o.summary, startedAt: iso(o.startedAt), id: o.id };
    }
    if (cur.status === "done") return { status: "done", since: cur.ts, detail: cur.detail, source: cur.source };

    const quietS = (now - Math.max(this.lastActivity, cur.ts)) / 1000;
    let limit: number;
    switch (cur.status) {
      case "thinking": limit = opts.thinkingStaleS; break;
      case "tool": limit = opts.toolStaleS; break;
      default: limit = opts.idleAfterS;
    }
    if (quietS > limit) {
      // a synchronous subagent launch stays "tool" for as long as the child is live
      if (cur.status === "tool" && depth < 8 && this.waitingOnLiveChild(now, opts, lookup, depth)) {
        return { status: "tool", since: cur.ts, detail: "waiting on subagent", source: cur.source, currentTool: tool };
      }
      const since = Math.max(this.lastActivity, cur.ts) + limit * 1000;
      return { status: "idle", since, source: "decay", detail: this.withChildren(`quiet ${fmtQuiet(quietS)} (was ${cur.status})`, now, opts, lookup, depth) };
    }
    const detail = cur.status === "waiting_user" ? this.withChildren(cur.detail, now, opts, lookup, depth) : cur.detail;
    return { status: cur.status, since: cur.ts, detail, source: cur.source, currentTool: cur.status === "tool" ? tool : undefined };
  }

  /** A session whose turn ended can still have background subagents working: say so. */
  private withChildren(detail: string | undefined, now: number, opts: StatusOpts, lookup: Lookup, depth: number): string | undefined {
    if (!this.childIds.size || depth > 4) return detail;
    let live = 0;
    for (const id of this.childIds) {
      const c = lookup(id);
      if (!c) continue;
      const s = c.effective(now, opts, lookup, depth + 1).status;
      if (s === "thinking" || s === "tool") live++;
    }
    if (!live) return detail;
    const note = `${live} subagent${live > 1 ? "s" : ""} working`;
    return detail ? `${detail}; ${note}` : note;
  }

  title(): string {
    return (
      this.customTitle ||
      this.agentName ||
      (this.kind === "subagent" ? this.description : undefined) ||
      (this.firstPrompt ? oneLine(this.firstPrompt, 80) : undefined) ||
      this.description ||
      `${this.vendor} ${this.sessionId.slice(0, 8)}`
    );
  }

  toAgent(now: number, opts: StatusOpts, lookup: Lookup): Agent {
    const eff = this.effective(now, opts, lookup);
    let since = eff.since;
    if (this.lastEff && this.lastEff.status === eff.status) since = this.lastEff.since;
    this.lastEff = { ...eff, since };
    const a: Agent = {
      id: this.id,
      vendor: this.vendor,
      kind: this.kind,
      sessionId: this.sessionId,
      projectId: this.projectId,
      title: this.title(),
      status: eff.status,
      statusSince: iso(since),
      startedAt: iso(this.startedAt),
      lastActivity: iso(this.lastActivity),
      counts: { ...this.counts, subagents: Math.max(this.counts.subagents, this.childIds.size) },
      tools: { ...this.tools },
      tokens: { ...this.tokens },
      filesTouched: [...this.files],
      source: this.fromHook && this.fromTranscript ? "both" : this.fromHook ? "hook" : "transcript",
      statusSource: eff.source,
    };
    if (this.parentId) a.parentId = this.parentId;
    const opt: Partial<Agent> = {
      agentType: this.agentType,
      description: this.description,
      model: this.model,
      effort: this.effort,
      entrypoint: this.entrypoint,
      version: this.version,
      permissionMode: this.permissionMode,
      gitBranch: this.gitBranch,
      worktree: this.worktree,
      currentTool: eff.currentTool,
      lastText: this.lastText,
      lastUserPrompt: this.lastUserPrompt,
      contextTokens: this.contextTokens,
      contextLimit: this.contextLimit,
      costUSD: this.costUSD,
      statusDetail: eff.detail,
      parentToolUseId: this.parentToolUseId,
      spawnDepth: this.spawnDepth,
      spawnedBy: this.spawnedBy,
      linesAdded: this.linesAdded,
      linesRemoved: this.linesRemoved,
    };
    for (const [k, v] of Object.entries(opt)) if (v !== undefined && v !== "") (a as any)[k] = v;
    if (this.outstanding.size) a.pendingTools = this.outstanding.size;
    if (this.childIds.size) a.childIds = [...this.childIds];
    return a;
  }
}

function fmtQuiet(s: number): string {
  if (s < 120) return `${Math.round(s)}s`;
  if (s < 7200) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

export function fmtDur(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${Math.round(s % 60)}s`;
}

export function clip(s: string | undefined, n = 240): string | undefined {
  if (!s) return undefined;
  const t = s.replace(/\s+/g, " ").trim();
  if (!t) return undefined;
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}
