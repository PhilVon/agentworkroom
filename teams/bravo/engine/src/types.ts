// Shared contract types (docs/02-contract.md). Optional extensions are marked "EXT".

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

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  thinking: number;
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
  currentTool?: { name: string; summary: string; startedAt: string };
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
  filesTouched: string[];
  source: "transcript" | "hook" | "both";
  // EXT (optional, additive):
  /** Immediate spawning agent when it is itself a subagent (nested spawn). parentId stays the session. */
  spawnedBy?: string;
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
