import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { BASE_EVENTS, EXTENDED_EVENTS, MARK, installHooks, uninstallHooks } from "../src/installHooks.js";
import { tmpDir } from "./helpers.js";

const FWD = "C:/fake/engine/hooks/agentworkroom-forward.cjs";

function settingsWithUserHooks(): any {
  return {
    permissions: { allow: ["Bash(git status)"] },
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-own-linter", timeout: 3 }] }],
      Stop: [{ hooks: [{ type: "command", command: "notify-send done" }] }],
    },
    theme: "dark",
  };
}

test("install merges, backs up, is idempotent; uninstall restores the user's own hooks", () => {
  const dir = tmpDir("awr-settings-");
  const p = path.join(dir, "settings.json");
  const original = settingsWithUserHooks();
  fs.writeFileSync(p, JSON.stringify(original, null, 2));

  const r1 = installHooks({ settingsPath: p, forwarderPath: FWD, now: new Date(2026, 0, 2, 3, 4, 5) });
  assert.equal(r1.changed, true);
  assert.deepEqual(r1.added.sort(), [...BASE_EVENTS].sort());
  assert.ok(r1.backupPath && fs.existsSync(r1.backupPath));
  assert.match(path.basename(r1.backupPath!), /settings\.json\.agentworkroom-20260102-030405\.bak/);
  assert.deepEqual(JSON.parse(fs.readFileSync(r1.backupPath!, "utf8")), original);

  const s1 = JSON.parse(fs.readFileSync(p, "utf8"));
  assert.deepEqual(s1.permissions, original.permissions);
  assert.equal(s1.theme, "dark");
  // user's hooks untouched and still first
  assert.deepEqual(s1.hooks.PreToolUse[0], original.hooks.PreToolUse[0]);
  assert.deepEqual(s1.hooks.Stop[0], original.hooks.Stop[0]);
  for (const ev of BASE_EVENTS) {
    const ours = s1.hooks[ev].flatMap((g: any) => g.hooks).filter((h: any) => h.command.includes(MARK));
    assert.equal(ours.length, 1, ev);
    assert.equal(ours[0].type, "command");
  }
  assert.equal(s1.hooks.PreToolUse[1].matcher, "*");
  for (const ev of EXTENDED_EVENTS) assert.equal(s1.hooks[ev], undefined);

  // second run: no change, no new backup
  const before = fs.readdirSync(dir).length;
  const r2 = installHooks({ settingsPath: p, forwarderPath: FWD });
  assert.equal(r2.changed, false);
  assert.equal(r2.backupPath, undefined);
  assert.equal(fs.readdirSync(dir).length, before);
  assert.deepEqual(JSON.parse(fs.readFileSync(p, "utf8")), s1);

  // port change updates the command in place (no duplicates)
  const r3 = installHooks({ settingsPath: p, forwarderPath: FWD, port: 4800, now: new Date(2026, 0, 2, 3, 4, 6) });
  assert.equal(r3.changed, true);
  assert.equal(r3.updated.length, BASE_EVENTS.length);
  const s3 = JSON.parse(fs.readFileSync(p, "utf8"));
  const pre = s3.hooks.PreToolUse.flatMap((g: any) => g.hooks).filter((h: any) => h.command.includes(MARK));
  assert.equal(pre.length, 1);
  assert.match(pre[0].command, /--port 4800/);

  const u = uninstallHooks({ settingsPath: p, now: new Date(2026, 0, 2, 3, 4, 7) });
  assert.equal(u.changed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(p, "utf8")), original);
  const u2 = uninstallHooks({ settingsPath: p });
  assert.equal(u2.changed, false);
});

test("install on a missing settings file creates it; uninstall removes the hooks key entirely", () => {
  const p = path.join(tmpDir("awr-settings-"), "nested", "settings.json");
  const r = installHooks({ settingsPath: p, forwarderPath: FWD, extended: true });
  assert.equal(r.changed, true);
  assert.equal(r.backupPath, undefined);
  const s = JSON.parse(fs.readFileSync(p, "utf8"));
  assert.equal(Object.keys(s.hooks).length, BASE_EVENTS.length + EXTENDED_EVENTS.length);
  uninstallHooks({ settingsPath: p });
  assert.deepEqual(JSON.parse(fs.readFileSync(p, "utf8")), {});
});

test("malformed settings: refuses and leaves the file byte-for-byte untouched", () => {
  const dir = tmpDir("awr-settings-");
  const p = path.join(dir, "settings.json");
  fs.writeFileSync(p, '{ "hooks": { oops ');
  assert.throws(() => installHooks({ settingsPath: p, forwarderPath: FWD }));
  assert.equal(fs.readFileSync(p, "utf8"), '{ "hooks": { oops ');
  assert.deepEqual(fs.readdirSync(dir), ["settings.json"]);
  fs.writeFileSync(p, JSON.stringify({ hooks: [] }));
  assert.throws(() => installHooks({ settingsPath: p, forwarderPath: FWD }));
});
