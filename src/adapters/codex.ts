import os from "node:os";
import path from "node:path";
import type { AgentRec, Store } from "../store.js";
import { isoOf, num, oneLine, patchFiles } from "../util.js";
import type { Adapter, AdapterContext, FileHandler } from "./adapter.js";

/**
 * OpenAI Codex rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl
 * Records: { timestamp, type, payload }. Subagents carry session_meta.parent_thread_id.
 */
type R = Record<string, any>;

const RE_ROLLOUT = /[\\/]rollout-[^\\/]*?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$/;
const TOOL_CALLS = new Set(["function_call", "custom_tool_call", "local_shell_call", "web_search_call", "tool_search_call"]);
const TOOL_OUTPUTS = new Set(["function_call_output", "custom_tool_call_output", "local_shell_call_output", "tool_search_output"]);

/** threadId → agent id, so nested subagents resolve their parent even across files. */
const threadAgentIds = new Map<string, string>();

export function codexAgentId(threadId: string, sessionId?: string, isSub = false): string {
  return isSub && sessionId ? `codex:${sessionId}:${threadId}` : `codex:${threadId}`;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c: R) => (c && typeof c.text === "string" ? c.text : ""))
    .filter(Boolean)
    .join(" ");
}

function isInjected(text: string): boolean {
  const t = text.trimStart();
  return t.startsWith("<") || t.startsWith("# AGENTS.md") || t.startsWith("<environment_context");
}

function outputIsError(out: unknown): boolean {
  if (out && typeof out === "object" && !Array.isArray(out)) {
    const o = out as R;
    if (o.success === false) return true;
    if (typeof o.exit_code === "number" && o.exit_code !== 0) return true;
    if (o.metadata && typeof o.metadata.exit_code === "number" && o.metadata.exit_code !== 0) return true;
    return false;
  }
  if (typeof out === "string" && out.startsWith("{")) {
    try {
      return outputIsError(JSON.parse(out));
    } catch {
      return false;
    }
  }
  return false;
}

export class CodexAdapter implements Adapter {
  vendor = "codex";
  roots: string[];
  constructor(root = path.join(os.homedir(), ".codex", "sessions")) {
    this.roots = [root];
  }
  accepts(file: string): boolean {
    return RE_ROLLOUT.test(file);
  }
  open(file: string, ctx: AdapterContext): FileHandler | null {
    const m = RE_ROLLOUT.exec(file);
    if (!m) return null;
    return new RolloutHandler(ctx.store, file, m[1]);
  }
}

class RolloutHandler implements FileHandler {
  kind = "jsonl" as const;
  private rec?: AgentRec;
  private meta?: R;
  private sawTokenCount = false;

  constructor(private store: Store, private file: string, private threadId: string) {}

  onTruncate(): void {
    if (this.rec) this.store.removeAgent(this.rec.a.id);
    this.rec = undefined;
    this.sawTokenCount = false;
  }

  private ensure(ts: string): AgentRec {
    if (this.rec && this.store.get(this.rec.a.id) === this.rec) return this.rec;
    const p = this.meta ?? {};
    const parentThread = typeof p.parent_thread_id === "string" && p.parent_thread_id ? p.parent_thread_id : undefined;
    const sessionId = parentThread ? String(p.session_id ?? parentThread) : this.threadId;
    const id = codexAgentId(this.threadId, sessionId, !!parentThread);
    threadAgentIds.set(this.threadId, id);
    const parentId = parentThread ? threadAgentIds.get(parentThread) ?? codexAgentId(parentThread) : undefined;
    const rec = this.store.getOrCreate({
      id, vendor: "codex", kind: parentThread ? "subagent" : "session", sessionId, parentId, ts, via: "transcript",
    });
    rec.a.transcriptPath = this.file;
    if (parentThread) {
      const src = p.source?.subagent;
      const label = typeof src === "string" ? src : typeof src?.other === "string" ? src.other : Object.keys(src ?? {})[0];
      rec.a.agentType = label || (typeof p.thread_source === "string" ? p.thread_source : "subagent");
      const parent = this.store.get(parentId!);
      if (parent?.a.projectId) this.store.setCwd(rec, p.cwd, { inheritProjectId: parent.a.projectId });
      if (parent) {
        this.store.event(parent, "subagent_start", rec.a.agentType ?? "subagent", ts);
        this.store.markDirty(parent);
      }
    }
    this.rec = rec;
    this.retitle();
    return rec;
  }

  private retitle(): void {
    const rec = this.rec!;
    const x = rec.x as R;
    const t = rec.a.kind === "subagent"
      ? rec.a.description || rec.a.agentType || x.firstPrompt || "subagent"
      : x.firstPrompt || `codex ${this.threadId.slice(0, 8)}`;
    if (rec.a.title !== t) {
      rec.a.title = oneLine(t, 120);
      this.store.markDirty(rec);
    }
  }

  onRecord(raw: unknown): void {
    const r = raw as R;
    if (!r || typeof r !== "object") return;
    const ts = isoOf(r.timestamp, this.rec?.a.lastActivity);
    const p: R = r.payload && typeof r.payload === "object" ? r.payload : {};
    const s = this.store;

    if (r.type === "session_meta") {
      this.meta = p;
      const rec = this.ensure(isoOf(p.timestamp, ts));
      const a = rec.a;
      if (typeof p.cli_version === "string") a.version = p.cli_version;
      if (typeof p.originator === "string") a.entrypoint = p.originator;
      if (typeof p.git?.branch === "string") a.gitBranch = p.git.branch;
      if (typeof p.cwd === "string" && !a.projectId) s.setCwd(rec, p.cwd);
      s.markDirty(rec);
      return;
    }
    const rec = this.ensure(ts);
    const a = rec.a;

    switch (r.type) {
      case "turn_context":
        if (typeof p.model === "string") a.model = p.model;
        if (typeof p.effort === "string") a.effort = p.effort;
        if (typeof p.approval_policy === "string") a.permissionMode = p.approval_policy;
        if (typeof p.cwd === "string" && (!a.projectId || p.cwd !== rec.cwd) && a.kind === "session") s.setCwd(rec, p.cwd);
        s.markDirty(rec);
        return;
      case "event_msg":
        this.onEvent(rec, p, ts);
        return;
      case "response_item":
        this.onItem(rec, p, ts);
        return;
      case "token_usage_record":
        if (!this.sawTokenCount && p.thread_token_usage) this.applyTotals(rec, p.thread_token_usage, undefined, ts);
        if (typeof p.model === "string") a.model = p.model;
        return;
      case "compacted":
        s.compact(rec, "context compacted", ts);
        return;
      default:
        return; // world_state etc.
    }
  }

  private applyTotals(rec: AgentRec, total: R, last: R | undefined, ts: string): void {
    const cached = num(total.cached_input_tokens);
    this.store.setTokenTotals(rec, {
      input: Math.max(0, num(total.input_tokens) - cached),
      output: num(total.output_tokens),
      cacheRead: cached,
      cacheWrite: num(total.cache_write_input_tokens),
      thinking: num(total.reasoning_output_tokens),
    }, ts);
    if (last && num(last.input_tokens) > 0) rec.a.contextTokens = num(last.input_tokens);
  }

  private onEvent(rec: AgentRec, p: R, ts: string): void {
    const s = this.store;
    switch (p.type) {
      case "task_started":
        rec.a.counts.turns++;
        if (num(p.model_context_window) > 0) { rec.a.contextLimit = num(p.model_context_window); rec.a.contextLimitSource = "vendor"; }
        rec.pending.clear();
        delete rec.a.currentTool;
        s.setStatus(rec, "thinking", ts);
        s.touch(rec, ts);
        return;
      case "task_complete":
        if (typeof p.last_agent_message === "string" && p.last_agent_message) rec.a.lastText = oneLine(p.last_agent_message, 240);
        s.turnEnd(rec, ts, p.duration_ms ? `turn complete (${Math.round(num(p.duration_ms) / 1000)}s)` : "turn complete");
        return;
      case "turn_aborted": {
        const why = `turn aborted${p.reason ? ` (${p.reason})` : ""}`;
        if (rec.a.kind === "subagent") s.turnEnd(rec, ts, why, why);
        else s.waiting(rec, ts, "interrupted", why, true);
        return;
      }
      case "exec_approval_request":
      case "apply_patch_approval_request":
        s.waiting(rec, ts, "permission", p.type === "exec_approval_request" ? "approval requested: command" : "approval requested: patch");
        return;
      case "request_user_input":
        s.waiting(rec, ts, "question", "asked you a question");
        return;
      case "token_count": {
        const info = p.info;
        if (!info) return;
        this.sawTokenCount = true;
        if (num(info.model_context_window) > 0) { rec.a.contextLimit = num(info.model_context_window); rec.a.contextLimitSource = "vendor"; }
        if (info.total_token_usage) this.applyTotals(rec, info.total_token_usage, info.last_token_usage, ts);
        return;
      }
      case "user_message":
        if (typeof p.message === "string" && !isInjected(p.message)) this.userPrompt(rec, p.message, ts);
        return;
      case "error":
      case "stream_error":
        s.error(rec, oneLine(p.message ?? p.type, 120), ts);
        return;
      case "context_compacted":
        s.compact(rec, "context compacted", ts);
        return;
      default:
        if (p.type) s.touch(rec, ts);
    }
  }

  private userPrompt(rec: AgentRec, text: string, ts: string): void {
    const x = rec.x as R;
    // the same prompt can arrive as event_msg/user_message and response_item/message: dedupe
    if (x.lastPromptText === text) return;
    x.lastPromptText = text;
    if (!x.firstPrompt) {
      x.firstPrompt = oneLine(text, 80);
      this.retitle();
    }
    this.store.prompt(rec, text, ts, false); // turns counted by task_started
  }

  private onItem(rec: AgentRec, p: R, ts: string): void {
    const s = this.store;
    const t = p.type;
    if (t === "message") {
      const text = contentText(p.content);
      if (p.role === "user") {
        if (text && !isInjected(text)) this.userPrompt(rec, text, ts);
      } else if (p.role === "assistant") s.text(rec, text, ts);
      return;
    }
    if (t === "reasoning") {
      const sum = Array.isArray(p.summary) ? p.summary.map((x: R) => x?.text ?? "").join(" ") : "";
      s.thinking(rec, sum, ts);
      return;
    }
    if (TOOL_CALLS.has(t)) {
      const name = String(p.name ?? (t === "local_shell_call" ? "shell" : t === "web_search_call" ? "web_search" : t));
      let input: unknown = p.input ?? p.action ?? p.arguments;
      if (typeof p.arguments === "string") {
        try {
          input = JSON.parse(p.arguments);
        } catch {
          input = p.arguments;
        }
      }
      const callId = String(p.call_id ?? p.id ?? "");
      s.toolStart(rec, callId, name, input, ts);
      if (name === "apply_patch") {
        const patch = typeof input === "string" ? input : typeof (input as R)?.input === "string" ? (input as R).input : "";
        for (const f of patchFiles(patch)) s.fileTouched(rec, f);
      }
      // web_search_call has no paired output record
      if (t === "web_search_call") s.toolEnd(rec, callId, ts, false);
      return;
    }
    if (TOOL_OUTPUTS.has(t)) {
      s.toolEnd(rec, String(p.call_id ?? ""), ts, outputIsError(p.output));
      return;
    }
    s.touch(rec, ts);
  }
}
