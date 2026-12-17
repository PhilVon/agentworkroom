# Data sources found on this machine (verified 2026-12-17, keys only)

> **Privacy rule for all agents working on this repo:** these files contain Phil's
> private conversations. Inspect **structure** (keys, types, record kinds), not content.
> Never paste message text into docs, tests, fixtures or commits. Fixtures must be
> synthetic.

## Claude Code — `~/.claude/projects/` (≈138 project dirs)

- `<encoded-cwd>/<sessionId>.jsonl` — main session transcript, append-only JSONL.
  The dir name is a lossy encoding of the cwd: **use the `cwd` field in records** instead.
- `<encoded-cwd>/<sessionId>/subagents/agent-<agentId>.jsonl` — each subagent's
  transcript (records carry `agentId`, `isSidechain`).
- `.../subagents/agent-<agentId>.meta.json` — `{ agentType, isBuiltIn, worktreePath,
  spawnedWithWorktree, worktreeBranch, description, toolUseId, spawnDepth,
  requestShape, model, finished }`. `toolUseId` links to the parent's Agent tool_use.
- `<encoded-cwd>/<sessionId>/custom-title.json` may exist.

Record `type`s seen (field names, not exhaustive):
- `user` — `message.content` string or blocks (`text`, `image`, `tool_result{tool_use_id,is_error?}`),
  `permissionMode`, `origin.kind`, `promptSource`, `clientPlatform`, `entrypoint`, `cwd`,
  `sessionId`, `version`, `gitBranch`, `timestamp`, `uuid`, `parentUuid`, `toolUseResult`.
- `assistant` — `message.{model,id,content[thinking|text|tool_use{id,name,input}],stop_reason,usage{input_tokens,
  output_tokens,cache_read_input_tokens,cache_creation_input_tokens,output_tokens_details.thinking_tokens}}`,
  `effort`, `requestedModel`, `timestamp`. One API message may be split across several
  records with the same `message.id` — **don't double-count usage** (take it once per message.id).
- `system` — subtypes `compact_boundary` (has `compactMetadata.preTokens/postTokens`),
  `stop_hook_summary`, `informational`, …
- `cost-state` — `totalCostUSD`, `modelUsage{model:{inputTokens,…,costUSD}}`, `totalLinesAdded/Removed`, durations.
- `custom-title {customTitle}`, `agent-name {agentName}`, `last-prompt`, `mode {mode}`,
  `attachment` (hook results), `file-history-delta {trackingPath}` (files touched!),
  `queue-operation`, `tools-used`, `api-request*`, `data-flow-records`, `relocated`,
  `derived-from`, `artifact-*` — ignore unknown types gracefully.

Files can be ~1 MB+; there are ~1100 subagent transcripts overall. Tail by byte offset.

## OpenAI Codex — `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`

Records `{timestamp, type, payload}`:
- `session_meta` — `payload.{id, session_id, parent_thread_id, cwd, …}` (parent_thread_id → subagent link)
- `turn_context` — `cwd, model, approval_policy, …`
- `event_msg` — `payload.type`: `task_started`, `task_complete{duration_ms,last_agent_message}`,
  `token_count{info.total_token_usage,last_token_usage}`, `item_completed`, `thread_settings_applied`, …
- `response_item` — `payload.type`: `message{role,content}`, `reasoning`, `function_call{name,arguments,call_id}`,
  `function_call_output{call_id,output}`, `custom_tool_call`, `custom_tool_call_output`.
- `token_usage_record`, `world_state`.

## Google Gemini CLI — `~/.gemini/tmp/<projectHash>/chats/session-*.json`

Whole-file JSON rewritten on update: `{sessionId, projectHash, startTime, lastUpdated,
messages[{id,timestamp,type,content,thoughts?,toolCalls?[],tokens?,model?}]}`.
`projectHash` is a SHA-256 of the project path — resolve it by hashing cwds known from
other sources (and common roots); otherwise show "Unknown project (hash…)".
Older data (2025); low priority but must not crash.

## Claude Code hooks (opt-in, instant)

Hook events: `SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure?,
Notification, Stop, SubagentStart?, SubagentStop, PreCompact, SessionEnd`. A hook gets JSON
on stdin incl. `session_id, transcript_path, cwd, hook_event_name, tool_name, tool_input,
permission_mode` (verify current docs). The installer registers a tiny forwarder
(Node script, fail-open, ≤ 1 s timeout, never blocks the agent) that POSTs stdin to
`http://127.0.0.1:4777/hook/claude`. Hooks only *accelerate*; transcripts remain the truth.
`Notification` is the best signal for **waiting_user** (permission prompts).
