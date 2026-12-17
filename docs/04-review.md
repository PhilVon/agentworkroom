# Team review: ALPHA vs BRAVO

The reviewer ran every component, cross-paired each engine with the other team's UI,
and looked at headless-browser screenshots on mock data and on real data from this
machine. Real data was examined for **structure and aggregates only**: no transcript
content appears here.

Scores run from 1 to 5, and the higher score wins each row. The evidence follows the table.

## Scorecard

### Engines (`teams/*/engine`)

| Criterion | ALPHA | BRAVO | Notes |
|---|:-:|:-:|---|
| Truthfulness of live status | **5** | 3 | Alpha keeps timestamped transcript and hook signals, sets decay per status, handles synchronous subagent waits, and reads AskUserQuestion / ExitPlanMode outstanding as "your move". Bravo has a single idle threshold, and a long synchronous Agent call decays to idle. |
| Data coverage | **5** | 4 | Alpha also emits statusDetail (27/28 agents), statusSource, childIds, spawnDepth, parentToolUseId, pendingTools and contextLimit (28/28). Bravo alone emits transcriptPath and filters `gitBranch: "HEAD"`. |
| Contract fidelity | 4 | **5** | Both pass the cross-pairing test: each UI works with the other team's engine. Alpha returns `costUSDToday` to 4 decimals and passes `HEAD` through as a branch. |
| Performance / resources | 4 | 4 | Over 24 h, Alpha took 30 files in about 1.0 s at 116 MB working set; Bravo took 57 files in 1.34 s at 93 MB. On full history (9,500 h), Alpha loaded 1,369 files in 22.5 s, idled at 0.15 % CPU and used 156 MB; Bravo read 5.1 GB in 35.8 s because it has no prefix skip. |
| Robustness | 3 | **5** | Bravo bounds memory (300-event ring per agent, LRU usage dedupe, 600 agents, 4,000 files, 64 MB initial tail cap) and checks both Host and Origin. Alpha checks Host only (a foreign Origin got 200), and its memory is unbounded on full history. On the other side, Bravo's 600-agent cap evicted every Gemini session in the full-history run. |
| Code quality / maintainability | 4 | **5** | In Bravo, adapters are pure translators, the watcher owns all I/O and the registry is one file. Alpha's store mixes status logic with I/O bookkeeping, but its status model is the clearest piece of code in either team. |
| Test quality | 4 | 4 | Alpha: 38/38 passing in 0.26 s, with sharp status-scenario tests. Bravo: 42/42 passing in 1.8 s, with good watcher and installer coverage. |
| **Total** | 29 | **30** | |

**Verdict:** the engine is **BRAVO's architecture with ALPHA's status model ported in**. Neither team's engine is good enough on its own. Bravo's skeleton is the safer one to run all day; Alpha's inference is the more truthful one.

### UIs (`teams/*/web`)

| Criterion | ALPHA | BRAVO | Notes |
|---|:-:|:-:|---|
| Glanceability | **5** | 3 | Alpha fits 100+ agents on one screen with semantic zoom (status glyph + vendor letter at far zoom). Bravo shows about 2 projects per screen and has to scroll. |
| Office-floor metaphor | **5** | 2 | Alpha draws blocks as cubicles and desks as monitors, with subagent pods attached to their parent and links between them. Bravo is a dense grid of cards: effective, but it is not a floor. |
| Density vs clarity | 3 | **5** | Bravo's desk cards carry 3-event tickers, sparklines and context meters. Alpha shows a single ticker line per desk. |
| Detail drawer | **5** | 4 | Both are good. Alpha's adds a tool histogram, token split, family links and a live timeline. |
| Smoothness at 100 agents | 4 | **5** | Alpha averages about 4 ms per flush, with a 100 ms worst case (first layout). Bravo averages 0.6–0.9 ms, with a 2.5 ms worst case. |
| Accessibility (not colour-only) | **5** | 4 | Both use glyph + label + colour and the Okabe–Ito palette. Alpha has more ARIA (26 vs 16 hits). Bravo has a keyboard help overlay. |
| Header / ambient awareness | 3 | **5** | Bravo has a "waiting on you" KPI, the count in the tab title, a floor feed with pause-on-hover, and keyboard shortcuts. |
| **Total** | **30** | 28 | |

**Verdict:** the UI is **ALPHA's spatial floor** as the base, with **BRAVO's header KPIs,
floor feed, tickers and keyboard features** ported onto it.

Neither original UI used `statusDetail`, and neither UI showed why an agent is waiting.

## Evidence notes

- **Same ground truth.** On the 24 h real window both engines produced the same 28
  agent ids in 3 projects, with the same status split: 2 sessions waiting, 1 idle, 1
  subagent in tool, 24 subagents done. They disagree on turn counts for 3 agents: Bravo
  filters noise prompts, while Alpha counted task-notifications as turns. The merged
  engine follows Bravo here. `tokensPerMin` differs by design: Alpha uses a 60 s
  window and Bravo a 5-minute average. The merged engine uses 60 s, because "right
  now" is the brief's first goal.
- **Codex and Gemini** were run with `--no-claude` on full history. Both engines found
  the same 7 Gemini sessions, 2 Codex sessions and 1 Codex subagent. 6 of the 7 Gemini
  project hashes resolved in both. For the sampled agent, Bravo's Gemini detail
  endpoint returned 0 events where Alpha returned 47.
- **Hook installers**, tested only against a temp settings file. Both back up the
  file, merge, are idempotent and restore the original byte-for-byte on uninstall.
  Alpha refuses invalid JSON. Bravo has `--dry-run` and a wider default event set.
- **Security.** Both return 403 for `Host: evil.com`. Only Bravo rejects a foreign `Origin`.

## What the final product takes from each team

**From BRAVO (engine base):**
- the adapter / watcher / registry split, byte-offset `JsonlTail`, fs.watch plus polling safety net
- bounded memory: event rings, LRU dedupe, agent and file caps, 64 MB initial tail cap
- Host + Origin checks, 250 ms flush and stats at most 1 Hz
- transcriptPath and `HEAD` filtering
- noise-prompt filtering
- the fail-open hook forwarder and `--dry-run` installs

**From ALPHA (engine):**
- the whole status model: timestamped base and hook signals, newest wins; `endedAt`; per-status decay (120 s / 600 s / 1800 s); synchronous subagent waits; "N subagents working"; AskUserQuestion → question and ExitPlanMode → plan
- statusDetail and statusSource
- child linking in either discovery order; nested spawns (depth, spawnedBy)
- contextLimit with a source
- prefix-skip of unused record types: 13.5k records parsed instead of 30.8k on the same window
- the 60 s rate window
- Alpha's 16 status scenarios, re-written as `test/status.test.ts`

**From ALPHA (UI base):**
- the spatial floor, sticky layout, semantic zoom, pods and links
- the drawer, tooltip and filter chips

**From BRAVO (UI):**
- the "waiting on you" KPI: urgent reasons counted as "blocked", with tooltip breakdown
- the tab-title count
- the floor feed: pause on hover, click to open, event rate
- 3-event desk tickers at close zoom, seeded from the new `Floor.recentEvents`
- the `?` keyboard help
- `W` to jump to the next agent waiting on you (permission / question / plan first)
- `J`/`K` to step desks, `P` to pause the feed
- desks are Tab-focusable, and Enter opens one

**New in the synthesis:**
- the waitingReason label on the monitor (PERMISSION / QUESTION / PLAN REVIEW / YOUR MOVE)
- statusDetail and lastError in the monitor line, tooltip and drawer; lastError is shown only on error desks, because the field is historic
- contract v1.1 extensions (see `docs/02-contract.md`)
- Codex approval requests → permission
- removal of a Codex subagent double-count

## Disagreement, stated once

The suggested direction asked for Bravo's density "at closer zoom". I did that. It costs
desk height (174 px instead of 122 px), so a 100-agent floor now sits at mid zoom, where
the 3-line log is hidden, rather than near zoom. I think that is the right trade, but
the tickers are only visible once you zoom in or focus a project.
