import type { AgentState, HookStatus } from "./agent.js";
import type { Store } from "./store.js";
import type { AgentStatus } from "./types.js";
import { iso, normPath, oneLine, projectFromCwd, toolSummary } from "./util.js";

/**
 * Claude Code hook ingestion (POST /hook/claude). Hooks only accelerate: they set a
 * timestamped status that wins until a newer transcript record arrives.
 */
export function ingestClaudeHook(store: Store, payload: any, now = store.now()): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const sessionId = typeof payload.session_id === "string" ? payload.session_id : undefined;
  const event = String(payload.hook_event_name ?? "");
  if (!sessionId || !event) return undefined;

  let agentId = `claude:${sessionId}`;
  let kind: "session" | "subagent" = "session";
  let subId: string | undefined = typeof payload.agent_id === "string" && payload.agent_id ? payload.agent_id : undefined;
  if (!subId && typeof payload.transcript_path === "string") {
    const m = /[\\/]subagents[\\/]agent-([^\\/]+)\.jsonl$/.exec(payload.transcript_path);
    if (m) subId = m[1];
  }
  // SubagentStart/SubagentStop describe the child even though they fire in the parent
  if (subId) {
    agentId = `claude:${sessionId}:${subId}`;
    kind = "subagent";
  }

  const a = store.getOrCreate({
    id: agentId,
    vendor: "claude",
    kind,
    sessionId,
    parentId: kind === "subagent" ? `claude:${sessionId}` : undefined,
    ts: now,
  });
  a.fromHook = true;
  if (!a.projectId && typeof payload.cwd === "string" && payload.cwd) {
    const parent = a.parentId ? store.agents.get(a.parentId) : undefined;
    if (parent?.projectId) a.projectId = parent.projectId;
    else {
      const { projectId, worktree } = projectFromCwd(payload.cwd);
      a.projectId = projectId;
      if (worktree) a.worktree = worktree;
      store.setProjectPath(projectId, projectId);
    }
    a.cwd = normPath(payload.cwd);
    store.knownCwds.add(payload.cwd);
  }
  if (typeof payload.permission_mode === "string") a.permissionMode = payload.permission_mode;
  if (typeof payload.agent_type === "string" && kind === "subagent" && !a.agentType) a.agentType = payload.agent_type;

  // A tool hook without agent_id while the session is waiting on a live synchronous
  // subagent may belong to that subagent (older Claude Code versions don't send agent_id).
  // Record it, but don't let it overwrite the session's status.
  const toolEvent = event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure";
  const ambiguous =
    toolEvent && kind === "session" && !payload.agent_id &&
    !(typeof payload.tool_use_id === "string" && a.outstanding.has(payload.tool_use_id)) &&
    waitingOnSyncSubagent(store, a, now);

  const set = (status: AgentStatus, detail?: string, extra?: Partial<HookStatus>) => {
    if (ambiguous) return;
    a.hook = { status, ts: now, detail, ...extra };
    if (status !== "done" && a.endedAt !== undefined && now > a.endedAt) a.endedAt = undefined;
  };

  const toolName = typeof payload.tool_name === "string" ? payload.tool_name : undefined;
  let summary = event;
  switch (event) {
    case "SessionStart":
      set("waiting_user", `session ${payload.source ?? "started"}`);
      if (typeof payload.model === "string") a.model = payload.model;
      break;
    case "UserPromptSubmit":
      set("thinking", "prompt submitted");
      break;
    case "PreToolUse": {
      const s = toolSummary(toolName ?? "tool", payload.tool_input, a.projectId);
      set("tool", undefined, {
        tool: { name: toolName ?? "tool", summary: s, startedAt: iso(now), id: typeof payload.tool_use_id === "string" ? payload.tool_use_id : undefined },
      });
      summary = `PreToolUse ${toolName ?? ""}${s ? ": " + s : ""}`;
      break;
    }
    case "PermissionRequest":
      set("waiting_user", `permission prompt${toolName ? " for " + toolName : ""}`);
      summary = `PermissionRequest ${toolName ?? ""}`;
      break;
    case "PostToolUse":
      set("thinking", `${toolName ?? "tool"} finished`);
      summary = `PostToolUse ${toolName ?? ""}`;
      break;
    case "PostToolUseFailure":
      set("error", `${toolName ?? "tool"} failed`);
      summary = `PostToolUseFailure ${toolName ?? ""}`;
      break;
    case "Notification": {
      const nt = typeof payload.notification_type === "string" ? payload.notification_type : "";
      if (nt === "auth_success") break;
      const detail =
        nt === "permission_prompt" ? "permission prompt"
        : nt === "idle_prompt" ? "waiting for input"
        : nt === "elicitation_dialog" ? "question for the user"
        : oneLine(payload.message ?? "notification", 80);
      set("waiting_user", detail);
      summary = `Notification: ${detail}`;
      break;
    }
    case "Stop":
      set("waiting_user", "turn ended");
      break;
    case "SubagentStart":
      set("thinking", "subagent started");
      break;
    case "SubagentStop":
      if (kind === "subagent") set("done", "finished");
      break;
    case "PreCompact":
      summary = `PreCompact (${payload.trigger ?? "?"})`;
      break;
    case "SessionEnd":
      if (!ambiguous) {
        a.endedAt = now;
        a.hook = { status: "done", ts: now, detail: `session ended${payload.reason ? " (" + payload.reason + ")" : ""}` };
      }
      break;
    default:
      break;
  }
  a.touch(now);
  a.dirty = true;
  a.event("hook", summary + (ambiguous ? " (attributed to a subagent?)" : ""), now, toolName);
  return a.id;
}

/** The session has an unresolved Agent/Task tool_use and a child that is still working. */
function waitingOnSyncSubagent(store: Store, a: AgentState, now: number): boolean {
  let spawning = false;
  for (const o of a.outstanding.values()) if (o.name === "Agent" || o.name === "Task") spawning = true;
  if (!spawning) return false;
  for (const id of a.childIds) {
    const c = store.agents.get(id);
    if (!c) continue;
    const s = c.effective(now, store.opts, store.lookup).status;
    if (s !== "idle" && s !== "done") return true;
  }
  return false;
}
