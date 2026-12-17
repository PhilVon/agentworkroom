import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentRec, Store } from "../store.js";
import { isoOf, num, oneLine } from "../util.js";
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
const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);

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
    ? rec.a.description || rec.a.agentType || x.firstPrompt || "subagent"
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
  return /^\s*<(local-command|command-|system-reminder|task-notification|bash-|user-memory)/.test(text) ||
    text.startsWith("Caveat:");
}

export class ClaudeAdapter implements Adapter {
  vendor = "claude";
  roots: string[];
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
    if (RE_META.test(file)) return 2;
    return 3;
  }

  open(file: string, ctx: AdapterContext): FileHandler | null {
    let m: RegExpExecArray | null;
    if ((m = RE_META.exec(file))) return this.openMeta(file, m[1], m[2], ctx.store);
    if ((m = RE_TITLE.exec(file))) return this.openTitle(m[1], ctx.store);
    if ((m = RE_SUB.exec(file))) return new TranscriptHandler(ctx.store, file, m[1], m[2]);
    if ((m = RE_SESSION.exec(file))) return new TranscriptHandler(ctx.store, file, m[1]);
    return null;
  }

  private openTitle(sid: string, store: Store): FileHandler {
    return {
      kind: "json",
      onJson: (doc) => {
        const t = (doc as R)?.customTitle;
        if (typeof t !== "string" || !t) return;
        const rec = store.get(sessionAgentId(sid));
        if (!rec) return; // session not loaded (outside window); the transcript's custom-title record covers it
        (rec.x as R).customTitle = t;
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
        applyMeta(store, rec, meta, sid, mtimeIso(file));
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

function applyMeta(store: Store, rec: AgentRec, meta: R, sid: string, ts: string): void {
  const a = rec.a;
  if (typeof meta.agentType === "string") a.agentType = meta.agentType;
  if (typeof meta.description === "string") a.description = oneLine(meta.description, 200);
  if (typeof meta.model === "string" && !a.model) a.model = meta.model;
  if (typeof meta.worktreePath === "string" && meta.worktreePath) a.worktree = meta.worktreePath;
  if (typeof meta.worktreeBranch === "string" && meta.worktreeBranch) a.gitBranch = meta.worktreeBranch;
  if (typeof meta.parentAgentId === "string" && meta.parentAgentId) a.spawnedBy = subAgentId(sid, meta.parentAgentId);
  if (typeof meta.toolUseId === "string") (rec.x as R).toolUseId = meta.toolUseId;
  refreshTitle(rec, store);
  store.markDirty(rec);
  if (meta.finished === true && a.status !== "done") store.done(rec, ts);
}

/** Incremental parser for one Claude transcript (session or subagent). */
class TranscriptHandler implements FileHandler {
  kind = "jsonl" as const;
  private rec?: AgentRec;
  private readonly fallbackTs: string;

  constructor(private store: Store, private file: string, private sid: string, private aid?: string) {
    this.fallbackTs = mtimeIso(file);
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
    if (typeof r.cwd === "string" && r.cwd && r.cwd !== rec.cwd) {
      const parent = this.aid ? s.get(sessionAgentId(this.sid)) : undefined;
      s.setCwd(rec, r.cwd, parent?.a.projectId ? { inheritProjectId: parent.a.projectId } : {});
    }
    if (typeof r.gitBranch === "string" && r.gitBranch && r.gitBranch !== "HEAD" && !(this.aid && a.worktree)) a.gitBranch = r.gitBranch;
    if (typeof r.version === "string") a.version = r.version;
    if (typeof r.entrypoint === "string") a.entrypoint = r.entrypoint;

    switch (r.type) {
      case "user":
        this.onUser(rec, r, ts);
        break;
      case "assistant":
        this.onAssistant(rec, r, ts);
        break;
      case "system":
        if (r.subtype === "compact_boundary") {
          const cm = r.compactMetadata ?? {};
          s.compact(rec, `compacted ${num(cm.preTokens)} → ${num(cm.postTokens)} tokens (${cm.trigger ?? "auto"})`, ts);
        } else if (r.subtype === "api_error") {
          s.error(rec, oneLine(r.error?.message ?? "API error", 120), ts);
        } else if (hasTs) s.touch(rec, ts);
        break;
      case "cost-state":
        if (typeof r.totalCostUSD === "number") a.costUSD = r.totalCostUSD;
        if (typeof r.totalLinesAdded === "number") a.linesAdded = r.totalLinesAdded;
        if (typeof r.totalLinesRemoved === "number") a.linesRemoved = r.totalLinesRemoved;
        s.markDirty(rec);
        break;
      case "custom-title":
        if (typeof r.customTitle === "string") (rec.x as R).customTitle = r.customTitle;
        refreshTitle(rec, s);
        break;
      case "agent-name":
        if (typeof r.agentName === "string") (rec.x as R).agentName = r.agentName;
        refreshTitle(rec, s);
        break;
      case "file-history-delta":
        if (typeof r.trackingPath === "string") s.fileTouched(rec, r.trackingPath);
        break;
      default:
        // unknown / metadata record types are ignored on purpose
        break;
    }
  }

  private onUser(rec: AgentRec, r: R, ts: string): void {
    const s = this.store;
    if (typeof r.permissionMode === "string") rec.a.permissionMode = r.permissionMode;
    const content = r.message?.content;
    if (Array.isArray(content)) {
      let promptText = "";
      for (const b of content) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "tool_result") {
          const isErr = b.is_error === true;
          const detail = isErr ? oneLine(textOf(b.content) || (typeof b.content === "string" ? b.content : ""), 120) : undefined;
          const link = (rec.x as R).agentCalls as Map<string, string> | undefined;
          if (link?.has(b.tool_use_id)) {
            s.event(rec, "subagent_end", link.get(b.tool_use_id) ?? "subagent returned", ts, "Agent");
            link.delete(b.tool_use_id);
          }
          s.toolEnd(rec, b.tool_use_id, ts, isErr, detail);
        } else if (b.type === "text" && typeof b.text === "string") promptText += (promptText ? " " : "") + b.text;
      }
      if (promptText) this.userText(rec, promptText, r, ts);
    } else if (typeof content === "string") {
      this.userText(rec, content, r, ts);
    } else s.touch(rec, ts);
  }

  private userText(rec: AgentRec, text: string, r: R, ts: string): void {
    const s = this.store;
    if (/^\[Request interrupted by user/.test(text)) {
      rec.pending.clear();
      delete rec.a.currentTool;
      s.event(rec, "status", "interrupted by user", ts);
      s.setStatus(rec, rec.a.kind === "subagent" ? "done" : "waiting_user", ts);
      s.touch(rec, ts);
      return;
    }
    if (r.isMeta === true || r.isCompactSummary === true || isNoisePrompt(text)) {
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
    if (typeof msg.model === "string" && msg.model !== "<synthetic>") a.model = msg.model;
    if (typeof r.effort === "string") a.effort = r.effort;
    const u = msg.usage;
    if (u && typeof u === "object") {
      const cacheRead = num(u.cache_read_input_tokens);
      const cacheWrite = num(u.cache_creation_input_tokens);
      const input = num(u.input_tokens);
      s.addMessageUsage(rec, msg.id, {
        input, output: num(u.output_tokens), cacheRead, cacheWrite,
        thinking: num(u.output_tokens_details?.thinking_tokens),
      }, ts);
      const ctx = input + cacheRead + cacheWrite;
      if (ctx > 0) a.contextTokens = ctx;
    }
    if (r.isApiErrorMessage === true) {
      s.error(rec, oneLine(textOf(msg.content) || "API error", 120), ts);
      return;
    }
    let sawToolUse = false;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && typeof b.text === "string") s.text(rec, b.text, ts);
      else if (b.type === "thinking" || b.type === "redacted_thinking") s.thinking(rec, typeof b.thinking === "string" ? b.thinking : "", ts);
      else if (b.type === "tool_use" || b.type === "server_tool_use") {
        sawToolUse = true;
        const name = String(b.name ?? "tool");
        s.toolStart(rec, String(b.id ?? ""), name, b.input, ts);
        if (SUBAGENT_TOOLS.has(name)) {
          const x = rec.x as R;
          const calls: Map<string, string> = (x.agentCalls ??= new Map<string, string>());
          const desc = oneLine(b.input?.description ?? b.input?.subagent_type ?? "subagent", 120);
          calls.set(String(b.id), desc);
          if (calls.size > 200) calls.delete(calls.keys().next().value as string);
          s.event(rec, "subagent_start", desc, ts, name);
        }
      }
    }
    const stop = msg.stop_reason;
    if ((stop === "end_turn" || stop === "stop_sequence") && !sawToolUse && rec.pending.size === 0) s.turnEnd(rec, ts);
    else if (stop === "max_tokens" || stop === "refusal") s.error(rec, `stopped: ${stop}`, ts);
    else s.touch(rec, ts);
  }
}
