import type { AgentRec, Store } from "./store.js";
import { SUBAGENT_TOOLS } from "./store.js";
import type { AgentStatus, CurrentTool, WaitingReason } from "./types.js";
import { oneLine, summarizeTool } from "./util.js";
import { sessionAgentId, subAgentId } from "./adapters/claude.js";

type R = Record<string, any>;

/**
 * Claude Code hook payload ingestion (POST /hook/claude). Hooks only accelerate: a hook sets a
 * timestamped status claim (server receive time) that wins until a newer transcript record arrives,
 * and it pokes the transcript tailer so the truth arrives immediately. Counters are owned by transcripts.
 */
export function ingestClaudeHook(store: Store, payload: unknown, poke?: (file: string) => void): boolean {
  const p = payload as R;
  if (!p || typeof p !== "object" || typeof p.session_id !== "string" || !p.session_id) return false;
  const ev = String(p.hook_event_name ?? "");
  if (!ev) return false;
  const nowMs = store.now();
  const ts = new Date(nowMs).toISOString();
  const sid = p.session_id;
  const sessionId = sessionAgentId(sid);

  const session = store.getOrCreate({ id: sessionId, vendor: "claude", kind: "session", sessionId: sid, ts, via: "hook" });
  if (!session.a.projectId && typeof p.cwd === "string" && p.cwd) store.setCwd(session, p.cwd);
  if (!session.a.title) session.a.title = sid.slice(0, 8);
  if (typeof p.transcript_path === "string" && !session.a.transcriptPath) session.a.transcriptPath = p.transcript_path;

  // Events fired inside a subagent carry agent_id (newer Claude Code); SubagentStart/Stop describe the child.
  let subId: string | undefined = typeof p.agent_id === "string" && p.agent_id ? p.agent_id : undefined;
  if (!subId && typeof p.agent_transcript_path === "string") {
    const m = /[\\/]subagents[\\/]agent-([^\\/]+)\.jsonl$/.exec(p.agent_transcript_path);
    if (m) subId = m[1];
  }
  let rec: AgentRec = session;
  if (subId) {
    const id = subAgentId(sid, subId);
    rec = store.getOrCreate({ id, vendor: "claude", kind: "subagent", sessionId: sid, parentId: sessionId, ts, via: "hook" });
    if (!rec.a.projectId && session.a.projectId) store.setCwd(rec, undefined, { inheritProjectId: session.a.projectId });
    if (typeof p.agent_type === "string" && !rec.a.agentType) rec.a.agentType = p.agent_type;
    if (!rec.a.title) rec.a.title = rec.a.agentType ?? "subagent";
  }
  if (typeof p.permission_mode === "string") rec.a.permissionMode = p.permission_mode;

  // A tool hook without agent_id can arrive while the session waits on a live synchronous subagent:
  // older Claude Code versions do not say whose tool it is. Log it, but do not let it change the
  // session's status.
  const toolEvent = ev === "PreToolUse" || ev === "PostToolUse" || ev === "PostToolUseFailure";
  const ambiguous = toolEvent && rec === session && !subId &&
    !(typeof p.tool_use_id === "string" && session.pending.has(p.tool_use_id)) &&
    waitingOnSyncSubagent(store, session);

  const set = (status: AgentStatus, detail?: string, reason?: WaitingReason, tool?: CurrentTool) => {
    if (!ambiguous) store.setStatus(rec, status, ts, { hook: true, detail, reason, tool });
  };
  const hook = (summary: string) =>
    store.event(rec, "hook", `${ev}${summary ? `: ${summary}` : ""}${ambiguous ? " (from a subagent?)" : ""}`, ts, typeof p.tool_name === "string" ? p.tool_name : undefined);
  const toolName = typeof p.tool_name === "string" ? p.tool_name : "tool";

  switch (ev) {
    case "SessionStart":
      hook(String(p.source ?? ""));
      if (typeof p.model === "string") rec.a.model = p.model;
      set("waiting_user", `session ${p.source ?? "started"}`, "input");
      break;
    case "UserPromptSubmit":
      if (typeof p.prompt === "string") rec.a.lastUserPrompt = oneLine(p.prompt, 240);
      hook("");
      set("thinking", "prompt submitted");
      break;
    case "PreToolUse": {
      const summary = summarizeTool(toolName, p.tool_input, rec.cwd);
      hook(`${toolName}${summary ? ` ${summary}` : ""}`);
      const tool: CurrentTool = { name: toolName, summary, startedAt: ts };
      if (typeof p.tool_use_id === "string") tool.id = p.tool_use_id;
      if (/^askuserquestion$/i.test(toolName)) set("waiting_user", "asked you a question", "question");
      else if (/^exitplanmode$/i.test(toolName)) set("waiting_user", "plan awaiting approval", "plan");
      else set("tool", undefined, undefined, tool);
      break;
    }
    case "PermissionRequest":
      hook(toolName);
      set("waiting_user", `permission prompt${p.tool_name ? ` for ${p.tool_name}` : ""}`, "permission");
      break;
    case "PostToolUse":
      hook(toolName);
      set("thinking", `${toolName} finished`);
      break;
    case "PostToolUseFailure":
      hook(`${toolName} ${oneLine(p.error ?? "", 120)}`.trim());
      if (!ambiguous) {
        rec.a.lastError = oneLine(`${toolName}: ${p.error ?? "failed"}`, 200);
        rec.a.lastErrorAt = ts;
      }
      set("error", `${toolName} failed`);
      break;
    case "Notification": {
      const type = String(p.notification_type ?? "");
      hook(oneLine(p.message ?? type, 160));
      if (type === "auth_success") break;
      const [reason, detail]: [WaitingReason, string] =
        type === "permission_prompt" ? ["permission", "permission prompt"]
        : type === "idle_prompt" ? ["input", "waiting for input"]
        : type === "elicitation_dialog" ? ["question", "question for the user"]
        : /permission/i.test(String(p.message ?? "")) ? ["permission", "permission prompt"]
        : ["input", oneLine(p.message ?? "notification", 80)];
      set("waiting_user", detail, reason);
      break;
    }
    case "Stop":
      hook("");
      if (rec.a.kind === "subagent") set("done", "finished");
      else set("waiting_user", "turn ended", "turn_end");
      break;
    case "SubagentStart":
      store.event(session, "subagent_start", String(p.agent_type ?? "subagent"), ts);
      if (rec !== session) set("thinking", "subagent started");
      break;
    case "SubagentStop":
      if (rec !== session) store.done(rec, ts, "subagent stopped", true);
      else hook("");
      break;
    case "PreCompact":
      hook(String(p.trigger ?? ""));
      break;
    case "SessionEnd":
      hook(String(p.reason ?? ""));
      store.done(session, ts, `session ended${p.reason ? ` (${p.reason})` : ""}`, true);
      break;
    default:
      hook("");
  }
  store.touch(rec, ts);
  if (rec !== session) store.touch(session, ts);
  store.markDirty(rec);
  if (poke) {
    if (typeof p.transcript_path === "string") poke(p.transcript_path);
    if (typeof p.agent_transcript_path === "string") poke(p.agent_transcript_path);
  }
  return true;
}

/** The session has an unresolved Agent/Task tool_use and a child that is still working. */
function waitingOnSyncSubagent(store: Store, session: AgentRec): boolean {
  let spawning = false;
  for (const t of session.pending.values()) if (SUBAGENT_TOOLS.has(t.name.toLowerCase())) spawning = true;
  if (!spawning) return false;
  for (const id of session.childIds) {
    const c = store.get(id);
    if (!c) continue;
    const s = store.derive(c).status;
    if (s !== "idle" && s !== "done") return true;
  }
  return false;
}
