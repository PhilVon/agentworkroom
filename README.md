# AgentWorkroom

AgentWorkroom is a live dashboard of every AI coding agent and subagent running on
this machine: Claude Code (CLI, desktop and SDK), OpenAI Codex CLI and Gemini CLI.
It draws them as an office floor. Each **cubicle block** is a project, each **desk**
is an agent, and subagents sit at desks beside the parent that spawned them.

It is **watch-only**: it never sends anything to an agent, stops one or steers one.
It binds to `127.0.0.1` only, makes no network calls out and sends no telemetry.

## Install (Windows)

Download `AgentWorkroom-Setup-<version>.exe` from the
[latest release](https://github.com/PhilVon/agentworkroom/releases/latest) and run it.

- **Per-user install**, no admin prompt, into `%LOCALAPPDATA%\Programs\AgentWorkroom`. No Node.js needed: `AgentWorkroom.exe` carries its own runtime.
- **Start menu → AgentWorkroom** starts the server and opens the floor in your browser. The console window *is* the server; close it to stop. Launching it again while it runs just opens the browser.
- **Optional tasks** in the installer (all off by default): desktop shortcut, start at sign-in (minimised), and *install Claude Code hooks*.
- **Uninstalling** (Apps & features) stops the server and removes only the hooks that point at the installed exe, after backing up `settings.json`. Hooks installed from a source checkout are left alone.
- The exe is **not code-signed**, so Windows SmartScreen may warn on first run ("More info → Run anyway").

A portable zip (`AgentWorkroom-<version>-win-x64.zip`) is attached to each release too: unzip anywhere and run `AgentWorkroom.exe --open`.
The installed exe takes the same options as `npm start`, e.g. `AgentWorkroom.exe install-hooks --extended`.

### Building the installer

```powershell
npm install
npm run build:installer   # -> build/app/AgentWorkroom.exe and build/installer/AgentWorkroom-Setup-<version>.exe
```

Needs Inno Setup 6 (`winget install --id JRSoftware.InnoSetup --scope user`). `npm run build:exe` alone builds the
portable app folder. The exe is a [Node single executable application](https://nodejs.org/api/single-executable-applications.html)
of the esbuild bundle, built from whichever Node runs the script (22+).

## Quick start

```sh
npm install
npm start               # builds, then serves http://127.0.0.1:4777 (opens nothing; browse to it)
npm start -- --demo     # synthetic floor, reads no real transcripts
npm test                # build + node:test suite
```

Requires Node 22 or later. The only runtime dependency is `ws`. Run `npm start -- --help`
to see every option: port, recency window, decay thresholds, caps, vendor roots and polling.

## What is shown

**The floor.** Projects are packed as blocks in a stable order: a desk never moves
because another one changed. A session's subagents are attached to the right of it,
with link lines between them. Zoom with the mouse wheel or `+`/`-`, and fit with `F`.
Desks change their level of detail with zoom:

| Zoom | A desk shows |
|---|---|
| Close | Status label with elapsed time; the current tool and its argument, or the reason or last reply; the title; model or agent type; tokens; context-fill bar; and the **last three events** (tool started/finished/failed, prompt, reply, turn ended) |
| Mid (about 100 agents) | Large status glyph and label, the tool name and the vendor letter |
| Far | Status glyph and vendor letter only |

**Status is never shown by colour alone.** Every state has its own glyph and label as
well as its colour, using the colour-blind-safe Okabe–Ito palette:

| Glyph | Status |
|---|---|
| Dots | thinking |
| Wrench | tool |
| Bell | your move |
| Triangle | error |
| Moon | idle |
| Check | done |

Waiting desks also say *why* it is your move: **PERMISSION**, **QUESTION**,
**PLAN REVIEW**, **INTERRUPTED** or **YOUR MOVE** (turn ended).

**The header** shows:
- **Waiting on you**: how many agents need you. Blocked ones (permission, question or plan) are counted separately. Click it or press `W` to jump to each in turn, blocked ones first.
- Active agents, projects, tokens per minute and tool calls per minute (a 60 s window, with sparklines), and cost today.
- A **floor feed** of the latest events across all agents. Hover to pause, click a line to open that agent.
- A status bar showing the floor's mix of statuses.

The browser tab title shows `(N active · M waiting)`.

**Filters.** Use the vendor and status chips (click to toggle, Alt-click to solo),
search with `/`, and click "Hide idle & done" (or press `H`). Agents that finished or went quiet more than an hour ago leave the floor by default; the "Earlier (n)" toggle (or `E`) brings them back. Clicking a nameplate
focuses that project.

**The detail drawer** opens when you click a desk or press Enter on it. It shows:
- why the agent is in its status, and where that status came from (transcript or hook)
- the current tool, the last error, the last reply and the last prompt
- cost, tokens, turns, tool calls, errors, compactions, subagents and lines changed
- context-window fill, and where the limit came from
- identity: model, effort, entrypoint, version, permission mode, branch, worktree and session
- the parent and subagents
- a tool histogram and the files touched
- a live timeline of the last 300 events

**Keyboard** (press `?` for the overlay):

| Key | Action |
|---|---|
| `W` | Jump to the next agent waiting on you |
| `J` / `K` | Next / previous desk |
| `Tab` + `Enter` | Move to a desk and open it |
| `/` | Search |
| `F` | Fit the floor |
| `+` / `-` | Zoom |
| `H` | Hide or show idle and done desks |
| `P` | Pause the floor feed |
| `Esc` | Close, unfocus or clear |

## How status is inferred

The primary source is **passive transcript tailing**, which needs zero configuration:

| Vendor | Files tailed |
|---|---|
| Claude | `~/.claude/projects/**.jsonl`, including subagent transcripts and their `.meta.json` |
| Codex | `~/.codex/sessions/**/rollout-*.jsonl` |
| Gemini | `~/.gemini/tmp/*/chats/*.json` |

Only files active within the recency window are loaded (24 h by default; change it
with `--window-hours`). Files are read by byte offset, so nothing is re-read, and
record types the engine never uses are skipped before JSON parsing.

Each agent keeps a **transcript signal** and an optional **hook signal**, each with a
timestamp. The newer of the two wins.

| What the data shows | Status |
|---|---|
| A prompt or tool result with no reply yet | `thinking` |
| An outstanding tool call | `tool`. Parallel calls are counted. A synchronous Agent/Task call whose child is still working stays `tool` and reads "waiting on subagent: …". |
| An outstanding AskUserQuestion | `waiting_user` (reason: question) |
| An outstanding ExitPlanMode | `waiting_user` (reason: plan) |
| A permission prompt (via hooks, or a Codex approval request) | `waiting_user` (reason: permission) |
| The assistant's turn ended | sessions: `waiting_user` (turn ended); subagents: `done` |
| An interrupt or a denied tool | `waiting_user` (reason: interrupted) |
| The last tool or API result failed, with nothing since | `error` |
| An explicit end marker: SessionEnd, SubagentStop, `meta.finished`, or a vendor end record | `done` |

Statuses fall back to `idle` after a period of silence: 120 s for "waiting" and
"error", 600 s for "thinking" and 1800 s for a running tool. The waiting reason is
kept when this happens. The full table is in `docs/02-contract.md`, under
"Status semantics".

## Optional: Claude Code hooks (instant events)

Transcripts already give you a live view within about a second. Hooks add two
things transcripts cannot show:
- **live permission prompts**: without hooks, a pending prompt looks like a slow tool
- **sessions ending**: without hooks, a closed session shows as idle, not done

The app **never edits your settings by itself**. To install the hooks, run this
yourself:

```sh
npm run install-hooks -- --dry-run          # show what would change, write nothing
npm run install-hooks                       # ~/.claude/settings.json (backed up first, merged, idempotent)
npm run install-hooks -- --extended         # also SubagentStart, PermissionRequest, PostToolUseFailure
npm run install-hooks -- --settings <path> --port <n>   # another settings file / server port
npm run uninstall-hooks                     # remove exactly what was added (backs up first)
```

**What gets installed.** The installer registers `hooks/agentworkroom-forward.cjs` for
these events: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Notification,
Stop, SubagentStop, PreCompact and SessionEnd.

**How the forwarder behaves.**
- It posts the hook JSON to `http://127.0.0.1:<port>/hook/claude` with a 1 s timeout.
- It **fails open**: if AgentWorkroom is not running, the hook exits 0 at once and Claude Code is unaffected.
- It never blocks or changes a tool call.

**Settings file.** Existing hooks and settings are preserved. Invalid JSON is refused
rather than overwritten.

## Privacy

- The engine reads transcripts **locally** to derive status, tool names, short argument summaries, the last prompt and reply (capped at 240 characters), token counts and file paths. It keeps a bounded in-memory window (300 events per agent) and writes nothing to disk.
- The UI is served only on `127.0.0.1`. Requests with a non-loopback `Host`, or with a non-loopback `Origin` on WebSocket upgrades and hook posts, are rejected with 403.
- Screenshots of real data in `docs/screenshots/real-data.png` show real titles and snippets from this machine. Keep that file local. Don't commit it to a public remote.

## Known gaps

- **Without hooks**, a permission prompt shows as `tool` until it resolves, and a session closed without SessionEnd shows as `idle`, not `done`.
- **Claude's context limit is inferred** unless Claude reports it. A model id containing `[1m]` gives 1M; usage above 200k (or a compaction above 200k) also implies 1M; otherwise it assumes 200k. The drawer shows the source of the limit. Codex reports its window directly.
- **Cost** comes only from Claude's own reported session cost (cost-state records, which Claude Code writes only occasionally). "Cost today" is the sum of each session's increase in cost since local midnight, so it can lag and reads "—" until a session records cost today. Codex and Gemini show no cost.
- **Windows mtime lag.** A file held open by a running CLI can keep a stale modification time. A session idle for longer than the window can then be missed at startup until it writes again; a running session is picked up on its next write.
- **Caps.** The initial read of a file is capped at its last 64 MB. At most 600 agents are kept, and the oldest inactive ones are evicted first, so a huge `--window-hours` on long history can push out a whole vendor. Raise the cap with `--max-agents`.
- **Gemini** chat files are whole JSON documents, re-parsed on each change (cheap at their size). Project names come from a hash of the cwd, which can fail to resolve when the directory no longer exists.
- **Codex failures** reported only as free text are not always recognised as `error`.

## Layout

| Path | Contents |
|---|---|
| `src/` | The engine. `cli.ts` is the entry point. `watcher.ts` and `tail.ts` do I/O. `adapters/` translates records per vendor. `store.ts` holds the status model, rates and caps. `server.ts` serves HTTP and WebSocket. `hooks.ts` ingests hook events. `install-hooks.ts` is the settings installer. |
| `web/` | The floor UI: vanilla ES modules, no build step. `web/dev/mock-server.mjs` simulates a 100-agent floor: run `node web/dev/mock-server.mjs --agents 100 --port 4791`. |
| `hooks/` | The fail-open hook forwarder. |
| `test/` | node:test suites, using synthetic fixtures only. |
| `docs/` | The brief, the contract (with v1.1 extensions), data sources, the team review and screenshots. |
| `teams/` | The archive of the two competing team builds (untouched). |
