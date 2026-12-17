import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codeDir, isPackaged } from "./runtime.js";

/**
 * Opt-in hook installer for Claude Code. Writes ONLY when run explicitly by the user.
 * - backs up settings.json to settings.json.bak-<timestamp> before any write
 * - merges (never overwrites) hook entries; idempotent; reversible via uninstall
 * - our entries are recognised by the forwarder file name in the command string
 */
/** Events every Claude Code version with hooks supports. */
export const HOOK_EVENTS = [
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop", "SubagentStop", "PreCompact", "SessionEnd",
] as const;
/** Newer events (--extended): check your Claude Code version supports them first. */
export const EXTENDED_EVENTS = ["SubagentStart", "PermissionRequest", "PostToolUseFailure"] as const;
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest"]);
export const FORWARDER_NAME = "agentworkroom-forward.cjs";

/** The packaged build's forwarder: `"…/AgentWorkroom.exe" forward --port N`. */
const PACKAGED_FORWARD = /agentworkroom(\.exe)?"?\s+forward\b/i;

type R = Record<string, any>;

export function defaultSettingsPath(): string {
  return path.join(os.homedir(), ".claude", "settings.json");
}

export function forwarderPath(): string {
  // src/, dist/src/ or dist/: walk up to the package root that holds hooks/
  let dir = codeDir();
  for (let i = 0; i < 4; i++) {
    const p = path.join(dir, "hooks", FORWARDER_NAME);
    if (fs.existsSync(p)) return p;
    dir = path.dirname(dir);
  }
  return path.resolve(codeDir(), "..", "..", "hooks", FORWARDER_NAME);
}

export function hookCommand(port: number, fwd = forwarderPath()): string {
  // The installed app forwards with its own executable, so hooks need no Node install.
  if (isPackaged()) return `"${process.execPath.replace(/\\/g, "/")}" forward --port ${port}`;
  return `node "${fwd.replace(/\\/g, "/")}" --port ${port}`;
}

function isOurs(h: R): boolean {
  return typeof h?.command === "string" && (h.command.includes(FORWARDER_NAME) || PACKAGED_FORWARD.test(h.command));
}

export interface HookChange { event: string; action: "added" | "updated" | "removed" }

/** Pure merge: returns a new settings object plus the list of changes. */
export function mergeHooks(settings: R, command: string, events: readonly string[] = HOOK_EVENTS): { settings: R; changes: HookChange[] } {
  const out: R = structuredClone(settings ?? {});
  const changes: HookChange[] = [];
  if (!out.hooks || typeof out.hooks !== "object" || Array.isArray(out.hooks)) out.hooks = {};
  for (const ev of events) {
    const groups: R[] = Array.isArray(out.hooks[ev]) ? out.hooks[ev] : (out.hooks[ev] = []);
    let found = false;
    for (const g of groups) {
      if (!Array.isArray(g?.hooks)) continue;
      for (const h of g.hooks) {
        if (!isOurs(h)) continue;
        if (found) continue;
        found = true;
        if (h.command !== command || h.timeout !== 2 || h.type !== "command") {
          h.type = "command";
          h.command = command;
          h.timeout = 2;
          changes.push({ event: ev, action: "updated" });
        }
      }
    }
    if (!found) {
      const group: R = { hooks: [{ type: "command", command, timeout: 2 }] };
      if (TOOL_EVENTS.has(ev)) group.matcher = "*";
      groups.push(group);
      changes.push({ event: ev, action: "added" });
    }
  }
  return { settings: out, changes };
}

/**
 * Pure removal of our entries. With `onlyExe`, only entries that run that executable are
 * removed (the installed app's uninstaller must not remove hooks of a source checkout).
 */
export function removeHooks(settings: R, onlyExe?: string): { settings: R; changes: HookChange[] } {
  const exe = onlyExe?.replace(/\\/g, "/").toLowerCase();
  const mine = (h: R) => isOurs(h) && (!exe || String(h.command).replace(/\\/g, "/").toLowerCase().includes(exe));
  const out: R = structuredClone(settings ?? {});
  const changes: HookChange[] = [];
  if (!out.hooks || typeof out.hooks !== "object") return { settings: out, changes };
  for (const ev of Object.keys(out.hooks)) {
    const groups = out.hooks[ev];
    if (!Array.isArray(groups)) continue;
    let removed = false;
    const kept: R[] = [];
    for (const g of groups) {
      if (Array.isArray(g?.hooks)) {
        const before = g.hooks.length;
        g.hooks = g.hooks.filter((h: R) => !mine(h));
        if (g.hooks.length !== before) removed = true;
        if (g.hooks.length === 0 && before > 0) continue; // group existed only for us
      }
      kept.push(g);
    }
    if (removed) changes.push({ event: ev, action: "removed" });
    if (kept.length) out.hooks[ev] = kept;
    else delete out.hooks[ev];
  }
  if (Object.keys(out.hooks).length === 0) delete out.hooks;
  return { settings: out, changes };
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export interface ApplyResult { changed: boolean; backup?: string; changes: HookChange[]; settingsPath: string }

function readSettings(file: string): R {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return {};
  try {
    const j = JSON.parse(text);
    if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("not an object");
    return j;
  } catch (e) {
    throw new Error(`refusing to modify ${file}: it is not valid JSON (${(e as Error).message})`);
  }
}

function writeWithBackup(file: string, data: R): string | undefined {
  let backup: string | undefined;
  if (fs.existsSync(file)) {
    backup = `${file}.bak-${stamp()}`;
    let i = 1;
    while (fs.existsSync(backup)) backup = `${file}.bak-${stamp()}-${i++}`;
    fs.copyFileSync(file, backup);
  } else fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
  return backup;
}

export function installHooks(opts: { settingsPath?: string; port?: number; events?: readonly string[]; extended?: boolean; dryRun?: boolean } = {}): ApplyResult {
  const settingsPath = opts.settingsPath ?? defaultSettingsPath();
  const current = readSettings(settingsPath);
  const { settings, changes } = mergeHooks(current, hookCommand(opts.port ?? 4777), opts.events ?? (opts.extended ? [...HOOK_EVENTS, ...EXTENDED_EVENTS] : HOOK_EVENTS));
  if (!changes.length || opts.dryRun) return { changed: false, changes, settingsPath };
  const backup = writeWithBackup(settingsPath, settings);
  return { changed: true, backup, changes, settingsPath };
}

export function uninstallHooks(opts: { settingsPath?: string; dryRun?: boolean; onlyExe?: string } = {}): ApplyResult {
  const settingsPath = opts.settingsPath ?? defaultSettingsPath();
  if (!fs.existsSync(settingsPath)) return { changed: false, changes: [], settingsPath };
  const current = readSettings(settingsPath);
  const { settings, changes } = removeHooks(current, opts.onlyExe);
  if (!changes.length || opts.dryRun) return { changed: false, changes, settingsPath };
  const backup = writeWithBackup(settingsPath, settings);
  return { changed: true, backup, changes, settingsPath };
}

export function describe(r: ApplyResult, verb: string, dryRun = false): string {
  const lines: string[] = [];
  if (!r.changes.length) lines.push(`No changes: ${r.settingsPath} already ${verb === "install" ? "has" : "has no"} AgentWorkroom hooks.`);
  else {
    lines.push(`${dryRun ? "Would change" : "Changed"} ${r.settingsPath}:`);
    for (const c of r.changes) lines.push(`  ${c.action.padEnd(7)} ${c.event}`);
    if (r.backup) lines.push(`Backup: ${r.backup}`);
  }
  return lines.join("\n");
}
