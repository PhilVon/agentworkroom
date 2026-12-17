#!/usr/bin/env node
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Adapter } from "./adapters/adapter.js";
import { ClaudeAdapter } from "./adapters/claude.js";
import { CodexAdapter } from "./adapters/codex.js";
import { GeminiAdapter } from "./adapters/gemini.js";
import { startDemo } from "./demo.js";
import { installHooks, uninstallHooks } from "./installHooks.js";
import { startServer } from "./server.js";
import { Store, DEFAULT_STORE_OPTS } from "./store.js";
import { Watcher } from "./watcher.js";

const HELP = `AgentWorkroom engine (Team ALPHA)

Usage:
  agentworkroom [options]                 start the server (default 127.0.0.1:4777)
  agentworkroom install-hooks [opts]      merge the hook forwarder into Claude Code settings
  agentworkroom uninstall-hooks [opts]    remove it again

Server options:
  --port <n>            port (env AGENTWORKROOM_PORT, default 4777)
  --demo                synthetic feed instead of real transcripts
  --window-hours <h>    recency window for loading/showing agents (default 24)
  --idle-after <s>      waiting_user/error → idle after s seconds quiet (default 120)
  --thinking-stale <s>  thinking → idle after s seconds quiet (default 600)
  --tool-stale <s>      outstanding tool → idle after s seconds quiet (default 1800)
  --poll-ms <n>         polling interval for the fallback watcher (default 1000)
  --no-watch            disable fs.watch, poll only
  --claude-root <dir>   default ~/.claude/projects
  --codex-root <dir>    default ~/.codex/sessions
  --gemini-root <dir>   default ~/.gemini/tmp
  --web <dir>           static UI dir (default ../web next to the engine)

Hook options:
  --settings <path>     settings file (default ~/.claude/settings.json)
  --port <n>            port the forwarder posts to
  --extended            also register SubagentStart, PermissionRequest, PostToolUseFailure
`;

function parseArgs(argv: string[]): { cmd?: string; flags: Record<string, string | true> } {
  const flags: Record<string, string | true> = {};
  let cmd: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2) as [string, string | undefined];
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) flags[k] = argv[++i]!;
      else flags[k] = true;
    } else if (!cmd) cmd = a;
  }
  return { cmd, flags };
}

function numFlag(f: Record<string, string | true>, k: string, d: number): number {
  const v = f[k];
  if (v === undefined || v === true) return d;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) {
    console.error(`invalid --${k}: ${v}`);
    process.exit(2);
  }
  return n;
}

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || flags.h || cmd === "help") {
    console.log(HELP);
    return;
  }
  const port = numFlag(flags, "port", Number(process.env.AGENTWORKROOM_PORT) || 4777);

  if (cmd === "install-hooks" || cmd === "uninstall-hooks") {
    const settingsPath = typeof flags.settings === "string" ? path.resolve(flags.settings) : undefined;
    try {
      const r = cmd === "install-hooks" ? installHooks({ settingsPath, port, extended: !!flags.extended }) : uninstallHooks({ settingsPath });
      console.log(`${cmd}: ${r.settingsPath}`);
      for (const m of r.messages) console.log(`  ${m}`);
    } catch (e) {
      console.error(`${cmd} failed, nothing was written: ${(e as Error).message}`);
      process.exit(1);
    }
    return;
  }
  if (cmd) {
    console.error(`unknown command: ${cmd}\n\n${HELP}`);
    process.exit(2);
  }

  const windowHours = numFlag(flags, "window-hours", DEFAULT_STORE_OPTS.windowHours);
  const store = new Store({
    windowHours,
    idleAfterS: numFlag(flags, "idle-after", DEFAULT_STORE_OPTS.idleAfterS),
    thinkingStaleS: numFlag(flags, "thinking-stale", DEFAULT_STORE_OPTS.thinkingStaleS),
    toolStaleS: numFlag(flags, "tool-stale", DEFAULT_STORE_OPTS.toolStaleS),
  });
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webDir = typeof flags.web === "string" ? path.resolve(flags.web) : path.resolve(here, "..", "..", "..", "web");
  const t0 = Date.now();
  let watcher: Watcher | undefined;

  if (flags.demo) {
    startDemo(store);
    store.sources = [{ vendor: "demo", root: "(synthetic)", ok: true, filesWatched: 0, note: "demo feed" }];
  } else {
    const home = os.homedir();
    const windowMs = windowHours * 3600_000;
    const adapters: Adapter[] = [
      new ClaudeAdapter(store, typeof flags["claude-root"] === "string" ? flags["claude-root"] : path.join(home, ".claude", "projects"), windowMs),
      new CodexAdapter(store, typeof flags["codex-root"] === "string" ? flags["codex-root"] : path.join(home, ".codex", "sessions"), windowMs),
      new GeminiAdapter(store, typeof flags["gemini-root"] === "string" ? flags["gemini-root"] : path.join(home, ".gemini", "tmp"), windowMs),
    ];
    for (const a of adapters) {
      const t = Date.now();
      try {
        a.scan();
      } catch (e) {
        console.error(`[${a.vendor}] scan failed: ${(e as Error).message}`);
      }
      console.log(`[${a.vendor}] ${a.filesWatched()} files loaded in ${Date.now() - t} ms`);
    }
    store.relink();
    watcher = new Watcher(adapters, { pollMs: numFlag(flags, "poll-ms", 1000), rescanMs: 30_000, noWatch: !!flags["no-watch"] });
    watcher.start();
    const fs = await import("node:fs");
    const refreshSources = () => {
      store.sources = adapters.map((a) => {
        const ok = fs.existsSync(a.root);
        const s: { vendor: string; root: string; ok: boolean; filesWatched: number; note?: string } = { vendor: a.vendor, root: a.root, ok, filesWatched: a.filesWatched() };
        const notes: string[] = [];
        if (!ok) notes.push("root not found");
        else notes.push(watcher!.mode.get(a.vendor) === "watch" ? "fs.watch + poll safety net" : "polling");
        if (a instanceof CodexAdapter && a.compressedSkipped) notes.push(`${a.compressedSkipped} archived .zst rollouts skipped`);
        s.note = notes.join("; ");
        return s;
      });
    };
    refreshSources();
    setInterval(refreshSources, 10_000).unref();
  }

  store.start();
  store.flush();
  const server = await startServer(store, { port, host: "127.0.0.1", webDir });
  const f = store.floor();
  console.log(
    `AgentWorkroom engine on http://127.0.0.1:${port}/  (${f.agents.length} agents, ${f.projects.length} projects, ready in ${Date.now() - t0} ms${flags.demo ? ", DEMO" : ""})`,
  );
  const shutdown = () => {
    watcher?.stop();
    store.stop();
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error(e instanceof Error && (e as NodeJS.ErrnoException).code === "EADDRINUSE" ? `port already in use: ${(e as Error).message}` : e);
  process.exit(1);
});
