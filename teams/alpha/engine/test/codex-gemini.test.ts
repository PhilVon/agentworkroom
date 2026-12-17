import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { CodexAdapter } from "../src/adapters/codex.js";
import { GeminiAdapter } from "../src/adapters/gemini.js";
import { T0, at, testStore, tmpDir, writeJsonl } from "./helpers.js";

const r = (s: number, type: string, payload: object) => ({ timestamp: at(s), type, payload });

test("codex rollout: status, tool summary, cumulative tokens, context window, subagent link", () => {
  const root = tmpDir("awr-codex-");
  const day = path.join(root, "2026", "01", "01");
  const { store, clock } = testStore(T0);
  const parentId = "11111111-1111-4111-8111-111111111111";
  const childId = "22222222-2222-4222-8222-222222222222";
  const f = path.join(day, `rollout-2026-01-01T10-00-00-${parentId}.jsonl`);
  writeJsonl(f, [
    r(0, "session_meta", { id: parentId, cwd: "D:\\work\\codex-proj", cli_version: "0.99.0", originator: "codex_cli_rs", git: { branch: "dev" } }),
    r(1, "turn_context", { cwd: "D:\\work\\codex-proj", model: "gpt-test", effort: "high", approval_policy: "on-request", sandbox_policy: { type: "workspace-write" } }),
    r(1, "event_msg", { type: "task_started", model_context_window: 272000 }),
    r(1, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>ignored</environment_context>" }] }),
    r(1, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "fix the tests" }] }),
    r(2, "response_item", { type: "reasoning", summary: [{ type: "summary_text", text: "Looking at tests" }] }),
    r(3, "response_item", { type: "custom_tool_call", call_id: "c1", name: "exec", input: "npm test\nmore" }),
    r(3, "event_msg", { type: "token_count", info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, reasoning_output_tokens: 20 }, last_token_usage: { input_tokens: 1000 }, model_context_window: 272000 } }),
  ]);
  const ad = new CodexAdapter(store, root, 1e15);
  ad.onFile(f);
  clock.t = T0 + 4000;
  let v = store.detail(`codex:${parentId}`)!;
  assert.equal(v.status, "tool");
  assert.equal(v.currentTool?.summary, "npm test …");
  assert.equal(v.projectId, "d:/work/codex-proj");
  assert.equal(v.model, "gpt-test");
  assert.equal(v.permissionMode, "on-request / workspace-write");
  assert.equal(v.lastUserPrompt, "fix the tests");
  assert.equal(v.counts.turns, 1);
  assert.deepEqual(v.tokens, { input: 200, cacheRead: 800, cacheWrite: 0, output: 50, thinking: 20 });
  assert.equal(v.contextTokens, 1000);
  assert.equal(v.contextLimit, 272000);

  fs.appendFileSync(f, [
    r(5, "response_item", { type: "custom_tool_call_output", call_id: "c1", output: [{ type: "input_text", text: "ok" }] }),
    r(6, "event_msg", { type: "token_count", info: { total_token_usage: { input_tokens: 3000, cached_input_tokens: 2500, output_tokens: 90, reasoning_output_tokens: 30 } } }),
    r(7, "event_msg", { type: "task_complete", last_agent_message: "Tests fixed.", duration_ms: 6000 }),
  ].map((x) => JSON.stringify(x) + "\n").join(""));
  ad.onFile(f);
  clock.t = T0 + 8000;
  v = store.detail(`codex:${parentId}`)!;
  assert.equal(v.status, "waiting_user");
  assert.equal(v.lastText, "Tests fixed.");
  assert.equal(v.tokens.output, 90);
  assert.equal(v.tokens.cacheRead, 2500);

  const cf = path.join(day, `rollout-2026-01-01T10-00-05-${childId}.jsonl`);
  writeJsonl(cf, [
    r(5, "session_meta", { id: childId, parent_thread_id: parentId, cwd: "D:\\work\\codex-proj", source: { subagent: { other: "worker" } } }),
    r(6, "event_msg", { type: "task_started" }),
    r(7, "event_msg", { type: "task_complete", last_agent_message: "child done" }),
  ]);
  ad.onFile(cf);
  const c = store.detail(`codex:${parentId}:${childId}`)!;
  assert.equal(c.kind, "subagent");
  assert.equal(c.parentId, `codex:${parentId}`);
  assert.equal(c.status, "done");
  store.relink();
  assert.deepEqual(store.detail(`codex:${parentId}`)!.childIds, [`codex:${parentId}:${childId}`]);
});

test("codex scan skips .zst archives and out-of-window files; malformed lines are ignored", () => {
  const root = tmpDir("awr-codex-");
  const now = new Date();
  const day = path.join(root, String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, "rollout-x-33333333-3333-4333-8333-333333333333.jsonl.zst"), Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
  fs.writeFileSync(path.join(day, "rollout-x-44444444-4444-4444-8444-444444444444.jsonl"), "garbage\n{\"timestamp\":\"" + now.toISOString() + "\",\"type\":\"session_meta\",\"payload\":{\"id\":\"44444444-4444-4444-8444-444444444444\",\"cwd\":\"D:/w/p\"}}\n{broken\n");
  const { store } = testStore(Date.now());
  const ad = new CodexAdapter(store, root, 24 * 3600_000);
  ad.scan();
  assert.equal(ad.filesWatched(), 1);
  assert.equal(ad.compressedSkipped, 1);
  assert.ok(store.agents.has("codex:44444444-4444-4444-8444-444444444444"));
});

test("gemini: whole-file rewrite is re-parsed; project hash resolved from known cwds", () => {
  const root = tmpDir("awr-gemini-");
  const cwd = "D:\\work\\gem-proj";
  const hash = createHash("sha256").update(cwd).digest("hex");
  const chats = path.join(root, hash, "chats");
  fs.mkdirSync(chats, { recursive: true });
  const f = path.join(chats, "session-2026-01-01T10-00-abcd.json");
  const doc: any = {
    sessionId: "gem-1", projectHash: hash, startTime: at(0), lastUpdated: at(3),
    messages: [
      { id: "1", timestamp: at(1), type: "user", content: "explain the code" },
      { id: "2", timestamp: at(2), type: "gemini", content: "", model: "gemini-test", tokens: { input: 500, output: 40, cached: 100, thoughts: 10, tool: 0, total: 550 },
        toolCalls: [{ id: "tc1", name: "read_file", args: { absolute_path: "D:\\work\\gem-proj\\a.py" }, status: "executing", timestamp: at(2) }] },
    ],
  };
  fs.writeFileSync(f, JSON.stringify(doc));
  const { store, clock } = testStore(T0);
  store.knownCwds.add(cwd);
  const ad = new GeminiAdapter(store, root, 1e15);
  ad.onFile(f);
  clock.t = T0 + 3000;
  let v = store.detail("gemini:gem-1")!;
  assert.equal(v.projectId, "d:/work/gem-proj");
  assert.equal(v.status, "tool");
  assert.equal(v.currentTool?.summary, "a.py");
  assert.equal(v.tokens.input, 400);

  doc.messages[1].toolCalls[0].status = "success";
  doc.messages.push({ id: "3", timestamp: at(4), type: "gemini", content: "It parses CSV.", model: "gemini-test", tokens: { input: 600, output: 20, cached: 0, thoughts: 0 } });
  doc.lastUpdated = at(4);
  fs.writeFileSync(f, JSON.stringify(doc));
  fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
  ad.onFile(f);
  clock.t = T0 + 5000;
  v = store.detail("gemini:gem-1")!;
  assert.equal(v.status, "waiting_user");
  assert.equal(v.lastText, "It parses CSV.");
  assert.equal(v.tokens.input, 1000); // rebuilt, not double-counted
  assert.equal(v.counts.toolCalls, 1);

  // partial write (invalid JSON) is ignored until the next change
  fs.writeFileSync(f, '{"sessionId":"gem-1","messages":[');
  fs.utimesSync(f, new Date(), new Date(Date.now() + 10000));
  ad.onFile(f);
  assert.equal(store.detail("gemini:gem-1")!.lastText, "It parses CSV.");
});

test("gemini: unresolvable hash → Unknown project", () => {
  const root = tmpDir("awr-gemini-");
  const hash = "f".repeat(64);
  const chats = path.join(root, hash, "chats");
  fs.mkdirSync(chats, { recursive: true });
  const f = path.join(chats, "session-1.json");
  fs.writeFileSync(f, JSON.stringify({ sessionId: "gem-2", projectHash: hash, startTime: at(0), lastUpdated: at(0), messages: [] }));
  const { store } = testStore(T0);
  const ad = new GeminiAdapter(store, root, 1e15);
  ad.onFile(f);
  const p = store.projects().find((x) => x.agentIds.includes("gemini:gem-2"))!;
  assert.match(p.name, /^Unknown project \(ffffffff…\)$/);
});
