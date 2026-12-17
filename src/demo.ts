import type { AgentRec, Store } from "./store.js";

/** Synthetic feed (--demo): fake projects/agents that change every second. No real data is read. */
const PROJECTS = [
  "C:/work/orbital-api", "C:/work/pixel-forge", "D:/src/ledger-sync", "D:/src/weather-kit", "C:/work/atlas-docs", "D:/src/tiny-compiler",
];
const TOOLS: [string, () => unknown][] = [
  ["Bash", () => ({ command: pick(["npm test", "git status", "pnpm build", "cargo check", "pytest -q", "ls -la src"]) })],
  ["Read", () => ({ file_path: pick(["src/index.ts", "README.md", "src/lib/parser.ts", "package.json"]) })],
  ["Edit", () => ({ file_path: pick(["src/app.ts", "src/routes/users.ts", "test/app.test.ts", "docs/guide.md"]) })],
  ["Grep", () => ({ pattern: pick(["TODO", "export function", "useState", "fetch\\("]) })],
  ["WebSearch", () => ({ query: pick(["node stream backpressure", "css container queries", "sqlite wal mode"]) })],
  ["mcp__github__create_issue", () => ({ title: "demo" })],
];
const PROMPTS = ["Add pagination to the users endpoint", "Fix the flaky parser test", "Refactor the cache layer", "Write docs for the CLI", "Investigate slow startup"];
const TEXTS = ["Looking at the test output now.", "The failure comes from an off-by-one in the tokenizer.", "Updated the handler and added a regression test.", "Build passes; summarising changes."];
const THOUGHTS = ["Weighing two approaches", "Checking the call sites first", "The cache key ignores the locale"];
const AGENT_TYPES = ["general-purpose", "Explore", "Plan", "code-reviewer"];
const VENDORS = ["claude", "claude", "claude", "codex", "gemini"];
const MODELS: Record<string, string[]> = {
  claude: ["claude-opus-4-5", "claude-sonnet-4-5"], codex: ["gpt-5-codex"], gemini: ["gemini-2.5-pro"],
};

function pick<T>(a: T[]): T {
  return a[Math.floor(Math.random() * a.length)];
}

export class Demo {
  private timer?: NodeJS.Timeout;
  private n = 0;
  constructor(private store: Store) {}

  start(): void {
    const now = new Date().toISOString();
    PROJECTS.forEach((proj, pi) => {
      const sessions = 1 + (pi % 3);
      for (let s = 0; s < sessions; s++) this.spawnSession(proj, now);
    });
    // a few ticks up front so tickers, feeds and timelines have content immediately
    for (let i = 0; i < 6; i++) this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private spawnSession(proj: string, ts: string): AgentRec {
    const vendor = pick(VENDORS);
    const sid = `demo-${(++this.n).toString(16).padStart(4, "0")}-${Math.random().toString(16).slice(2, 10)}`;
    const rec = this.store.getOrCreate({ id: `${vendor}:${sid}`, vendor, kind: "session", sessionId: sid, ts, via: "transcript" });
    this.store.setCwd(rec, proj);
    const a = rec.a;
    a.title = pick(PROMPTS);
    a.model = pick(MODELS[vendor]);
    a.effort = pick(["low", "medium", "high"]);
    a.entrypoint = vendor === "claude" ? pick(["cli", "claude-desktop", "sdk-ts"]) : vendor === "codex" ? "codex_cli_rs" : "gemini-cli";
    a.version = vendor === "claude" ? "2.1.0" : "0.9.0";
    a.permissionMode = pick(["default", "acceptEdits", "plan"]);
    a.gitBranch = pick(["main", "feature/paging", "fix/parser"]);
    a.contextLimit = vendor === "codex" ? 272000 : vendor === "gemini" ? 1_048_576 : 200_000;
    a.contextLimitSource = vendor === "claude" ? "default" : "vendor";
    if (vendor === "claude") a.costUSD = 0;
    this.store.prompt(rec, a.title, ts);
    return rec;
  }

  private childOf(rec: AgentRec, callId: string): AgentRec | undefined {
    const cid = rec.toolUseToChild.get(callId);
    return cid ? this.store.get(cid) : undefined;
  }

  private tick(): void {
    const ts = new Date().toISOString();
    const s = this.store;
    for (const rec of [...s.agents.values()]) {
      const a = rec.a;
      if (a.status === "done") {
        if (a.kind === "subagent" && Math.random() < 0.12) s.removeAgent(a.id);
        continue;
      }
      const r = Math.random();
      if (r < 0.25) continue;
      if (rec.pending.size) {
        const [id, p] = [...rec.pending.entries()][0];
        if (p.name === "Agent") {
          // a synchronous subagent launch returns when the child is done
          const child = this.childOf(rec, id);
          if (!child || child.a.status === "done" || !s.get(child.a.id)) s.toolEnd(rec, id, ts, false, "subagent returned");
          continue;
        }
        if (a.status === "waiting_user") {
          if (r < 0.45) s.toolEnd(rec, id, ts, false); // permission granted
          continue;
        }
        if (r < 0.32 && a.kind === "session") {
          s.waiting(rec, ts, "permission", `permission prompt for ${p.name}`);
          continue;
        }
        s.toolEnd(rec, id, ts, Math.random() < 0.06, Math.random() < 0.06 ? "exit code 1" : undefined);
      } else if (a.status === "waiting_user") {
        if (r < 0.4 && a.kind === "session") s.prompt(rec, pick(PROMPTS), ts);
        continue;
      } else if (r < 0.55) {
        const [name, inp] = pick(TOOLS);
        s.toolStart(rec, `t${Math.random()}`, name, inp(), ts);
      } else if (r < 0.7) {
        s.text(rec, pick(TEXTS), ts);
      } else if (r < 0.78) {
        s.thinking(rec, pick(THOUGHTS), ts);
      } else if (r < 0.86) {
        s.turnEnd(rec, ts);
      } else if (r < 0.9 && a.kind === "session" && a.vendor === "claude") {
        this.spawnSub(rec, ts);
      } else if (r < 0.905) {
        s.compact(rec, "context compacted (auto): 180k → 40k", ts);
        a.contextTokens = 40000;
      }
      const inTok = 200 + Math.floor(Math.random() * 3000);
      s.addTokens(rec, { input: inTok, output: Math.floor(Math.random() * 800), cacheRead: inTok * 8, cacheWrite: Math.floor(inTok / 3), thinking: Math.floor(Math.random() * 300) }, ts);
      a.contextTokens = Math.min((a.contextTokens ?? 20000) + inTok, Math.round((a.contextLimit ?? 200000) * 0.95));
      if (a.costUSD !== undefined) a.costUSD = Math.round((a.costUSD + inTok * 0.000004) * 10000) / 10000;
    }
    // occasionally a whole new session appears, keeping the floor lively but bounded
    if (Math.random() < 0.03 && s.agents.size < 40) this.spawnSession(pick(PROJECTS), ts);
  }

  private spawnSub(parent: AgentRec, ts: string): void {
    const aid = Math.random().toString(16).slice(2, 12);
    const type = pick(AGENT_TYPES);
    const id = `${parent.a.id}:${aid}`;
    const desc = pick(["Search for usages", "Review the diff", "Plan the migration", "Explore test layout"]);
    const callId = `agent-${aid}`;
    this.store.toolStart(parent, callId, "Agent", { description: desc, subagent_type: type }, ts);
    this.store.event(parent, "subagent_start", `${type}: ${desc}`, ts, "Agent");
    const rec = this.store.getOrCreate({ id, vendor: parent.a.vendor, kind: "subagent", sessionId: parent.a.sessionId, parentId: parent.a.id, ts, via: "transcript" });
    this.store.setCwd(rec, parent.cwd, { inheritProjectId: parent.a.projectId });
    rec.a.agentType = type;
    rec.a.description = desc;
    rec.a.title = desc;
    rec.a.model = parent.a.model;
    rec.a.contextLimit = parent.a.contextLimit;
    rec.a.parentToolUseId = callId;
    this.store.linkChild(parent, id, callId);
    this.store.lineage(rec);
    this.store.prompt(rec, desc, ts);
  }
}
