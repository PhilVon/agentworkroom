import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { ingestClaudeHook } from "../src/hooks.js";
import { FORWARDER_NAME, forwarderPath, hookCommand, HOOK_EVENTS, installHooks, mergeHooks, removeHooks, uninstallHooks } from "../src/install-hooks.js";
import { Store } from "../src/store.js";
import { nowMs, resetClock, tick, tmpDir } from "./helpers.js";

let store: Store;
beforeEach(() => {
  resetClock();
  store = new Store({ now: nowMs });
});

const base = { session_id: "sess-1", cwd: "C:\\work\\hooked", transcript_path: "C:\\nowhere\\sess-1.jsonl", permission_mode: "acceptEdits" };

test("hook ingestion maps events to statuses and creates desks before transcripts exist", () => {
  const pokes: string[] = [];
  assert.equal(ingestClaudeHook(store, { ...base, hook_event_name: "SessionStart", source: "startup" }, (f) => pokes.push(f)), true);
  const a = store.get("claude:sess-1")!.a;
  assert.equal(a.source, "hook");
  assert.equal(a.projectId, "c:/work/hooked");
  assert.equal(a.permissionMode, "acceptEdits");
  assert.equal(a.status, "waiting_user");
  assert.deepEqual(pokes, [base.transcript_path]);

  tick();
  ingestClaudeHook(store, { ...base, hook_event_name: "UserPromptSubmit", prompt: "do it" });
  assert.equal(a.status, "thinking");
  assert.equal(a.lastUserPrompt, "do it");
  tick();
  ingestClaudeHook(store, { ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm run build" } });
  assert.equal(a.status, "tool");
  assert.deepEqual({ n: a.currentTool?.name, s: a.currentTool?.summary }, { n: "Bash", s: "npm run build" });
  tick();
  ingestClaudeHook(store, { ...base, hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs permission" });
  assert.equal(a.status, "waiting_user");
  tick();
  ingestClaudeHook(store, { ...base, hook_event_name: "PostToolUseFailure", tool_name: "Bash", error: "exit 1" });
  assert.equal(a.status, "error");
  tick();
  ingestClaudeHook(store, { ...base, hook_event_name: "Stop" });
  assert.equal(a.status, "waiting_user");
  tick();
  ingestClaudeHook(store, { ...base, hook_event_name: "SubagentStart", agent_id: "ag1", agent_type: "Explore" });
  const sub = store.get("claude:sess-1:ag1")!.a;
  assert.equal(sub.kind, "subagent");
  assert.equal(sub.parentId, "claude:sess-1");
  assert.equal(sub.agentType, "Explore");
  assert.equal(sub.projectId, a.projectId);
  tick();
  ingestClaudeHook(store, { ...base, hook_event_name: "SubagentStop", agent_id: "ag1" });
  assert.equal(sub.status, "done");
  tick();
  ingestClaudeHook(store, { ...base, hook_event_name: "SessionEnd", reason: "exit" });
  assert.equal(a.status, "done");
  assert.equal(a.counts.toolCalls, 0); // counters are owned by transcripts
});

test("invalid hook payloads are rejected without throwing", () => {
  assert.equal(ingestClaudeHook(store, null), false);
  assert.equal(ingestClaudeHook(store, { hook_event_name: "Stop" }), false);
  assert.equal(ingestClaudeHook(store, "text"), false);
});

// ------------------------------------------------------------- installer (temp settings only)

test("mergeHooks is idempotent and preserves existing user hooks", () => {
  const user = { theme: "dark", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-guard.sh" }] }] } };
  const cmd = hookCommand(4777, "C:/x/hooks/" + FORWARDER_NAME);
  const one = mergeHooks(user, cmd);
  assert.equal(one.changes.length, HOOK_EVENTS.length);
  assert.ok(one.changes.every((c) => c.action === "added"));
  assert.equal(one.settings.theme, "dark");
  assert.equal(one.settings.hooks.PreToolUse.length, 2);
  assert.equal(one.settings.hooks.PreToolUse[0].hooks[0].command, "my-guard.sh");
  const two = mergeHooks(one.settings, cmd);
  assert.equal(two.changes.length, 0);
  assert.deepEqual(two.settings, one.settings);
  // port change updates in place instead of duplicating
  const three = mergeHooks(one.settings, hookCommand(4999, "C:/x/hooks/" + FORWARDER_NAME));
  assert.ok(three.changes.every((c) => c.action === "updated"));
  assert.equal(three.settings.hooks.PreToolUse.length, 2);
  // original object untouched
  assert.equal(user.hooks.PreToolUse.length, 1);
  // removal restores the user's original hooks exactly
  const back = removeHooks(one.settings);
  assert.deepEqual(back.settings, user);
});

test("install/uninstall on a temp settings file: backup, merge, idempotent, reversible", () => {
  const dir = tmpDir();
  const file = path.join(dir, "settings.json");
  const original = { permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "notify.exe" }] }] } };
  fs.writeFileSync(file, JSON.stringify(original, null, 2));

  const r1 = installHooks({ settingsPath: file, port: 4777 });
  assert.equal(r1.changed, true);
  assert.ok(r1.backup && fs.existsSync(r1.backup));
  assert.deepEqual(JSON.parse(fs.readFileSync(r1.backup!, "utf8")), original);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(after.permissions, original.permissions);
  assert.equal(after.hooks.Stop.length, 2);
  for (const ev of HOOK_EVENTS) assert.ok(after.hooks[ev].some((g: any) => g.hooks.some((h: any) => h.command.includes(FORWARDER_NAME))), ev);

  const backupsBefore = fs.readdirSync(dir).filter((f) => f.includes(".bak-")).length;
  const r2 = installHooks({ settingsPath: file, port: 4777 });
  assert.equal(r2.changed, false);
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes(".bak-")).length, backupsBefore); // no write, no backup

  const r3 = uninstallHooks({ settingsPath: file });
  assert.equal(r3.changed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), original);
  assert.equal(uninstallHooks({ settingsPath: file }).changed, false);
});

test("installer refuses to touch invalid JSON and creates a missing file", () => {
  const dir = tmpDir();
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{ not json");
  assert.throws(() => installHooks({ settingsPath: bad }), /not valid JSON/);
  assert.equal(fs.readFileSync(bad, "utf8"), "{ not json");
  const fresh = path.join(dir, "sub", "settings.json");
  const r = installHooks({ settingsPath: fresh });
  assert.equal(r.changed, true);
  assert.equal(r.backup, undefined);
  assert.ok(JSON.parse(fs.readFileSync(fresh, "utf8")).hooks.SessionStart);
});

test("forwarder: posts stdin to the server, and fails open fast when nothing listens", async () => {
  const fwd = forwarderPath();
  assert.ok(fs.existsSync(fwd));
  let got = "";
  const srv = http.createServer((req, res) => {
    req.on("data", (c) => (got += c));
    req.on("end", () => res.writeHead(204).end());
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const payload = JSON.stringify({ session_id: "s", hook_event_name: "Stop" });
  const { spawn } = await import("node:child_process");
  const code = await new Promise<number | null>((resolve) => {
    const p = spawn(process.execPath, [fwd, "--port", String(port)], { stdio: ["pipe", "pipe", "pipe"] });
    p.on("exit", resolve);
    p.stdin.end(payload);
  });
  srv.close();
  assert.equal(code, 0);
  assert.equal(got, payload);

  const t0 = Date.now();
  const dead = spawnSync(process.execPath, [fwd, "--port", "1"], { input: payload, encoding: "utf8" });
  assert.equal(dead.status, 0);
  assert.equal(dead.stdout, "");
  assert.ok(Date.now() - t0 < 3000);
});

test("hooks drive status but add nothing to the timeline, except a Notification's message", () => {
  const sid = "hook-timeline-1";
  ingestClaudeHook(store, { session_id: sid, hook_event_name: "UserPromptSubmit", prompt: "hi" });
  ingestClaudeHook(store, { session_id: sid, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  ingestClaudeHook(store, { session_id: sid, hook_event_name: "PostToolUse", tool_name: "Bash" });
  ingestClaudeHook(store, { session_id: sid, hook_event_name: "Stop" });
  const rec = store.get(`claude:${sid}`)!;
  assert.equal(rec.a.status, "waiting_user");
  assert.equal(rec.events.toArray().length, 0);
  ingestClaudeHook(store, { session_id: sid, hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" });
  const evs = rec.events.toArray();
  assert.equal(evs.length, 1);
  assert.equal(evs[0].kind, "status");
  assert.equal(rec.a.waitingReason, "permission");
});

test("an installed-app forwarder entry is recognised: merge updates it, removal deletes it", () => {
  const exeCmd = '"C:/Users/x/AppData/Local/Programs/AgentWorkroom/AgentWorkroom.exe" forward --port 4777';
  const settings = { hooks: { Stop: [{ hooks: [{ type: "command", command: exeCmd, timeout: 2 }, { type: "command", command: "other-tool" }] }] } };
  const merged = mergeHooks(settings, hookCommand(4777, "/x/hooks/agentworkroom-forward.cjs"), ["Stop"]);
  assert.deepEqual(merged.changes, [{ event: "Stop", action: "updated" }]);
  assert.equal(merged.settings.hooks.Stop[0].hooks.length, 2);
  const removed = removeHooks(settings);
  assert.deepEqual(removed.settings.hooks.Stop[0].hooks.map((h: { command: string }) => h.command), ["other-tool"]);
});

test("uninstall scoped to one executable leaves a source checkout's hooks alone", () => {
  const exeCmd = '"C:/Users/x/AppData/Local/Programs/AgentWorkroom/AgentWorkroom.exe" forward --port 4777';
  const devCmd = 'node "D:/dev/agentworkroom/hooks/agentworkroom-forward.cjs" --port 4777';
  const settings = { hooks: { Stop: [{ hooks: [{ type: "command", command: exeCmd }] }, { hooks: [{ type: "command", command: devCmd }] }] } };
  const r = removeHooks(settings, "C:\\Users\\x\\AppData\\Local\\Programs\\AgentWorkroom\\AgentWorkroom.exe");
  assert.deepEqual(r.settings.hooks.Stop.map((g: { hooks: { command: string }[] }) => g.hooks[0].command), [devCmd]);
});
