# AgentWorkroom engine (Team ALPHA)

A Node 22 + TypeScript server that watches every Claude Code, Codex and Gemini CLI
transcript on this machine and serves a live, read-only model of all agents over REST
and WebSocket, following `docs/02-contract.md`. It serves the floor UI from `../web`;
if that folder has no `index.html`, it serves a minimal placeholder page.

## Run

```sh
npm install
npm start                          # build, then serve http://127.0.0.1:4777/
npm start -- --port 4781           # another port (or env AGENTWORKROOM_PORT)
npm start -- --demo                # synthetic feed, no real transcripts read
npm test                           # build + node:test suite (synthetic fixtures only)
```

Options: `--window-hours 24`, `--idle-after 120`, `--thinking-stale 600`, `--tool-stale 1800`,
`--poll-ms 1000`, `--no-watch`, `--claude-root`, `--codex-root`, `--gemini-root`, `--web <dir>`.
`node dist/src/main.js --help` lists them all.

### Optional hooks (make status instant)

```sh
npm run install-hooks                          # edits ~/.claude/settings.json
node dist/src/main.js install-hooks --settings <path> [--port 4781] [--extended]
node dist/src/main.js uninstall-hooks --settings <path>
```

`install-hooks` writes a timestamped backup (`settings.json.agentworkroom-YYYYMMDD-HHMMSS.bak`),
then merges one entry per event and leaves your own hooks and settings alone. Running it
twice changes nothing. If you run it again with a different `--port`, it updates the
existing entries and does not add duplicates. If the file is not valid JSON, it stops
without writing. It prints every change it makes. `uninstall-hooks` removes only its
own entries, which carry the `agentworkroom-forward` marker.
Default events: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Notification, Stop,
SubagentStop, PreCompact, SessionEnd. `--extended` also adds SubagentStart,
PermissionRequest and PostToolUseFailure. These are newer events, so check that your
Claude Code version supports them before you use the flag.

Each hook runs `hooks/agentworkroom-forward.cjs`. This script POSTs its stdin to
`/hook/claude`. It never prints anything and always exits 0. It gives up after about
1 second, so a stopped server costs each hook about 0.1 s and never blocks the agent.

## Layout

| File | Role |
|---|---|
| `src/types.ts` | Contract types (+ optional `EXT` fields) |
| `src/agent.ts` | `AgentState`: per-agent model, usage dedupe, outstanding tools, **status inference + decay** |
| `src/store.ts` | Sole owner of state; coalesced change propagation (250 ms flush, 1 s decay tick, stats ≤ 1 Hz) |
| `src/tailer.ts` | Byte-offset JSONL tailer (partial lines, CRLF, truncation/replacement, prefix skip, bounded live reads) |
| `src/adapters/claude.ts` | `~/.claude/projects`: sessions, `subagents/agent-*.jsonl` + `.meta.json`, `custom-title.json` |
| `src/adapters/codex.ts` | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` |
| `src/adapters/gemini.ts` | `~/.gemini/tmp/<hash>/chats/session-*.json` (whole-file rewrite ⇒ rebuild) |
| `src/hooks.ts` | `POST /hook/claude` ingestion |
| `src/watcher.ts` | `fs.watch` recursive per root + poll safety net + 30 s rescan for new files |
| `src/server.ts` | HTTP (`/api/floor`, `/api/agents/:id`, `/api/health`, `/hook/claude`, static UI) + WS `/ws` |
| `src/installHooks.ts` | install / uninstall |
| `src/demo.ts` | `--demo` synthetic feed |

## Status inference (the part we care most about)

Status comes from the newest **status-bearing** signal: a transcript record or a hook.
Each signal has a timestamp, and the newest one wins. A hook (received at server time)
therefore beats an older transcript record. A transcript record written after the hook
takes over again. Records that carry no status (attachments, `stop_hook_summary`,
titles, cost-state and similar) never change it.

| Signal | Status |
|---|---|
| user prompt (string/text blocks), task-notification | `thinking` |
| assistant record, `stop_reason: null` (still streaming) or `tool_use` with all tools resolved | `thinking` |
| assistant `tool_use` block(s) not yet matched by `tool_result` | `tool`; `currentTool` = the latest outstanding one; `pendingTools` = count |
| `tool_result` while other tools are still outstanding | `tool` |
| `tool_result` with `is_error` and nothing else outstanding | `error` (detail: "Bash failed") |
| `toolDenialKind` / `[Request interrupted by user…]` | `waiting_user`; outstanding tools cleared |
| assistant `end_turn` / `stop_sequence` / `max_tokens` / `refusal` | session → `waiting_user`; subagent → `done` |
| `isApiErrorMessage`, `system/api_error` | `error` (detail includes retry n/m) |
| subagent `meta.finished: true`, hook `SubagentStop` | `done` |
| hooks: UserPromptSubmit → `thinking`; PreToolUse → `tool` (with summary); PostToolUse → `thinking`; Notification / PermissionRequest / Stop → `waiting_user`; PostToolUseFailure → `error`; SessionEnd → `done` | |
| Codex: task_started → `thinking`, function/custom tool call → `tool`, task_complete → `waiting_user` (subagent `done`), turn_aborted / approval requests → `waiting_user`, error → `error` | |
| Gemini: last message user → `thinking`; tool calls not success/error → `tool` (`awaiting_approval` → `waiting_user`); final reply → `waiting_user`; error → `error` | |

Decay to `idle` happens without new records, as a function of how long the agent has
been quiet:

- `waiting_user` and `error` → `idle` after `--idle-after` (120 s, per the contract).
- `thinking` → `idle` after `--thinking-stale` (600 s). Long extended-thinking blocks are
  only written to the transcript once they complete.
- `tool` → `idle` after `--tool-stale` (1800 s). A long build is not an idle agent.
  - A `tool` that is a **synchronous Agent/Task launch** stays `tool` for as long as the
    linked child is live. Its `statusDetail` is "waiting on subagent".
- `statusSince` for a decayed status is when the threshold was crossed, not when it was
  noticed.
- A session whose turn ended while background subagents still run keeps
  `waiting_user`/`idle`. Its `statusDetail` says "N subagents working".
- A session that resumes after `SessionEnd` reopens as soon as a newer record arrives.

A tool hook without `agent_id` can arrive while the session waits on a synchronous
subagent. The hook may belong to that subagent, so it is logged as an event and does
not change the session's status.

## Other data handling

- **Usage dedupe:** usage is stored per `message.id`. Split records with the same id
  replace that id's figures instead of adding to them, so both identical and growing
  usage are counted once. Codex uses the cumulative `total_token_usage`.
- **Context:** `contextTokens` is the latest request's input + cacheRead + cacheWrite.
  `contextLimit` for Claude is a heuristic. It is 200k unless the model id says 1M, or
  any agent of that model has been seen above 200k, or a compaction's `preTokens`
  exceeded 200k; then it is 1M. Codex uses `model_context_window`.
- **Cost:** `costUSD` is `cost-state.totalCostUSD` and is session-level only. Cost is
  never estimated. `costUSDToday` sums `costUSD` of agents active today. This is
  cumulative session cost, not strictly the cost incurred today.
- **Files touched:** `file-history-delta.trackingPath`, Edit/Write/MultiEdit/NotebookEdit
  inputs, Codex `apply_patch` headers and `subagent_file_changes`. The list keeps the
  50 most recent, newest first, with paths relative to the project.
- **Subagent linkage:**
  - `subagents/agent-<id>.jsonl` gives `parentId = claude:<sessionId>`.
  - `meta.toolUseId` is joined to the spawner's `Agent`/`Task` `tool_use.id`, in
    whichever order the two are discovered.
  - Async launches also link through `toolUseResult.agentId`.
  - For nested subagents, `parentId` stays the session (contract) and `spawnedBy` names
    the actual spawner.
  - A Codex `session_meta.parent_thread_id` creates a `codex:<parent>:<own>` subagent.
- **Projects:** `cwd` is normalised (lower-case drive letter, forward slashes). A cwd
  under `<repo>/.claude/worktrees/<name>` maps to `<repo>`, with `worktree` set.
  Subagents always sit in their parent's project.
  - Gemini project hashes are resolved by SHA-256 of known cwds plus common roots.
    Unresolved hashes become "Unknown project (hash…)".
- **Cheap:**
  - Only files modified inside the window are loaded. Codex day folders that are too
    old are skipped without being opened.
  - Lines whose type we never use (`api-request*`, `data-flow-*`, attachments,
    snapshots and similar) are skipped using a 200-byte prefix check, before
    `JSON.parse`.
  - Live reads are capped at 8 MiB per turn, so one huge append cannot stall the loop.
  - Agent views are rebuilt only when that agent is dirty.

## Contract extensions (all optional)

The optional fields below are added to `Agent`:

- `statusDetail`: the reason for the current status, for example "permission prompt",
  "Bash failed" or "quiet 5m (was thinking)".
- `statusSource`: where the status came from: `transcript`, `hook` or `decay`.
- `pendingTools`: number of outstanding tools.
- `parentToolUseId`: the spawner's `tool_use` id.
- `spawnDepth`: nesting depth of a subagent.
- `spawnedBy`: the agent that actually spawned a nested subagent.
- `childIds`: ids of known child agents.
- `linesAdded` / `linesRemoved`: from cost-state.

`currentTool.id` is also added.

## Smoke test on this machine (aggregates only, 2026-12-17)

**24 h window**

| Measure | Result |
|---|---|
| Claude transcripts loaded | 29 files, about 290 MB |
| Load time | 1.3 s (6.2 s with a cold cache under 100% machine load) |
| Agents | 27 agents (3 sessions, 24 subagents) in 3 projects |
| Subagents linked through `toolUseId` | 24/24 |
| Idle CPU | about 0.5% |
| Memory | about 60 MB working set |

**Full history (`--window-hours 9500`)**

| Measure | Result |
|---|---|
| Files loaded | 1357 Claude, 3 Codex, 8 Gemini |
| Load time | about 21 s |
| Agents | 1367 agents in 41 projects |
| Idle CPU | 3% |
| Memory | about 170 MB |
| Gemini hashes resolved | 6/7 |

## Known gaps

- **Permission prompts without hooks.** A transcript alone cannot tell a running tool
  from a tool waiting on a permission prompt. Both show as `tool`. Install the hooks
  (Notification / PermissionRequest) to get `waiting_user` for prompts.
- **Sessions are never `done` from transcripts alone.** Claude Code writes no
  end-of-session record, so a closed session decays to `idle`. Only the `SessionEnd`
  hook marks it `done`.
- **Errors are shown as soon as they happen.** A tool error shows `error` until the
  next record, which is usually seconds later, while the model reacts to it. This
  follows the contract's definition.
- **`contextLimit` for Claude is inferred** (see above). It can read 200k for a session
  that is in fact on a 1M window until evidence appears.
- **Codex:**
  - Archived `.jsonl.zst` rollouts are skipped. They are counted in `/api/health`.
  - Tool failures are not detected, because the output carries no structured error flag.
  - Prompt detection skips injected context that starts with `<`.
- **Gemini:** the whole file is rebuilt on every change (fine at its sizes). Event
  `seq` numbers for that agent are reissued on rebuild.
- **Startup with full history** (thousands of files) takes about 20 s because every
  transcript in the window is parsed once. The default 24 h window is about 1 s.
- **No per-run token.** Requests are refused unless their Host is `127.0.0.1`,
  `localhost` or `[::1]`, which guards against DNS rebinding. Nothing else
  authenticates them.
