// Synthetic fixture builders. All content here is invented; nothing is copied from real transcripts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function tmpDir(prefix = "awr-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeJsonl(file: string, recs: unknown[], trailingNewline = true): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, recs.map((r) => JSON.stringify(r)).join("\n") + (trailingNewline && recs.length ? "\n" : ""));
}

export function appendJsonl(file: string, recs: unknown[]): void {
  fs.appendFileSync(file, recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

let clock = Date.parse("2026-01-01T10:00:00.000Z");
export function resetClock(iso = "2026-01-01T10:00:00.000Z"): void {
  clock = Date.parse(iso);
}
export function tick(ms = 1000): string {
  clock += ms;
  return new Date(clock).toISOString();
}
export function nowMs(): number {
  return clock;
}

export const CWD = "C:\\work\\demo-project";

// ---- Claude record builders
export const cl = {
  user(text: string, extra: Record<string, unknown> = {}) {
    return { type: "user", timestamp: tick(), cwd: CWD, sessionId: "s", version: "9.9.9", gitBranch: "main", entrypoint: "cli",
      permissionMode: "default", message: { role: "user", content: text }, ...extra };
  },
  toolResult(id: string, isError = false, extra: Record<string, unknown> = {}) {
    return { type: "user", timestamp: tick(), cwd: CWD, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: isError ? "boom" : "ok" }] }, ...extra };
  },
  assistant(msgId: string, blocks: unknown[], stop: string | null, usage?: Record<string, number>, extra: Record<string, unknown> = {}) {
    return { type: "assistant", timestamp: tick(), cwd: CWD, effort: "high", message: { id: msgId, model: "model-x", role: "assistant", content: blocks, stop_reason: stop,
      usage: usage ?? { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens_details: { thinking_tokens: 2 } } }, ...extra };
  },
  toolUse(id: string, name: string, input: unknown) {
    return { type: "tool_use", id, name, input };
  },
  text(t: string) {
    return { type: "text", text: t };
  },
};

// ---- Codex record builders
export const cx = {
  meta(id: string, extra: Record<string, unknown> = {}) {
    return { timestamp: tick(), type: "session_meta", payload: { id, session_id: id, cwd: CWD, cli_version: "1.2.3", originator: "codex_cli_rs", git: { branch: "dev" }, ...extra } };
  },
  ctx(model = "gpt-x") {
    return { timestamp: tick(), type: "turn_context", payload: { cwd: CWD, model, effort: "medium", approval_policy: "on-request" } };
  },
  ev(type: string, extra: Record<string, unknown> = {}) {
    return { timestamp: tick(), type: "event_msg", payload: { type, ...extra } };
  },
  item(type: string, extra: Record<string, unknown> = {}) {
    return { timestamp: tick(), type: "response_item", payload: { type, ...extra } };
  },
};
