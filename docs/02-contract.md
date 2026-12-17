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

---

## Extensions (v1.1, merged after the team review)

All fields below are **optional and additive**: a UI written against the base contract
keeps working, and a UI may rely on them only with a fallback. The root engine
(`src/`) emits every one of them where the data exists; both team UIs' requests are
covered. Types live in `src/types.ts` (marked `EXT`).

### Floor

```ts
interface Floor {
  // ...base fields...
  recentEvents?: AgentEvent[]; // last ≤ 4 events of every agent (ascending seq): desk tickers and the
                               // floor feed fill on the first frame instead of after the next event
  idleAfterS?: number;         // silence after which waiting_user / error decay to idle (default 120)
}
```

### Agent

```ts
type WaitingReason = "permission" | "question" | "plan" | "turn_end" | "interrupted" | "input" | string;

interface Agent {
  // ...base fields...
  currentTool?: { name: string; summary: string; startedAt: string; id?: string }; // id = tool_use / call id

  statusDetail?: string;        // one-line reason: "permission prompt: Bash", "waiting on subagent: <desc>",
                                // "3 subagents working", "hit max output tokens", "error reply", ...
  statusSource?: "transcript" | "hook" | "decay"; // where the current status came from
  waitingReason?: WaitingReason; // while waiting_user (kept when it decays to idle)
  lastError?: string;           // last tool/API error text (≤ 200 chars) — historic; show it prominently
  lastErrorAt?: string;         //   only when status === "error"
  pendingTools?: number;        // tool calls currently outstanding (parallel tool use)

  rootId?: string;              // top-level session of this agent's tree (= id for sessions)
  depth?: number;               // 0 session, 1 spawned by the session, 2+ nested spawns
  childIds?: string[];          // known child agents
  spawnedBy?: string;           // nested spawns: the agent that actually spawned this one
                                //   (parentId stays the session so pods stay together)
  parentToolUseId?: string;     // the spawner's Agent/Task tool_use id

  contextLimitSource?: "vendor" | "model" | "observed" | "default";
                                // vendor = reported by the CLI (Codex); model = implied by the model id;
                                // observed = usage already exceeded 200k so it must be a 1M window;
                                // default = assumed 200k. Treat anything but vendor as an estimate.
  transcriptPath?: string;      // absolute path of the backing log file (local UI only; never ship it anywhere)
  linesAdded?: number;          // Claude cost-state, when present
  linesRemoved?: number;
}
```

### FloorStats

```ts
interface FloorStats {
  // ...base fields...
  tokensPerMinByVendor?: Record<string, number>;
  toolCallsPerMinByVendor?: Record<string, number>;
  waitingCount?: number;        // agents with status waiting_user
}
```

Rates (`tokensPerMin`, `toolCallsPerMin`, and the per-vendor maps) are a **sliding
60-second window** (5 s buckets): tokens = input + output + cache writes
(cache reads excluded, they would swamp the number); tool calls = `tool_start` events.

### Status semantics (normative for the root engine)

The engine keeps two timestamped signals per agent: the **transcript** signal and
the **hook** signal; the newer one wins, so a stale hook never overrides later
transcript activity and vice versa. An explicit end (`SessionEnd`, `SubagentStop`,
Codex/Gemini end markers, `meta.finished`) sets `done` until new activity arrives.

| Situation | status | statusDetail / waitingReason |
|---|---|---|
| user prompt or tool result, no reply yet | `thinking` | |
| tool_use outstanding | `tool` | `currentTool` = most recent outstanding; `pendingTools` = count |
| synchronous Agent/Task call whose child is still live | `tool` | "waiting on subagent: …" (never decays while the child works) |
| `AskUserQuestion` outstanding / elicitation | `waiting_user` | reason `question` |
| `ExitPlanMode` outstanding | `waiting_user` | reason `plan` |
| permission prompt (hook `PermissionRequest` / `Notification` permission_prompt; Codex approval request) | `waiting_user` | reason `permission` |
| assistant turn ended (`end_turn`, `stop_sequence`, `max_tokens`, `refusal`) | session `waiting_user`, subagent `done` | reason `turn_end` |
| user interrupt / tool denial | `waiting_user` | reason `interrupted` |
| last tool/API result an error, nothing since | `error` | `lastError` |
| `waiting_user` or `error` silent for `idleAfterS` (120 s) | `idle` | reason kept |
| `thinking` silent for 600 s / `tool` silent for 1800 s | `idle` | "no activity for …" |

Without hooks a permission prompt is indistinguishable from a slow tool, so it shows
as `tool` until the tool resolves — install the hooks to see `permission` live.

### Security

The server binds 127.0.0.1 and rejects requests whose `Host` is not a loopback name
and WebSocket upgrades / hook POSTs whose `Origin` is present and not loopback.
