# AgentWorkroom — product brief

A single, machine-wide, **live dashboard of every AI coding agent and subagent running
on this computer**, drawn as an office floor:

- **Cubicle block = project** (a working directory / repo).
- **Desk / computer = agent** (a top-level session, or a subagent spawned by one —
  subagents sit at desks clustered beside their parent's desk).

It is not a per-project tool. One server, started once, watches everything.

## Decisions from the grilling (Phil, 2026-12-17) — fixed, do not revisit

| Question | Decision |
|---|---|
| Data capture | **Passive transcript tailing** (primary, zero config) **+ an opt-in hook installer** for instant events. The installer is a command Phil runs himself; it must back up `~/.claude/settings.json`, merge (never overwrite), and be reversible (`uninstall-hooks`). Nothing in the app writes to `~/.claude` on its own. |
| Agents covered | **Claude Code** (CLI, desktop, SDK; sessions + Task/Agent subagents + workflow agents) **and other vendor CLIs present on this machine: OpenAI Codex, Google Gemini CLI.** Adapter design so more vendors can be added. |
| Control | **Watch only.** No sending to, stopping or steering agents. Read-only. |
| Form | **Local web app**: Node + TypeScript server on `127.0.0.1`, browser UI, one command to start. |

## Goals, in priority order

1. **Live & truthful.** What an agent is doing *right now* (thinking, running tool X on
   file Y, waiting for the human, idle, finished, errored) visible within ~1 s.
   Never invent state; when inferred, it must be inferable from the data.
2. **Cover as much data as possible**: model, effort, tokens (in/out/cache/thinking),
   context-window fill, cost, current tool + argument summary, tool histogram, files
   touched, git branch / worktree, permission mode, entrypoint (CLI/desktop/SDK),
   version, subagent type & description, parent/child tree, turn count, errors,
   compactions, last message snippet, session title, durations.
3. **Clean and efficient display.** Glanceable at floor level; detail on demand
   (click a desk → side drawer with timeline). Scales from 1 to ~100 live agents.
4. **Cheap.** Must not peg CPU or re-read GBs: tail by byte offset, only load
   files active within a recency window (default 24 h, configurable).
5. **Private.** Bound to 127.0.0.1 only. No network calls out. No telemetry.

## Non-goals

Controlling agents; multi-machine; authentication beyond localhost binding (a
random per-run token like KanAgentBan's is welcome but optional); historical analytics
beyond what's needed for the live view.

## Reference

`D:\Development\KanAgentBan` — Phil's earlier Node+TS local server + realtime web UI
(sole-writer server, WebSocket push, static UI, localhost token). Borrow patterns freely.
