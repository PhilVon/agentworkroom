# AgentWorkroom engine — Team Bravo

Node 22 + TypeScript server that watches every AI coding agent on this machine (Claude Code
sessions + subagents, OpenAI Codex, Gemini CLI) and serves the shared contract
(`docs/02-contract.md`) over REST + WebSocket on `127.0.0.1:4777`. Read-only: it never writes
to `~/.claude`, `~/.codex` or `~/.gemini` (except `install-hooks`, which you run yourself).

Runtime dependency: `ws`. Dev: `typescript`, `tsx`, `@types/*`.

## Run

```sh
npm install
npm start                          # builds (incremental tsc) then serves http://127.0.0.1:4777
npm start -- --demo                # synthetic feed, reads no real data
npm start -- --port 4782 --window-hours 6
npm test                           # synthetic fixtures only
node dist/cli.js --help
```

Options: `--port` (env `AGENTWORKROOM_PORT`), `--demo`, `--window-hours` (24), `--idle-after` (120 s),
`--max-agents` (600), `--max-files` (4000), `--poll` (force polling), `--claude-root/--codex-root/--gemini-root <dir>`,
`--no-claude/--no-codex/--no-gemini`, `--web <dir>` (default `../web`; a minimal placeholder page is served if it has no `index.html`).

### Hooks (optional, instant status)

```sh
node dist/cli.js install-hooks [--settings <path>] [--port 4777] [--dry-run]
node dist/cli.js uninstall-hooks [--settings <path>]
```

* Backs up the settings file to `settings.json.bak-YYYYMMDD-HHMMSS` before writing; writes nothing
  (and makes no backup) when already installed — idempotent.
* Merges: adds one group per event (`SessionStart, UserPromptSubmit, PreToolUse, PostToolUse,
  PostToolUseFailure, Notification, Stop, SubagentStart, SubagentStop, PreCompact, SessionEnd`),
  never touches other hooks; a changed port updates our entry in place. Prints every change.
* Our entries are recognised by the forwarder file name `hooks/agentworkroom-forward.cjs`;
  `uninstall-hooks` removes exactly those and leaves the file otherwise byte-for-byte equivalent JSON.
* The forwarder reads stdin, POSTs it to `/hook/claude`, prints nothing, always exits 0, and hard-exits
  after 1 s (hook `timeout: 2`). If the server is down the agent is unaffected.
* Refuses to modify a settings file that is not valid JSON.

## Design

```
src/
  types.ts           contract types (+ optional EXT fields)
  store.ts           normalised state: agents, projects, status machine, rates, eviction, coalesced broadcast
  tail.ts            JsonlTail: byte-offset incremental reader (partial lines, UTF-8 safe, truncation, line cap)
  watcher.ts         discovery + fs.watch(recursive, debounced) + hot-file polling + rescan safety nets
  adapters/
    adapter.ts       the vendor interface (roots, accepts, open → FileHandler{jsonl|json})
    claude.ts        sessions, subagents (*.jsonl + *.meta.json), custom-title.json
    codex.ts         rollouts (session_meta, turn_context, event_msg, response_item)
    gemini.ts        whole-file chat JSON, projectHash resolution
    index.ts         registry — add a vendor = one file + one line here
  hooks.ts           POST /hook/claude ingestion
  install-hooks.ts   install/uninstall (pure merge functions + backup/atomic write)
  server.ts          node:http + ws; static UI; Host/Origin guard
  demo.ts            synthetic feed
  cli.ts             entry point / commands
hooks/agentworkroom-forward.cjs   fail-open hook forwarder
```

**Adapters are translators only.** The watcher owns I/O; an adapter maps records to semantic store calls
(`prompt`, `toolStart`, `toolEnd`, `text`, `thinking`, `turnEnd`, `error`, `compact`, `addMessageUsage`,
`setTokenTotals`, `done`). Status inference lives in one place (the store), so every vendor behaves the same.

**Performance.**
* Startup walks roots once (async readdir + stat), loads only files modified within `--window-hours`,
  newest `--max-files`, sessions before subagents. Files over 64 MB are read from their last 64 MB.
  Startup time/bytes/records are reported at `/api/health` (`startup`) and printed on launch.
* Live: one recursive `fs.watch` per root, events debounced (60 ms) and coalesced per path; each read
  continues from the stored byte offset (1 MB chunks, `StringDecoder` for split UTF-8). Unterminated
  trailing lines are buffered until their newline; single lines > 16 MB are dropped, not buffered.
* Safety nets: hot files (modified in the last 15 min) are stat-polled every 3 s (1 s if `fs.watch`
  failed); directories are rescanned every 30 s for missed creations.
* Bounded memory: 300-event ring per agent; usage-dedupe LRU (64 message ids/agent); pending tools
  ≤ 64; agents capped (`--max-agents`, inactive evicted first) and evicted when older than the window;
  tracked files capped and dropped when they leave the window; slow WebSocket clients (> 8 MB buffered)
  are dropped and can reconnect for a snapshot.
* Broadcast: events and dirty agents/projects flushed every 250 ms → ≤ 4 `agent` frames/s/agent;
  `stats` at ≤ 1 Hz and only when changed.

**Status inference** (contract `AgentStatus`):
* `tool` — an outstanding tool call (Claude `tool_use` without `tool_result`; Codex `function_call`/
  `custom_tool_call` without its `*_output`; Gemini toolCall in `scheduled/validating/executing`).
* `thinking` — prompt received / tool result returned / model text or reasoning streaming, no tool pending.
* `waiting_user` — turn ended (Claude `stop_reason: end_turn`; Codex `task_complete`/`turn_aborted`;
  Gemini last message from the model; user interrupt), or hook `Notification`/`Stop`, Gemini `awaiting_approval`.
* `error` — last tool result had `is_error` / non-zero exit / API error, and nothing since.
* `done` — subagent turn ended, `meta.finished`, `SubagentStop`, or `SessionEnd` hook.
* `idle` — no activity for `--idle-after` s (outstanding tools get 600 s grace for long builds).
* Hooks set a *hold*: transcript records older than the hook cannot override its status; newer ones can.

**Linking.** Claude subagents: `claude:<sid>:<agentId>`, `parentId` = session; `meta.toolUseId` ↔ parent
`Agent`/`Task` `tool_use.id` (parent gets `subagent_start`/`subagent_end` events); nested spawns expose
`spawnedBy` from `meta.parentAgentId`; subagents sit in the parent's project, their worktree in `worktree`.
Codex subagents: `session_meta.parent_thread_id` → `codex:<session_id>:<threadId>`, `parentId` resolves
nested parents; `agentType` from `source.subagent`.
`<repo>/.claude/worktrees/<name>` cwds fold into `<repo>`'s project.

**Tokens & cost.** Claude usage is counted once per `message.id` (max-merge of split/re-reported records).
`contextTokens` = latest input + cache read + cache write. Claude `costUSD` comes from `cost-state`
records only. Codex: running totals from `event_msg/token_count` (`token_usage_record` only as fallback);
`input` excludes cached, `cacheRead` = cached, `thinking` = reasoning tokens (a subset of output in
OpenAI's accounting), `contextLimit` from `model_context_window`. Gemini: summed per message, cached
split out. Codex/Gemini cost is left undefined — never estimated.
Floor rates: 5-minute sliding window (10 s buckets) over record timestamps, so backfill of old history
does not inflate them; tokens/min counts input + output + cache writes (cache reads excluded).
`costUSDToday` = sum of Claude session `costUSD` for sessions active today (local date).

**Gemini project resolution.** `projectHash = sha256(path)`. The adapter hashes every cwd learned from
other vendors (and their sibling directories), the home directory and common dev roots; a
`.project_root` marker is honoured if present. Unresolved → project `gemini-hash:<hash>` named
"Unknown project (abcd1234…)"; it moves to the real project as soon as the path is learned.

**Security.** Binds 127.0.0.1; rejects requests whose `Host` is not localhost (DNS rebinding) or whose
`Origin` is foreign; no outbound network; hook bodies capped at 4 MB.

## Contract extensions (optional fields)

`Agent.spawnedBy` (immediate spawning subagent for nested spawns), `Agent.transcriptPath`,
`Agent.linesAdded` / `Agent.linesRemoved` (Claude cost-state). `/api/health` also returns
`startup {ms, filesScanned, filesLoaded, bytesRead, records}`, `agents`, `projects`, `memoryMB`,
`bytesRead`, `records`.

## Measured (this PC, 2026-12-17, real data, aggregates only)

Window 24 h: 2674 files scanned, 55 loaded (189 MB, ~30k records), 3 projects / 27 agents.
Startup 1.4 s warm (scan 0.14 s, read 1.3 s); a cold-cache run while the machine was heavily
loaded took ~99 s, almost all I/O wait (≈2 s CPU). Steady state ≈1 % CPU, 60–90 MB RSS.
Codex + Gemini over all history: 11 files, 0.2 s.

## Known gaps

* Transcripts larger than 64 MB are read from their last 64 MB on startup, so that session's
  counters (tokens, tool counts) cover only that tail.

* Background (`run_in_background`) Claude subagents: the parent's `tool_result` arrives immediately, so
  completion relies on the subagent's own `end_turn`, `meta.finished` or `SubagentStop`.
* A session's cost spanning midnight is attributed wholly to today's `costUSDToday`.
* If an agent is evicted by the `--max-agents` cap while its file keeps growing, it is re-created
  from the new records only (counters restart). The window-based eviction does not have this issue.
* Codex `output_tokens` includes reasoning; Codex tool error detection only knows structured
  `exit_code`/`success` fields (free-text failures count as success).
* Gemini files are re-parsed whole on change (they are rewritten whole by Gemini); capped at 32 MB.
* Claude `contextLimit` is not reported (not present in transcripts); Codex provides it.
* Hook event names `PostToolUseFailure` and `SubagentStart` require a recent Claude Code; older
  versions ignore unknown events.
