import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Tailer, parseLine } from "../src/tailer.js";
import { tmpDir } from "./helpers.js";

test("tailer delivers only complete lines and holds back a partial trailing line", () => {
  const f = path.join(tmpDir(), "a.jsonl");
  fs.writeFileSync(f, '{"n":1}\n{"n":2}\n{"n":');
  const t = new Tailer(f);
  const got: string[] = [];
  let r = t.read((l) => got.push(l));
  assert.deepEqual(got, ['{"n":1}', '{"n":2}']);
  assert.equal(t.pendingBytes(), 5);
  assert.equal(r.reset, false);
  fs.appendFileSync(f, '3}\r\n{"n":4}\n');
  r = t.read((l) => got.push(l));
  assert.deepEqual(got, ['{"n":1}', '{"n":2}', '{"n":3}', '{"n":4}']);
  assert.equal(t.pendingBytes(), 0);
  // nothing new → nothing read
  r = t.read((l) => got.push(l));
  assert.equal(r.bytes, 0);
});

test("tailer reads only appended bytes (byte offset)", () => {
  const f = path.join(tmpDir(), "b.jsonl");
  fs.writeFileSync(f, '{"a":1}\n');
  const t = new Tailer(f);
  t.read(() => {});
  const before = t.offset;
  fs.appendFileSync(f, '{"a":2}\n');
  const r = t.read(() => {});
  assert.equal(r.bytes, fs.statSync(f).size - before);
});

test("tailer detects truncation and restarts from the beginning", () => {
  const f = path.join(tmpDir(), "c.jsonl");
  fs.writeFileSync(f, '{"x":1}\n{"x":2}\n{"x":3}\n');
  const t = new Tailer(f);
  t.read(() => {});
  fs.writeFileSync(f, '{"y":1}\n');
  const got: string[] = [];
  const r = t.read((l) => got.push(l));
  assert.equal(r.reset, true);
  assert.deepEqual(got, ['{"y":1}']);
});

test("tailer handles multi-chunk lines and the skip pre-filter", () => {
  const f = path.join(tmpDir(), "d.jsonl");
  const big = "x".repeat(3 * 1024 * 1024);
  fs.writeFileSync(f, `{"type":"api-request","blob":"${big}"}\n{"type":"user","v":"${big}"}\n{"type":"user","v":1}\n`);
  const t = new Tailer(f, (p) => p.startsWith('{"type":"api-request'));
  const got: any[] = [];
  t.read((l) => got.push(parseLine(l)));
  assert.equal(got.length, 2);
  assert.equal(got[0].v.length, big.length);
  assert.equal(got[1].v, 1);
});

test("malformed lines parse to undefined and never throw", () => {
  assert.equal(parseLine("{not json"), undefined);
  assert.equal(parseLine("42"), undefined);
  assert.deepEqual(parseLine('{"ok":true}'), { ok: true });
});

test("missing file is not an error", () => {
  const t = new Tailer(path.join(tmpDir(), "nope.jsonl"));
  assert.deepEqual(t.read(() => {}), { bytes: 0, reset: false, lines: 0 });
});

test("tailer maxBytes bounds a read and reports more", () => {
  const f = path.join(tmpDir(), "e.jsonl");
  const line = JSON.stringify({ v: "y".repeat(1024 * 1024) }) + "\n";
  fs.writeFileSync(f, line.repeat(5));
  const t = new Tailer(f);
  let n = 0;
  const r1 = t.read(() => n++, 2 * 1024 * 1024);
  assert.equal(r1.more, true);
  assert.ok(n >= 1 && n < 5);
  let r2 = t.read(() => n++);
  assert.equal(r2.more, undefined);
  assert.equal(n, 5);
});
