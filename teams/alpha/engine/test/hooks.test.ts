import { test } from "node:test";
import assert from "node:assert/strict";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { ingestClaudeHook } from "../src/hooks.js";
import { T0, assistant, testStore, text, tmpDir, toolResult, toolUse, userPrompt } from "./helpers.js";

const hook = (event: string, extra: object = {}) => ({ session_id: "sess-1", transcript_path: "C:/x/sess-1.jsonl", cwd: "D:\\work\\demo-proj", hook_event_name: event, permission_mode: "default", ...extra });

test("hooks make status instant; newer transcript records take over", () => {
  const { store, clock } = testStore(T0);
  const ad = new ClaudeAdapter(store, tmpDir(), 1e15);
  clock.t = T0 + 1000;
  ingestClaudeHook(store, hook("UserPromptSubmit", { prompt: "hi" }));
  let v = store.detail("claude:sess-1")!;
  assert.equal(v.status, "thinking");
  assert.equal(v.source, "hook");
  assert.equal(v.projectId, "d:/work/demo-proj");

  clock.t = T0 + 2000;
  ingestClaudeHook(store, hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "t1" }));
  v = store.detail("claude:sess-1")!;
  assert.equal(v.status, "tool");
  assert.equal(v.currentTool?.summary, "npm test");
  assert.equal(v.statusSource, "hook");

  clock.t = T0 + 2500;
  ingestClaudeHook(store, hook("Notification", { notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" }));
  v = store.detail("claude:sess-1")!;
  assert.equal(v.status, "waiting_user");
  assert.equal(v.statusDetail, "permission prompt");

  // transcript catches up with an older record: the hook still wins
  const a = store.agents.get("claude:sess-1")!;
  ad.handle(a, assistant(1.9, "m1", [toolUse("t1", "Bash", { command: "npm test" })], "tool_use"));
  assert.equal(store.detail("claude:sess-1")!.status, "waiting_user");
  assert.equal(store.detail("claude:sess-1")!.source, "both");

  // a newer transcript record wins
  clock.t = T0 + 9000;
  ad.handle(a, toolResult(8, "t1"));
  assert.equal(store.detail("claude:sess-1")!.status, "thinking");
  assert.equal(store.detail("claude:sess-1")!.statusSource, "transcript");

  clock.t = T0 + 10_000;
  ingestClaudeHook(store, hook("Stop"));
  assert.equal(store.detail("claude:sess-1")!.status, "waiting_user");

  clock.t = T0 + 11_000;
  ingestClaudeHook(store, hook("SessionEnd", { reason: "exit" }));
  v = store.detail("claude:sess-1")!;
  assert.equal(v.status, "done");
  assert.match(v.statusDetail ?? "", /exit/);

  // resume: a newer prompt reopens the session
  clock.t = T0 + 20_000;
  ad.handle(a, userPrompt(19));
  assert.equal(store.detail("claude:sess-1")!.status, "thinking");
});

test("subagent hooks (agent_id) target the subagent desk; SubagentStop → done", () => {
  const { store, clock } = testStore(T0);
  clock.t = T0 + 1000;
  ingestClaudeHook(store, hook("UserPromptSubmit"));
  ingestClaudeHook(store, hook("PreToolUse", { agent_id: "sub7", agent_type: "Explore", tool_name: "Grep", tool_input: { pattern: "foo" } }));
  const sub = store.detail("claude:sess-1:sub7")!;
  assert.equal(sub.kind, "subagent");
  assert.equal(sub.parentId, "claude:sess-1");
  assert.equal(sub.status, "tool");
  assert.equal(sub.agentType, "Explore");
  assert.equal(store.detail("claude:sess-1")!.status, "thinking");
  clock.t = T0 + 2000;
  ingestClaudeHook(store, hook("SubagentStop", { agent_id: "sub7" }));
  assert.equal(store.detail("claude:sess-1:sub7")!.status, "done");
});

test("tool hooks without agent_id while a sync subagent runs don't overwrite the session status", () => {
  const { store, clock } = testStore(T0);
  const ad = new ClaudeAdapter(store, tmpDir(), 1e15);
  const p = store.getOrCreate({ id: "claude:sess-1", vendor: "claude", kind: "session", sessionId: "sess-1", ts: T0 });
  ad.handle(p, userPrompt(1));
  ad.handle(p, assistant(2, "m", [toolUse("toolu_s", "Agent", { description: "sync child" })], "tool_use"));
  const c = store.getOrCreate({ id: "claude:sess-1:k1", vendor: "claude", kind: "subagent", sessionId: "sess-1", parentId: "claude:sess-1", ts: T0 });
  ad.handle(c, userPrompt(3, "child work"));
  clock.t = T0 + 4000;
  ingestClaudeHook(store, hook("PreToolUse", { tool_name: "Read", tool_input: { file_path: "x" } }));
  const v = store.detail("claude:sess-1")!;
  assert.equal(v.status, "tool");
  assert.equal(v.currentTool?.name, "Agent");
});

test("malformed hook payloads are ignored", () => {
  const { store } = testStore(T0);
  assert.equal(ingestClaudeHook(store, null), undefined);
  assert.equal(ingestClaudeHook(store, { hook_event_name: "Stop" }), undefined);
  assert.equal(ingestClaudeHook(store, "nope"), undefined);
  assert.equal(store.agents.size, 0);
});
