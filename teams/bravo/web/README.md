# AgentWorkroom — Team BRAVO floor UI ("Ops floor")

Static UI for the AgentWorkroom contract (`docs/02-contract.md`). Vanilla ES modules + one
CSS file, no build step, no CDN, no runtime dependencies. Any contract engine can serve this
folder at `/`. The UI only uses `GET /api/floor`, `GET /api/agents/:id` and `WS /ws`, all
resolved relative to the page.

## Layout

| Floor concept | UI |
|---|---|
| Project | **Cubicle block**: a bordered pod with a partition cap rail, fabric texture and a nameplate showing the name, branch, path, vendor badges with counts, `active/total`, a block token rate and a sparkline |
| Session agent | **Workstation desk**: a monitor (mini terminal) on a walnut desk |
| Subagent | **Satellite desk**: a smaller desk placed beside its parent, joined by connector lines |

**Monitor**: status LED, label and time in the current status, vendor tag, and a ticker of
the last 3 events. A `tool_start` and its matching `tool_end` collapse into one line, and a
running tool shows a cursor. Active monitors glow in the status colour.

**Desk surface**: entrypoint or agentType tag, title, model · effort chip, flags (`✕` errors,
`⇣` compactions, `⑂` subagents) and a `⚒` tool-call count. It also has a context-window meter
(blue, then amber at 60%, then red at 80%; hatched if the limit is unknown), a token-rate
sparkline covering the last 60 s, and tokens/min.

**Status** always shows an icon and a text label, not colour alone: `▶ TOOL`, `◐ THINK`,
`⏸ WAIT`, `✕ ERROR`, `○ IDLE`, `✓ DONE`. The colours come from the Okabe–Ito palette.
`waiting_user` desks blink and get a yellow rim, and the header counts them in a
"waiting on you" KPI and in the tab title.

**Header**:
- KPIs: active agents/total, waiting on you, active projects, tokens/min, tool calls/min, cost today.
- Stacked status and vendor bars with a legend.
- Live **floor feed** of the last 6 events. Hover pauses it; click opens the agent.

**Drawer** (click a desk, press Enter on it, or open `#agent=<id>`):
- Header: status and elapsed time.
- Now running, last prompt and last reply.
- Token breakdown: stacked bar and table.
- Context meter and counts.
- Tool histogram.
- Team tree: root session plus its subagents, each clickable.
- Files touched.
- Every Agent field.
- Live timeline: the last 300 events, newest first, with new events appended.

## Behaviour

- **Ordering**: busy blocks come first, then by active count and last activity. Within a
  block, the busiest workstation comes first. The order is recomputed **at most every 10 s**.
  New items are appended in between, so nothing jitters. Moves animate with FLIP, and FLIP
  runs only when the order actually changed.
- **Targeted updates**: WS messages update the store and mark ids dirty. A single
  `requestAnimationFrame` flush then updates only the dirty desks, tickers and nameplates.
  Structural re-placement runs only when membership, parentage or filters change, and moves
  DOM nodes in place without rebuilding them. Elapsed timers tick once per second. Rates are
  sampled every 2 s.
- **Ticker seeding**: after a snapshot, recent history is fetched from `/api/agents/:id`
  three requests at a time, most active agents first. Until it arrives, lines are derived
  from the Agent record (`lastUserPrompt`, `lastText`, `currentTool`).
- **Connection**: the indicator shows *live*, *connecting* or *offline · retry Ns*. Clicking
  it retries immediately. Reconnects use exponential backoff from 0.5 s to 15 s with jitter.
  From the second failed attempt, the UI polls `/api/floor` so the floor stays fresh, and
  the floor desaturates. An optional `?token=` is forwarded as a Bearer token and as a WS
  query parameter.
- **Filters**: vendor, status, project, *hide idle/done* and free-text search. Search
  matches title, project, type, model, tool, branch and id. A parent stays visible, dimmed,
  when only its subagents match. Filters and density persist in `localStorage`.
- **Keyboard**:
  - `/` search
  - `f` filters panel
  - `h` hide idle/done
  - `d` density
  - `Esc` closes the drawer or clears search
  - `?` help and legend
  - `p` perf HUD
- **Density**: *comfortable* (252 px grid unit) or *compact* (206 px).
- **Empty states**: connecting, empty office, and nothing matches the filters.
- **Tokens/min** per desk and block = Δ(input + output + cacheWrite) over the last 60 s.
  Cache reads are excluded. The header uses `stats.tokensPerMin` from the engine when present.

URL parameters: `?density=compact|comfortable`, `?filters=open`, `?help=1`, `?q=text`,
`?perf=1` (HUD) and `?perf=2` (HUD with a per-phase breakdown).

## Development

```bash
cd teams/bravo/web/dev
node mock-server.mjs                 # http://127.0.0.1:4792/  ~20 agents, 6 projects
node mock-server.mjs --agents 100    # stress: ~100–130 agents, ~29 projects
node mock-server.mjs --empty         # empty-state
#   --port N  --seed N  --speed N
# GET /__dev/drop          close all sockets (test reconnect)
# GET /__dev/pause?s=10    go dark for s seconds (test offline/backoff)
node shot.mjs "http://127.0.0.1:4792/?perf=1" out.png --wait 8000 [--eval "js"] [--metrics]
```

The mock is plain Node 22 with zero dependencies; it includes a small server-push WebSocket.
All of its data is synthetic. On start it simulates the previous 3 minutes, so history,
tickers and the drawer timeline have content immediately.

What the simulation does:
- Sessions think, run tools, error, wait for the user, go idle and finish.
- Claude and Codex sessions spawn 1–3 subagents and wait on them.
- Context fills up and compacts.
- Agents arrive, finish and are removed.

`shot.mjs` drives headless Edge over CDP in real time. The plain `--screenshot` flag with
`--virtual-time-budget` freezes the WebSocket feed, so it doesn't work here.

Screenshots: `dev/screenshots/`.

## Files

```
index.html  style.css
js/app.js      wiring, rAF flush, filters, keyboard, perf HUD
js/store.js    contract mirror, event ring buffers, rate sampling
js/conn.js     fetch + WebSocket + backoff
js/floor.js    blocks/stations/desks, ordering, FLIP
js/header.js   KPIs, breakdown bars, floor feed, connection pill
js/drawer.js   detail drawer + live timeline
js/util.js     formatting, status/vendor vocab, sparklines
dev/mock-server.mjs  dev/shot.mjs  dev/package.json
```
