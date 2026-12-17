import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
import { createAdapters } from "../src/adapters/index.js";
import { createServer } from "../src/server.js";
import { Store } from "../src/store.js";
import type { ServerMessage } from "../src/types.js";
import { Watcher } from "../src/watcher.js";
import { appendJsonl, cl, cx, tmpDir, writeJsonl } from "./helpers.js";

const SID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const CT = "0ccccccc-1111-7222-8333-944444444444";

async function until(fn: () => boolean, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}

function nowRecs<T extends { timestamp?: string }>(recs: T[]): T[] {
  // fixtures use a synthetic 2026-01-01 clock; restamp to "now" so they fall inside the window
  const base = Date.now() - recs.length * 1000;
  return recs.map((r, i) => ({ ...r, timestamp: new Date(base + i * 1000).toISOString() }));
}

for (const mode of ["fs.watch", "polling"] as const) {
  test(`end-to-end (${mode}): backfill, live tailing, REST + WebSocket`, async () => {
    const home = tmpDir();
    const claudeRoot = path.join(home, "claude", "projects");
    const codexRoot = path.join(home, "codex", "sessions");
    const geminiRoot = path.join(home, "gemini", "tmp");
    const sFile = path.join(claudeRoot, "C--work-demo", `${SID}.jsonl`);
    writeJsonl(sFile, nowRecs([cl.user("Start the job"), cl.assistant("m1", [cl.toolUse("t1", "Bash", { command: "npm ci" })], "tool_use")]));
    // a stale file outside the window must not load
    const stale = path.join(claudeRoot, "C--work-old", "99999999-2222-3333-4444-555555555555.jsonl");
    writeJsonl(stale, [cl.user("old")]);
    const old = new Date(Date.now() - 72 * 3600_000);
    fs.utimesSync(stale, old, old);
    const cFile = path.join(codexRoot, "2026", "01", "01", `rollout-2026-01-01T10-00-00-${CT}.jsonl`);
    writeJsonl(cFile, nowRecs([cx.meta(CT), cx.ev("task_started")]));
    fs.mkdirSync(geminiRoot, { recursive: true });

    const store = new Store({ flushMs: 20 });
    const watcher = new Watcher(store, createAdapters({ claude: claudeRoot, codex: codexRoot, gemini: geminiRoot }), {
      usePolling: mode === "polling", pollMs: 100, rescanMs: 200, debounceMs: 20,
    });
    const rep = await watcher.start();
    store.start();
    assert.equal(rep.filesLoaded, 2);
    assert.equal(rep.filesScanned, 3);
    assert.equal(store.get(`claude:${SID}`)!.a.status, "tool");
    assert.equal(store.get(`codex:${CT}`)!.a.status, "thinking");

    const srv = createServer({ store, port: 0, webDir: path.join(home, "no-web"), sources: () => watcher.sources(), poke: (f) => watcher.poke(f) });
    await new Promise<void>((r) => srv.server.once("listening", () => r()));
    const port = (srv.server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const floor = await (await fetch(`${base}/api/floor`)).json();
      assert.equal(floor.agents.length, 2);
      assert.ok(floor.projects.some((p: any) => p.id === "c:/work/demo-project"));
      const health = await (await fetch(`${base}/api/health`)).json();
      assert.equal(health.ok, true);
      assert.equal(health.sources.length, 3);
      assert.equal(health.sources.find((s: any) => s.vendor === "claude").filesWatched, 1);
      const detail = await (await fetch(`${base}/api/agents/${encodeURIComponent(`claude:${SID}`)}`)).json();
      assert.equal(detail.events.length, 2);
      assert.equal((await fetch(`${base}/api/agents/nope`)).status, 404);
      const page = await (await fetch(`${base}/`)).text();
      assert.match(page, /AgentWorkroom/); // placeholder when ../web is missing

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const msgs: ServerMessage[] = [];
      ws.on("message", (d) => msgs.push(JSON.parse(String(d))));
      await until(() => msgs.length > 0);
      assert.equal(msgs[0].t, "snapshot");

      // live append: partial line first, then completion
      fs.appendFileSync(sFile, JSON.stringify({ ...cl.toolResult("t1"), timestamp: new Date().toISOString() }).slice(0, 30));
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(store.get(`claude:${SID}`)!.a.status, "tool");
      const rest = JSON.stringify({ ...cl.toolResult("t1"), timestamp: new Date().toISOString() }).slice(30);
      fs.appendFileSync(sFile, rest + "\n");
      appendJsonl(sFile, [{ ...cl.assistant("m2", [cl.text("ok")], "end_turn"), timestamp: new Date().toISOString() }]);
      await until(() => store.get(`claude:${SID}`)!.a.status === "waiting_user");
      await until(() => msgs.some((m) => m.t === "agent" && m.agent.id === `claude:${SID}` && m.agent.status === "waiting_user"));
      assert.ok(msgs.some((m) => m.t === "event" && m.event.kind === "turn_end"));

      // brand-new subagent file appears
      const subFile = path.join(claudeRoot, "C--work-demo", SID, "subagents", "agent-new1.jsonl");
      writeJsonl(subFile, [{ ...cl.user("sub task", { agentId: "new1" }), timestamp: new Date().toISOString() }]);
      await until(() => !!store.get(`claude:${SID}:new1`));
      assert.equal(store.get(`claude:${SID}:new1`)!.a.parentId, `claude:${SID}`);

      // hook POST
      const r = await fetch(`${base}/hook/claude`, { method: "POST", body: JSON.stringify({ session_id: SID, hook_event_name: "Notification", notification_type: "permission_prompt", cwd: "C:\\work\\demo-project" }) });
      assert.equal(r.status, 204);
      assert.equal(store.get(`claude:${SID}`)!.a.source, "both");
      const bad = await fetch(`${base}/hook/claude`, { method: "POST", body: "{not json" });
      assert.equal(bad.status, 204);

      // DNS-rebinding guard
      const forbidden = await new Promise<number>((resolve) => {
        const req = http.request({ host: "127.0.0.1", port, path: "/api/floor", headers: { host: "evil.example" } }, (res: any) => resolve(res.statusCode));
        req.end();
      });
      assert.equal(forbidden, 403);
      ws.close();
    } finally {
      watcher.stop();
      store.stop();
      await srv.close();
    }
  });
}

