import { test } from "node:test";
import assert from "node:assert/strict";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import type { ServerMessage } from "../src/types.js";
import { T0, assistant, testStore, text, tmpDir, userPrompt } from "./helpers.js";

test("store emits upserts only for changed agents, decay without new records, projects and stats", () => {
  const { store, clock } = testStore(T0);
  const msgs: ServerMessage[] = [];
  store.subscribe((m) => msgs.push(m));
  const ad = new ClaudeAdapter(store, tmpDir(), 1e15);
  const a = store.getOrCreate({ id: "claude:sess-1", vendor: "claude", kind: "session", sessionId: "sess-1", ts: T0 });
  ad.handle(a, userPrompt(1));
  ad.handle(a, assistant(2, "m", [text("hi")], "end_turn"));
  clock.t = T0 + 3000;
  store.flush();
  const agentFrames = () => msgs.filter((m) => m.t === "agent") as Extract<ServerMessage, { t: "agent" }>[];
  assert.equal(agentFrames().length, 1);
  assert.equal(agentFrames()[0]!.agent.status, "waiting_user");
  const proj = msgs.find((m) => m.t === "project") as Extract<ServerMessage, { t: "project" }>;
  assert.equal(proj.project.id, "d:/work/demo-proj");
  assert.equal(proj.project.name, "demo-proj");
  assert.equal(proj.project.activeCount, 1);
  assert.equal(proj.project.gitBranch, "main");

  store.flush();
  assert.equal(agentFrames().length, 1, "no change → no frame");

  clock.t = T0 + 200_000;
  store.tickStatus();
  assert.equal(agentFrames().length, 2);
  assert.equal(agentFrames()[1]!.agent.status, "idle");
  const stats = msgs.filter((m) => m.t === "stats").pop() as Extract<ServerMessage, { t: "stats" }>;
  assert.equal(stats.stats.agentsTotal, 1);
  assert.equal(stats.stats.byStatus.idle, 1);
  assert.equal(stats.stats.agentsActive, 0);

  const f = store.floor();
  assert.equal(f.agents.length, 1);
  assert.equal(f.projects[0]!.activeCount, 0);
});
