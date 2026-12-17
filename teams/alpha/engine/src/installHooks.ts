import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** Every hook entry we own has this marker in its command (the forwarder's file name). */
export const MARK = "agentworkroom-forward";

/** Hook events registered by default (long-standing Claude Code events). */
export const BASE_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop", "SubagentStop", "PreCompact", "SessionEnd"];
/** Newer events, opt-in with --extended (older Claude Code versions may not know them). */
export const EXTENDED_EVENTS = ["SubagentStart", "PermissionRequest", "PostToolUseFailure"];
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PermissionRequest", "PostToolUseFailure"]);

export interface HookOpts {
  settingsPath?: string;
  port?: number;
  extended?: boolean;
  forwarderPath?: string;
  /** for tests: fixed timestamp for the backup name */
  now?: Date;
}

export interface HookResult {
  changed: boolean;
  settingsPath: string;
  backupPath?: string;
  added: string[];
  updated: string[];
  removed: string[];
  messages: string[];
}

export function defaultSettingsPath(): string {
  return path.join(os.homedir(), ".claude", "settings.json");
}

export function defaultForwarderPath(): string {
  // dist/src/installHooks.js → engine/hooks/agentworkroom-forward.cjs
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "hooks", `${MARK}.cjs`);
}

export function forwarderCommand(forwarderPath: string, port: number): string {
  const p = forwarderPath.replace(/\\/g, "/");
  return `node "${p}"${port !== 4777 ? ` --port ${port}` : ""}`;
}

function stamp(d: Date): string {
  const z = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

function readSettings(p: string): { exists: boolean; data: any; raw: string } {
  if (!fs.existsSync(p)) return { exists: false, data: {}, raw: "" };
  const raw = fs.readFileSync(p, "utf8");
  if (!raw.trim()) return { exists: true, data: {}, raw };
  const data = JSON.parse(raw); // throws → caller aborts without writing
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("settings file is not a JSON object");
  return { exists: true, data, raw };
}

function backupAndWrite(p: string, exists: boolean, data: any, now: Date): string | undefined {
  let backupPath: string | undefined;
  if (exists) {
    backupPath = `${p}.agentworkroom-${stamp(now)}.bak`;
    let i = 1;
    while (fs.existsSync(backupPath)) backupPath = `${p}.agentworkroom-${stamp(now)}-${i++}.bak`;
    fs.copyFileSync(p, backupPath);
  } else {
    fs.mkdirSync(path.dirname(p), { recursive: true });
  }
  const tmp = `${p}.agentworkroom-tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, p);
  return backupPath;
}

const isOurs = (h: any) => h && typeof h.command === "string" && h.command.includes(MARK);

/** Merge our forwarder into settings.hooks. Idempotent; never touches other entries. */
export function installHooks(opts: HookOpts = {}): HookResult {
  const settingsPath = opts.settingsPath ?? defaultSettingsPath();
  const port = opts.port ?? 4777;
  const command = forwarderCommand(opts.forwarderPath ?? defaultForwarderPath(), port);
  const events = opts.extended ? [...BASE_EVENTS, ...EXTENDED_EVENTS] : BASE_EVENTS;
  const res: HookResult = { changed: false, settingsPath, added: [], updated: [], removed: [], messages: [] };

  const { exists, data } = readSettings(settingsPath);
  if (data.hooks !== undefined && (typeof data.hooks !== "object" || Array.isArray(data.hooks))) {
    throw new Error("settings.hooks exists but is not an object; refusing to modify it");
  }
  const hooks: Record<string, any[]> = data.hooks ?? {};

  for (const ev of events) {
    if (hooks[ev] !== undefined && !Array.isArray(hooks[ev])) {
      res.messages.push(`skipped ${ev}: existing value is not an array`);
      continue;
    }
    const groups: any[] = hooks[ev] ?? [];
    let found = false;
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) {
        if (!isOurs(h)) continue;
        found = true;
        if (h.command !== command || h.type !== "command") {
          h.type = "command";
          h.command = command;
          res.updated.push(ev);
        }
      }
    }
    if (!found) {
      const entry: any = { hooks: [{ type: "command", command, timeout: 5 }] };
      if (TOOL_EVENTS.has(ev)) entry.matcher = "*";
      groups.push(entry);
      hooks[ev] = groups;
      res.added.push(ev);
    }
  }

  if (res.added.length || res.updated.length) {
    data.hooks = hooks;
    res.backupPath = backupAndWrite(settingsPath, exists, data, opts.now ?? new Date());
    res.changed = true;
    if (res.backupPath) res.messages.push(`backup: ${res.backupPath}`);
    if (res.added.length) res.messages.push(`added AgentWorkroom hook to: ${res.added.join(", ")}`);
    if (res.updated.length) res.messages.push(`updated command for: ${res.updated.join(", ")}`);
    res.messages.push(`command: ${command}`);
  } else {
    res.messages.push("already installed; nothing changed");
  }
  return res;
}

/** Remove every hook entry we own; drop groups/events left empty. Other hooks are untouched. */
export function uninstallHooks(opts: HookOpts = {}): HookResult {
  const settingsPath = opts.settingsPath ?? defaultSettingsPath();
  const res: HookResult = { changed: false, settingsPath, added: [], updated: [], removed: [], messages: [] };
  const { exists, data } = readSettings(settingsPath);
  if (!exists || !data.hooks || typeof data.hooks !== "object") {
    res.messages.push("no hooks installed; nothing changed");
    return res;
  }
  const hooks: Record<string, any[]> = data.hooks;
  for (const ev of Object.keys(hooks)) {
    const groups = hooks[ev];
    if (!Array.isArray(groups)) continue;
    let touched = false;
    const kept: any[] = [];
    for (const g of groups) {
      if (g && Array.isArray(g.hooks) && g.hooks.some(isOurs)) {
        touched = true;
        const rest = g.hooks.filter((h: any) => !isOurs(h));
        if (rest.length) kept.push({ ...g, hooks: rest });
      } else kept.push(g);
    }
    if (touched) {
      res.removed.push(ev);
      if (kept.length) hooks[ev] = kept;
      else delete hooks[ev];
    }
  }
  if (!res.removed.length) {
    res.messages.push("no AgentWorkroom hooks found; nothing changed");
    return res;
  }
  if (Object.keys(hooks).length === 0) delete data.hooks;
  res.backupPath = backupAndWrite(settingsPath, true, data, opts.now ?? new Date());
  res.changed = true;
  res.messages.push(`backup: ${res.backupPath}`);
  res.messages.push(`removed AgentWorkroom hook from: ${res.removed.join(", ")}`);
  return res;
}
