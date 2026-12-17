import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Store, DEFAULT_STORE_OPTS } from "../src/store.js";

export function tmpDir(prefix = "awr-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Store with a controllable clock. */
export function testStore(start = Date.parse("2026-01-01T10:00:00.000Z")): { store: Store; clock: { t: number } } {
  const clock = { t: start };
  const store = new Store({ ...DEFAULT_STORE_OPTS, windowHours: 1e6 });
  store.now = () => clock.t;
  return { store, clock };
}

export const T0 = Date.parse("2026-01-01T10:00:00.000Z");
export const at = (s: number) => new Date(T0 + s * 1000).toISOString();

// ---- synthetic Claude records (invented content only) ----
const base = (s: number, extra: object = {}) => ({
  parentUuid: null, isSidechain: false, userType: "external", cwd: "D:\\work\\demo-proj", sessionId: "sess-1",
  version: "2.0.0", gitBranch: "main", entrypoint: "cli", timestamp: at(s), uuid: `u${s}`, ...extra,
});
export const userPrompt = (s: number, text = "please do the thing", extra: object = {}) =>
  ({ ...base(s), type: "user", permissionMode: "default", message: { role: "user", content: text }, ...extra });
export const toolResult = (s: number, id: string, isError = false, extra: object = {}) =>
  ({ ...base(s), type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: isError ? "boom" : "ok", is_error: isError }] }, ...extra });
export const assistant = (s: number, msgId: string, content: any[], stop: string | null, usage?: object, extra: object = {}) =>
  ({ ...base(s), type: "assistant", effort: "medium", message: { id: msgId, model: "claude-test-1", role: "assistant", type: "message", content, stop_reason: stop, usage: usage ?? { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100, output_tokens_details: { thinking_tokens: 5 } } }, ...extra });
export const toolUse = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
export const text = (t: string) => ({ type: "text", text: t });

export function writeJsonl(file: string, records: object[], trailingNewline = true): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + (trailingNewline && records.length ? "\n" : ""));
}
export function appendJsonl(file: string, records: object[]): void {
  fs.appendFileSync(file, records.map((r) => JSON.stringify(r) + "\n").join(""));
}
