import type { AgentRec, Store } from "./store.js";
import { oneLine, summarizeTool } from "./util.js";
import { sessionAgentId, subAgentId } from "./adapters/claude.js";

type R = Record<string, any>;

/**
 * Claude Code hook payload ingestion (POST /hook/claude). Hooks only accelerate: they set a
 * status "hold" that transcript records older than the hook cannot override, and they poke the
 * transcript tailer so the truth arrives immediately. Counters are owned by transcripts.
 */
export function ingestClaudeHook(store: Store, payload: unknown, poke?: (file: string) => void): boolean {
  const p = payload as R;
  if (!p || typeof p !== "object" || typeof p.session_id !== "string" || !p.session_id) return false;
  const ev = String(p.hook_event_name ?? "");
  const ts = new Date(store.now()).toISOString();
  const sid = p.session_id;
  const sessionId = sessionAgentId(sid);

  const session = store.getOrCreate({ id: sessionId, vendor: "claude", kind: "session", sessionId: sid, ts, via: "hook" });
  if (!session.a.projectId && typeof p.cwd === "string") store.setCwd(session, p.cwd);
  if (!session.a.title) session.a.title = sid.slice(0, 8);
  if (typeof p.transcript_path === "string" && !session.a.transcriptPath) session.a.transcriptPath = p.transcript_path;

  // Events fired inside a subagent carry agent_id (newer Claude Code); SubagentStart/Stop describe the child.
  let rec: AgentRec = session;
  if (typeof p.agent_id === "string" && p.agent_id) {
    const id = subAgentId(sid, p.agent_id);
    rec = store.getOrCreate({ id, vendor: "claude", kind: "subagent", sessionId: sid, parentId: sessionId, ts, via: "hook" });
    if (!rec.a.projectId && session.a.projectId) store.setCwd(rec, undefined, { inheritProjectId: session.a.projectId });
    if (typeof p.agent_type === "string" && !rec.a.agentType) rec.a.agentType = p.agent_type;
    if (!rec.a.title) rec.a.title = rec.a.agentType ?? "subagent";
  }
  if (typeof p.permission_mode === "string") rec.a.permissionMode = p.permission_mode;

  const hook = (summary: string) => store.event(rec, "hook", `${ev}${summary ? `: ${summary}` : ""}`, ts);
  switch (ev) {
    case "SessionStart":
      hook(String(p.source ?? ""));
      store.setStatus(rec, "waiting_user", ts, true);
      break;
    case "UserPromptSubmit":
      if (typeof p.prompt === "string") rec.a.lastUserPrompt = oneLine(p.prompt, 240);
      hook("");
      store.setStatus(rec, "thinking", ts, true);
      break;
    case "PreToolUse": {
      const name = String(p.tool_name ?? "tool");
      const summary = summarizeTool(name, p.tool_input, rec.cwd);
      rec.a.currentTool = { name, summary, startedAt: ts };
      hook(`${name}${summary ? ` ${summary}` : ""}`);
      store.setStatus(rec, "tool", ts, true);
      break;
    }
    case "PostToolUse":
      hook(String(p.tool_name ?? ""));
      if (rec.pending.size === 0) delete rec.a.currentTool;
      store.setStatus(rec, "thinking", ts, true);
      break;
    case "PostToolUseFailure":
      hook(`${p.tool_name ?? ""} ${oneLine(p.error ?? "", 120)}`.trim());
      store.setStatus(rec, "error", ts, true);
      break;
    case "Notification": {
      const type = String(p.notification_type ?? "");
      hook(oneLine(p.message ?? type, 160));
      if (type !== "auth_success") store.setStatus(rec, "waiting_user", ts, true);
      break;
    }
    case "Stop":
      hook("");
      delete rec.a.currentTool;
      store.setStatus(rec, rec.a.kind === "subagent" ? "done" : "waiting_user", ts, true);
      break;
    case "SubagentStart":
      store.event(session, "subagent_start", String(p.agent_type ?? "subagent"), ts);
      if (rec !== session) store.setStatus(rec, "thinking", ts, true);
      break;
    case "SubagentStop":
      if (rec !== session) store.done(rec, ts, "subagent stopped");
      else hook("");
      break;
    case "PreCompact":
      hook(String(p.trigger ?? ""));
      break;
    case "SessionEnd":
      hook(String(p.reason ?? ""));
      store.done(session, ts, `session ended${p.reason ? ` (${p.reason})` : ""}`);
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
