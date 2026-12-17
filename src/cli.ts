#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createAdapters } from "./adapters/index.js";
import { Demo } from "./demo.js";
import { describe, installHooks, uninstallHooks } from "./install-hooks.js";
import { createServer } from "./server.js";
import { Store } from "./store.js";
import { Watcher } from "./watcher.js";
import { runForward } from "./forward.js";
import { codeDir, openBrowser } from "./runtime.js";

const HELP = `AgentWorkroom: a live, watch-only office floor of every AI coding agent on this machine

Usage:
  npm start [-- options]                 start the server (http://127.0.0.1:4777)
  npm run install-hooks -- [opts]        add Claude Code hook forwarders to settings.json (backup + merge)
  npm run uninstall-hooks -- [opts]      remove them again (backup first)
  (or: node dist/src/cli.js install-hooks | uninstall-hooks [opts])

Server options:
  --port <n>            port (default 4777, env AGENTWORKROOM_PORT)
  --demo                synthetic feed, reads no real transcripts
  --window-hours <h>    only load/keep transcripts active within h hours (default 24)
  --idle-after <s>      waiting/error → idle after s seconds of silence (default 120)
  --thinking-stale <s>  thinking → idle after s seconds of silence (default 600)
  --tool-stale <s>      running tool → idle after s seconds of silence (default 1800)
  --max-agents <n>      cap on agents kept in memory (default 600)
  --max-files <n>       cap on transcript files tracked (default 4000)
  --poll                force polling instead of fs.watch
  --claude-root <dir>   override ~/.claude/projects     (--no-claude to disable)
  --codex-root <dir>    override ~/.codex/sessions      (--no-codex)
  --gemini-root <dir>   override ~/.gemini/tmp          (--no-gemini)
  --web <dir>           static UI directory (default <package>/web)
  --open                open the floor in your browser once ready (or, if already
                        running, just open it)

Hook options:
  --settings <path>     settings file (default ~/.claude/settings.json)
  --port <n>            port the forwarder posts to (default 4777)
  --extended            also register SubagentStart, PermissionRequest, PostToolUseFailure
                        (newer events: check your Claude Code version supports them)
  --dry-run             print what would change, write nothing
  --this-exe            uninstall-hooks: only remove entries that run this executable
                        (used by the installed app's uninstaller)
`;

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | boolean> } {
  const flags: Record<string, string | boolean> = {};
  let cmd = "serve";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const eq = k.indexOf("=");
      if (eq >= 0) flags[k.slice(0, eq)] = k.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else flags[k] = true;
    } else if (cmd === "serve") cmd = a;
  }
  return { cmd, flags };
}

const numFlag = (v: string | boolean | undefined, d: number) => (typeof v === "string" && Number.isFinite(Number(v)) ? Number(v) : d);

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || cmd === "help") {
    console.log(HELP);
    return;
  }
  const port = numFlag(flags.port, Number(process.env.AGENTWORKROOM_PORT) || 4777);

  if (cmd === "forward") {
    runForward(port);
    return;
  }
  if (flags.open && cmd === "serve" && (await alreadyRunning(port))) {
    // a second launch (e.g. the Start menu shortcut clicked again): just show the floor
    console.log(`AgentWorkroom is already running on http://127.0.0.1:${port}`);
    openBrowser(`http://127.0.0.1:${port}/`);
    return;
  }

  if (cmd === "install-hooks" || cmd === "uninstall-hooks") {
    const settingsPath = typeof flags.settings === "string" ? path.resolve(flags.settings) : undefined;
    const dryRun = flags["dry-run"] === true;
    try {
      const r = cmd === "install-hooks" ? installHooks({ settingsPath, port, dryRun, extended: flags.extended === true }) : uninstallHooks({ settingsPath, dryRun, onlyExe: flags["this-exe"] === true ? process.execPath : undefined });
      console.log(describe(r, cmd === "install-hooks" ? "install" : "uninstall", dryRun));
      if (cmd === "install-hooks" && r.changes.length && !dryRun) console.log("Restart running Claude Code sessions to pick up the hooks. Undo with: uninstall-hooks");
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
    return;
  }
  if (cmd !== "serve") {
    console.error(`unknown command: ${cmd}\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  const t0 = performance.now();
  const windowHours = numFlag(flags["window-hours"], 24);
  const store = new Store({
    idleAfterS: numFlag(flags["idle-after"], 120),
    thinkingStaleS: numFlag(flags["thinking-stale"], 600),
    toolStaleS: numFlag(flags["tool-stale"], 1800),
    windowHours,
    maxAgents: numFlag(flags["max-agents"], 600),
  });
  const here = codeDir();
  const webDir = typeof flags.web === "string" ? path.resolve(flags.web) : findWeb(here);

  let watcher: Watcher | undefined;
  let demo: Demo | undefined;
  let startupNote: Record<string, unknown> = {};
  if (flags.demo) {
    demo = new Demo(store);
    demo.start();
  } else {
    const root = (k: string): string | false | undefined => (flags[`no-${k}`] ? false : typeof flags[`${k}-root`] === "string" ? path.resolve(flags[`${k}-root`] as string) : undefined);
    watcher = new Watcher(store, createAdapters({ claude: root("claude"), codex: root("codex"), gemini: root("gemini") }), {
      windowHours,
      maxFiles: numFlag(flags["max-files"], 4000),
      usePolling: flags.poll === true,
    });
    const rep = await watcher.start();
    startupNote = { startup: rep };
  }
  store.start();
  const srv = createServer({
    store,
    port,
    webDir,
    sources: () => (watcher ? watcher.sources() : [{ vendor: "demo", root: "(synthetic)", ok: true, filesWatched: 0, note: "--demo" }]),
    poke: watcher ? (f) => watcher!.poke(f) : undefined,
    extraHealth: () => ({
      ...startupNote,
      agents: store.agents.size,
      projects: store.projects.size,
      memoryMB: Math.round(process.memoryUsage().rss / 1048576),
      ...(watcher ? { bytesRead: watcher.bytesRead, records: watcher.records } : {}),
    }),
  });
  srv.server.on("error", (e) => {
    console.error(`server error: ${(e as Error).message}`);
    process.exit(1);
  });
  srv.server.on("listening", () => {
    const ms = Math.round(performance.now() - t0);
    const f = store.floor();
    const s = startupNote.startup as { filesLoaded?: number; filesScanned?: number; bytesRead?: number } | undefined;
    console.log(`AgentWorkroom on http://127.0.0.1:${port}  (${flags.demo ? "demo" : `window ${windowHours}h`})`);
    console.log(`  ready in ${ms} ms; ${f.projects.length} projects, ${f.agents.length} agents` +
      (s ? `; ${s.filesLoaded}/${s.filesScanned} files loaded, ${Math.round((s.bytesRead ?? 0) / 1048576)} MB read` : ""));
    if (flags.open) openBrowser(`http://127.0.0.1:${port}/`);
  });
  const shutdown = async () => {
    watcher?.stop();
    demo?.stop();
    store.stop();
    await srv.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

/** True when an AgentWorkroom server already answers on this port. */
async function alreadyRunning(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(800) });
    return r.ok && typeof (await r.json())?.uptimeS === "number";
  } catch {
    return false;
  }
}

/** <package>/web, found by walking up from src/ or dist/src/. */
function findWeb(here: string): string {
  let dir = here;
  for (let i = 0; i < 4; i++) {
    const p = path.join(dir, "web");
    if (fs.existsSync(path.join(p, "index.html"))) return p;
    dir = path.dirname(dir);
  }
  return path.resolve(here, "..", "..", "web");
}
