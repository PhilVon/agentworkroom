import assert from "node:assert/strict";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { GeminiAdapter, geminiHash } from "../src/adapters/gemini.js";
import { Store } from "../src/store.js";
import { nowMs, resetClock } from "./helpers.js";

const ROOT = path.join("X:", "fake", "gemini", "tmp");
const PROJ = "C:\\work\\gem-project";
const HASH = geminiHash(PROJ);
const FILE = path.join(ROOT, HASH, "chats", "session-2026-01-01T10-00-abcd.json");

let store: Store;
let ad: GeminiAdapter;
beforeEach(() => {
  resetClock();
  store = new Store({ now: nowMs });
  ad = new GeminiAdapter(ROOT, []);
  ad.init({ store });
});

function doc(messages: unknown[]) {
  return { sessionId: "gem-1", projectHash: HASH, startTime: "2026-01-01T10:00:00Z", lastUpdated: "2026-01-01T10:05:00Z", messages };
}
const user = (id: string, content: string) => ({ id, timestamp: "2026-01-01T10:00:01Z", type: "user", content });
const model = (id: string, toolCalls: unknown[] = [], content = "") => ({
  id, timestamp: "2026-01-01T10:00:02Z", type: "gemini", content, model: "gemini-x",
  tokens: { input: 1000, output: 50, cached: 400, thoughts: 10, tool: 0, total: 1060 }, thoughts: [{ subject: "Planning", description: "d" }], toolCalls,
});

test("unresolved hash → Unknown project; resolved once a matching cwd is learned", () => {
  const h = ad.open(FILE, { store })!;
  h.onJson!(doc([user("1", "Summarise the repo")]));
  const rec = store.get("gemini:gem-1")!;
  assert.equal(rec.a.projectId, `gemini-hash:${HASH}`);
  assert.match(store.projects.get(rec.a.projectId)!.p.name, /^Unknown project/);
  assert.equal(rec.a.status, "thinking");
  // another vendor reports this cwd → hash resolves and the desk moves
  const other = store.getOrCreate({ id: "claude:z", vendor: "claude", kind: "session", sessionId: "z", ts: "2026-01-01T10:00:00Z" });
  store.setCwd(other, PROJ);
  assert.equal(rec.a.projectId, "c:/work/gem-project");
  assert.equal(store.projects.has(`gemini-hash:${HASH}`), false);
});

test("whole-file rewrites: aggregates rebuilt, events only for new messages, tool status", () => {
  const h = ad.open(FILE, { store })!;
  const tc = (id: string, status: string) => ({ id, name: "run_shell_command", args: { command: "ls -la" }, status, timestamp: "2026-01-01T10:00:03Z" });
  h.onJson!(doc([user("1", "List files"), model("2", [tc("a", "executing")])]));
  const rec = store.get("gemini:gem-1")!;
  assert.equal(rec.a.status, "tool");
  assert.equal(rec.a.currentTool?.summary, "ls -la");
  h.onJson!(doc([user("1", "List files"), model("2", [tc("a", "success")]), model("3", [], "Here are the files"), ]));
  const a = rec.a;
  assert.equal(a.status, "waiting_user");
  assert.equal(a.counts.toolCalls, 1);
  assert.equal(a.counts.turns, 1);
  assert.deepEqual(a.tokens, { input: 1200, output: 100, cacheRead: 800, cacheWrite: 0, thinking: 20 });
  assert.equal(a.model, "gemini-x");
  assert.equal(a.lastText, "Here are the files");
  const ev = store.detail(a.id)!.events;
  assert.equal(ev.filter((e) => e.kind === "prompt").length, 1);
  assert.equal(ev.filter((e) => e.kind === "tool_start").length, 1);
  assert.equal(ev.filter((e) => e.kind === "tool_end").length, 1);
  assert.equal(a.costUSD, undefined);
});

test("malformed documents are ignored", () => {
  const h = ad.open(FILE, { store })!;
  h.onJson!(null);
  h.onJson!({ messages: "nope" });
  h.onJson!({ sessionId: "g2", messages: [null, { type: "weird" }] });
  assert.ok(store.get("gemini:g2"));
});
