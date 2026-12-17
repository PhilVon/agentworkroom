import assert from "node:assert/strict";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { CodexAdapter } from "../src/adapters/codex.js";
import { Store } from "../src/store.js";
import { cx, nowMs, resetClock } from "./helpers.js";

const ROOT = path.join("X:", "fake", "sessions");
const T1 = "0aaaaaaa-1111-7222-8333-944444444444";
const T2 = "0bbbbbbb-1111-7222-8333-944444444444";
const file = (id: string) => path.join(ROOT, "2026", "01", "01", `rollout-2026-01-01T10-00-00-${id}.jsonl`);

let store: Store;
let ad: CodexAdapter;
beforeEach(() => {
  resetClock();
  store = new Store({ now: nowMs });
  ad = new CodexAdapter(ROOT);
});

function feed(id: string, recs: unknown[]) {
  const h = ad.open(file(id), { store })!;
  for (const r of recs) h.onRecord!(r);
  return h;
}

const total = (inp: number, cached: number, out: number, reasoning: number) => ({
  input_tokens: inp, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: out, reasoning_output_tokens: reasoning, total_tokens: inp + out,
});

test("session lifecycle: meta, context, task, tool calls ↔ outputs, tokens, completion", () => {
  const h = feed(T1, [cx.meta(T1), cx.ctx("gpt-x"), cx.ev("task_started", { model_context_window: 200000 })]);
  const a = store.get(`codex:${T1}`)!.a;
  assert.equal(a.kind, "session");
  assert.equal(a.projectId, "c:/work/demo-project");
  assert.equal(a.version, "1.2.3");
  assert.equal(a.entrypoint, "codex_cli_rs");
  assert.equal(a.gitBranch, "dev");
  assert.equal(a.model, "gpt-x");
  assert.equal(a.effort, "medium");
  assert.equal(a.permissionMode, "on-request");
  assert.equal(a.contextLimit, 200000);
  assert.equal(a.status, "thinking");
  assert.equal(a.counts.turns, 1);

  h.onRecord!(cx.item("message", { role: "user", content: [{ type: "input_text", text: "<environment_context>…</environment_context>" }] }));
  h.onRecord!(cx.item("message", { role: "user", content: [{ type: "input_text", text: "Make the build faster" }] }));
  h.onRecord!(cx.ev("user_message", { message: "Make the build faster" })); // duplicate of the same prompt
  assert.equal(a.lastUserPrompt, "Make the build faster");
  assert.equal(a.title, "Make the build faster");
  assert.equal(store.detail(a.id)!.events.filter((e) => e.kind === "prompt").length, 1);

  h.onRecord!(cx.item("reasoning", { summary: [{ type: "summary_text", text: "Plan" }] }));
  h.onRecord!(cx.item("custom_tool_call", { call_id: "c1", name: "exec", input: "run_tests()\nmore", status: "completed" }));
  assert.equal(a.status, "tool");
  assert.equal(a.currentTool?.name, "exec");
  assert.equal(a.currentTool?.summary, "run_tests()");
  h.onRecord!(cx.item("function_call", { call_id: "c2", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "ls"] }) }));
  h.onRecord!(cx.item("custom_tool_call_output", { call_id: "c1", output: [{ type: "input_text", text: "ok" }] }));
  assert.equal(a.status, "tool"); // c2 still outstanding
  assert.equal(a.currentTool?.name, "shell");
  h.onRecord!(cx.item("function_call_output", { call_id: "c2", output: JSON.stringify({ output: "x", metadata: { exit_code: 2 } }) }));
  assert.equal(a.status, "error");
  assert.equal(a.counts.errors, 1);
  h.onRecord!(cx.item("custom_tool_call", { call_id: "c3", name: "apply_patch", input: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n*** End Patch" }));
  h.onRecord!(cx.item("custom_tool_call_output", { call_id: "c3", output: "Success" }));
  assert.deepEqual(a.filesTouched, ["src/app.ts"]);
  assert.deepEqual(a.tools, { exec: 1, shell: 1, apply_patch: 1 });

  h.onRecord!(cx.ev("token_count", { info: { total_token_usage: total(1000, 600, 50, 20), last_token_usage: total(700, 600, 50, 20), model_context_window: 258400 } }));
  assert.deepEqual(a.tokens, { input: 400, output: 50, cacheRead: 600, cacheWrite: 0, thinking: 20 });
  assert.equal(a.contextTokens, 700);
  assert.equal(a.contextLimit, 258400);
  // token_usage_record is ignored once token_count totals were seen (no double count)
  h.onRecord!({ timestamp: "2026-01-01T10:01:00Z", type: "token_usage_record", payload: { thread_token_usage: total(5000, 0, 5000, 0) } });
  assert.equal(a.tokens.output, 50);

  h.onRecord!(cx.item("message", { role: "assistant", content: [{ type: "output_text", text: "Done: build is 2x faster" }] }));
  h.onRecord!(cx.ev("task_complete", { last_agent_message: "Done: build is 2x faster", duration_ms: 4200 }));
  assert.equal(a.status, "waiting_user");
  assert.equal(a.lastText, "Done: build is 2x faster");
  assert.equal(a.costUSD, undefined); // never invented
  h.onRecord!({ timestamp: "bad", type: "world_state", payload: { full: true } });
  h.onRecord!({ type: "event_msg" });
});

test("subagent linkage via parent_thread_id; done on task_complete", () => {
  feed(T1, [cx.meta(T1), cx.ev("task_started")]);
  const sub = feed(T2, [cx.meta(T2, { session_id: T1, parent_thread_id: T1, source: { subagent: { other: "reviewer" } } }), cx.ev("task_started")]);
  const parent = store.get(`codex:${T1}`)!.a;
  const sa = store.get(`codex:${T1}:${T2}`)!.a;
  assert.equal(sa.kind, "subagent");
  assert.equal(sa.parentId, parent.id);
  assert.equal(sa.sessionId, T1);
  assert.equal(sa.agentType, "reviewer");
  assert.equal(sa.projectId, parent.projectId);
  assert.equal(parent.counts.subagents, 1);
  sub.onRecord!(cx.ev("task_complete", {}));
  assert.equal(sa.status, "done");
});

test("turn_aborted hands control back; error events set error", () => {
  const h = feed(T1, [cx.meta(T1), cx.ev("task_started")]);
  const a = store.get(`codex:${T1}`)!.a;
  h.onRecord!(cx.ev("error", { message: "stream disconnected" }));
  assert.equal(a.status, "error");
  h.onRecord!(cx.ev("task_started"));
  h.onRecord!(cx.ev("turn_aborted", { reason: "interrupted" }));
  assert.equal(a.status, "waiting_user");
});

test("non-rollout files are ignored", () => {
  assert.ok(!ad.accepts(path.join(ROOT, "history.jsonl")));
  assert.ok(ad.accepts(file(T1)));
});
