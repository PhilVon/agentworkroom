# Shared contract (engine ⇄ floor UI)

Every team builds against this contract so that **any team's engine works with any
team's UI**. The reviewer will mix and match. Extending it is allowed (add optional
fields); breaking it is not.

## Runtime

- Node ≥ 22, TypeScript. Minimal deps (`ws` is fine; no heavy frameworks server-side).
- Default port **4777** (`--port`, env `AGENTWORKROOM_PORT`), bind `127.0.0.1`.
- `npm start` runs the server and serves the UI from `/`.
- `npm start -- --demo` runs with a **synthetic feed** (fake projects/agents that
  change every second) so the UI can be developed and screenshotted without real agents.

## HTTP

| Method | Path | Returns |
|---|---|---|
| GET | `/api/floor` | `Floor` snapshot |
| GET | `/api/agents/:id` | `AgentDetail` (Agent + `events: AgentEvent[]` last ≤ 300) |
| GET | `/api/health` | `{ ok, uptimeS, sources: SourceStatus[] }` |
| POST | `/hook/claude` | accepts a Claude Code hook JSON payload (stdin of a hook, posted as body). 204. |
| GET | `/` | the UI |

## WebSocket `/ws`

Server → client messages (JSON, one per frame):

```ts
{ t: "snapshot", floor: Floor }                 // first frame after connect
{ t: "agent", agent: Agent }                     // upsert
{ t: "agent_removed", id: string }
{ t: "project", project: Project }               // upsert
{ t: "project_removed", id: string }
{ t: "event", event: AgentEvent }                // append-only activity stream
{ t: "stats", stats: FloorStats }                // ≤ 1 Hz
```

Coalesce: at most ~4 `agent` frames/s per agent.

## Types

```ts
type Vendor = "claude" | "codex" | "gemini" | string;
type AgentStatus =
  | "thinking"      // model is generating (last record is a user/tool_result, no reply yet)
  | "tool"          // a tool_use is outstanding (no matching tool_result yet)
  | "waiting_user"  // turn ended / permission prompt / question asked; human's move
  | "idle"          // no activity for > idleAfterS (default 120 s) but session not ended
  | "done"          // subagent finished, session ended (SessionEnd hook / meta.finished)
  | "error";        // last tool/API result was an error and nothing since

interface Floor { projects: Project[]; agents: Agent[]; stats: FloorStats; generatedAt: string; }

interface Project {
  id: string;            // stable key: normalised absolute cwd (lower-case drive, forward slashes)
  name: string;          // basename, or repo name
  path: string;
  gitBranch?: string;    // most recent seen
  agentIds: string[];
  activeCount: number;   // agents not idle/done
  lastActivity: string;  // ISO
}

interface Agent {
  id: string;            // `${vendor}:${sessionId}` or `${vendor}:${sessionId}:${agentId}`
  vendor: Vendor;
  kind: "session" | "subagent";
  parentId?: string;     // subagents → their session's id
  sessionId: string;
  projectId: string;
  title: string;         // custom title / agent description / first prompt snippet
  agentType?: string;    // e.g. "general-purpose", "Explore", workflow label
  description?: string;
  model?: string;
  effort?: string;
  entrypoint?: string;   // "cli" | "claude-desktop" | "sdk" | vendor-specific
  version?: string;
  permissionMode?: string;
  gitBranch?: string;
  worktree?: string;
  status: AgentStatus;
  statusSince: string;   // ISO
  currentTool?: { name: string; summary: string; startedAt: string };
  lastText?: string;     // last assistant text, ≤ 240 chars
  lastUserPrompt?: string; // ≤ 240 chars
  startedAt: string;
  lastActivity: string;
  counts: { turns: number; toolCalls: number; errors: number; compactions: number; subagents: number };
  tools: Record<string, number>;          // histogram
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; thinking: number };
  contextTokens?: number;   // latest request's input+cacheRead+cacheWrite
  contextLimit?: number;    // if known
  costUSD?: number;
  filesTouched: string[];   // ≤ 50 most recent, project-relative
  source: "transcript" | "hook" | "both";
}

interface AgentEvent {
  seq: number; ts: string; agentId: string;
  kind: "prompt" | "text" | "thinking" | "tool_start" | "tool_end" | "tool_error"
      | "subagent_start" | "subagent_end" | "compact" | "turn_end" | "status" | "hook";
  tool?: string;
  summary: string;          // ≤ 200 chars, single line
}

interface FloorStats {
  agentsTotal: number; agentsActive: number; projectsActive: number;
  tokensPerMin: number; toolCallsPerMin: number; costUSDToday?: number;
  byVendor: Record<string, number>; byStatus: Record<string, number>;
}

interface SourceStatus { vendor: string; root: string; ok: boolean; filesWatched: number; note?: string }
```

Tool `summary` conventions: `Bash` → the command (first line, truncated);
`Read/Edit/Write` → project-relative path; `Grep/Glob` → pattern; `Agent/Task` →
description; `WebFetch/WebSearch` → url/query; MCP tools → `server › tool`.
