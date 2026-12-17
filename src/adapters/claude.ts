import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentRec, Store } from "../store.js";
import { SUBAGENT_TOOLS } from "../store.js";
import { firstLine, isoOf, num, oneLine } from "../util.js";
import type { Adapter, AdapterContext, FileHandler } from "./adapter.js";

/**
 * Claude Code transcripts: ~/.claude/projects/<encoded-cwd>/
 *   <sid>.jsonl                               session
 *   <sid>/subagents/agent-<aid>.jsonl         subagent transcript
 *   <sid>/subagents/agent-<aid>.meta.json     subagent meta (agentType, description, toolUseId, finished…)
 *   <sid>/custom-title.json                   session title
 */
type R = Record<string, any>;

const UUID = "[0-9a-fA-F-]{8,}";
const RE_SESSION = new RegExp(`[\\\\/]projects[\\\\/][^\\\\/]+[\\\\/](${UUID})\\.jsonl$`);
const RE_SUB = new RegExp(`[\\\\/](${UUID})[\\\\/]subagents[\\\\/]agent-([^\\\\/]+?)\\.jsonl$`);
const RE_META = new RegExp(`[\\\\/](${UUID})[\\\\/]subagents[\\\\/]agent-([^\\\\/]+?)\\.meta\\.json$`);
const RE_TITLE = new RegExp(`[\\\\/](${UUID})[\\\\/]custom-title\\.json$`);
const SKIP_DIRS = new Set(["tool-results", "model-calls", "memory", "node_modules"]);

/** Record types we never use: skipped on a prefix check before JSON.parse (big startup saving). */
const SKIP_PREFIX = /^\{"type":"(api-request|data-flow|file-history-snapshot|atis-latch|artifact-|derived-from|tools-used|queue-operation|relocated)/;
/** Attachment records (hook results etc.) are numerous and irrelevant to status; their key appears early. */
const ATTACHMENT_PREFIX = /"attachment":\{"type":"/;
export function skipClaudeLine(prefix: string): boolean {
  return SKIP_PREFIX.test(prefix) || ATTACHMENT_PREFIX.test(prefix);
}

export function sessionAgentId(sid: string): string {
  return `claude:${sid}`;
}
export function subAgentId(sid: string, aid: string): string {
  return `claude:${sid}:${aid}`;
}

function mtimeIso(file: string): string {
  try {
    return fs.statSync(file).mtime.toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function refreshTitle(rec: AgentRec, store: Store): void {
  const x = rec.x as { customTitle?: string; agentName?: string; firstPrompt?: string };
  const t = rec.a.kind === "subagent"
    ? rec.a.description || x.agentName || rec.a.agentType || x.firstPrompt || "subagent"
    : x.customTitle || x.agentName || x.firstPrompt || rec.a.sessionId.slice(0, 8);
  const title = oneLine(t, 120);
  if (title !== rec.a.title) {
    rec.a.title = title;
    store.markDirty(rec);
  }
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) if (b && b.type === "text" && typeof b.text === "string") parts.push(b.text);
  return parts.join(" ");
}

function isNoisePrompt(text: string): boolean {
  return /^\s*<(local-command|command-|system-reminder|bash-|user-memory)/.test(text) || text.startsWith("Caveat:");
}

/** Models seen above 200k context run with a 1M window on this machine. */
const models1M = new Set<string>();

/**
 * Context window: Claude models are 200k unless the model id says 1M or a request larger than 200k
 * has been observed for that model (then it must be a 1M window). A documented heuristic.
 */
export function contextLimitFor(model: string | undefined, observed: number): { limit: number; source: "model" | "observed" | "default" } {
  if (model && /\[1m\]|-1m\b/i.test(model)) return { limit: 1_000_000, source: "model" };
  if (observed > 200_000 || (model && models1M.has(model))) return { limit: 1_000_000, source: "observed" };
  return { limit: 200_000, source: "default" };
}

/** Cross-file linking state shared by all Claude handlers of one adapter. */
interface Links {
  /** Agent/Task tool_use id → id of the agent that issued it */
  spawners: Map<string, string>;
  /** tool_use id → child agent id waiting for its spawner to be seen */
  waiting: Map<string, string>;
}

export class ClaudeAdapter implements Adapter {
  vendor = "claude";
  roots: string[];
  private links: Links = { spawners: new Map(), waiting: new Map() };
  constructor(root = path.join(os.homedir(), ".claude", "projects")) {
    this.roots = [root];
  }

  accepts(file: string): boolean {
    if (file.endsWith(".jsonl")) return RE_SESSION.test(file) || RE_SUB.test(file);
    if (file.endsWith(".json")) return RE_META.test(file) || RE_TITLE.test(file);
    return false;
  }

  skipDir(name: string): boolean {
    return SKIP_DIRS.has(name);
  }

  priority(file: string): number {
    if (RE_SESSION.test(file)) return 0;
    if (RE_TITLE.test(file)) return 1;
    if (RE_SUB.test(file)) return 2;
    return 3; // meta after its transcript, so finished subagents are not reopened by older records
  }

  open(file: string, ctx: AdapterContext): FileHandler | null {
    let m: RegExpExecArray | null;
    if ((m = RE_META.exec(file))) return this.openMeta(file, m[1], m[2], ctx.store);
    if ((m = RE_TITLE.exec(file))) return this.openTitle(m[1], ctx.store);
    if ((m = RE_SUB.exec(file))) return new TranscriptHandler(ctx.store, this.links, file, m[1], m[2]);
    if ((m = RE_SESSION.exec(file))) return new TranscriptHandler(ctx.store, this.links, file, m[1]);
    return null;
  }

  private openTitle(sid: string, store: Store): FileHandler {
    return {
      kind: "json",
      onJson: (doc) => {
        const t = (doc as R)?.customTitle;
        if (typeof t !== "string" || !t.trim()) return;
        const rec = store.get(sessionAgentId(sid));
        if (!rec) return; // session not loaded (outside window); the transcript's custom-title record covers it
        (rec.x as R).customTitle = t.trim();
        refreshTitle(rec, store);
      },
    };
  }

  private openMeta(file: string, sid: string, aid: string, store: Store): FileHandler {
    return {
      kind: "json",
      onJson: (doc) => {
        const meta = doc as R;
        if (!meta || typeof meta !== "object") return;
        const rec = ensureSubagent(store, sid, aid, mtimeIso(file), file.replace(/\.meta\.json$/, ".jsonl"));
        applyMeta(store, this.links, rec, meta, sid);
      },
    };
  }
}

function ensureSubagent(store: Store, sid: string, aid: string, ts: string, transcript?: string): AgentRec {
  const id = subAgentId(sid, aid);
  let rec = store.get(id);
  if (!rec) {
    rec = store.getOrCreate({ id, vendor: "claude", kind: "subagent", sessionId: sid, parentId: sessionAgentId(sid), ts, via: "transcript" });
    if (transcript) rec.a.transcriptPath = transcript;
    const parent = store.get(sessionAgentId(sid));
    if (parent?.a.projectId) store.setCwd(rec, undefined, { inheritProjectId: parent.a.projectId });
    refreshTitle(rec, store);
  }
  return rec;
}

/** Join a child to the agent whose Agent/Task tool_use spawned it, in whichever order they are seen. */
function linkSpawn(store: Store, links: Links, toolUseId: string, childId: string): void {
  const spawnerId = links.spawners.get(toolUseId);
  if (!spawnerId) {
    links.waiting.set(toolUseId, childId);
    if (links.waiting.size > 2000) links.waiting.delete(links.waiting.keys().next().value as string);
    return;
  }
  links.waiting.delete(toolUseId);
  const spawner = store.get(spawnerId);
  const child = store.get(childId);
  if (!spawner) return;
  store.linkChild(spawner, childId, toolUseId);
  if (child && spawner.a.id !== child.a.parentId) {
    child.a.spawnedBy = spawner.a.id;
    store.lineage(child);
    store.markDirty(child);
    // the session (contract parent) also knows the child
    const parent = child.a.parentId ? store.get(child.a.parentId) : undefined;
    if (parent) store.linkChild(parent, childId);
  }
}

function applyMeta(store: Store, links: Links, rec: AgentRec, meta: R, sid: string): void {
  const a = rec.a;
  if (typeof meta.agentType === "string") a.agentType = meta.agentType;
  if (typeof meta.description === "string") a.description = oneLine(meta.description, 200);
  if (typeof meta.model === "string" && !a.model) a.model = meta.model;
  if (typeof meta.worktreePath === "string" && meta.worktreePath) a.worktree = meta.worktreePath;
  if (typeof meta.worktreeBranch === "string" && meta.worktreeBranch) a.gitBranch = meta.worktreeBranch;
  if (typeof meta.parentAgentId === "string" && meta.parentAgentId) a.spawnedBy = subAgentId(sid, meta.parentAgentId);
  if (typeof meta.spawnDepth === "number") rec.spawnDepth = meta.spawnDepth;
  if (typeof meta.toolUseId === "string" && meta.toolUseId) {
    a.parentToolUseId = meta.toolUseId;
    linkSpawn(store, links, meta.toolUseId, a.id);
  }
  store.lineage(rec);
  refreshTitle(rec, store);
  store.markDirty(rec);
  if (meta.finished === true && rec.endedAt === undefined && a.status !== "done") store.done(rec, a.lastActivity, `${a.agentType ?? "subagent"} finished`);
}

/** Incremental parser for one Claude transcript (session or subagent). */
class TranscriptHandler implements FileHandler {
  kind = "jsonl" as const;
  private rec?: AgentRec;
  private readonly fallbackTs: string;

  constructor(private store: Store, private links: Links, private file: string, private sid: string, private aid?: string) {
    this.fallbackTs = mtimeIso(file);
  }

  skipLine(prefix: string): boolean {
    return skipClaudeLine(prefix);
  }

  onTruncate(): void {
    if (this.rec) this.store.removeAgent(this.rec.a.id);
    this.rec = undefined;
  }

  private ensure(ts: string): AgentRec {
    const id = this.aid ? subAgentId(this.sid, this.aid) : sessionAgentId(this.sid);
    if (this.rec && this.store.get(id) === this.rec) return this.rec;
    if (this.aid) {
      this.rec = ensureSubagent(this.store, this.sid, this.aid, ts, this.file);
    } else {
      this.rec = this.store.getOrCreate({ id, vendor: "claude", kind: "session", sessionId: this.sid, ts, via: "transcript" });
      this.rec.a.transcriptPath = this.file;
      refreshTitle(this.rec, this.store);
    }
    return this.rec;
  }

  onRecord(raw: unknown): void {
    const r = raw as R;
    if (!r || typeof r !== "object") return;
    if (!this.aid && r.isSidechain === true) return; // legacy in-file sidechains belong to subagents
    const hasTs = typeof r.timestamp === "string";
    const ts = hasTs ? isoOf(r.timestamp) : this.rec?.a.lastActivity ?? this.fallbackTs;
    const rec = this.ensure(ts);
    const a = rec.a;
    const s = this.store;

    // common envelope fields
    if (hasTs && Date.parse(ts) < Date.parse(a.startedAt)) a.startedAt = ts;
    if (hasTs && rec.events.size === 0 && rec.lastActivityMs > Date.parse(ts)) {
      // creation time was a placeholder (file mtime); the first real record defines the agent
      rec.lastActivityMs = Date.parse(ts);
      a.lastActivity = ts;
      a.startedAt = ts;
    }
    if (typeof r.cwd === "string" && r.cwd && r.cwd !== rec.cwd) {
      const parent = this.aid ? s.get(sessionAgentId(this.sid)) : undefined;
      s.setCwd(rec, r.cwd, parent?.a.projectId ? { inheritProjectId: parent.a.projectId } : {});
    }
    if (typeof r.gitBranch === "string" && r.gitBranch && r.gitBranch !== "HEAD" && !(this.aid && a.worktree && a.gitBranch)) a.gitBranch = r.gitBranch;
    if (typeof r.version === "string") a.version = r.version;
    if (typeof r.entrypoint === "string") a.entrypoint = r.entrypoint;
    if (typeof r.permissionMode === "string") a.permissionMode = r.permissionMode;

    const held = (rec.x as R).turnEndHeld;
    if (held && (r.type === "user" || r.type === "system" || (r.type === "assistant" && r.message?.id !== held.mid))) {
      (rec.x as R).turnEndHeld = undefined;
      s.event(rec, "turn_end", held.summary, held.ts);
    }

    switch (r.type) {
      case "user":
        this.onUser(rec, r, ts);
        break;
      case "assistant":
        this.onAssistant(rec, r, ts);
        break;
      case "system":
        this.onSystem(rec, r, ts, hasTs);
        break;
      case "cost-state":
        if (typeof r.totalCostUSD === "number") {
          // cost-state is cumulative for the session. Keep a per-day baseline so the
          // floor can report what was actually spent *today*, not lifetime totals.
          const x = rec.x as R;
          const day = new Date(ts).toDateString();
          if (x.costDay !== day) {
            x.costBase = a.costUSD ?? 0;
            x.costDay = day;
          }
          a.costUSD = r.totalCostUSD;
          a.costTodayUSD = Math.max(0, r.totalCostUSD - (x.costBase as number));
          a.costDay = day;
        }
        if (typeof r.totalLinesAdded === "number") a.linesAdded = r.totalLinesAdded;
        if (typeof r.totalLinesRemoved === "number") a.linesRemoved = r.totalLinesRemoved;
        s.markDirty(rec);
        break;
      case "custom-title":
        if (typeof r.customTitle === "string" && r.customTitle.trim()) (rec.x as R).customTitle = r.customTitle.trim();
        refreshTitle(rec, s);
        break;
      case "agent-name":
        if (typeof r.agentName === "string" && r.agentName.trim()) (rec.x as R).agentName = r.agentName.trim();
        refreshTitle(rec, s);
        break;
      case "mode":
        if (typeof r.mode === "string") a.permissionMode = r.mode;
        s.markDirty(rec);
        break;
      case "last-prompt":
        if (typeof r.lastPrompt === "string" && !a.lastUserPrompt) a.lastUserPrompt = oneLine(r.lastPrompt, 240);
        break;
      case "file-history-delta":
        if (typeof r.trackingPath === "string") s.fileTouched(rec, r.trackingPath);
        break;
      default:
        // unknown / metadata record types are ignored on purpose
        break;
    }
  }

  private onSystem(rec: AgentRec, r: R, ts: string, hasTs: boolean): void {
    const s = this.store;
    const a = rec.a;
    switch (r.subtype) {
      case "compact_boundary": {
        const cm = r.compactMetadata ?? {};
        const pre = num(cm.preTokens);
        const post = num(cm.postTokens);
        if (pre > 200_000 && a.contextLimit !== 1_000_000) {
          a.contextLimit = 1_000_000;
          a.contextLimitSource = "observed";
        }
        if (post > 0) a.contextTokens = post;
        s.compact(rec, `context compacted${cm.trigger ? ` (${cm.trigger})` : ""}${pre ? `: ${kfmt(pre)} → ${kfmt(post)}` : ""}`, ts);
        return;
      }
      case "api_error": {
        const att = typeof r.retryAttempt === "number" ? ` (retry ${r.retryAttempt}/${r.maxRetries ?? "?"})` : "";
        s.error(rec, `API error${att}${r.error?.message ? `: ${oneLine(r.error.message, 100)}` : ""}`, ts);
        return;
      }
      case "subagent_file_changes": {
        const d = r.bashEditDiff ?? {};
        for (const k of ["changedFiles", "createdFiles", "files"]) {
          const arr = d[k];
          if (Array.isArray(arr)) for (const f of arr) if (typeof f === "string") s.fileTouched(rec, f);
        }
        return;
      }
      default:
        if (hasTs) s.touch(rec, ts);
    }
  }

  private onUser(rec: AgentRec, r: R, ts: string): void {
    const s = this.store;
    const content = r.message?.content;
    if (Array.isArray(content)) {
      let promptText = "";
      let sawResult = false;
      for (const b of content) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "tool_result") {
          sawResult = true;
          const id = String(b.tool_use_id ?? "");
          const isErr = b.is_error === true;
          const detail = isErr ? firstLine(textOf(b.content) || (typeof b.content === "string" ? b.content : ""), 120) : undefined;
          const wasAgent = rec.pending.get(id);
          // async Agent launch: the result names the child directly
          const tur = r.toolUseResult;
          if (tur && typeof tur === "object" && typeof tur.agentId === "string" && wasAgent && SUBAGENT_TOOLS.has(wasAgent.name.toLowerCase())) {
            const childId = subAgentId(this.sid, tur.agentId);
            s.linkChild(rec, childId, id);
            const parent = s.get(sessionAgentId(this.sid));
            if (parent && parent !== rec) s.linkChild(parent, childId);
          }
          if (wasAgent && SUBAGENT_TOOLS.has(wasAgent.name.toLowerCase()) && !isErr) {
            s.event(rec, "subagent_end", `${wasAgent.summary || "subagent"} returned`, ts, wasAgent.name);
          }
          s.toolEnd(rec, id, ts, isErr, detail);
        } else if (b.type === "text" && typeof b.text === "string") promptText += (promptText ? " " : "") + b.text;
      }
      if (sawResult && (r.toolDenialKind || r.interruptedByCancel)) {
        s.waiting(rec, ts, "interrupted", r.toolDenialKind ? "tool use denied" : "interrupted", true);
        if (rec.a.kind === "subagent") s.setStatus(rec, "done", ts, { detail: "interrupted" });
        return;
      }
      if (promptText) this.userText(rec, promptText, r, ts);
      else if (!sawResult) s.touch(rec, ts);
    } else if (typeof content === "string") {
      this.userText(rec, content, r, ts);
    } else s.touch(rec, ts);
  }

  private userText(rec: AgentRec, text: string, r: R, ts: string): void {
    const s = this.store;
    if (/^\[Request interrupted by user/.test(text) || r.interruptedByCancel) {
      if (rec.a.kind === "subagent") {
        rec.pending.clear();
        s.event(rec, "status", "interrupted by user", ts);
        s.touch(rec, ts);
        s.setStatus(rec, "done", ts, { detail: "interrupted by user" });
      } else s.waiting(rec, ts, "interrupted", "interrupted by user", true);
      return;
    }
    if (r.origin?.kind === "task-notification" || /^\s*<task-notification/.test(text)) {
      // a background task finished; the model takes another turn
      s.event(rec, "status", "background task notification", ts);
      s.touch(rec, ts);
      s.setStatus(rec, "thinking", ts, { detail: "background task finished" });
      return;
    }
    if (r.isMeta === true || r.isCompactSummary === true || r.isVisibleInTranscriptOnly === true || isNoisePrompt(text)) {
      s.touch(rec, ts);
      return;
    }
    const x = rec.x as R;
    if (!x.firstPrompt) {
      x.firstPrompt = oneLine(text, 80);
      refreshTitle(rec, s);
    }
    s.prompt(rec, text, ts);
  }

  private onAssistant(rec: AgentRec, r: R, ts: string): void {
    const s = this.store;
    const a = rec.a;
    const msg = r.message ?? {};
    if (typeof msg.model === "string" && msg.model && !msg.model.startsWith("<")) a.model = msg.model;
    if (typeof r.effort === "string") a.effort = r.effort;
    if (r.isApiErrorMessage === true || r.apiError) {
      s.error(rec, oneLine(textOf(msg.content) || "API error", 120), ts);
      return;
    }
    const u = msg.usage;
    if (u && typeof u === "object") {
      const cacheRead = num(u.cache_read_input_tokens);
      const cacheWrite = num(u.cache_creation_input_tokens);
      const input = num(u.input_tokens);
      s.addMessageUsage(rec, typeof msg.id === "string" ? msg.id : undefined, {
        input, output: num(u.output_tokens), cacheRead, cacheWrite,
        thinking: num(u.output_tokens_details?.thinking_tokens),
      }, ts);
      const ctx = input + cacheRead + cacheWrite;
      if (ctx > 0) {
        a.contextTokens = ctx;
        if (ctx > 200_000 && a.model) models1M.add(a.model);
        const prev = a.contextLimit === 1_000_000 ? 200_001 : 0;
        const { limit, source } = contextLimitFor(a.model, Math.max(ctx, prev));
        if (a.contextLimitSource !== "observed" || limit === 1_000_000) {
          a.contextLimit = limit;
          a.contextLimitSource = source === "default" && prev ? "observed" : source;
        }
      }
    }
    let sawToolUse = false;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && typeof b.text === "string") s.text(rec, b.text, ts);
      else if (b.type === "thinking" || b.type === "redacted_thinking") s.thinking(rec, firstLine(typeof b.thinking === "string" ? b.thinking : "", 200), ts);
      else if (b.type === "tool_use" || b.type === "server_tool_use") {
        sawToolUse = true;
        const name = String(b.name ?? "tool");
        const id = String(b.id ?? "");
        const known = rec.pending.has(id);
        s.toolStart(rec, id, name, b.input, ts);
        if (!known && SUBAGENT_TOOLS.has(name.toLowerCase()) && id) {
          this.links.spawners.set(id, a.id);
          if (this.links.spawners.size > 5000) this.links.spawners.delete(this.links.spawners.keys().next().value as string);
          const desc = oneLine(b.input?.description ?? b.input?.subagent_type ?? "subagent", 120);
          s.event(rec, "subagent_start", `${b.input?.subagent_type ?? "subagent"}: ${desc}`, ts, name);
          const waiting = this.links.waiting.get(id);
          if (waiting) linkSpawn(s, this.links, id, waiting);
        }
      }
    }
    const stop = msg.stop_reason;
    if (rec.pending.size) {
      if (!sawToolUse) s.touch(rec, ts);
    } else if (stop === "end_turn" || stop === "stop_sequence" || stop === "max_tokens" || stop === "refusal") {
      if (sawToolUse) return;
      const detail = stop === "max_tokens" ? "hit max output tokens" : stop === "refusal" ? "refused" : undefined;
      const summary = detail ?? "turn ended";
      // One API message is written as several records (one per content block), each
      // carrying the same stop_reason. Status is (re)applied for every one of them, but
      // the turn_end *event* is logged once per message: after its text when there is
      // text, held back while only thinking has been seen (flushed by the next record).
      const x = rec.x as R;
      const mid = typeof msg.id === "string" ? msg.id : undefined;
      const onlyThinking = Array.isArray(msg.content) && msg.content.length > 0 &&
        msg.content.every((b: R) => b?.type === "thinking" || b?.type === "redacted_thinking");
      const seen = mid !== undefined && x.turnEndMsg === mid;
      let emit = !seen && !onlyThinking;
      if (!seen) x.turnEndMsg = mid;
      if (!seen && onlyThinking) x.turnEndHeld = { mid, summary, ts };
      else if (seen && !onlyThinking && x.turnEndHeld?.mid === mid) { x.turnEndHeld = undefined; emit = true; }
      s.turnEnd(rec, ts, summary, detail, emit);
    } else s.touch(rec, ts);
  }
}

function kfmt(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}
