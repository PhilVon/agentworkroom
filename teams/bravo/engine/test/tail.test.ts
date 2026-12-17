import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { JsonlTail } from "../src/tail.js";
import { tmpDir } from "./helpers.js";

function collect(t: JsonlTail): unknown[] {
  const out: unknown[] = [];
  t.read((r) => out.push(r));
  return out;
}

test("partial trailing line is held until its newline arrives", () => {
  const f = path.join(tmpDir(), "a.jsonl");
  fs.writeFileSync(f, '{"n":1}\n{"n":2');
  const t = new JsonlTail(f);
  assert.deepEqual(collect(t), [{ n: 1 }]);
  assert.ok(t.pendingBytes > 0);
  fs.appendFileSync(f, ',"x":true}\n{"n":3}\n');
  assert.deepEqual(collect(t), [{ n: 2, x: true }, { n: 3 }]);
  assert.deepEqual(collect(t), []); // nothing new
});

test("utf-8 multibyte characters split across chunk boundaries decode correctly", () => {
  const f = path.join(tmpDir(), "u.jsonl");
  const s = JSON.stringify({ s: "héllo — ✓ 日本" }) + "\n";
  fs.writeFileSync(f, s);
  const t = new JsonlTail(f, { chunkBytes: 3, maxLineBytes: 1 << 20, maxInitialBytes: 1 << 30 });
  assert.deepEqual(collect(t), [{ s: "héllo — ✓ 日本" }]);
});

test("malformed lines and blank lines are skipped without throwing", () => {
  const f = path.join(tmpDir(), "m.jsonl");
  fs.writeFileSync(f, '{"ok":1}\nnot json\n\n{"ok":2}\n{broken\n');
  const t = new JsonlTail(f);
  assert.deepEqual(collect(t), [{ ok: 1 }, { ok: 2 }]);
  assert.equal(t.malformed, 2);
});

test("handler exceptions do not stop the tail", () => {
  const f = path.join(tmpDir(), "h.jsonl");
  fs.writeFileSync(f, '{"n":1}\n{"n":2}\n');
  const t = new JsonlTail(f);
  const seen: number[] = [];
  t.read((r) => {
    const n = (r as { n: number }).n;
    if (n === 1) throw new Error("bad");
    seen.push(n);
  });
  assert.deepEqual(seen, [2]);
});

test("truncation resets the offset and reports it", () => {
  const f = path.join(tmpDir(), "t.jsonl");
  fs.writeFileSync(f, '{"n":1}\n{"n":2}\n');
  const t = new JsonlTail(f);
  collect(t);
  fs.writeFileSync(f, '{"n":9}\n');
  const out: unknown[] = [];
  const r = t.read((x) => out.push(x));
  assert.equal(r.truncated, true);
  assert.deepEqual(out, [{ n: 9 }]);
});

test("oversize lines are dropped instead of buffered without bound", () => {
  const f = path.join(tmpDir(), "o.jsonl");
  fs.writeFileSync(f, JSON.stringify({ big: "x".repeat(5000) }) + "\n" + '{"n":2}\n');
  const t = new JsonlTail(f, { chunkBytes: 512, maxLineBytes: 1024, maxInitialBytes: 1 << 30 });
  assert.deepEqual(collect(t), [{ n: 2 }]);
});

test("huge files start near the tail on first open (startup bound)", () => {
  const f = path.join(tmpDir(), "big.jsonl");
  const lines = Array.from({ length: 200 }, (_, i) => JSON.stringify({ i }));
  fs.writeFileSync(f, lines.join("\n") + "\n");
  const t = new JsonlTail(f, { chunkBytes: 4096, maxLineBytes: 1 << 20, maxInitialBytes: 100 });
  const out = collect(t) as { i: number }[];
  assert.ok(out.length > 0 && out.length < 20);
  assert.equal(out[out.length - 1].i, 199);
});
