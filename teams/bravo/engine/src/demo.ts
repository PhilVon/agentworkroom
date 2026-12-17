import type { AgentRec, Store } from "./store.js";

/** Synthetic feed: fake projects/agents that change every second. No real data is read. */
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
const AGENT_TYPES = ["general-purpose", "Explore", "Plan", "code-reviewer"];
const VENDORS = ["claude", "claude", "claude", "codex", "gemini"];
const MODELS: Record<string, string[]> = {
  claude: ["claude-opus-4-1", "claude-sonnet-4-5"], codex: ["gpt-5-codex"], gemini: ["gemini-2.5-pro"],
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
    a.contextLimit = vendor === "codex" ? 272000 : undefined;
    if (vendor === "claude") a.costUSD = 0;
    this.store.prompt(rec, a.title, ts);
    return rec;
  }

  private tick(): void {
    const ts = new Date().toISOString();
    const s = this.store;
    for (const rec of [...s.agents.values()]) {
      if (rec.a.status === "done") {
        if (rec.a.kind === "subagent" && Math.random() < 0.15) s.removeAgent(rec.a.id);
        continue;
      }
      const r = Math.random();
      if (r < 0.25) continue;
      const a = rec.a;
      if (rec.pending.size) {
        const id = [...rec.pending.keys()][0];
        s.toolEnd(rec, id, ts, Math.random() < 0.06, undefined);
      } else if (r < 0.55) {
        const [name, inp] = pick(TOOLS);
        s.toolStart(rec, `t${Math.random()}`, name, inp(), ts);
        if (name === "Edit") s.fileTouched(rec, `${rec.cwd}/${(inp() as { file_path: string }).file_path}`);
      } else if (r < 0.7) {
        s.text(rec, pick(TEXTS), ts);
      } else if (r < 0.78) {
        s.thinking(rec, "Considering the approach", ts);
      } else if (r < 0.84) {
        s.turnEnd(rec, ts);
      } else if (r < 0.88 && a.kind === "session" && a.status === "waiting_user") {
        s.prompt(rec, pick(PROMPTS), ts);
      } else if (r < 0.9 && a.kind === "session" && a.vendor === "claude") {
        this.spawnSub(rec, ts);
      } else if (r < 0.905) {
        s.compact(rec, "compacted 180000 → 40000 tokens (auto)", ts);
      }
      const inTok = 200 + Math.floor(Math.random() * 3000);
      s.addTokens(rec, { input: inTok, output: Math.floor(Math.random() * 800), cacheRead: inTok * 8, cacheWrite: Math.floor(inTok / 3), thinking: Math.floor(Math.random() * 300) }, ts);
      a.contextTokens = Math.min((a.contextTokens ?? 20000) + inTok, 190000);
      if (a.costUSD !== undefined) a.costUSD = Math.round((a.costUSD + inTok * 0.000004) * 10000) / 10000;
    }
    // occasionally a whole new session appears, keeping the floor lively but bounded
    if (Math.random() < 0.03 && s.agents.size < 40) this.spawnSession(pick(PROJECTS), ts);
  }

  private spawnSub(parent: AgentRec, ts: string): void {
    const aid = Math.random().toString(16).slice(2, 12);
    const type = pick(AGENT_TYPES);
    const id = `${parent.a.id}:${aid}`;
    const rec = this.store.getOrCreate({ id, vendor: parent.a.vendor, kind: "subagent", sessionId: parent.a.sessionId, parentId: parent.a.id, ts, via: "transcript" });
    this.store.setCwd(rec, parent.cwd, { inheritProjectId: parent.a.projectId });
    rec.a.agentType = type;
    rec.a.description = pick(["Search for usages", "Review the diff", "Plan the migration", "Explore test layout"]);
    rec.a.title = rec.a.description;
    rec.a.model = parent.a.model;
    this.store.toolStart(parent, `agent-${aid}`, "Agent", { description: rec.a.description, subagent_type: type }, ts);
    this.store.event(parent, "subagent_start", rec.a.description, ts, "Agent");
    this.store.prompt(rec, rec.a.description, ts);
  }
}
