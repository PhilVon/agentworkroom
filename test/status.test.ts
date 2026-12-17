// Status-inference scenarios (ported from Team Alpha's suite onto the merged engine).
// All fixtures are synthetic; nothing is copied from real transcripts.
import assert from "node:assert/strict";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { ClaudeAdapter, contextLimitFor, skipClaudeLine } from "../src/adapters/claude.js";
import { ingestClaudeHook } from "../src/hooks.js";
import { Store } from "../src/store.js";
import { cl, nowMs, resetClock, tick } from "./helpers.js";

const SID = "11111111-2222-3333-4444-555555555555";
const ROOT = path.join("X:", "fake", "projects");
const SESSION_FILE = path.join(ROOT, "C--work-demo", `${SID}.jsonl`);
const sub = (aid: string) => path.join(ROOT, "C--work-demo", SID, "subagents", `agent-${aid}.jsonl`);
const meta = (aid: string) => path.join(ROOT, "C--work-demo", SID, "subagents", `agent-${aid}.meta.json`);
const S = `claude:${SID}`;
const C = (aid: string) => `claude:${SID}:${aid}`;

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
function json(file: string, doc: unknown) {
  ad.open(file, { store })!.onJson!(doc);
}
const st = (id = S) => store.get(id)!.a;

test("prompt → thinking → tool → thinking → waiting_user (turn_end), with details", () => {
  const h = feed(SESSION_FILE, [cl.user("Run the tests")]);
  assert.equal(st().status, "thinking");
  h.onRecord!(cl.assistant("m1", [cl.toolUse("t1", "Bash", { command: "npm test\nsecond line" })], "tool_use"));
  assert.equal(st().status, "tool");
  assert.equal(st().currentTool?.summary, "npm test");
  assert.equal(st().currentTool?.id, "t1");
  assert.equal(st().pendingTools, 1);
  h.onRecord!(cl.toolResult("t1"));
  assert.equal(st().status, "thinking");
  assert.equal(st().pendingTools, undefined);
  h.onRecord!(cl.assistant("m2", [cl.text("All green.")], "end_turn"));
  assert.equal(st().status, "waiting_user");
  assert.equal(st().waitingReason, "turn_end");
  assert.equal(st().statusDetail, "turn ended");
  assert.equal(st().statusSource, "transcript");
  assert.equal(st().rootId, S);
  assert.equal(st().depth, 0);
});

test("parallel tools: stays 'tool' until every result arrives; an error with nothing pending → error + lastError", () => {
  const h = feed(SESSION_FILE, [cl.user("go"), cl.assistant("m1", [cl.toolUse("a", "Read", { file_path: "C:\\work\\demo-project\\x.ts" }), cl.toolUse("b", "Grep", { pattern: "foo" })], "tool_use")]);
  assert.equal(st().pendingTools, 2);
  h.onRecord!(cl.toolResult("a"));
  assert.equal(st().status, "tool");
  assert.equal(st().currentTool?.name, "Grep");
  h.onRecord!(cl.toolResult("b", true));
  assert.equal(st().status, "error");
  assert.equal(st().statusDetail, "Grep failed");
  assert.match(st().lastError ?? "", /^Grep: boom/);
  assert.equal(st().counts.errors, 1);
  h.onRecord!(cl.assistant("m2", [cl.text("Let me retry")], null));
  assert.equal(st().status, "thinking"); // error lasts only until the next record
});

test("AskUserQuestion / ExitPlanMode outstanding = the human's move, inferred from the transcript alone", () => {
  const h = feed(SESSION_FILE, [cl.user("plan it"), cl.assistant("m1", [cl.toolUse("q", "AskUserQuestion", { questions: [] })], "tool_use")]);
  assert.equal(st().status, "waiting_user");
  assert.equal(st().waitingReason, "question");
  assert.equal(st().currentTool, undefined);
  h.onRecord!(cl.toolResult("q"));
  h.onRecord!(cl.assistant("m2", [cl.toolUse("p", "ExitPlanMode", { plan: "x" })], "tool_use"));
  assert.equal(st().waitingReason, "plan");
});

test("interrupt and tool denial → waiting_user (interrupted), outstanding tools cleared", () => {
  const h = feed(SESSION_FILE, [cl.user("go"), cl.assistant("m1", [cl.toolUse("t", "Bash", { command: "rm -rf x" })], "tool_use")]);
  h.onRecord!({ ...cl.toolResult("t", true), toolDenialKind: "user" });
  assert.equal(st().status, "waiting_user");
  assert.equal(st().waitingReason, "interrupted");
  assert.equal(st().statusDetail, "tool use denied");
  assert.equal(st().pendingTools, undefined);
});

test("max_tokens ends the turn with a reason rather than an error; refusal likewise", () => {
  feed(SESSION_FILE, [cl.user("write"), cl.assistant("m1", [cl.text("…")], "max_tokens")]);
  assert.equal(st().status, "waiting_user");
  assert.equal(st().statusDetail, "hit max output tokens");
});

test("subagent: linked via meta.toolUseId in either order; parent stays 'tool' (waiting on subagent) while the child works", () => {
  // child first, spawner later
  feed(sub("abc"), [cl.user("find the call sites", { isSidechain: true, agentId: "abc" }), cl.assistant("c1", [cl.toolUse("c1t", "Grep", { pattern: "cache" })], "tool_use", undefined, { isSidechain: true })]);
  json(meta("abc"), { agentType: "Explore", description: "Find cache call sites", toolUseId: "toolu_spawn", spawnDepth: 1 });
  const h = feed(SESSION_FILE, [cl.user("refactor"), cl.assistant("m1", [cl.toolUse("toolu_spawn", "Agent", { description: "Find cache call sites", subagent_type: "Explore" })], "tool_use")]);
  store.relink();
  const p = store.get(S)!;
  assert.deepEqual(st().childIds, [C("abc")]);
  assert.equal(p.toolUseToChild.get("toolu_spawn"), C("abc"));
  assert.equal(st().status, "tool");
  assert.match(st().statusDetail ?? "", /^waiting on subagent/);
  assert.equal(st(C("abc")).parentToolUseId, "toolu_spawn");
  assert.equal(st(C("abc")).depth, 1);
  assert.equal(st(C("abc")).rootId, S);
  assert.equal(st(C("abc")).projectId, st().projectId);
  assert.equal(st().counts.subagents, 1);

  // long past toolStaleS the parent remains 'tool' because its child is still active
  tick(1_700_000);
  feed(sub("abc"), []).onRecord!(cl.toolResult("c1t", false, { isSidechain: true }));
  tick(300_000);
  store.sweep();
  assert.equal(st().status, "tool");
  assert.match(st().statusDetail ?? "", /waiting on subagent/);
  // the child finishes; the parent's Agent call returns
  feed(sub("abc"), []).onRecord!(cl.assistant("c2", [cl.text("Found 3 call sites")], "end_turn", undefined, { isSidechain: true }));
  assert.equal(st(C("abc")).status, "done");
  h.onRecord!(cl.toolResult("toolu_spawn"));
  assert.equal(st().status, "thinking");
  assert.ok(store.get(S)!.events.toArray().some((e) => e.kind === "subagent_end"));
});

test("async Agent launch: toolUseResult.agentId links the child; the session's turn can end while it works", () => {
  const h = feed(SESSION_FILE, [cl.user("background job"), cl.assistant("m1", [cl.toolUse("ta", "Agent", { description: "Long survey", run_in_background: true })], "tool_use")]);
  h.onRecord!({ ...cl.toolResult("ta"), toolUseResult: { agentId: "bg1", status: "async_launched" } });
  feed(sub("bg1"), [cl.user("survey", { isSidechain: true }), cl.assistant("b1", [cl.toolUse("bt", "Bash", { command: "find ." })], "tool_use", undefined, { isSidechain: true })]);
  h.onRecord!(cl.assistant("m2", [cl.text("Started it.")], "end_turn"));
  assert.deepEqual(st().childIds, [C("bg1")]);
  assert.equal(st().status, "waiting_user");
  assert.match(st().statusDetail ?? "", /1 subagent working/);
});

test("nested spawn: spawnedBy names the subagent that spawned it; parentId stays the session; depth 2", () => {
  json(meta("lvl1"), { agentType: "Plan", description: "Plan", toolUseId: "tu1", spawnDepth: 1 });
  feed(SESSION_FILE, [cl.user("go"), cl.assistant("m1", [cl.toolUse("tu1", "Agent", { description: "Plan" })], "tool_use")]);
  feed(sub("lvl1"), [cl.user("plan", { isSidechain: true }), cl.assistant("l1", [cl.toolUse("tu2", "Agent", { description: "Deep dive" })], "tool_use", undefined, { isSidechain: true })]);
  json(meta("lvl2"), { agentType: "Explore", description: "Deep dive", toolUseId: "tu2", spawnDepth: 2 });
  feed(sub("lvl2"), [cl.user("dive", { isSidechain: true })]);
  assert.equal(st(C("lvl2")).parentId, S);
  assert.equal(st(C("lvl2")).spawnedBy, C("lvl1"));
  assert.equal(st(C("lvl2")).depth, 2);
  assert.ok(st(C("lvl1")).childIds?.includes(C("lvl2")));
  assert.ok(st().childIds?.includes(C("lvl2")));
});

test("context limit: 200k default, 1M from the model id or from observed usage above 200k", () => {
  assert.deepEqual(contextLimitFor("claude-x[1m]", 10), { limit: 1_000_000, source: "model" });
  assert.deepEqual(contextLimitFor("claude-y", 10), { limit: 200_000, source: "default" });
  const h = feed(SESSION_FILE, [cl.user("big"), cl.assistant("m1", [cl.text("…")], null, { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 0 })]);
  assert.equal(st().contextLimit, 200_000);
  assert.equal(st().contextLimitSource, "default");
  h.onRecord!(cl.assistant("m2", [cl.text("…")], null, { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 250_000, cache_creation_input_tokens: 0 }));
  assert.equal(st().contextLimit, 1_000_000);
  assert.equal(st().contextLimitSource, "observed");
  h.onRecord!(cl.assistant("m3", [cl.text("…")], null, { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 0 }));
  assert.equal(st().contextLimit, 1_000_000); // after a compaction it is still a 1M window
});

test("hooks are instant and win until a newer transcript record; permission prompt → waitingReason permission", () => {
  const h = feed(SESSION_FILE, [cl.user("deploy"), cl.assistant("m1", [cl.toolUse("t1", "Bash", { command: "deploy.sh" })], "tool_use")]);
  tick();
  ingestClaudeHook(store, { session_id: SID, hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" });
  assert.equal(st().status, "waiting_user");
  assert.equal(st().waitingReason, "permission");
  assert.equal(st().statusSource, "hook");
  assert.equal(st().source, "both");
  h.onRecord!(cl.toolResult("t1"));
  assert.equal(st().status, "thinking");
  assert.equal(st().statusSource, "transcript");
});

test("tool hooks without agent_id while a sync subagent works do not overwrite the session status", () => {
  json(meta("s1"), { agentType: "Explore", toolUseId: "sp" });
  feed(SESSION_FILE, [cl.user("go"), cl.assistant("m1", [cl.toolUse("sp", "Agent", { description: "Look around" })], "tool_use")]);
  feed(sub("s1"), [cl.user("look", { isSidechain: true })]);
  ingestClaudeHook(store, { session_id: SID, hook_event_name: "PreToolUse", tool_name: "Grep", tool_input: { pattern: "x" } });
  assert.equal(st().status, "tool");
  assert.equal(st().currentTool?.name, "Agent");
  assert.ok(!store.get(S)!.events.toArray().some((e) => e.kind === "hook"), "hooks drive status only; they are not logged");
});

test("SessionEnd → done; a newer transcript record reopens the session", () => {
  const h = feed(SESSION_FILE, [cl.user("hi"), cl.assistant("m1", [cl.text("hello")], "end_turn")]);
  tick();
  ingestClaudeHook(store, { session_id: SID, hook_event_name: "SessionEnd", reason: "exit" });
  assert.equal(st().status, "done");
  assert.equal(st().statusSource, "hook");
  tick(5000);
  h.onRecord!(cl.user("I'm back"));
  assert.equal(st().status, "thinking");
});

test("task-notification wakes the model (thinking) without counting a human turn", () => {
  const h = feed(SESSION_FILE, [cl.user("go"), cl.assistant("m1", [cl.text("ok")], "end_turn")]);
  const turns = st().counts.turns;
  h.onRecord!(cl.user("<task-notification>done</task-notification>", { origin: { kind: "task-notification" } }));
  assert.equal(st().status, "thinking");
  assert.equal(st().counts.turns, turns);
});

test("snapshot carries recentEvents (≤ 4 per agent, ascending) and idleAfterS", () => {
  const h = feed(SESSION_FILE, [cl.user("a")]);
  for (let i = 0; i < 6; i++) h.onRecord!(cl.assistant(`m${i}`, [cl.text(`step ${i}`)], null));
  const f = store.floor();
  assert.equal(f.idleAfterS, 120);
  const mine = f.recentEvents!.filter((e) => e.agentId === S);
  assert.equal(mine.length, 4);
  assert.deepEqual(mine.map((e) => e.summary), ["step 2", "step 3", "step 4", "step 5"]);
  assert.ok(mine.every((e, i) => i === 0 || e.seq > mine[i - 1].seq));
});

test("prefix skip drops unused record types before JSON.parse, never status-bearing ones", () => {
  assert.ok(skipClaudeLine('{"type":"api-request-start","x":1}'));
  assert.ok(skipClaudeLine('{"type":"queue-operation","op":"enqueue"}'));
  assert.ok(skipClaudeLine('{"parentUuid":"x","attachment":{"type":"hook_success"}'));
  assert.ok(!skipClaudeLine('{"type":"user","message":{}}'));
  assert.ok(!skipClaudeLine('{"type":"file-history-delta","trackingPath":"a"}'));
  assert.ok(!skipClaudeLine('{"type":"cost-state","totalCostUSD":1}'));
});
