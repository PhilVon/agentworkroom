import assert from "node:assert/strict";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { Store } from "../src/store.js";
import { CWD, cl, nowMs, resetClock, tick } from "./helpers.js";

const SID = "11111111-2222-3333-4444-555555555555";
const ROOT = path.join("X:", "fake", "projects");
const SESSION_FILE = path.join(ROOT, "C--work-demo", `${SID}.jsonl`);
const SUB_FILE = path.join(ROOT, "C--work-demo", SID, "subagents", "agent-abc123.jsonl");
const META_FILE = path.join(ROOT, "C--work-demo", SID, "subagents", "agent-abc123.meta.json");

let store: Store;
let ad: ClaudeAdapter;
beforeEach(() => {
  resetClock();
  store = new Store({ now: nowMs });
  ad = new ClaudeAdapter(ROOT);
});

function feed(file: string, recs: unknown[]) {
  const h = ad.open(file, { store })!;
  for (const r of recs) h.onRecord!(r);
  return h;
}

test("accepts only transcript, meta and title files", () => {
  assert.ok(ad.accepts(SESSION_FILE));
  assert.ok(ad.accepts(SUB_FILE));
  assert.ok(ad.accepts(META_FILE));
  assert.ok(ad.accepts(path.join(ROOT, "p", SID, "custom-title.json")));
  assert.ok(!ad.accepts(path.join(ROOT, "p", SID, "subagents", "agent-abc.prefix.json")));
  assert.ok(!ad.accepts(path.join(ROOT, "p", SID, "tool-results", "x.txt")));
  assert.ok(!ad.accepts(path.join(ROOT, "p", "memory", "MEMORY.md")));
});

test("session: envelope fields, project from cwd, status through a tool round-trip", () => {
  const h = feed(SESSION_FILE, [cl.user("Please add a feature")]);
  const a = store.get(`claude:${SID}`)!.a;
  assert.equal(a.kind, "session");
  assert.equal(a.projectId, "c:/work/demo-project");
  assert.equal(a.title, "Please add a feature");
  assert.equal(a.status, "thinking");
  assert.equal(a.version, "9.9.9");
  assert.equal(a.entrypoint, "cli");
  assert.equal(a.gitBranch, "main");
  assert.equal(a.permissionMode, "default");
  assert.equal(a.counts.turns, 1);

  h.onRecord!(cl.assistant("m1", [cl.toolUse("t1", "Bash", { command: "npm test\nsecond line" })], "tool_use"));
  assert.equal(a.status, "tool");
  assert.deepEqual(a.currentTool && { n: a.currentTool.name, s: a.currentTool.summary }, { n: "Bash", s: "npm test" });
  assert.equal(a.model, "model-x");
  assert.equal(a.effort, "high");

  h.onRecord!(cl.toolResult("t1"));
  assert.equal(a.status, "thinking");
  assert.equal(a.currentTool, undefined);

  h.onRecord!(cl.assistant("m2", [cl.toolUse("t2", "Edit", { file_path: CWD + "\\src\\a.ts" })], "tool_use"));
  h.onRecord!(cl.toolResult("t2", true));
  assert.equal(a.status, "error");
  assert.equal(a.counts.errors, 1);
  assert.deepEqual(a.filesTouched, ["src/a.ts"]);

  h.onRecord!(cl.assistant("m3", [cl.text("All done.")], "end_turn"));
  assert.equal(a.status, "waiting_user");
  assert.equal(a.lastText, "All done.");
  assert.equal(a.counts.toolCalls, 2);
  assert.deepEqual(a.tools, { Bash: 1, Edit: 1 });
  const kinds = store.detail(a.id)!.events.map((e) => e.kind);
  assert.deepEqual(kinds, ["prompt", "tool_start", "tool_end", "tool_start", "tool_error", "text", "turn_end"]);
});

test("usage is counted once per message.id even when split across records", () => {
  const h = feed(SESSION_FILE, [cl.user("hi")]);
  const u = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 };
  h.onRecord!(cl.assistant("msg-A", [{ type: "thinking", thinking: "" }], null, u));
  h.onRecord!(cl.assistant("msg-A", [cl.text("hello")], null, u));
  h.onRecord!(cl.assistant("msg-A", [cl.toolUse("t", "Read", { file_path: "x" })], "tool_use", { ...u, output_tokens: 40 }));
  const a = store.get(`claude:${SID}`)!.a;
  assert.deepEqual(a.tokens, { input: 10, output: 40, cacheRead: 100, cacheWrite: 20, thinking: 0 });
  assert.equal(a.contextTokens, 130);
});

test("compaction, api error, cost-state, custom title, unknown types", () => {
  const h = feed(SESSION_FILE, [cl.user("go")]);
  const rec = store.get(`claude:${SID}`)!;
  h.onRecord!({ type: "system", subtype: "compact_boundary", timestamp: tick(), compactMetadata: { trigger: "auto", preTokens: 1000, postTokens: 100 } });
  assert.equal(rec.a.counts.compactions, 1);
  h.onRecord!({ type: "system", subtype: "api_error", timestamp: tick(), error: { message: "overloaded" } });
  assert.equal(rec.a.status, "error");
  h.onRecord!({ type: "cost-state", totalCostUSD: 1.25, totalLinesAdded: 3, totalLinesRemoved: 1 });
  assert.equal(rec.a.costUSD, 1.25);
  assert.equal(rec.a.linesAdded, 3);
  h.onRecord!({ type: "agent-name", agentName: "named-session" });
  assert.equal(rec.a.title, "named-session");
  h.onRecord!({ type: "custom-title", customTitle: "My title" });
  assert.equal(rec.a.title, "My title");
  h.onRecord!({ type: "some-future-type", foo: 1 });
  h.onRecord!(null);
  h.onRecord!("string");
  h.onRecord!({ type: "file-history-delta", trackingPath: CWD + "\\README.md" });
  assert.ok(rec.a.filesTouched.includes("README.md"));
});

test("subagent: linked to parent via meta.toolUseId, inherits project, finishes", () => {
  const h = feed(SESSION_FILE, [cl.user("spawn helpers")]);
  h.onRecord!(cl.assistant("m1", [cl.toolUse("toolu_X", "Agent", { description: "Find usages", subagent_type: "Explore" })], "tool_use"));
  const parent = store.get(`claude:${SID}`)!;
  assert.equal(parent.a.counts.subagents, 1);

  const sub = feed(SUB_FILE, [
    cl.user("Find usages of foo", { agentId: "abc123", isSidechain: true, cwd: CWD + "\\.claude\\worktrees\\w1" }),
    cl.assistant("s1", [cl.toolUse("st1", "Grep", { pattern: "foo\\(" })], "tool_use", undefined, { isSidechain: true }),
  ]);
  const sa = store.get(`claude:${SID}:abc123`)!.a;
  assert.equal(sa.kind, "subagent");
  assert.equal(sa.parentId, `claude:${SID}`);
  assert.equal(sa.projectId, parent.a.projectId);
  assert.equal(sa.worktree, CWD + "\\.claude\\worktrees\\w1");
  assert.equal(sa.status, "tool");
  assert.equal(sa.currentTool?.summary, "foo\\(");

  const meta = ad.open(META_FILE, { store })!;
  meta.onJson!({ agentType: "Explore", description: "Find usages", toolUseId: "toolu_X", spawnDepth: 1, finished: false });
  assert.equal(sa.agentType, "Explore");
  assert.equal(sa.title, "Find usages");
  assert.equal(sa.status, "tool");

  sub.onRecord!(cl.toolResult("st1"));
  sub.onRecord!(cl.assistant("s2", [cl.text("Found 3 usages")], "end_turn"));
  assert.equal(sa.status, "done");

  h.onRecord!(cl.toolResult("toolu_X"));
  assert.ok(store.detail(parent.a.id)!.events.some((e) => e.kind === "subagent_end"));
  assert.equal(parent.a.status, "thinking");
});

test("meta.finished marks a subagent done; meta before transcript creates the desk", () => {
  feed(SESSION_FILE, [cl.user("x")]);
  const meta = ad.open(META_FILE, { store })!;
  meta.onJson!({ agentType: "general-purpose", description: "Do the thing", toolUseId: "toolu_Y", parentAgentId: "zzz", finished: true });
  const sa = store.get(`claude:${SID}:abc123`)!.a;
  assert.equal(sa.status, "done");
  assert.equal(sa.spawnedBy, `claude:${SID}:zzz`);
  assert.equal(sa.projectId, "c:/work/demo-project");
});

test("interrupt returns the session to the human; sidechain lines in main file are ignored", () => {
  const h = feed(SESSION_FILE, [cl.user("go")]);
  h.onRecord!(cl.assistant("m1", [cl.toolUse("t1", "Bash", { command: "sleep 100" })], "tool_use"));
  h.onRecord!(cl.user("[Request interrupted by user for tool use]"));
  const a = store.get(`claude:${SID}`)!.a;
  assert.equal(a.status, "waiting_user");
  h.onRecord!(cl.assistant("m9", [cl.toolUse("t9", "Bash", { command: "x" })], "tool_use", undefined, { isSidechain: true }));
  assert.equal(a.status, "waiting_user");
  assert.equal(a.counts.toolCalls, 1);
});

test("noise prompts (local commands, meta) do not become titles or turns", () => {
  feed(SESSION_FILE, [
    cl.user("<local-command-stdout>ok</local-command-stdout>"),
    cl.user("meta stuff", { isMeta: true }),
    cl.user("Real question"),
  ]);
  const a = store.get(`claude:${SID}`)!.a;
  assert.equal(a.title, "Real question");
  assert.equal(a.counts.turns, 1);
});

test("MCP tool summary uses server › tool", () => {
  const h = feed(SESSION_FILE, [cl.user("x")]);
  h.onRecord!(cl.assistant("m", [cl.toolUse("t", "mcp__github__create_issue", { title: "t" })], "tool_use"));
  assert.equal(store.get(`claude:${SID}`)!.a.currentTool?.summary, "github › create_issue");
});

test("cost today = cumulative cost-state delta since the first record of the local day", () => {
  const y = new Date(); y.setDate(y.getDate() - 1); y.setHours(12, 0, 0, 0);
  const t = new Date(); t.setHours(0, 30, 0, 0);
  const noon = new Date(); noon.setHours(10, 0, 0, 0);
  resetClock(noon.toISOString());
  const at = (d: Date) => ({ type: "user", timestamp: d.toISOString(), cwd: CWD, sessionId: SID, message: { role: "user", content: "x" } });
  feed(SESSION_FILE, [
    at(y), { type: "cost-state", totalCostUSD: 10 },
    at(t), { type: "cost-state", totalCostUSD: 12.5 },
    { type: "cost-state", totalCostUSD: 13 },
  ]);
  const a = store.get(`claude:${SID}`)!.a;
  assert.equal(a.costUSD, 13);
  assert.equal(a.costTodayUSD, 3);
  assert.equal(a.costDay, new Date().toDateString());
  assert.equal(store.stats().costUSDToday, 3);
});

test("one API message split across records logs a single turn_end, after its text", () => {
  const think = { type: "thinking", thinking: "", signature: "sig" };
  feed(SESSION_FILE, [
    cl.user("hi"),
    cl.assistant("msg_1", [think], "end_turn"),
    { type: "tools-used", tools: [], sessionId: SID }, // bookkeeping between blocks must not flush
    cl.assistant("msg_1", [cl.text("done")], "end_turn"),
  ]);
  const a = store.get(`claude:${SID}`)!.a;
  assert.equal(a.status, "waiting_user");
  const kinds = store.detail(a.id)!.events.map((e) => e.kind).filter((k) => k === "text" || k === "turn_end");
  assert.deepEqual(kinds, ["text", "turn_end"]);
});

test("a thinking-only end_turn still logs its turn_end once the next turn starts", () => {
  const h = feed(SESSION_FILE, [cl.user("hi"), cl.assistant("msg_1", [{ type: "thinking", thinking: "", signature: "s" }], "end_turn")]);
  const a = store.get(`claude:${SID}`)!.a;
  assert.equal(a.status, "waiting_user");
  h.onRecord!(cl.user("next"));
  const ends = store.detail(a.id)!.events.filter((e) => e.kind === "turn_end");
  assert.equal(ends.length, 1);
});
