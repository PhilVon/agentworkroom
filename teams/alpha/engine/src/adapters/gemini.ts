import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AgentState, clip } from "../agent.js";
import type { Store } from "../store.js";
import { firstLine, normPath, parseTs, projectFromCwd, textOf, toolWrittenFile } from "../util.js";
import type { Adapter } from "./adapter.js";

interface FileEntry {
  mtimeMs: number;
  size: number;
  agentId?: string;
}

/**
 * Gemini CLI: ~/.gemini/tmp/<projectHash>/chats/session-*.json. Each file is rewritten
 * whole on update, so a change means: re-parse and rebuild that agent.
 */
export class GeminiAdapter implements Adapter {
  readonly vendor = "gemini";
  private files = new Map<string, FileEntry>();
  private hashToPath = new Map<string, string>();
  private hashedCandidates = new Set<string>();

  constructor(
    private store: Store,
    readonly root: string,
    private windowMs: number,
  ) {}

  filesWatched(): number {
    return this.files.size;
  }

  poll(): void {
    for (const f of [...this.files.keys()]) this.onFile(f);
  }

  scan(): void {
    const cutoff = Date.now() - this.windowMs;
    let hashes: string[] = [];
    try {
      hashes = fs.readdirSync(this.root);
    } catch {
      return;
    }
    for (const h of hashes) {
      const chats = path.join(this.root, h, "chats");
      let list: string[] = [];
      try {
        list = fs.readdirSync(chats);
      } catch {
        continue;
      }
      for (const f of list) {
        if (!/^session-.*\.json$/.test(f)) continue;
        const fp = path.join(chats, f);
        try {
          if (fs.statSync(fp).mtimeMs >= cutoff) this.onFile(fp);
        } catch {
          /* vanished */
        }
      }
    }
  }

  onFile(file: string): void {
    const n = normPath(file);
    if (!/\/chats\/session-[^/]*\.json$/.test(n)) return;
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return;
    }
    const prev = this.files.get(n);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return;
    let doc: any;
    try {
      doc = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return; // mid-rewrite or malformed: try again on the next change
    }
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.messages)) return;
    const entry: FileEntry = { mtimeMs: st.mtimeMs, size: st.size, agentId: prev?.agentId };
    this.files.set(n, entry);
    const hash = n.split("/").slice(-3, -2)[0] ?? "";
    this.rebuild(entry, doc, String(doc.projectHash ?? hash));
  }

  /** Rebuild the agent from a whole session document. Exposed for tests. */
  rebuild(entry: { agentId?: string }, doc: any, projectHash: string): AgentState {
    const sessionId = String(doc.sessionId ?? "unknown");
    const id = `gemini:${sessionId}`;
    const old = this.store.agents.get(id);
    const lastSeq = old?.events.length ? old.events[old.events.length - 1]!.ts : undefined;
    if (old) this.store.agents.delete(id);
    entry.agentId = id;
    const startTs = parseTs(doc.startTime, Date.now());
    const a = this.store.getOrCreate({ id, vendor: "gemini", kind: "session", sessionId, ts: startTs });
    a.fromTranscript = true;
    if (old) {
      a.hook = old.hook;
      a.lastEff = old.lastEff;
    }
    const proj = this.resolveProject(projectHash);
    a.projectId = proj.id;
    this.store.setProjectPath(proj.id, proj.path);
    if (typeof doc.summary === "string" && doc.summary.trim()) a.customTitle = clip(doc.summary, 80);
    a.replaying = true;
    for (const m of doc.messages) {
      try {
        this.handle(a, m);
      } catch {
        /* never crash on one message */
      }
    }
    a.replaying = false;
    // broadcast only events newer than what clients already had
    if (lastSeq) for (const ev of a.events) if (ev.ts > lastSeq) this.store.broadcast({ t: "event", event: ev });
    a.touch(parseTs(doc.lastUpdated, a.lastActivity));
    return a;
  }

  private handle(a: AgentState, m: any): void {
    if (!m || typeof m !== "object") return;
    const ts = parseTs(m.timestamp, a.lastActivity);
    a.touch(ts);
    const text = typeof m.content === "string" ? m.content : textOf(m.content);
    switch (m.type) {
      case "user": {
        const c = clip(text);
        a.counts.turns++;
        if (c) {
          a.lastUserPrompt = c;
          if (!a.firstPrompt) a.firstPrompt = c;
        }
        a.event("prompt", c ?? "(prompt)", ts);
        a.setBase("thinking", ts);
        break;
      }
      case "gemini": {
        if (typeof m.model === "string") a.model = m.model;
        const t = m.tokens;
        if (t && typeof t === "object") {
          const cached = num(t.cached);
          a.setUsage(String(m.id ?? ts), {
            input: Math.max(0, num(t.input) - cached),
            cacheRead: cached,
            cacheWrite: 0,
            output: num(t.output),
            thinking: num(t.thoughts),
          }, ts);
          if (num(t.input) > 0) a.contextTokens = num(t.input);
        }
        if (Array.isArray(m.thoughts)) for (const th of m.thoughts) a.event("thinking", firstLine(th?.subject ?? th?.description ?? "thinking", 200), parseTs(th?.timestamp, ts));
        const c = clip(text);
        if (c) {
          a.lastText = c;
          a.event("text", c, ts);
        }
        let awaiting = false;
        let errored = false;
        if (Array.isArray(m.toolCalls)) {
          for (const tc of m.toolCalls) {
            if (!tc || typeof tc !== "object") continue;
            const id = String(tc.id ?? `${ts}-${tc.name}`);
            const name = String(tc.name ?? "tool");
            const tts = parseTs(tc.timestamp, ts);
            a.toolStart(id, name, tc.args, tts);
            const wf = toolWrittenFile(name, tc.args);
            if (wf) a.addFile(wf);
            const st = String(tc.status ?? "");
            if (st === "success" || st === "error" || st === "cancelled") {
              a.toolEnd(id, st === "error", tts);
              if (st === "error") errored = true;
            } else if (st === "awaiting_approval") awaiting = true;
          }
        }
        if (awaiting) a.setBase("waiting_user", ts, "approval requested");
        else if (a.outstanding.size) a.setBase("tool", ts);
        else if (errored) a.setBase("error", ts, "tool failed");
        else if (Array.isArray(m.toolCalls) && m.toolCalls.length) a.setBase("thinking", ts);
        else {
          a.setBase("waiting_user", ts, "turn ended");
          a.event("turn_end", "turn ended", ts);
        }
        break;
      }
      case "error":
        a.counts.errors++;
        a.setBase("error", ts, firstLine(text, 120) || "error");
        a.event("status", `error: ${firstLine(text, 120)}`, ts);
        break;
      default:
        break; // info / unknown
    }
  }

  private resolveProject(hash: string): { id: string; path: string } {
    const known = this.lookupHash(hash);
    if (known) {
      const { projectId } = projectFromCwd(known);
      return { id: projectId, path: projectId };
    }
    return { id: `gemini-unknown:${hash.slice(0, 12)}`, path: `Unknown project (${hash.slice(0, 8)}…)` };
  }

  private lookupHash(hash: string): string | undefined {
    if (this.hashToPath.has(hash)) return this.hashToPath.get(hash);
    // newer Gemini CLI versions drop the root next to the chats
    for (const f of [".project_root", "project_root"]) {
      try {
        const p = fs.readFileSync(path.join(this.root, hash, f), "utf8").trim();
        if (p) {
          this.hashToPath.set(hash, p);
          return p;
        }
      } catch {
        /* absent */
      }
    }
    for (const c of this.candidates()) {
      if (this.hashedCandidates.has(c)) continue;
      this.hashedCandidates.add(c);
      for (const v of variants(c)) this.hashToPath.set(sha256(v), c);
    }
    return this.hashToPath.get(hash);
  }

  private candidates(): string[] {
    const out = new Set<string>(this.store.knownCwds);
    const home = os.homedir();
    out.add(home);
    const roots = [home, path.join(home, "Documents"), path.join(home, "source", "repos"), path.join(home, "projects"), "D:\\Development", "C:\\Development", "D:\\", "C:\\dev"];
    for (const r of roots) {
      out.add(r);
      try {
        for (const e of fs.readdirSync(r, { withFileTypes: true })) if (e.isDirectory()) out.add(path.join(r, e.name));
      } catch {
        /* absent */
      }
    }
    return [...out];
  }
}

function variants(p: string): string[] {
  const s = new Set<string>([p, p.replace(/\//g, "\\"), p.replace(/\\/g, "/")]);
  for (const v of [...s]) {
    if (/^[a-z]:/.test(v)) s.add(v[0]!.toUpperCase() + v.slice(1));
    if (/^[A-Z]:/.test(v)) s.add(v[0]!.toLowerCase() + v.slice(1));
  }
  return [...s];
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
