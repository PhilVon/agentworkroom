import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { RateWindow, Store } from "../src/store.js";
import type { ServerMessage } from "../src/types.js";
import { nowMs, resetClock, tick } from "./helpers.js";

let store: Store;
beforeEach(() => {
  resetClock();
  store = new Store({ now: nowMs });
});

const mk = (id: string, ts = tick()) => {
  const r = store.getOrCreate({ id, vendor: "claude", kind: "session", sessionId: id, ts });
  store.setCwd(r, "D:\\Repo\\alpha");
  return r;
};

test("idle decay: per-status thresholds (waiting/error 120 s, thinking 600 s, tool 1800 s)", () => {
  const w = mk("w");
  store.turnEnd(w, tick());
  const a = mk("a");
  store.prompt(a, "hi", tick());
  const b = mk("b");
  store.toolStart(b, "t", "Bash", { command: "make" }, tick());
  tick(121_000);
  store.sweep();
  assert.equal(w.a.status, "idle");
  assert.equal(w.a.waitingReason, "turn_end"); // the reason survives the decay
  assert.equal(w.a.statusSource, "decay");
  assert.equal(a.a.status, "thinking"); // long extended thinking is not idle
  assert.equal(b.a.status, "tool");
  tick(600_000);
  store.sweep();
  assert.equal(a.a.status, "idle");
  assert.equal(b.a.status, "tool"); // a long build is not idle either
  tick(1_200_000);
  store.sweep();
  assert.equal(b.a.status, "idle");
  assert.equal(b.a.currentTool, undefined);
  assert.match(b.a.statusDetail ?? "", /was tool/);
});

test("activity after idle restores a live status", () => {
  const a = mk("a");
  store.prompt(a, "hi", tick());
  tick(700_000);
  store.sweep();
  assert.equal(a.a.status, "idle");
  store.toolStart(a, "t", "Read", { file_path: "x" }, tick());
  assert.equal(a.a.status, "tool");
});

test("hook hold: older transcript records cannot override a hook status; newer ones can", () => {
  const a = mk("a");
  const before = tick();
  const hookTs = tick();
  store.setStatus(a, "waiting_user", hookTs, { hook: true }); // e.g. Notification permission prompt
  store.toolStart(a, "t", "Bash", { command: "rm -rf build" }, before);
  assert.equal(a.a.status, "waiting_user");
  assert.equal(a.a.counts.toolCalls, 1); // counters still update
  store.toolEnd(a, "t", tick(), false);
  assert.equal(a.a.status, "thinking");
});

test("rates: tokens/min and tool calls/min over a 60-second window, cache reads excluded", () => {
  const a = mk("a");
  store.addTokens(a, { input: 600, output: 400, cacheRead: 1_000_000, cacheWrite: 500 }, tick());
  for (let i = 0; i < 10; i++) store.toolStart(a, `t${i}`, "Read", {}, tick());
  const s = store.stats();
  assert.equal(s.tokensPerMin, 1500); // 1500 in the last minute
  assert.equal(s.toolCallsPerMin, 10);
  assert.equal(s.tokensPerMinByVendor?.claude, 1500);
  // old records (backfill) do not inflate rates
  store.addTokens(a, { input: 99999 }, "2025-01-01T00:00:00Z");
  assert.equal(store.stats().tokensPerMin, 1500);
  tick(61_000);
  assert.equal(store.stats().tokensPerMin, 0);
});

test("RateWindow prunes old buckets", () => {
  const r = new RateWindow(60_000, 10_000);
  r.add(1_000_000, 60, 1_000_000);
  assert.equal(r.perMinute(1_000_000), 60);
  assert.equal(r.perMinute(1_100_000), 0);
});

test("stats: byVendor, byStatus, active projects, cost today", () => {
  const a = mk("a");
  store.prompt(a, "x", tick());
  a.a.costUSD = 9;
  a.a.costTodayUSD = 2.5;
  a.a.costDay = new Date(nowMs()).toDateString();
  const g = store.getOrCreate({ id: "gemini:g", vendor: "gemini", kind: "session", sessionId: "g", ts: tick() });
  store.setCwd(g, "D:\\Repo\\beta");
  store.turnEnd(g, tick());
  tick(200_000);
  store.sweep();
  store.prompt(a, "again", tick());
  const s = store.stats();
  assert.deepEqual(s.byVendor, { claude: 1, gemini: 1 });
  assert.deepEqual(s.byStatus, { thinking: 1, idle: 1 });
  assert.equal(s.agentsActive, 1);
  assert.equal(s.projectsActive, 1);
  assert.equal(s.costUSDToday, 2.5);
});

test("projects: id normalisation, worktree folding, activeCount, removal when empty", () => {
  const a = mk("a");
  assert.equal(a.a.projectId, "d:/Repo/alpha");
  const w = store.getOrCreate({ id: "w", vendor: "claude", kind: "session", sessionId: "w", ts: tick() });
  store.setCwd(w, "D:\\Repo\\alpha\\.claude\\worktrees\\feature-x");
  assert.equal(w.a.projectId, "d:/Repo/alpha");
  assert.equal(w.a.worktree, "D:\\Repo\\alpha\\.claude\\worktrees\\feature-x");
  const f = store.floor();
  assert.equal(f.projects.length, 1);
  assert.equal(f.projects[0].name, "alpha");
  assert.deepEqual(f.projects[0].agentIds.sort(), ["a", "w"]);
  store.removeAgent("a");
  store.removeAgent("w");
  assert.equal(store.projects.size, 0);
});

test("eviction: window and max-agents cap (inactive first)", () => {
  const s2 = new Store({ now: nowMs, maxAgents: 3, windowHours: 1 });
  const old = s2.getOrCreate({ id: "old", vendor: "x", kind: "session", sessionId: "o", ts: "2025-01-01T00:00:00Z" });
  s2.setCwd(old, "C:\\p");
  for (const id of ["a", "b", "c"]) {
    const r = s2.getOrCreate({ id, vendor: "x", kind: "session", sessionId: id, ts: tick() });
    s2.setCwd(r, "C:\\p");
  }
  s2.prompt(s2.get("a")!, "busy", tick());
  s2.turnEnd(s2.get("b")!, tick());
  s2.done(s2.get("c")!, tick());
  const d = s2.getOrCreate({ id: "d", vendor: "x", kind: "session", sessionId: "d", ts: tick() });
  s2.setCwd(d, "C:\\p");
  s2.prompt(d, "busy", tick());
  s2.evict();
  assert.equal(s2.get("old"), undefined);
  assert.equal(s2.agents.size, 3);
  assert.equal(s2.get("c"), undefined); // done one goes first
  assert.ok(s2.get("a") && s2.get("d"));
});

test("broadcast coalescing: many updates → one agent frame per flush; events in order", () => {
  const msgs: ServerMessage[] = [];
  store.on("msg", (m: ServerMessage) => msgs.push(m));
  const a = mk("a");
  store.live = true;
  for (let i = 0; i < 50; i++) store.toolStart(a, `t${i}`, "Read", { file_path: `f${i}` }, tick());
  store.flush();
  const agentFrames = msgs.filter((m) => m.t === "agent");
  const eventFrames = msgs.filter((m) => m.t === "event");
  assert.equal(agentFrames.length, 1);
  assert.equal(eventFrames.length, 50);
  const seqs = eventFrames.map((m) => (m.t === "event" ? m.event.seq : 0));
  assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y));
  assert.equal(msgs.filter((m) => m.t === "project").length, 1);
});

test("event ring is bounded to 300 per agent and summaries are single-line ≤200", () => {
  const a = mk("a");
  for (let i = 0; i < 1000; i++) store.text(a, `line ${i}\nwith newline ${"x".repeat(300)}`, tick());
  const ev = store.detail("a")!.events;
  assert.equal(ev.length, 300);
  assert.ok(ev.every((e) => e.summary.length <= 200 && !e.summary.includes("\n")));
  assert.ok(a.a.lastText!.length <= 240);
});

test("subagent turn end → done; session turn end → waiting_user", () => {
  const s = mk("s");
  const sub = store.getOrCreate({ id: "s:1", vendor: "claude", kind: "subagent", sessionId: "s", parentId: "s", ts: tick() });
  store.turnEnd(s, tick());
  store.turnEnd(sub, tick());
  assert.equal(s.a.status, "waiting_user");
  assert.equal(sub.a.status, "done");
});
