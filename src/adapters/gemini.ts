import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentRec, Store } from "../store.js";
import { isoOf, num, oneLine } from "../util.js";
import type { Adapter, AdapterContext, FileHandler } from "./adapter.js";

/**
 * Gemini CLI: ~/.gemini/tmp/<projectHash>/chats/session-*.json — whole JSON document rewritten on update.
 * projectHash = sha256(project path as typed by the OS, e.g. "D:\\Development\\X"). Resolved by hashing cwds
 * learned from other vendors plus common roots; unresolved hashes get an "Unknown project" block.
 */
type R = Record<string, any>;

const RE_CHAT = /[\\/]([0-9a-f]{64})[\\/]chats[\\/]session-[^\\/]+\.json$/;
const PENDING = new Set(["scheduled", "validating", "executing", "awaiting_approval"]);

export function geminiHash(p: string): string {
  return crypto.createHash("sha256").update(p).digest("hex");
}

/** Variants a path might have been hashed as (Gemini uses the raw process cwd). */
function variants(p: string): string[] {
  const out = new Set<string>([p]);
  if (/^[a-zA-Z]:/.test(p)) {
    const win = p.replace(/\//g, "\\");
    out.add(win);
    out.add(win[0].toUpperCase() + win.slice(1));
    out.add(win[0].toLowerCase() + win.slice(1));
  }
  return [...out];
}

export class GeminiAdapter implements Adapter {
  vendor = "gemini";
  roots: string[];
  private hashToPath = new Map<string, string>();
  private unresolved = new Map<string, Set<AgentRec>>();
  private store?: Store;
  private scannedParents = new Set<string>();

  constructor(private readonly tmpRoot = path.join(os.homedir(), ".gemini", "tmp"), private readonly seedRoots: string[] = defaultSeeds()) {
    this.roots = [tmpRoot];
  }

  accepts(file: string): boolean {
    return RE_CHAT.test(file);
  }

  skipDir(name: string): boolean {
    return name === "bin" || name === "logs";
  }

  init(ctx: AdapterContext): void {
    this.store = ctx.store;
    for (const seed of this.seedRoots) {
      this.learn(seed);
      this.learnChildren(seed);
    }
    for (const cwd of ctx.store.knownCwds) this.onCwd(cwd);
    ctx.store.on("cwd", (cwd: string) => this.onCwd(cwd));
  }

  private onCwd(cwd: string): void {
    this.learn(cwd);
    if (this.unresolved.size) this.learnChildren(path.dirname(cwd)); // siblings of known projects
  }

  private learn(p: string): void {
    for (const v of variants(p)) {
      const h = geminiHash(v);
      if (this.hashToPath.has(h)) continue;
      this.hashToPath.set(h, v);
      const waiting = this.unresolved.get(h);
      if (waiting && this.store) {
        this.unresolved.delete(h);
        for (const rec of waiting) this.store.setCwd(rec, v);
      }
    }
  }

  private learnChildren(dir: string): void {
    if (this.scannedParents.has(dir)) return;
    this.scannedParents.add(dir);
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) this.learn(path.join(dir, e.name));
    } catch { /* ignore */ }
  }

  resolve(hash: string): string | undefined {
    const known = this.hashToPath.get(hash);
    if (known) return known;
    // newer Gemini CLI versions may drop a marker with the project root next to chats/
    try {
      const marker = path.join(this.tmpRoot, hash, ".project_root");
      const p = fs.readFileSync(marker, "utf8").trim();
      if (p && geminiHash(p) === hash) {
        this.hashToPath.set(hash, p);
        return p;
      }
    } catch { /* ignore */ }
    return undefined;
  }

  open(file: string, ctx: AdapterContext): FileHandler | null {
    const m = RE_CHAT.exec(file);
    if (!m) return null;
    const hash = m[1];
    const store = ctx.store;
    let rec: AgentRec | undefined;
    const seen = new Set<string>();
    return {
      kind: "json",
      onJson: (doc) => {
        const d = doc as R;
        if (!d || typeof d !== "object" || !Array.isArray(d.messages)) return;
        const sid = String(d.sessionId ?? path.basename(file, ".json"));
        const started = isoOf(d.startTime, isoOf(d.messages[0]?.timestamp));
        if (!rec || store.get(rec.a.id) !== rec) {
          rec = store.getOrCreate({ id: `gemini:${sid}`, vendor: "gemini", kind: "session", sessionId: sid, ts: started, via: "transcript" });
          rec.a.transcriptPath = file;
          seen.clear();
          const cwd = this.resolve(String(d.projectHash ?? hash));
          if (cwd) store.setCwd(rec, cwd);
          else {
            const h = String(d.projectHash ?? hash);
            store.assignProject(rec, `gemini-hash:${h}`, `Unknown project (${h.slice(0, 8)}…)`, "");
            let set = this.unresolved.get(h);
            if (!set) this.unresolved.set(h, (set = new Set()));
            set.add(rec);
          }
        }
        applyDoc(store, rec, d, seen);
      },
    };
  }
}

/** Rebuild aggregates from the whole document; emit events only for unseen messages. */
export function applyDoc(store: Store, rec: AgentRec, d: R, seen: Set<string>): void {
  const a = rec.a;
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 };
  const tools: Record<string, number> = {};
  let turns = 0, toolCalls = 0, errors = 0;
  let firstPrompt = "";
  let lastCtx = 0;
  const msgs: R[] = d.messages;
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue;
    const ts = isoOf(m.timestamp, a.lastActivity);
    const fresh = m.id === undefined || !seen.has(String(m.id));
    if (m.id !== undefined) seen.add(String(m.id));
    const text = typeof m.content === "string" ? m.content : "";
    if (m.type === "user") {
      turns++;
      if (!firstPrompt && text) firstPrompt = oneLine(text, 80);
      if (fresh) store.prompt(rec, text, ts, false);
    } else if (m.type === "gemini" || m.type === "model") {
      if (typeof m.model === "string") a.model = m.model;
      if (m.tokens) {
        const cached = num(m.tokens.cached);
        tokens.input += Math.max(0, num(m.tokens.input) - cached);
        tokens.cacheRead += cached;
        tokens.output += num(m.tokens.output);
        tokens.thinking += num(m.tokens.thoughts);
        if (num(m.tokens.input) > 0) lastCtx = num(m.tokens.input);
      }
      if (fresh && Array.isArray(m.thoughts) && m.thoughts.length) {
        const th = m.thoughts[m.thoughts.length - 1];
        store.thinking(rec, oneLine(th?.subject ?? th?.description ?? "", 160), ts);
      }
      for (const tc of Array.isArray(m.toolCalls) ? m.toolCalls : []) {
        if (!tc) continue;
        const name = String(tc.name ?? "tool");
        toolCalls++;
        tools[name] = (tools[name] ?? 0) + 1;
        if (tc.status === "error") errors++;
        if (fresh || !seen.has(`tc:${tc.id}`)) {
          seen.add(`tc:${tc.id}`);
          const tts = isoOf(tc.timestamp, ts);
          store.toolStart(rec, String(tc.id ?? ""), name, tc.args, tts);
          if (!PENDING.has(tc.status)) store.toolEnd(rec, String(tc.id ?? ""), tts, tc.status === "error" || tc.status === "cancelled");
        } else if (!PENDING.has(tc.status) && rec.pending.has(String(tc.id))) {
          store.toolEnd(rec, String(tc.id), isoOf(tc.timestamp, ts), tc.status === "error");
        }
      }
      if (fresh && text) store.text(rec, text, ts);
    } else if (m.type === "error") {
      errors++;
      if (fresh) store.event(rec, "status", `error: ${text}`, ts);
    }
    if (fresh) store.touch(rec, ts);
  }
  // authoritative aggregates from the document (toolStart incremented counters too; overwrite)
  store.setTokenTotals(rec, tokens, isoOf(d.lastUpdated, a.lastActivity));
  a.tools = tools;
  a.counts = { ...a.counts, turns, toolCalls, errors };
  if (lastCtx) a.contextTokens = lastCtx;
  (rec.x as R).firstPrompt = firstPrompt;
  const title = oneLine(firstPrompt || `gemini ${a.sessionId.slice(0, 8)}`, 120);
  if (a.title !== title) a.title = title;
  // status from the tail of the conversation
  const last = msgs[msgs.length - 1];
  const lastTs = isoOf(d.lastUpdated, a.lastActivity);
  if (last?.type === "user") store.setStatus(rec, "thinking", lastTs);
  else if (last?.type === "error") store.setStatus(rec, "error", lastTs, { detail: "error reply" });
  else if (last && (last.type === "gemini" || last.type === "model")) {
    const pend = (last.toolCalls ?? []).filter((t: R) => t && PENDING.has(t.status));
    if (pend.some((t: R) => t.status === "awaiting_approval")) store.setStatus(rec, "waiting_user", lastTs, { reason: "permission", detail: "tool awaiting approval" });
    else if (pend.length) store.setStatus(rec, "tool", lastTs);
    else if ((last.toolCalls ?? []).length && !last.content) store.setStatus(rec, "thinking", lastTs);
    else store.setStatus(rec, "waiting_user", lastTs, { reason: "turn_end", detail: "turn ended" });
  }
  store.touch(rec, lastTs);
  store.markDirty(rec);
}

function defaultSeeds(): string[] {
  const home = os.homedir();
  const seeds = [home, path.join(home, "Documents"), path.join(home, "source", "repos"), path.join(home, "projects")];
  for (const d of ["C:\\Development", "D:\\Development", "C:\\dev", "D:\\dev", "C:\\src", "D:\\src", "C:\\Projects", "D:\\Projects"]) {
    if (process.platform === "win32") seeds.push(d);
  }
  return seeds.filter((s) => {
    try {
      return fs.statSync(s).isDirectory();
    } catch {
      return false;
    }
  });
}
