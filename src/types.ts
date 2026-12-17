// Shared contract types (docs/02-contract.md). Optional extensions are marked "EXT".

export type Vendor = "claude" | "codex" | "gemini" | string;

export type AgentStatus = "thinking" | "tool" | "waiting_user" | "idle" | "done" | "error";

/** EXT: why an agent is waiting on the human. */
export type WaitingReason =
  | "permission" // a permission/approval prompt is open
  | "question" // the agent asked the user something (AskUserQuestion, elicitation, request_user_input)
  | "plan" // a plan awaits approval (ExitPlanMode outstanding)
  | "turn_end" // the model finished its turn
  | "interrupted" // the user interrupted or denied a tool
  | "input" // session started / idle prompt; nothing specific asked
  | string;

export interface Floor {
  projects: Project[];
  agents: Agent[];
  stats: FloorStats;
  generatedAt: string;
  /** EXT: the last few events of every agent (≤ 4 each, ascending seq) so tickers and feeds fill instantly. */
  recentEvents?: AgentEvent[];
  /** EXT: seconds of silence after which waiting_user / error decay to idle. */
  idleAfterS?: number;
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

export interface TokenCounts {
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
  /** EXT: tool_use / call id (pairs tool_start and tool_end events). */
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
  tokens: TokenCounts;
  contextTokens?: number;
  contextLimit?: number;
  costUSD?: number;
  /** Spent on `costDay` (local date string), from the cumulative cost-state delta. */
  costTodayUSD?: number;
  costDay?: string;
  filesTouched: string[];
  source: "transcript" | "hook" | "both";

  // ---- EXT (optional, additive) ----
  /** One-line reason for the current status, e.g. "permission prompt", "Bash failed", "waiting on subagent". */
  statusDetail?: string;
  /** Where the current status came from: transcript inference, a hook, or time-based decay. */
  statusSource?: "transcript" | "hook" | "decay";
  /** Set while waiting_user (and on idle that decayed from it): why it is the human's move. */
  waitingReason?: WaitingReason;
  /** Last tool/API error text (≤ 200 chars) and when it happened. */
  lastError?: string;
  lastErrorAt?: string;
  /** Number of tool calls currently outstanding (parallel tool use). */
  pendingTools?: number;
  /** Top-level session of this agent's tree (= id for sessions). */
  rootId?: string;
  /** Nesting depth: 0 = session, 1 = spawned by the session, 2+ = nested spawns. */
  depth?: number;
  /** Ids of known child agents. */
  childIds?: string[];
  /** Nested spawns: the agent that actually spawned this one (parentId stays the session). */
  spawnedBy?: string;
  /** Subagents: the spawner's Agent/Task tool_use id. */
  parentToolUseId?: string;
  /** How contextLimit was obtained: reported by the vendor, implied by the model id, observed usage, or a default. */
  contextLimitSource?: "vendor" | "model" | "observed" | "default";
  /** Absolute path of the transcript file backing this agent. */
  transcriptPath?: string;
  /** Lines added/removed (Claude cost-state). */
  linesAdded?: number;
  linesRemoved?: number;
}

export type AgentEventKind =
  | "prompt" | "text" | "thinking" | "tool_start" | "tool_end" | "tool_error"
  | "subagent_start" | "subagent_end" | "compact" | "turn_end" | "status" | "hook";

export interface AgentEvent {
  seq: number;
  ts: string;
  agentId: string;
  kind: AgentEventKind;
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
  /** EXT: per-vendor live rates (same definitions as the totals). */
  tokensPerMinByVendor?: Record<string, number>;
  toolCallsPerMinByVendor?: Record<string, number>;
  /** EXT: number of agents whose status is waiting_user. */
  waitingCount?: number;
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
