import * as fs from "node:fs";
import * as path from "node:path";
import { AgentState, clip } from "../agent.js";
import type { Store } from "../store.js";
import { Tailer, parseLine } from "../tailer.js";
import { firstLine, normPath, parseTs, projectFromCwd, textOf, toolWrittenFile } from "../util.js";
import type { Adapter } from "./adapter.js";

/** Record types we never need: skipped on a 96-byte prefix check, before JSON.parse. */
const SKIP_PREFIX = /^\{"type":"(api-request|data-flow|file-history-snapshot|atis-latch|artifact-|derived-from|tools-used|queue-operation|mode"|relocated)/;
/** Attachment records are numerous and irrelevant to status; their key appears early. */
const ATTACHMENT_PREFIX = /"attachment":\{"type":"/;

const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);

interface FileEntry {
  tailer: Tailer;
  agentId: string;
  kind: "session" | "subagent";
  metaMtime?: number;
  continuing?: boolean;
}

const LIVE_READ_BYTES = 8 << 20;
/** models observed with > 200k context: they run with a 1M window on this machine */
const models1M = new Set<string>();

/** Claude Code transcripts under ~/.claude/projects (sessions, subagents, meta.json). */
export class ClaudeAdapter implements Adapter {
  readonly vendor = "claude";
  private files = new Map<string, FileEntry>(); // normalised file path → entry
  /** Agent/Task tool_use id → id of the agent that issued it */
  private spawnToolUses = new Map<string, string>();
  /** tool_use id → child agent id waiting for its spawner to be seen */
  private pendingSpawn = new Map<string, string>();
  private lastTs = new Map<string, number>();
  private endNotified = new Set<string>();

  constructor(
    private store: Store,
    readonly root: string,
    private windowMs: number,
  ) {}

  filesWatched(): number {
    return this.files.size;
  }

  poll(): void {
    for (const [n, e] of this.files) {
      this.pump(e, n);
      if (e.kind === "subagent") {
        const mm = mtime(n.slice(0, -".jsonl".length) + ".meta.json");
        if (mm && mm !== e.metaMtime) this.loadMeta(n);
      }
    }
  }

  // ---------- discovery ----------

  /** Initial scan: only files modified inside the recency window are loaded. */
  scan(): void {
    const cutoff = Date.now() - this.windowMs;
    let projDirs: string[] = [];
    try {
      projDirs = fs.readdirSync(this.root);
    } catch {
      return;
    }
    const subagentFiles: string[] = [];
    for (const d of projDirs) {
      const pd = path.join(this.root, d);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(pd, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const fp = path.join(pd, e.name);
        if (e.isFile() && e.name.endsWith(".jsonl")) {
          if (mtime(fp) >= cutoff) this.onFile(fp);
        } else if (e.isDirectory()) {
          const sd = path.join(fp, "subagents");
          let subs: string[];
          try {
            subs = fs.readdirSync(sd);
          } catch {
            continue;
          }
          for (const s of subs) {
            if (s.endsWith(".jsonl")) {
              const sp = path.join(sd, s);
              if (mtime(sp) >= cutoff) subagentFiles.push(sp);
            }
          }
        }
      }
    }
    // sessions first so subagents find their parents
    for (const sp of subagentFiles) this.onFile(sp);
    this.store.relink();
    // apply what we learnt about 1M-context models to agents loaded before we learnt it
    for (const a of this.store.agents.values()) {
      if (a.vendor === "claude" && a.model && models1M.has(a.model) && a.contextLimit === 200_000) {
        a.contextLimit = 1_000_000;
        a.dirty = true;
      }
    }
  }

  /** A path changed (from the watcher or the poller). */
  onFile(file: string): void {
    const n = normPath(file);
    const base = path.basename(n);
    if (base.endsWith(".meta.json") && n.includes("/subagents/")) {
      const jsonl = n.slice(0, -".meta.json".length) + ".jsonl";
      if (this.files.has(jsonl)) this.loadMeta(jsonl);
      return;
    }
    if (base === "custom-title.json") {
      this.loadCustomTitle(n);
      return;
    }
    if (!base.endsWith(".jsonl")) return;
    let entry = this.files.get(n);
    if (!entry) {
      const id = this.classify(n);
      if (!id) return;
      entry = { tailer: new Tailer(file, skipLine), agentId: id.agentId, kind: id.kind };
      this.files.set(n, entry);
      const a = this.ensureAgent(id);
      if (id.kind === "subagent") this.loadMeta(n);
      else this.loadCustomTitle(path.posix.join(n.slice(0, -".jsonl".length), "custom-title.json"));
      a.replaying = true;
      this.pump(entry, n);
      a.replaying = false;
      return;
    }
    this.pump(entry, n);
  }

  private classify(n: string): { kind: "session" | "subagent"; agentId: string; sessionId: string; sub?: string } | undefined {
    const parts = n.split("/");
    const file = parts[parts.length - 1]!;
    if (parts[parts.length - 2] === "subagents") {
      const m = /^agent-(.+)\.jsonl$/.exec(file);
      if (!m) return undefined;
      const sessionId = parts[parts.length - 3]!;
      return { kind: "subagent", sessionId, sub: m[1], agentId: `claude:${sessionId}:${m[1]}` };
    }
    // only direct children of a project dir are sessions
    const rootN = normPath(this.root);
    if (parts.slice(0, -2).join("/").toLowerCase() !== rootN.toLowerCase()) return undefined;
    const sessionId = file.slice(0, -".jsonl".length);
    return { kind: "session", sessionId, agentId: `claude:${sessionId}` };
  }

  private ensureAgent(id: { kind: "session" | "subagent"; agentId: string; sessionId: string }): AgentState {
    const a = this.store.getOrCreate({
      id: id.agentId,
      vendor: "claude",
      kind: id.kind,
      sessionId: id.sessionId,
      parentId: id.kind === "subagent" ? `claude:${id.sessionId}` : undefined,
      ts: Date.now(),
    });
    a.fromTranscript = true;
    return a;
  }

  private pump(entry: FileEntry, n: string): void {
    let a = this.store.agents.get(entry.agentId);
    if (!a) return;
    // live reads are bounded so one huge append can't stall the event loop; the rest
    // continues on the next turn
    const res = entry.tailer.read((line) => {
      const r = parseLine(line);
      if (r) this.handle(a!, r);
    }, a.replaying ? Infinity : LIVE_READ_BYTES);
    if (res.more && !entry.continuing) {
      entry.continuing = true;
      setImmediate(() => {
        entry.continuing = false;
        this.pump(entry, n);
      });
    }
    if (res.reset) {
      // truncated / replaced: rebuild this agent from the file's new contents
      this.store.agents.delete(entry.agentId);
      const id = this.classify(n);
      if (!id) return;
      entry.tailer = new Tailer(entry.tailer.path, skipLine);
      a = this.ensureAgent(id);
      if (id.kind === "subagent") this.loadMeta(n);
      a.replaying = true;
      entry.tailer.read((line) => {
        const r = parseLine(line);
        if (r) this.handle(a!, r);
      });
      a.replaying = false;
      this.store.relink();
    }
  }

  // ---------- side files ----------

  private loadMeta(jsonlPath: string): void {
    const entry = this.files.get(jsonlPath);
    if (!entry) return;
    const a = this.store.agents.get(entry.agentId);
    if (!a) return;
    const metaPath = jsonlPath.slice(0, -".jsonl".length) + ".meta.json";
    entry.metaMtime = mtime(metaPath);
    let m: any;
    try {
      m = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    if (typeof m.agentType === "string") a.agentType = m.agentType;
    if (typeof m.description === "string") a.description = m.description;
    if (typeof m.model === "string" && !a.model) a.model = m.model;
    if (typeof m.worktreePath === "string" && m.worktreePath) a.worktree = normPath(m.worktreePath);
    if (typeof m.worktreeBranch === "string" && m.worktreeBranch) a.gitBranch = m.worktreeBranch;
    if (typeof m.spawnDepth === "number") a.spawnDepth = m.spawnDepth;
    if (typeof m.toolUseId === "string" && m.toolUseId) {
      a.parentToolUseId = m.toolUseId;
      this.linkSpawn(m.toolUseId, a.id);
    }
    if (m.finished === true && a.endedAt === undefined) {
      a.endedAt = Math.max(a.lastActivity, a.base.ts);
      this.notifyEnd(a, a.endedAt);
    }
    a.dirty = true;
  }

  private loadCustomTitle(p: string): void {
    // <project>/<sessionId>/custom-title.json
    const parts = normPath(p).split("/");
    const sessionId = parts[parts.length - 2];
    if (!sessionId) return;
    const a = this.store.agents.get(`claude:${sessionId}`);
    if (!a) return;
    try {
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      if (j && typeof j.customTitle === "string" && j.customTitle.trim()) {
        a.customTitle = j.customTitle.trim();
        a.dirty = true;
      }
    } catch {
      /* missing or partial file */
    }
  }

  private linkSpawn(toolUseId: string, childId: string): void {
    const spawnerId = this.spawnToolUses.get(toolUseId);
    if (!spawnerId) {
      this.pendingSpawn.set(toolUseId, childId);
      return;
    }
    const spawner = this.store.agents.get(spawnerId);
    const child = this.store.agents.get(childId);
    if (!spawner) return;
    spawner.toolUseToChild.set(toolUseId, childId);
    spawner.childIds.add(childId);
    spawner.dirty = true;
    if (child && spawner.id !== child.parentId) {
      child.spawnedBy = spawner.id;
      child.dirty = true;
    }
    this.pendingSpawn.delete(toolUseId);
  }

  private notifyEnd(child: AgentState, ts: number): void {
    if (this.endNotified.has(child.id)) return;
    this.endNotified.add(child.id);
    const spawnerId = (child.parentToolUseId && this.spawnToolUses.get(child.parentToolUseId)) || child.parentId;
    const spawner = spawnerId ? this.store.agents.get(spawnerId) : undefined;
    if (spawner) spawner.event("subagent_end", `${child.agentType ?? "subagent"} finished: ${child.title()}`, ts, "Agent");
  }

  // ---------- records ----------

  /** Apply one transcript record. Exposed for tests. */
  handle(a: AgentState, r: any): void {
    a.fromTranscript = true;
    const prevTs = this.lastTs.get(a.id) ?? a.startedAt;
    const hasTs = typeof r.timestamp === "string";
    const ts = parseTs(r.timestamp, prevTs);
    if (hasTs) this.lastTs.set(a.id, ts);

    switch (r.type) {
      case "user":
        this.common(a, r, ts);
        this.onUser(a, r, ts);
        break;
      case "assistant":
        this.common(a, r, ts);
        this.onAssistant(a, r, ts);
        break;
      case "system":
        this.common(a, r, ts);
        this.onSystem(a, r, ts);
        break;
      case "custom-title":
        if (typeof r.customTitle === "string" && r.customTitle.trim()) a.customTitle = r.customTitle.trim();
        a.dirty = true;
        break;
      case "agent-name":
        if (typeof r.agentName === "string" && r.agentName.trim()) a.agentName = r.agentName.trim();
        a.dirty = true;
        break;
      case "last-prompt":
        if (typeof r.lastPrompt === "string" && !a.lastUserPrompt) a.lastUserPrompt = clip(r.lastPrompt);
        break;
      case "cost-state":
        if (typeof r.totalCostUSD === "number") a.costUSD = r.totalCostUSD;
        if (typeof r.totalLinesAdded === "number") a.linesAdded = r.totalLinesAdded;
        if (typeof r.totalLinesRemoved === "number") a.linesRemoved = r.totalLinesRemoved;
        a.dirty = true;
        break;
      case "file-history-delta":
        if (typeof r.trackingPath === "string") a.addFile(this.absFile(a, r.trackingPath));
        if (hasTs) a.touch(ts);
        break;
      default:
        // unknown / irrelevant record types are ignored silently
        break;
    }
  }

  private absFile(a: AgentState, p: string): string {
    if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/")) return p;
    return a.cwd ? `${a.cwd}/${p.replace(/\\/g, "/")}` : p;
  }

  private common(a: AgentState, r: any, ts: number): void {
    a.touch(ts);
    if (typeof r.cwd === "string" && r.cwd && !a.cwd) {
      a.cwd = normPath(r.cwd);
      this.store.knownCwds.add(r.cwd);
      if (!a.projectId) this.assignProject(a, r.cwd);
    }
    if (typeof r.version === "string") a.version = r.version;
    if (typeof r.gitBranch === "string" && r.gitBranch && !(a.kind === "subagent" && a.worktree && a.gitBranch)) a.gitBranch = r.gitBranch;
    if (typeof r.entrypoint === "string") a.entrypoint = r.entrypoint;
    if (typeof r.permissionMode === "string") a.permissionMode = r.permissionMode;
  }

  private assignProject(a: AgentState, cwd: string): void {
    if (a.kind === "subagent" && a.parentId) {
      const p = this.store.agents.get(a.parentId);
      if (p?.projectId) {
        a.projectId = p.projectId;
        return;
      }
    }
    const { projectId, worktree } = projectFromCwd(cwd);
    a.projectId = projectId;
    if (worktree && !a.worktree) a.worktree = worktree;
    this.store.setProjectPath(projectId, projectId);
  }

  private onUser(a: AgentState, r: any, ts: number): void {
    if (r.isMeta || r.isCompactSummary || r.isVisibleInTranscriptOnly) return;
    const content = r.message?.content;
    const blocks: any[] = Array.isArray(content) ? content : [];
    const results = blocks.filter((b) => b && b.type === "tool_result");

    if (results.length) {
      let anyError = false;
      let errName = "";
      for (const b of results) {
        const id = String(b.tool_use_id ?? "");
        const isErr = b.is_error === true;
        const o = a.toolEnd(id, isErr, ts, isErr ? firstLine(textOf(b.content), 120) : undefined);
        if (isErr) {
          anyError = true;
          errName = o?.name ?? errName;
        }
        // async Agent launch: the result names the child directly
        const tur = r.toolUseResult;
        if (tur && typeof tur === "object" && typeof tur.agentId === "string" && results.length === 1) {
          const childId = `claude:${a.sessionId}:${tur.agentId}`;
          a.toolUseToChild.set(id, childId);
          a.childIds.add(childId);
        }
      }
      if (r.toolDenialKind || r.interruptedByCancel) {
        a.outstanding.clear();
        a.setBase("waiting_user", ts, r.toolDenialKind ? "tool use denied" : "interrupted");
      } else if (a.outstanding.size) {
        a.setBase("tool", ts);
      } else if (anyError) {
        a.setBase("error", ts, `${errName || "tool"} failed`);
      } else {
        a.setBase("thinking", ts);
      }
      return;
    }

    const text = textOf(content);
    if (!text && !blocks.length) return;
    if (/^\[Request interrupted by user/.test(text) || r.interruptedByCancel) {
      a.outstanding.clear();
      a.setBase("waiting_user", ts, "interrupted by user");
      a.event("status", "interrupted by user", ts);
      return;
    }
    const origin = r.origin?.kind;
    a.counts.turns++;
    if (origin === "task-notification") {
      a.event("hook", "background task notification", ts);
    } else {
      const c = clip(text);
      if (c) {
        a.lastUserPrompt = c;
        if (!a.firstPrompt) a.firstPrompt = c;
      }
      a.event("prompt", c ?? "(non-text prompt)", ts);
    }
    a.setBase("thinking", ts);
  }

  private onAssistant(a: AgentState, r: any, ts: number): void {
    const msg = r.message ?? {};
    if (typeof msg.model === "string" && msg.model && !msg.model.startsWith("<")) a.model = msg.model;
    if (typeof r.effort === "string") a.effort = r.effort;

    if (r.isApiErrorMessage || r.apiError) {
      a.counts.errors++;
      a.setBase("error", ts, "API error");
      a.event("status", "API error", ts);
      return;
    }

    const u = msg.usage;
    if (u && typeof u === "object") {
      const input = num(u.input_tokens);
      const cacheRead = num(u.cache_read_input_tokens);
      const cacheWrite = num(u.cache_creation_input_tokens);
      a.setUsage(typeof msg.id === "string" ? msg.id : undefined, {
        input,
        output: num(u.output_tokens),
        cacheRead,
        cacheWrite,
        thinking: num(u.output_tokens_details?.thinking_tokens),
      }, ts);
      const ctx = input + cacheRead + cacheWrite;
      if (ctx > 0) {
        a.contextTokens = ctx;
        if (ctx > 200_000 && a.model) models1M.add(a.model);
        const known1M = a.contextLimit === 1_000_000 || (a.model !== undefined && models1M.has(a.model));
        a.contextLimit = contextLimitFor(a.model, Math.max(ctx, known1M ? 200_001 : 0));
      }
    }

    const blocks: any[] = Array.isArray(msg.content) ? msg.content : [];
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && typeof b.text === "string") {
        const c = clip(b.text);
        if (c) {
          a.lastText = c;
          a.event("text", c, ts);
        }
      } else if (b.type === "thinking" || b.type === "redacted_thinking") {
        a.event("thinking", firstLine(b.thinking ?? "", 200) || "thinking", ts);
      } else if (b.type === "tool_use" && typeof b.id === "string") {
        const name = String(b.name ?? "tool");
        const known = a.outstanding.has(b.id);
        const o = a.toolStart(b.id, name, b.input, ts);
        if (!known) {
          const wf = toolWrittenFile(name, b.input);
          if (wf) a.addFile(this.absFile(a, wf));
          if (SUBAGENT_TOOLS.has(name)) {
            a.counts.subagents++;
            this.spawnToolUses.set(b.id, a.id);
            a.event("subagent_start", `${b.input?.subagent_type ?? "subagent"}: ${o.summary}`, ts, name);
            const waiting = this.pendingSpawn.get(b.id);
            if (waiting) this.linkSpawn(b.id, waiting);
          }
        }
      }
    }

    const stop = msg.stop_reason;
    if (a.outstanding.size) {
      a.setBase("tool", ts);
    } else if (stop === "end_turn" || stop === "stop_sequence" || stop === "max_tokens" || stop === "refusal") {
      const detail = stop === "max_tokens" ? "hit max output tokens" : stop === "refusal" ? "refused" : undefined;
      if (a.kind === "subagent") {
        a.setBase("done", ts, detail ?? "final answer returned");
        this.notifyEnd(a, ts);
      } else {
        a.setBase("waiting_user", ts, detail ?? "turn ended");
      }
      a.event("turn_end", detail ?? "turn ended", ts);
    } else {
      // stop_reason null = still streaming; tool_use with all tools resolved = model continues
      a.setBase("thinking", ts);
    }
  }

  private onSystem(a: AgentState, r: any, ts: number): void {
    switch (r.subtype) {
      case "compact_boundary": {
        a.counts.compactions++;
        const m = r.compactMetadata ?? {};
        const pre = num(m.preTokens);
        const post = num(m.postTokens);
        if (pre > 200_000) a.contextLimit = 1_000_000;
        if (post > 0) a.contextTokens = post;
        a.event("compact", `context compacted${m.trigger ? " (" + m.trigger + ")" : ""}${pre ? `: ${kfmt(pre)} → ${kfmt(post)}` : ""}`, ts);
        a.dirty = true;
        break;
      }
      case "api_error": {
        a.counts.errors++;
        const att = typeof r.retryAttempt === "number" ? ` (retry ${r.retryAttempt}/${r.maxRetries ?? "?"})` : "";
        a.setBase("error", ts, `API error${att}`);
        a.event("status", `API error${att}`, ts);
        break;
      }
      case "subagent_file_changes": {
        const d = r.bashEditDiff ?? {};
        for (const k of ["changedFiles", "createdFiles", "files"]) {
          const arr = d[k];
          if (Array.isArray(arr)) for (const f of arr) if (typeof f === "string") a.addFile(this.absFile(a, f));
        }
        break;
      }
      default:
        break;
    }
  }
}

function skipLine(prefix: string): boolean {
  return SKIP_PREFIX.test(prefix) || ATTACHMENT_PREFIX.test(prefix);
}

function mtime(p: string): number {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function kfmt(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

/**
 * Context window: Claude models are 200k unless the model id says 1M or we have observed
 * a request larger than 200k (then the session must be on a 1M window). Heuristic, documented.
 */
export function contextLimitFor(model: string | undefined, observed: number): number {
  if (model && /\[1m\]|-1m\b/i.test(model)) return 1_000_000;
  if (observed > 200_000) return 1_000_000;
  return 200_000;
}

