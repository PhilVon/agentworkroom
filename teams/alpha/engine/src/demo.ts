import type { AgentState } from "./agent.js";
import type { Store } from "./store.js";

/**
 * Synthetic feed for UI development and screenshots (`--demo`). Everything here is
 * invented: projects, agents, prompts and file names. Agents move through a realistic
 * state machine (prompt → thinking → tool → … → turn end) once a second, spawn and
 * finish subagents, hit the odd error and compaction, and some sit idle.
 */
const PROJECTS = ["acme-api", "pixel-forge", "orbit-dashboard", "docs-site", "ml-pipeline", "mobile-app"];
const FILES = ["src/index.ts", "src/server.ts", "src/routes/users.ts", "README.md", "package.json", "src/lib/cache.ts", "test/api.test.ts", "web/app.js", "web/styles.css", "scripts/build.mjs"];
const COMMANDS = ["npm test", "git status", "npm run build", "rg TODO src", "node scripts/build.mjs", "git diff --stat", "npx tsc --noEmit"];
const PROMPTS = ["Add pagination to the users endpoint", "Why is the build failing on CI?", "Refactor the cache layer to use an LRU", "Write tests for the auth middleware", "Tidy up the README install section", "Profile the slow dashboard query"];
const TEXTS = ["I'll start by reading the relevant files.", "The failing test is caused by a stale fixture; fixing it now.", "Done — all 42 tests pass.", "I found two call sites that need updating.", "Here's a summary of the changes."];
const SUBTYPES: [string, string][] = [["Explore", "Find all cache call sites"], ["general-purpose", "Investigate flaky test"], ["Plan", "Design the pagination API"], ["code-reviewer", "Review the auth changes"]];
const MODELS: Record<string, string[]> = { claude: ["claude-opus-4-1", "claude-sonnet-4-5"], codex: ["gpt-5-codex"], gemini: ["gemini-2.5-pro"] };

let rnd = 42;
function rand(): number {
  rnd = (rnd * 1103515245 + 12345) & 0x7fffffff;
  return rnd / 0x7fffffff;
}
function pick<T>(xs: T[]): T {
  return xs[Math.floor(rand() * xs.length)]!;
}

export function startDemo(store: Store): () => void {
  const now = store.now();
  let n = 0;
  let msg = 0;
  const live: AgentState[] = [];

  const mk = (vendor: string, project: string, kind: "session" | "subagent", parent?: AgentState, sub?: [string, string]): AgentState => {
    n++;
    const sessionId = parent ? parent.sessionId : `demo${n.toString(16).padStart(4, "0")}-0000-4000-8000-${n.toString().padStart(12, "0")}`;
    const id = parent ? `${parent.id}:a${n.toString(16).padStart(6, "0")}` : `${vendor}:${sessionId}`;
    const a = store.getOrCreate({ id, vendor, kind, sessionId, parentId: parent?.id, ts: now - Math.floor(rand() * 3600_000) });
    a.touch(a.startedAt);
    a.projectId = `d:/demo/${project}`;
    store.setProjectPath(a.projectId, a.projectId);
    a.model = pick(MODELS[vendor] ?? ["model"]);
    a.effort = vendor === "claude" ? pick(["medium", "high"]) : undefined;
    a.entrypoint = vendor === "claude" ? pick(["cli", "claude-desktop", "sdk"]) : vendor === "codex" ? "codex_cli_rs" : "gemini-cli";
    a.version = vendor === "claude" ? "2.1.0" : "1.0.0";
    a.permissionMode = pick(["default", "acceptEdits", "bypassPermissions"]);
    a.gitBranch = pick(["main", "feature/pagination", "fix/flaky-test"]);
    a.fromTranscript = true;
    a.fromHook = vendor === "claude" && rand() < 0.5;
    a.contextLimit = vendor === "gemini" ? 1_000_000 : vendor === "codex" ? 272_000 : 200_000;
    if (sub) {
      a.agentType = sub[0];
      a.description = sub[1];
      a.spawnDepth = 1;
    } else {
      a.firstPrompt = pick(PROMPTS);
      a.lastUserPrompt = a.firstPrompt;
      a.costUSD = Math.round(rand() * 400) / 100;
    }
    a.setBase("waiting_user", a.lastActivity, "turn ended");
    live.push(a);
    return a;
  };

  // a believable floor: several sessions per project, a few subagents, some long idle
  for (const p of PROJECTS) {
    const sessions = 1 + Math.floor(rand() * 3);
    for (let i = 0; i < sessions; i++) {
      const vendor = rand() < 0.7 ? "claude" : rand() < 0.6 ? "codex" : "gemini";
      const s = mk(vendor, p, "session");
      if (rand() < 0.3) {
        // long idle desk
        s.lastActivity = now - (300 + Math.floor(rand() * 3000)) * 1000;
        s.setBase("waiting_user", s.lastActivity, "turn ended");
      } else {
        s.lastActivity = now;
        prompt(s, now);
      }
    }
  }

  function prompt(a: AgentState, t: number): void {
    a.counts.turns++;
    a.lastUserPrompt = pick(PROMPTS);
    a.event("prompt", a.lastUserPrompt, t);
    a.setBase("thinking", t);
    a.touch(t);
  }

  function usage(a: AgentState, t: number): void {
    const ctx = Math.min((a.contextTokens ?? 20_000) + Math.floor(rand() * 6000), (a.contextLimit ?? 200_000) * 0.95);
    a.contextTokens = Math.floor(ctx);
    a.setUsage(`msg_demo_${++msg}`, { input: 5 + Math.floor(rand() * 50), output: 50 + Math.floor(rand() * 900), cacheRead: a.contextTokens, cacheWrite: Math.floor(rand() * 3000), thinking: Math.floor(rand() * 400) }, t);
    if (a.costUSD !== undefined) a.costUSD = Math.round((a.costUSD + rand() * 0.05) * 10000) / 10000;
  }

  function step(): void {
    const t = store.now();
    for (const a of [...live]) {
      const s = a.base.status;
      if (a.endedAt !== undefined) continue;
      if (t - a.lastActivity > 120_000 && rand() > 0.02) continue; // idle desks mostly stay idle
      const r = rand();
      if (s === "waiting_user") {
        if (a.kind === "session" && r < 0.12) prompt(a, t);
      } else if (s === "thinking" || s === "error") {
        usage(a, t);
        a.touch(t);
        if (r < 0.45) {
          const tool = pick(["Read", "Edit", "Bash", "Grep", "Write", "WebSearch", "mcp__github__search_issues"]);
          const input =
            tool === "Bash" ? { command: pick(COMMANDS) }
            : tool === "Grep" ? { pattern: pick(["TODO", "cache\\.get", "export function"]) }
            : tool === "WebSearch" ? { query: "node fs.watch recursive windows" }
            : tool.startsWith("mcp__") ? { query: "flaky test" }
            : { file_path: `${a.projectId}/${pick(FILES)}` };
          const id = `toolu_demo_${++msg}`;
          a.toolStart(id, tool, input, t);
          if (tool === "Edit" || tool === "Write") a.addFile(input.file_path!);
          a.setBase("tool", t);
        } else if (r < 0.48 && a.kind === "session" && a.childIds.size < 3) {
          const sub = pick(SUBTYPES);
          const id = `toolu_demo_${++msg}`;
          a.toolStart(id, "Agent", { description: sub[1], subagent_type: sub[0] }, t);
          a.counts.subagents++;
          a.event("subagent_start", `${sub[0]}: ${sub[1]}`, t, "Agent");
          const child = mk(a.vendor, a.projectId.split("/").pop()!, "subagent", a, sub);
          child.parentToolUseId = id;
          a.toolUseToChild.set(id, child.id);
          a.childIds.add(child.id);
          child.startedAt = t;
          prompt(child, t);
          a.setBase("tool", t);
        } else if (r < 0.62) {
          a.lastText = pick(TEXTS);
          a.event("text", a.lastText, t);
          a.event("turn_end", "turn ended", t);
          if (a.kind === "subagent") {
            a.setBase("done", t, "final answer returned");
            a.endedAt = t;
            const p = a.parentId ? store.agents.get(a.parentId) : undefined;
            if (p) {
              p.event("subagent_end", `${a.agentType} finished: ${a.description}`, t, "Agent");
              if (a.parentToolUseId) p.toolEnd(a.parentToolUseId, false, t);
              p.setBase(p.outstanding.size ? "tool" : "thinking", t);
            }
          } else a.setBase("waiting_user", t, "turn ended");
        } else if (r < 0.63) {
          a.counts.compactions++;
          a.event("compact", `context compacted (auto): ${Math.round((a.contextTokens ?? 0) / 1000)}k → 18k`, t);
          a.contextTokens = 18_000;
        }
      } else if (s === "tool") {
        a.touch(t);
        const o = a.latestOutstanding();
        if (!o) a.setBase("thinking", t);
        else if (o.name !== "Agent" && r < 0.55) {
          const err = rand() < 0.08;
          a.toolEnd(o.id, err, t, err ? "exit code 1" : undefined);
          a.setBase(a.outstanding.size ? "tool" : err ? "error" : "thinking", t, err ? `${o.name} failed` : undefined);
        } else if (o.name !== "Agent" && r < 0.6 && a.vendor === "claude") {
          a.hook = { status: "waiting_user", ts: t, detail: "permission prompt" };
          a.event("hook", "Notification: permission prompt", t);
        }
      }
      // permission prompts clear after a few seconds
      if (a.hook && a.hook.status === "waiting_user" && t - a.hook.ts > 4000) {
        a.hook = undefined;
        a.setBase(a.base.status, t);
      }
    }
    // finished subagents leave after a while; keep the floor from growing without bound
    for (const a of [...live]) {
      if (a.endedAt !== undefined && t - a.endedAt > 90_000) {
        live.splice(live.indexOf(a), 1);
        store.agents.delete(a.id);
        const p = a.parentId ? store.agents.get(a.parentId) : undefined;
        p?.childIds.delete(a.id);
      }
    }
  }

  const timer = setInterval(step, 1000);
  timer.unref?.();
  return () => clearInterval(timer);
}
