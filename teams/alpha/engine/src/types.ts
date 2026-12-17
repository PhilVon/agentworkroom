// Shared contract (docs/02-contract.md). Extensions are optional fields only and are
// marked "EXT" so any contract-conformant UI keeps working.

export type Vendor = "claude" | "codex" | "gemini" | string;

export type AgentStatus = "thinking" | "tool" | "waiting_user" | "idle" | "done" | "error";

export interface Floor {
  projects: Project[];
  agents: Agent[];
  stats: FloorStats;
  generatedAt: string;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  gitBranch?: string;
  agentIds: string[];
  activeCount: number;
  lastActivity: string;
}

export interface AgentCounts {
  turns: number;
  toolCalls: number;
  errors: number;
  compactions: number;
  subagents: number;
}

export interface AgentTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  thinking: number;
}

export interface CurrentTool {
  name: string;
  summary: string;
  startedAt: string;
  /** EXT: the tool_use / call id */
  id?: string;
}

export interface Agent {
  id: string;
  vendor: Vendor;
  kind: "session" | "subagent";
  parentId?: string;
  sessionId: string;
  projectId: string;
  title: string;
  agentType?: string;
  description?: string;
  model?: string;
  effort?: string;
  entrypoint?: string;
  version?: string;
  permissionMode?: string;
  gitBranch?: string;
  worktree?: string;
  status: AgentStatus;
  statusSince: string;
  currentTool?: CurrentTool;
  lastText?: string;
  lastUserPrompt?: string;
  startedAt: string;
  lastActivity: string;
  counts: AgentCounts;
  tools: Record<string, number>;
  tokens: AgentTokens;
  contextTokens?: number;
  contextLimit?: number;
  costUSD?: number;
  filesTouched: string[];
  source: "transcript" | "hook" | "both";

  // ---- EXT (optional) ----
  /** EXT: one-line human-readable reason for the current status, e.g. "permission prompt", "tool Bash failed". */
  statusDetail?: string;
  /** EXT: where the status came from: transcript inference, a hook, or time-based decay. */
  statusSource?: "transcript" | "hook" | "decay";
  /** EXT: number of tool calls currently outstanding (parallel tool use). */
  pendingTools?: number;
  /** EXT: subagents only — the parent's Agent/Task tool_use id that spawned this agent. */
  parentToolUseId?: string;
  /** EXT: subagent nesting depth (1 = spawned by the session). */
  spawnDepth?: number;
  /** EXT: nested subagents only — the agent that actually spawned this one (parentId stays the session). */
  spawnedBy?: string;
  /** EXT: ids of known child agents. */
  childIds?: string[];
  /** EXT: lines added / removed (Claude cost-state). */
  linesAdded?: number;
  linesRemoved?: number;
}

export interface AgentEvent {
  seq: number;
  ts: string;
  agentId: string;
  kind:
    | "prompt"
    | "text"
    | "thinking"
    | "tool_start"
    | "tool_end"
    | "tool_error"
    | "subagent_start"
    | "subagent_end"
    | "compact"
    | "turn_end"
    | "status"
    | "hook";
  tool?: string;
  summary: string;
}

export interface AgentDetail extends Agent {
  events: AgentEvent[];
}

export interface FloorStats {
  agentsTotal: number;
  agentsActive: number;
  projectsActive: number;
  tokensPerMin: number;
  toolCallsPerMin: number;
  costUSDToday?: number;
  byVendor: Record<string, number>;
  byStatus: Record<string, number>;
}

export interface SourceStatus {
  vendor: string;
  root: string;
  ok: boolean;
  filesWatched: number;
  note?: string;
}

export type ServerMessage =
  | { t: "snapshot"; floor: Floor }
  | { t: "agent"; agent: Agent }
  | { t: "agent_removed"; id: string }
  | { t: "project"; project: Project }
  | { t: "project_removed"; id: string }
  | { t: "event"; event: AgentEvent }
  | { t: "stats"; stats: FloorStats };
