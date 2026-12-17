# AgentWorkroom — Team ALPHA floor UI ("Floor plan")

A static, build-free browser UI that draws every AI coding agent on the machine as
an office floor: **cubicle block = project**, **desk = agent**, and **subagent desks
attached to their parent's desk**. It consumes only the shared contract
(`GET /api/floor`, `GET /api/agents/:id`, `WS /ws`; see `docs/02-contract.md`), so
any team's engine can serve it from `/`.

Vanilla ES modules + CSS. No framework, no CDN, no build step, so it works offline.

## Run it

Against the real engine: the engine serves this folder at `/`. Nothing to configure.

For development, use the bundled synthetic feed (plain Node 22, zero dependencies):

```sh
node dev/mock-server.mjs                 # http://127.0.0.1:4791/  (~20 agents)
node dev/mock-server.mjs --agents 100 --port 4795    # stress floor
node dev/mock-server.mjs --empty=30      # empty floor for 30 s, then agents arrive
node dev/mock-server.mjs --flaky         # drops the socket every 25 s (reconnect test)
node dev/mock-server.mjs --frozen        # static floor
```

All mock data is invented: no transcript is ever read.

Screenshots (headless Edge, falling back to Chrome):

```sh
node dev/shoot.mjs "http://127.0.0.1:4791/?still&demo=drawer" dev/screenshots/x.png 1600 1000
```

URL flags: `?token=…` is forwarded to every API/WS call, for engines that use a
localhost token. `?still` disables CSS transitions, because headless virtual time
freezes them. `?demo=drawer|tip|focus` opens the drawer, the tooltip or a focused
project, for screenshots only.

## Files

| Path | Role |
|---|---|
| `index.html` | Shell, header strip, filter bar, icon sprite (status glyphs + tool icons) |
| `css/app.css` | All styling: tokens, floor, desks, level-of-detail, drawer, tooltip |
| `js/store.js` | Client model. Batches WS frames and flushes once per animation frame |
| `js/conn.js` | HTTP + WebSocket with exponential backoff and jitter. Reconnects on `online` and when the tab becomes visible |
| `js/layout.js` | Sticky seating (pods inside blocks) and skyline block packing |
| `js/floor.js` | Renders blocks and desks, applies targeted patches, pan/zoom/focus |
| `js/drawer.js` | Agent detail drawer and live timeline |
| `js/hud.js` | KPIs, sparklines, status/vendor chips (which are also the legend and filters), tooltip, empty state, connection indicator |
| `dev/mock-server.mjs` | Synthetic contract feed with a hand-rolled WebSocket |
| `dev/shoot.mjs` | Headless screenshot helper |
| `dev/screenshots/` | Reference captures |

## Design

- **Spatial and stable.** Each session is a *pod*: the parent desk on the left, with
  subagent desks attached to its right (up to 3 wide, wrapping) on a shared plate,
  joined by status-coloured cables. Pods remember their grid spot, and subagents
  remember their seat. A newcomer takes the first free desk, including holes left by
  agents that have gone. Blocks are packed bottom-left in first-seen order. The packing
  width changes only with hysteresis, so blocks grow in place and nothing reshuffles.
  Position changes animate.
- **Status is never colour alone.** The Okabe–Ito colour-blind-safe palette is
  paired with a glyph and a label for each status: thinking (sky, dots), tool (green,
  wrench plus the tool's own icon), **your move** (yellow, bell, breathing halo),
  error (vermillion, triangle plus hatched screen), idle (grey, moon, dimmed desk),
  done (check badge, then the desk fades).
- **Glanceable, with detail on demand.** Monitor: status, elapsed time, tool icon and
  name, and a ticker with the tool summary (or the last reply when there is no tool).
  Under the desk: vendor badge (letter plus colour), title, model or subagent type,
  tokens, and a context-fill bar. Hover shows the essentials. Click opens the drawer
  with every Agent field: tokens breakdown, context bar, cost, counts, tool histogram,
  files touched, parent and children links, and a live timeline seeded from
  `/api/agents/:id` and appended from `event` frames.
- **Level of detail.** Below about 0.6× zoom the small text drops out and the
  status/tool line and titles grow. Below about 0.4× each desk becomes a large glyph.
  Nameplates counter-scale so they stay readable when zoomed out.
- **Header.** Active and total agents, active projects, tokens/min and tool calls/min
  (with 60 s sparklines), cost today, and a status distribution bar. The vendor and
  status chips carry live counts and act as filters (click to toggle, Alt-click to
  solo).

Keys: `/` search · `F` fit · `+`/`-` zoom · `H` hide idle & done · `Esc` closes the
drawer, then leaves focus, then clears filters. Drag to pan, wheel to zoom, click a
nameplate (or double-click a block) to focus that project.

## Performance (100-agent mock, about 50 WS frames/s)

- Frames are coalesced into one flush per animation frame. Layout reruns only when the
  *structure* changes (agents joining or leaving, pod or project membership, filter
  results). Otherwise only the changed desks are patched, field by field, against a
  cache of the last rendered values.
- Measured cost per flush: about 3 ms on average and 16 ms at worst (a relayout).
  Counters are at `window.__floor.perf`.
- Continuous animations are restricted to compositor-friendly properties
  (opacity/transform). Animated SVG cable dashes were removed because they repainted
  every block on every frame and halved the frame rate. Desks use
  `contain: layout style paint`. Animations pause while the engine is offline.

## Engine compatibility notes

- Project membership is derived from `agent.projectId`. A missing `Project` record
  falls back to a name made from the id.
- Subagents are seated under their root session: the `parentId` chain is walked, so
  nested subagents also work. Orphans get their own pod.
- If a filter hides a parent but matches its subagents, the parent is shown as a
  dimmed "ghost" desk so the cluster still makes sense.
- Unknown statuses, vendors, frame types and missing optional fields degrade
  gracefully.

## Optional contract fields that would improve the UI

- `Agent.lastError?: string`: the error text, shown on error desks (today it falls
  back to `lastText`).
- `Agent.waitingReason?: "permission" | "question" | "turn_end"`: distinguish a
  permission prompt from a finished turn.
- `Agent.currentTool.id`, to pair `tool_start` and `tool_end` events reliably.
- `Agent.depth` / `Agent.rootId`, for deep subagent trees, so no chain walk is needed.
- `FloorStats.tokensPerMinByVendor` and `costUSDTodayByVendor`.
- `Project.repoRoot` / `Project.isWorktree`, to group worktrees under their repo.
