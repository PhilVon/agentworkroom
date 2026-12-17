import * as fs from "node:fs";
import * as path from "node:path";
import { AgentState, clip } from "../agent.js";
import type { Store } from "../store.js";
import { Tailer, parseLine } from "../tailer.js";
import { firstLine, normPath, parseTs, projectFromCwd, textOf, toolWrittenFile } from "../util.js";
import type { Adapter } from "./adapter.js";

interface FileEntry {
  tailer: Tailer;
  agentId?: string;
  /** records seen before session_meta (should not happen, but never drop them) */
  fileId: string;
  sawUserMessageEvent: boolean;
}

const SKIP = /^\{"timestamp":"[^"]*","type":"(world_state|token_usage_record)"/;

/** OpenAI Codex rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl */
export class CodexAdapter implements Adapter {
  readonly vendor = "codex";
  private files = new Map<string, FileEntry>();
  compressedSkipped = 0;

  constructor(
    private store: Store,
    readonly root: string,
    private windowMs: number,
  ) {}

  filesWatched(): number {
    return this.files.size;
  }

  poll(): void {
    for (const e of [...this.files.values()]) this.onFile(e.tailer.path);
  }

  scan(): void {
    const cutoff = Date.now() - this.windowMs;
    // date-partitioned tree: only descend into days that can contain recent files
    const cutoffDay = new Date(cutoff - 86400_000);
    const dayKey = (y: number, m: number, d: number) => y * 10000 + m * 100 + d;
    const minKey = dayKey(cutoffDay.getFullYear(), cutoffDay.getMonth() + 1, cutoffDay.getDate());
    for (const y of safeList(this.root)) {
      const yn = Number(y);
      if (!Number.isFinite(yn) || yn * 10000 + 1231 < minKey) continue;
      for (const m of safeList(path.join(this.root, y))) {
        const mn = Number(m);
        if (!Number.isFinite(mn) || dayKey(yn, mn, 31) < minKey) continue;
        for (const d of safeList(path.join(this.root, y, m))) {
          const dn = Number(d);
          // a session started days ago can still be appended to: rely on mtime, not the folder date,
          // for anything not clearly ancient
          if (!Number.isFinite(dn)) continue;
          const dir = path.join(this.root, y, m, d);
          for (const f of safeList(dir)) {
            const fp = path.join(dir, f);
            if (f.endsWith(".jsonl.zst")) {
              this.compressedSkipped++;
              continue;
            }
            if (!f.endsWith(".jsonl")) continue;
            try {
              if (fs.statSync(fp).mtimeMs >= cutoff) this.onFile(fp);
            } catch {
              /* vanished */
            }
          }
        }
      }
    }
    this.store.relink();
  }

  onFile(file: string): void {
    const n = normPath(file);
    if (!n.endsWith(".jsonl")) return;
    let entry = this.files.get(n);
    const isNew = !entry;
    if (!entry) {
      const m = /rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(n);
      entry = { tailer: new Tailer(file, (p) => SKIP.test(p)), fileId: m ? m[1]! : path.basename(n, ".jsonl"), sawUserMessageEvent: false };
      this.files.set(n, entry);
    }
    const e = entry;
    let replayingAgent: AgentState | undefined;
    const res = e.tailer.read((line) => {
      const r = parseLine(line);
      if (!r) return;
      const a = this.agentFor(e, r);
      if (isNew && a !== replayingAgent) {
        if (replayingAgent) replayingAgent.replaying = false;
        a.replaying = true;
        replayingAgent = a;
      }
      this.handle(a, r, e);
    });
    if (replayingAgent) replayingAgent.replaying = false;
    if (res.reset && e.agentId) {
      // rewritten from scratch: rebuild
      this.store.agents.delete(e.agentId);
      this.files.delete(n);
      this.onFile(file);
    }
  }

  private agentFor(e: FileEntry, r: any): AgentState {
    if (!e.agentId && r.type === "session_meta" && r.payload) {
      const p = r.payload;
      const own = String(p.id ?? p.session_id ?? e.fileId);
      const parent = typeof p.parent_thread_id === "string" && p.parent_thread_id ? p.parent_thread_id : undefined;
      e.agentId = parent ? `codex:${parent}:${own}` : `codex:${own}`;
      const a = this.store.getOrCreate({
        id: e.agentId,
        vendor: "codex",
        kind: parent ? "subagent" : "session",
        sessionId: parent ?? own,
        parentId: parent ? `codex:${parent}` : undefined,
        ts: parseTs(p.timestamp ?? r.timestamp, Date.now()),
      });
      a.fromTranscript = true;
      return a;
    }
    if (!e.agentId) e.agentId = `codex:${e.fileId}`;
    const a = this.store.getOrCreate({ id: e.agentId, vendor: "codex", kind: "session", sessionId: e.fileId, ts: parseTs(r.timestamp, Date.now()) });
    a.fromTranscript = true;
    return a;
  }

  private setCwd(a: AgentState, cwd: unknown): void {
    if (typeof cwd !== "string" || !cwd || a.cwd) return;
    a.cwd = normPath(cwd);
    if (a.kind === "subagent" && a.parentId) {
      const p = this.store.agents.get(a.parentId);
      if (p?.projectId) {
        a.projectId = p.projectId;
        return;
      }
    }
    const { projectId, worktree } = projectFromCwd(cwd);
    a.projectId = projectId;
    if (worktree) a.worktree = worktree;
    this.store.setProjectPath(projectId, projectId);
    this.store.knownCwds.add(cwd);
  }

  /** Apply one rollout record. Exposed for tests. */
  handle(a: AgentState, r: any, e?: { sawUserMessageEvent: boolean }): void {
    const ts = parseTs(r.timestamp, a.lastActivity);
    const p = r.payload ?? {};
    a.fromTranscript = true;
    a.touch(ts);
    switch (r.type) {
      case "session_meta": {
        this.setCwd(a, p.cwd);
        if (typeof p.cli_version === "string") a.version = p.cli_version;
        if (typeof p.originator === "string") a.entrypoint = p.originator;
        if (p.git && typeof p.git.branch === "string") a.gitBranch = p.git.branch;
        const sub = p.source?.subagent;
        if (sub) a.agentType = typeof sub === "string" ? sub : typeof sub.other === "string" ? sub.other : "subagent";
        a.setBase("waiting_user", ts, "session started");
        break;
      }
      case "turn_context": {
        this.setCwd(a, p.cwd);
        if (typeof p.model === "string") a.model = p.model;
        if (typeof p.effort === "string") a.effort = p.effort;
        const perm = [p.approval_policy, p.sandbox_policy?.type].filter((x) => typeof x === "string").join(" / ");
        if (perm) a.permissionMode = perm;
        break;
      }
      case "event_msg":
        this.onEvent(a, p, ts, e);
        break;
      case "response_item":
        this.onItem(a, p, ts, e);
        break;
      default:
        break;
    }
  }

  private onEvent(a: AgentState, p: any, ts: number, e?: { sawUserMessageEvent: boolean }): void {
    switch (p.type) {
      case "task_started":
        if (typeof p.model_context_window === "number") a.contextLimit = p.model_context_window;
        a.setBase("thinking", ts, "turn started");
        break;
      case "task_complete": {
        const c = clip(typeof p.last_agent_message === "string" ? p.last_agent_message : undefined);
        if (c) a.lastText = c;
        if (a.kind === "subagent") {
          a.setBase("done", ts, "task complete");
        } else {
          a.setBase("waiting_user", ts, "turn ended");
        }
        a.outstanding.clear();
        a.event("turn_end", typeof p.duration_ms === "number" ? `turn ended (${Math.round(p.duration_ms / 1000)}s)` : "turn ended", ts);
        break;
      }
      case "turn_aborted":
        a.outstanding.clear();
        a.setBase("waiting_user", ts, "turn aborted");
        a.event("status", "turn aborted", ts);
        break;
      case "error":
      case "stream_error":
        a.counts.errors++;
        a.setBase("error", ts, firstLine(p.message ?? "error", 120));
        a.event("status", `error: ${firstLine(p.message ?? "", 120)}`, ts);
        break;
      case "exec_approval_request":
      case "apply_patch_approval_request":
      case "request_user_input":
        a.setBase("waiting_user", ts, "approval requested");
        a.event("status", "approval requested", ts);
        break;
      case "token_count": {
        const info = p.info;
        if (!info) break;
        const t = info.total_token_usage;
        if (t) {
          const cached = n(t.cached_input_tokens);
          a.setUsage("__total__", {
            input: Math.max(0, n(t.input_tokens) - cached),
            cacheRead: cached,
            cacheWrite: n(t.cache_write_input_tokens),
            output: n(t.output_tokens),
            thinking: n(t.reasoning_output_tokens),
          }, ts);
        }
        const last = info.last_token_usage;
        if (last && n(last.input_tokens) > 0) a.contextTokens = n(last.input_tokens);
        if (typeof info.model_context_window === "number") a.contextLimit = info.model_context_window;
        break;
      }
      case "user_message":
        if (typeof p.message === "string") {
          if (e) e.sawUserMessageEvent = true;
          this.prompt(a, p.message, ts);
        }
        break;
      case "agent_message":
        if (typeof p.message === "string") {
          const c = clip(p.message);
          if (c) a.lastText = c;
        }
        break;
      default:
        break;
    }
  }

  private prompt(a: AgentState, text: string, ts: number): void {
    const c = clip(text);
    a.counts.turns++;
    if (c) {
      a.lastUserPrompt = c;
      if (!a.firstPrompt) a.firstPrompt = c;
    }
    a.event("prompt", c ?? "(prompt)", ts);
    a.setBase("thinking", ts);
  }

  private onItem(a: AgentState, p: any, ts: number, e?: { sawUserMessageEvent: boolean }): void {
    switch (p.type) {
      case "message": {
        const text = textOf(p.content);
        if (p.role === "user") {
          // injected context blocks start with an XML-ish tag; real prompts don't
          if (!text || /^\s*</.test(text) || e?.sawUserMessageEvent) break;
          this.prompt(a, text, ts);
        } else if (p.role === "assistant") {
          const c = clip(text);
          if (c) {
            a.lastText = c;
            a.event("text", c, ts);
          }
        }
        break;
      }
      case "reasoning": {
        const s = Array.isArray(p.summary) ? p.summary.map((x: any) => x?.text ?? "").join(" ") : "";
        a.event("thinking", firstLine(s, 200) || "reasoning", ts);
        if (!a.outstanding.size) a.setBase("thinking", ts);
        break;
      }
      case "function_call":
      case "custom_tool_call":
      case "local_shell_call": {
        const id = String(p.call_id ?? p.id ?? `${ts}`);
        const name = String(p.name ?? (p.type === "local_shell_call" ? "shell" : "tool"));
        let input: unknown = p.type === "function_call" ? safeJson(p.arguments) : p.input ?? p.action;
        if (p.type === "local_shell_call" && p.action?.command) input = { command: p.action.command };
        a.toolStart(id, name, input, ts);
        const wf = toolWrittenFile(name, input);
        if (wf) a.addFile(wf);
        if (name === "apply_patch" && typeof input === "string") {
          for (const m of input.matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)) a.addFile(this.abs(a, m[1]!.trim()));
        }
        a.setBase("tool", ts);
        break;
      }
      case "function_call_output":
      case "custom_tool_call_output":
      case "local_shell_call_output": {
        const id = String(p.call_id ?? p.id ?? "");
        a.toolEnd(id, false, ts);
        a.setBase(a.outstanding.size ? "tool" : "thinking", ts);
        break;
      }
      default:
        break;
    }
  }

  private abs(a: AgentState, p: string): string {
    if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/")) return p;
    return a.cwd ? `${a.cwd}/${p}` : p;
  }
}

function n(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function safeJson(s: unknown): unknown {
  if (typeof s !== "string") return s;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
