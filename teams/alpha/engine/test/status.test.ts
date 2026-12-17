import { test } from "node:test";
import assert from "node:assert/strict";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { T0, assistant, at, testStore, text, toolResult, toolUse, userPrompt, tmpDir } from "./helpers.js";

function setup(kind: "session" | "subagent" = "session") {
  const { store, clock } = testStore(T0);
  const ad = new ClaudeAdapter(store, tmpDir(), 1e12);
  const a = store.getOrCreate({ id: kind === "session" ? "claude:sess-1" : "claude:sess-1:abc", vendor: "claude", kind, sessionId: "sess-1", parentId: kind === "subagent" ? "claude:sess-1" : undefined, ts: T0 });
  const feed = (r: any, nowS?: number) => {
    ad.handle(a, r);
    clock.t = T0 + (nowS ?? Date.parse(r.timestamp ?? at(0)) / 1000 - T0 / 1000) * 1000;
  };
  const view = () => store.agentView(a);
  return { store, clock, ad, a, feed, view };
}

test("prompt → thinking → tool (with summary) → thinking → waiting_user", () => {
  const { feed, view, clock } = setup();
  feed(userPrompt(1));
  assert.equal(view().status, "thinking");
  assert.equal(view().lastUserPrompt, "please do the thing");
  assert.equal(view().projectId, "d:/work/demo-proj");

  feed(assistant(2, "msg_1", [toolUse("t1", "Bash", { command: "npm test\necho second line" })], "tool_use"));
  let v = view();
  assert.equal(v.status, "tool");
  assert.equal(v.currentTool?.name, "Bash");
  assert.equal(v.currentTool?.summary, "npm test …");
  assert.equal(v.pendingTools, 1);

  feed(toolResult(5, "t1"));
  assert.equal(view().status, "thinking");
  assert.equal(view().currentTool, undefined);

  feed(assistant(6, "msg_2", [text("All done.")], "end_turn"));
  v = view();
  assert.equal(v.status, "waiting_user");
  assert.equal(v.lastText, "All done.");
  assert.equal(v.counts.turns, 1);
  assert.equal(v.counts.toolCalls, 1);
  assert.equal(v.tools.Bash, 1);
  assert.equal(v.statusSince, at(6));
  assert.equal(v.model, "claude-test-1");
  assert.equal(v.effort, "medium");

  // decay: > idleAfterS (120 s) of quiet → idle, statusSince = when it became idle
  clock.t = T0 + (6 + 121) * 1000;
  v = view();
  assert.equal(v.status, "idle");
  assert.equal(v.statusSince, at(6 + 120));
  assert.equal(v.statusSource, "decay");
});

test("streaming record (stop_reason null) is thinking; split records share one message.id usage", () => {
  const { feed, view } = setup();
  feed(userPrompt(1));
  const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100, output_tokens_details: { thinking_tokens: 5 } };
  feed(assistant(2, "msg_A", [{ type: "thinking", thinking: "" }], null, usage));
  assert.equal(view().status, "thinking");
  feed(assistant(3, "msg_A", [text("part two")], null, usage));
  feed(assistant(4, "msg_A", [toolUse("t9", "Read", { file_path: "D:\\work\\demo-proj\\src\\a.ts" })], "tool_use", usage));
  const v = view();
  assert.deepEqual(v.tokens, { input: 10, output: 20, cacheRead: 1000, cacheWrite: 100, thinking: 5 });
  assert.equal(v.contextTokens, 1110);
  assert.equal(v.contextLimit, 200_000);
  assert.equal(v.status, "tool");
  assert.equal(v.currentTool?.summary, "src/a.ts");
});

test("usage that grows across split records is replaced, not added", () => {
  const { feed, view } = setup();
  feed(assistant(2, "msg_B", [text("a")], null, { input_tokens: 5, output_tokens: 1 }));
  feed(assistant(3, "msg_B", [text("b")], "end_turn", { input_tokens: 5, output_tokens: 40 }));
  feed(assistant(4, "msg_C", [text("c")], "end_turn", { input_tokens: 7, output_tokens: 3 }));
  assert.equal(view().tokens.output, 43);
  assert.equal(view().tokens.input, 12);
});

test("parallel tools: stays 'tool' until every tool_result arrives", () => {
  const { feed, view } = setup();
  feed(userPrompt(1));
  feed(assistant(2, "m", [toolUse("a1", "Grep", { pattern: "foo" }), toolUse("a2", "Glob", { pattern: "**/*.ts" })], "tool_use"));
  assert.equal(view().pendingTools, 2);
  assert.equal(view().currentTool?.name, "Glob");
  feed(toolResult(3, "a2"));
  assert.equal(view().status, "tool");
  assert.equal(view().currentTool?.summary, "foo");
  feed(toolResult(4, "a1"));
  assert.equal(view().status, "thinking");
});

test("tool error → error until the next record; counted", () => {
  const { feed, view } = setup();
  feed(userPrompt(1));
  feed(assistant(2, "m1", [toolUse("e1", "Bash", { command: "false" })], "tool_use"));
  feed(toolResult(3, "e1", true));
  let v = view();
  assert.equal(v.status, "error");
  assert.equal(v.statusDetail, "Bash failed");
  assert.equal(v.counts.errors, 1);
  feed(assistant(4, "m2", [text("retrying")], null));
  v = view();
  assert.equal(v.status, "thinking");
});

test("API error message and system api_error → error", () => {
  const { feed, view } = setup();
  feed(userPrompt(1));
  feed({ ...assistant(2, "m", [text("API Error")], "stop_sequence"), isApiErrorMessage: true });
  assert.equal(view().status, "error");
  feed(userPrompt(3));
  feed({ type: "system", subtype: "api_error", level: "error", retryAttempt: 2, maxRetries: 10, timestamp: at(4), cwd: "D:\\work\\demo-proj" });
  assert.equal(view().status, "error");
  assert.match(view().statusDetail ?? "", /retry 2\/10/);
});

test("user interrupt and permission denial → waiting_user and outstanding tools cleared", () => {
  const { feed, view } = setup();
  feed(userPrompt(1));
  feed(assistant(2, "m", [toolUse("d1", "Write", { file_path: "D:/work/demo-proj/x.txt" })], "tool_use"));
  feed({ ...toolResult(3, "d1", true), toolDenialKind: "user_rejected" });
  assert.equal(view().status, "waiting_user");
  assert.equal(view().pendingTools, undefined);
  feed(userPrompt(4));
  feed(assistant(5, "m2", [toolUse("d2", "Bash", { command: "sleep 100" })], "tool_use"));
  feed(userPrompt(6, "[Request interrupted by user for tool use]"));
  assert.equal(view().status, "waiting_user");
  assert.equal(view().statusDetail, "interrupted by user");
});

test("long-running tool stays 'tool' past idleAfterS; thinking survives long extended thinking", () => {
  const { feed, view, clock } = setup();
  feed(userPrompt(1));
  feed(assistant(2, "m", [toolUse("l1", "Bash", { command: "npm run build" })], "tool_use"));
  clock.t = T0 + 600_000;
  assert.equal(view().status, "tool");
  clock.t = T0 + 2 * 1000 + 1801_000;
  assert.equal(view().status, "idle");
});

test("compaction counted; files touched from Edit/Write and file-history-delta (project-relative, most recent first)", () => {
  const { feed, view } = setup();
  feed(userPrompt(1));
  feed(assistant(2, "m", [toolUse("w1", "Write", { file_path: "D:\\work\\demo-proj\\src\\new.ts", content: "x" })], "tool_use"));
  feed({ type: "file-history-delta", messageId: "x", trackingPath: "D:\\work\\demo-proj\\README.md", timestamp: at(3) });
  feed({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto", preTokens: 150000, postTokens: 20000 }, timestamp: at(4), cwd: "D:\\work\\demo-proj" });
  const v = view();
  assert.deepEqual(v.filesTouched, ["README.md", "src/new.ts"]);
  assert.equal(v.counts.compactions, 1);
  assert.equal(v.contextTokens, 20000);
});

test("cost-state, custom-title, agent-name and unknown records", () => {
  const { feed, view } = setup();
  feed(userPrompt(1, "first prompt text"));
  assert.equal(view().title, "first prompt text");
  feed({ type: "cost-state", sessionId: "sess-1", totalCostUSD: 1.25, totalLinesAdded: 10, totalLinesRemoved: 2 });
  feed({ type: "agent-name", agentName: "Named agent", sessionId: "sess-1" });
  assert.equal(view().title, "Named agent");
  feed({ type: "custom-title", customTitle: "My custom title", sessionId: "sess-1" });
  feed({ type: "totally-new-record-kind", whatever: [1, 2, 3] });
  feed({ type: "user" }); // malformed user record
  const v = view();
  assert.equal(v.title, "My custom title");
  assert.equal(v.costUSD, 1.25);
  assert.equal(v.linesAdded, 10);
});

test("subagent end_turn → done", () => {
  const { feed, view } = setup("subagent");
  feed(userPrompt(1, "investigate"));
  feed(assistant(2, "m", [text("report")], "end_turn"));
  assert.equal(view().status, "done");
});

test("context above 200k implies a 1M window", () => {
  const { feed, view } = setup();
  feed(assistant(2, "m", [text("x")], null, { input_tokens: 1, cache_read_input_tokens: 250_000, output_tokens: 1 }));
  assert.equal(view().contextLimit, 1_000_000);
});
