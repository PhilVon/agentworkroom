import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { T0, appendJsonl, assistant, at, testStore, text, tmpDir, toolResult, toolUse, userPrompt, writeJsonl } from "./helpers.js";

function layout() {
  const root = tmpDir("awr-claude-");
  const proj = path.join(root, "D--work-demo-proj");
  const sessionFile = path.join(proj, "sess-1.jsonl");
  const subDir = path.join(proj, "sess-1", "subagents");
  return { root, proj, sessionFile, subDir };
}

test("subagent links to parent via meta.toolUseId ↔ parent tool_use id; parent stays 'tool' while child works", () => {
  const { root, sessionFile, subDir } = layout();
  const { store, clock } = testStore(T0);
  writeJsonl(sessionFile, [
    userPrompt(1),
    assistant(2, "m1", [toolUse("toolu_spawn", "Agent", { description: "Find cache call sites", subagent_type: "Explore", prompt: "x" })], "tool_use"),
  ]);
  const childFile = path.join(subDir, "agent-abc123.jsonl");
  writeJsonl(childFile, [
    { ...userPrompt(3, "find the call sites"), isSidechain: true, agentId: "abc123" },
    { ...assistant(4, "c1", [toolUse("toolu_c1", "Grep", { pattern: "cache\\.get" })], "tool_use"), isSidechain: true, agentId: "abc123" },
  ]);
  fs.writeFileSync(path.join(subDir, "agent-abc123.meta.json"), JSON.stringify({ agentType: "Explore", isBuiltIn: true, description: "Find cache call sites", toolUseId: "toolu_spawn", spawnDepth: 1, model: "sonnet" }));

  const ad = new ClaudeAdapter(store, root, 1e15);
  ad.scan();
  clock.t = T0 + 5000;

  const parent = store.detail("claude:sess-1")!;
  const child = store.detail("claude:sess-1:abc123")!;
  assert.ok(parent && child);
  assert.equal(child.kind, "subagent");
  assert.equal(child.parentId, "claude:sess-1");
  assert.equal(child.parentToolUseId, "toolu_spawn");
  assert.equal(child.agentType, "Explore");
  assert.equal(child.title, "Find cache call sites");
  assert.equal(child.projectId, parent.projectId);
  assert.equal(child.status, "tool");
  assert.equal(child.currentTool?.summary, "cache\\.get");
  assert.deepEqual(parent.childIds, ["claude:sess-1:abc123"]);
  assert.equal(parent.counts.subagents, 1);
  assert.equal(parent.status, "tool");
  assert.equal(parent.currentTool?.name, "Agent");
  assert.equal(parent.currentTool?.summary, "Find cache call sites");
  assert.ok(parent.events.some((e) => e.kind === "subagent_start"));
  const pa = store.agents.get("claude:sess-1")!;
  assert.equal(pa.toolUseToChild.get("toolu_spawn"), "claude:sess-1:abc123");

  // long past toolStaleS, the parent remains 'tool' because its child is still active
  clock.t = T0 + 4000 + 1700_000;
  appendJsonl(childFile, [{ ...toolResult(1700, "toolu_c1"), agentId: "abc123" }]);
  ad.onFile(childFile);
  clock.t = T0 + 1900_000;
  appendJsonl(childFile, [{ ...assistant(1890, "c2", [toolUse("toolu_c2", "Read", { file_path: "D:/work/demo-proj/a.ts" })], "tool_use"), agentId: "abc123" }]);
  ad.onFile(childFile);
  assert.equal(store.detail("claude:sess-1")!.status, "tool");
  assert.equal(store.detail("claude:sess-1")!.statusDetail, "waiting on subagent");

  // child finishes → done (end_turn), meta.finished, and parent gets a subagent_end event
  appendJsonl(childFile, [{ ...toolResult(1891, "toolu_c2"), agentId: "abc123" }, { ...assistant(1892, "c3", [text("found 3 sites")], "end_turn"), agentId: "abc123" }]);
  ad.onFile(childFile);
  fs.writeFileSync(path.join(subDir, "agent-abc123.meta.json"), JSON.stringify({ agentType: "Explore", description: "Find cache call sites", toolUseId: "toolu_spawn", spawnDepth: 1, finished: true }));
  ad.onFile(path.join(subDir, "agent-abc123.meta.json"));
  assert.equal(store.detail("claude:sess-1:abc123")!.status, "done");
  assert.ok(store.detail("claude:sess-1")!.events.some((e) => e.kind === "subagent_end"));

  // parent receives the Agent tool_result → thinking
  appendJsonl(sessionFile, [toolResult(1893, "toolu_spawn")]);
  ad.onFile(sessionFile);
  assert.equal(store.detail("claude:sess-1")!.status, "thinking");
});

test("subagent discovered before its spawner's tool_use is linked once the tool_use appears", () => {
  const { root, sessionFile, subDir } = layout();
  const { store, clock } = testStore(T0);
  writeJsonl(sessionFile, [userPrompt(1)]);
  const childFile = path.join(subDir, "agent-zz9.jsonl");
  writeJsonl(childFile, [{ ...userPrompt(3, "go"), agentId: "zz9" }]);
  fs.writeFileSync(path.join(subDir, "agent-zz9.meta.json"), JSON.stringify({ agentType: "general-purpose", description: "Late link", toolUseId: "toolu_late" }));
  const ad = new ClaudeAdapter(store, root, 1e15);
  ad.scan();
  appendJsonl(sessionFile, [assistant(2, "m1", [toolUse("toolu_late", "Task", { description: "Late link" })], "tool_use")]);
  ad.onFile(sessionFile);
  clock.t = T0 + 4000;
  assert.equal(store.agents.get("claude:sess-1")!.toolUseToChild.get("toolu_late"), "claude:sess-1:zz9");
});

test("async Agent launch: tool_result with toolUseResult.agentId links the child; parent no longer 'tool'", () => {
  const { root, sessionFile } = layout();
  const { store, clock } = testStore(T0);
  writeJsonl(sessionFile, [
    userPrompt(1),
    assistant(2, "m1", [toolUse("toolu_bg", "Agent", { description: "Background audit", run_in_background: true })], "tool_use"),
    { ...toolResult(3, "toolu_bg"), toolUseResult: { isAsync: true, status: "async_launched", agentId: "bg1", description: "Background audit" } },
    assistant(4, "m2", [text("Started it.")], "end_turn"),
  ]);
  const ad = new ClaudeAdapter(store, root, 1e15);
  ad.scan();
  clock.t = T0 + 5000;
  const p = store.detail("claude:sess-1")!;
  assert.equal(p.status, "waiting_user");
  assert.deepEqual(p.childIds, ["claude:sess-1:bg1"]);
});

test("startup only loads files inside the recency window", () => {
  const { root, sessionFile, proj } = layout();
  const { store } = testStore(Date.now());
  writeJsonl(sessionFile, [userPrompt(1)]);
  const old = path.join(proj, "old-sess.jsonl");
  writeJsonl(old, [userPrompt(1)]);
  const past = new Date(Date.now() - 3 * 86400_000);
  fs.utimesSync(old, past, past);
  const ad = new ClaudeAdapter(store, root, 24 * 3600_000);
  ad.scan();
  assert.equal(ad.filesWatched(), 1);
  assert.ok(store.agents.has("claude:sess-1"));
  assert.ok(!store.agents.has("claude:old-sess"));
});

test("truncated transcript is rebuilt rather than double-counted", () => {
  const { root, sessionFile } = layout();
  const { store } = testStore(T0);
  writeJsonl(sessionFile, [userPrompt(1), assistant(2, "m1", [text("a")], "end_turn"), userPrompt(3), assistant(4, "m2", [text("b")], "end_turn")]);
  const ad = new ClaudeAdapter(store, root, 1e15);
  ad.scan();
  assert.equal(store.agents.get("claude:sess-1")!.counts.turns, 2);
  writeJsonl(sessionFile, [userPrompt(1)]);
  ad.onFile(sessionFile);
  assert.equal(store.agents.get("claude:sess-1")!.counts.turns, 1);
});
