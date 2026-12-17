import fs from "node:fs";
import path from "node:path";
import type { Adapter, FileHandler } from "./adapters/adapter.js";
import type { Store } from "./store.js";
import { JsonlTail, type TailOptions, DEFAULT_TAIL_OPTIONS } from "./tail.js";
import type { SourceStatus } from "./types.js";

export interface WatcherOptions {
  windowHours: number;
  maxFiles: number;
  debounceMs: number;
  /** Poll interval for hot files (always on as a safety net; faster when fs.watch failed). */
  pollMs: number;
  /** Directory rescan for new files (discovery safety net). */
  rescanMs: number;
  maxJsonBytes: number;
  usePolling: boolean; // force polling (no fs.watch)
  tail: TailOptions;
}

export const DEFAULT_WATCHER_OPTIONS: WatcherOptions = {
  windowHours: 24,
  maxFiles: 4000,
  debounceMs: 60,
  pollMs: 3000,
  rescanMs: 30_000,
  maxJsonBytes: 32 << 20,
  usePolling: false,
  tail: DEFAULT_TAIL_OPTIONS,
};

interface Tracked {
  adapter: Adapter;
  handler: FileHandler;
  tail?: JsonlTail;
  jsonMtime: number;
  jsonSize: number;
  mtimeMs: number;
  file?: string;
}

interface RootState {
  adapter: Adapter;
  root: string;
  exists: boolean;
  watcher?: fs.FSWatcher;
  watchOk: boolean;
  note?: string;
}

export interface StartupReport {
  ms: number;
  scanMs: number;
  readMs: number;
  filesScanned: number;
  filesLoaded: number;
  bytesRead: number;
  records: number;
}

/** Discovers, watches and incrementally reads transcript files for all adapters. */
export class Watcher {
  readonly opts: WatcherOptions;
  readonly tracked = new Map<string, Tracked>();
  private roots: RootState[] = [];
  private pendingPaths = new Set<string>();
  private debounceTimer?: NodeJS.Timeout;
  private timers: NodeJS.Timeout[] = [];
  private knownOld = new Map<string, number>(); // path → mtime of files skipped as too old
  bytesRead = 0;
  records = 0;
  startup?: StartupReport;

  constructor(private readonly store: Store, private readonly adapters: Adapter[], opts: Partial<WatcherOptions> = {}) {
    this.opts = { ...DEFAULT_WATCHER_OPTIONS, ...opts, tail: { ...DEFAULT_TAIL_OPTIONS, ...(opts.tail ?? {}) } };
  }

  private cutoff(): number {
    return Date.now() - this.opts.windowHours * 3600_000;
  }

  /** Initial backfill (synchronous reads, sorted for parent-before-child linking). */
  async start(): Promise<StartupReport> {
    const t0 = performance.now();
    for (const a of this.adapters) a.init?.({ store: this.store });
    const found: { file: string; adapter: Adapter; mtimeMs: number }[] = [];
    let scanned = 0;
    for (const adapter of this.adapters) {
      for (const root of adapter.roots) {
        const rs: RootState = { adapter, root, exists: fs.existsSync(root), watchOk: false };
        this.roots.push(rs);
        if (!rs.exists) {
          rs.note = "root not found";
          continue;
        }
        await this.walk(root, adapter, (file, st) => {
          scanned++;
          if (st.mtimeMs >= this.cutoff()) found.push({ file, adapter, mtimeMs: st.mtimeMs });
          else this.knownOld.set(fileKey(file), st.mtimeMs);
        });
      }
    }
    const tScan = performance.now();
    found.sort((x, y) => x.mtimeMs - y.mtimeMs);
    const capped = found.slice(-this.opts.maxFiles); // newest N
    capped.sort((x, y) => (x.adapter.priority?.(x.file) ?? 0) - (y.adapter.priority?.(y.file) ?? 0) || x.mtimeMs - y.mtimeMs);
    const b0 = this.bytesRead;
    for (const f of capped) this.openAndRead(f.file, f.adapter);
    const tRead = performance.now();
    for (const rs of this.roots) if (rs.exists) this.watchRoot(rs);
    this.timers.push(setInterval(() => this.pollHot(), this.anyWatchFailed() ? Math.min(1000, this.opts.pollMs) : this.opts.pollMs));
    this.timers.push(setInterval(() => void this.rescan(), this.opts.rescanMs));
    for (const t of this.timers) t.unref();
    this.startup = {
      ms: Math.round(performance.now() - t0),
      scanMs: Math.round(tScan - t0),
      readMs: Math.round(tRead - tScan),
      filesScanned: scanned,
      filesLoaded: capped.length,
      bytesRead: this.bytesRead - b0,
      records: this.records,
    };
    return this.startup;
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const r of this.roots) r.watcher?.close();
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
  }

  private anyWatchFailed(): boolean {
    return this.roots.some((r) => r.exists && !r.watchOk);
  }

  private async walk(dir: string, adapter: Adapter, onFile: (file: string, st: fs.Stats) => void): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const files: string[] = [];
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (adapter.skipDir?.(e.name)) continue;
        await this.walk(p, adapter, onFile);
      } else if (e.isFile() && adapter.accepts(p)) files.push(p);
    }
    const stats = await Promise.all(files.map((f) => fs.promises.stat(f).catch(() => null)));
    stats.forEach((st, i) => st && onFile(files[i], st));
  }

  private watchRoot(rs: RootState): void {
    if (this.opts.usePolling) {
      rs.note = "polling (forced)";
      return;
    }
    try {
      rs.watcher = fs.watch(rs.root, { recursive: true, persistent: false }, (_ev, name) => {
        if (!name) return;
        const full = path.join(rs.root, name.toString());
        if (!rs.adapter.accepts(full)) return;
        this.schedule(full);
      });
      rs.watcher.on("error", () => {
        rs.watchOk = false;
        rs.note = "fs.watch error; polling fallback";
      });
      rs.watchOk = true;
    } catch (e) {
      rs.watchOk = false;
      rs.note = `fs.watch unavailable (${(e as Error).message}); polling fallback`;
    }
  }

  /** Debounced read of a path (coalesces bursts of fs events). */
  schedule(file: string): void {
    this.pendingPaths.add(file);
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      const paths = [...this.pendingPaths];
      this.pendingPaths.clear();
      for (const p of paths) this.poke(p);
    }, this.opts.debounceMs);
  }

  /** Read a file now (used by fs events and by hooks carrying transcript_path). */
  poke(file: string): void {
    const t = this.tracked.get(fileKey(file));
    if (t) {
      this.readTracked(file, t);
      return;
    }
    const adapter = this.adapters.find((a) => a.accepts(file) && a.roots.some((r) => isUnder(file, r)));
    if (!adapter) return;
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return;
    }
    if (!st.isFile()) return;
    this.knownOld.delete(fileKey(file));
    this.openAndRead(file, adapter);
  }

  private openAndRead(file: string, adapter: Adapter): void {
    let handler: FileHandler | null = null;
    try {
      handler = adapter.open(file, { store: this.store });
    } catch (e) {
      if (process.env.AGENTWORKROOM_DEBUG) console.error("[watcher] open failed", file, e);
    }
    if (!handler) return;
    const t: Tracked = { adapter, handler, jsonMtime: 0, jsonSize: -1, mtimeMs: 0 };
    if (handler.kind === "jsonl") t.tail = new JsonlTail(file, this.opts.tail, handler.skipLine ? (p) => handler!.skipLine!(p) : undefined);
    t.file = file;
    this.tracked.set(fileKey(file), t);
    this.readTracked(file, t);
    if (this.tracked.size > this.opts.maxFiles) this.evictFiles();
  }

  private readTracked(file: string, t: Tracked): void {
    if (t.tail) {
      const r = t.tail.read((rec) => {
        this.records++;
        t.handler.onRecord?.(rec);
      });
      if (r.truncated) {
        try {
          t.handler.onTruncate?.();
        } catch { /* ignore */ }
      }
      this.bytesRead += r.bytes;
      t.mtimeMs = t.tail.mtimeMs;
      return;
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return;
    }
    t.mtimeMs = st.mtimeMs;
    if (st.mtimeMs === t.jsonMtime && st.size === t.jsonSize) return;
    if (st.size > this.opts.maxJsonBytes) return;
    let doc: unknown;
    try {
      const text = fs.readFileSync(file, "utf8");
      this.bytesRead += st.size;
      doc = JSON.parse(text);
    } catch {
      return; // mid-rewrite or malformed: retry on next change
    }
    t.jsonMtime = st.mtimeMs;
    t.jsonSize = st.size;
    this.records++;
    try {
      t.handler.onJson?.(doc);
    } catch (e) {
      if (process.env.AGENTWORKROOM_DEBUG) console.error("[watcher] json handler failed", file, e);
    }
  }

  /** Safety net for missed fs events: stat recently-active files and read if they grew. */
  private pollHot(): void {
    const hot = Date.now() - 15 * 60_000;
    for (const t of this.tracked.values()) {
      const file = t.file!;
      if (t.mtimeMs < hot) continue;
      let st: fs.Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (t.tail ? st.size !== t.tail.offset : st.mtimeMs !== t.jsonMtime) this.readTracked(file, t);
    }
  }

  /** Safety net for missed creations; also re-checks old files when fs.watch is unavailable. */
  private async rescan(): Promise<void> {
    const cutoff = this.cutoff();
    const recheckOld = this.anyWatchFailed();
    for (const rs of this.roots) {
      if (!rs.exists) {
        rs.exists = fs.existsSync(rs.root);
        if (rs.exists) {
          rs.note = undefined;
          this.watchRoot(rs);
        } else continue;
      }
      await this.walk(rs.root, rs.adapter, (file, st) => {
        const k = fileKey(file);
        if (this.tracked.has(k)) return;
        const old = this.knownOld.get(k);
        if (old !== undefined && (!recheckOld || old === st.mtimeMs)) return;
        if (st.mtimeMs >= cutoff) {
          this.knownOld.delete(k);
          this.openAndRead(file, rs.adapter);
        } else this.knownOld.set(k, st.mtimeMs);
      });
    }
    // drop tail state for files that fell out of the window (their agents are evicted too)
    for (const [file, t] of this.tracked) {
      if (t.mtimeMs && t.mtimeMs < cutoff) {
        this.tracked.delete(file);
        this.knownOld.set(file, t.mtimeMs);
      }
    }
  }

  private evictFiles(): void {
    const order = [...this.tracked.entries()].sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
    const excess = this.tracked.size - this.opts.maxFiles;
    for (let i = 0; i < excess; i++) {
      this.tracked.delete(order[i][0]);
      this.knownOld.set(order[i][0], order[i][1].mtimeMs);
    }
  }

  sources(): SourceStatus[] {
    const counts = new Map<Adapter, number>();
    for (const t of this.tracked.values()) counts.set(t.adapter, (counts.get(t.adapter) ?? 0) + 1);
    return this.roots.map((r) => {
      const s: SourceStatus = {
        vendor: r.adapter.vendor,
        root: r.root,
        ok: r.exists,
        filesWatched: r.exists ? this.countUnder(r.root) : 0,
      };
      const note = r.note ?? (r.exists ? (r.watchOk ? "fs.watch + polling" : undefined) : undefined);
      if (note) s.note = note;
      return s;
    });
  }

  private countUnder(root: string): number {
    let n = 0;
    for (const t of this.tracked.values()) if (isUnder(t.file!, root)) n++;
    return n;
  }
}

/** Canonical map key for a file path (Windows paths are case-insensitive). */
export function fileKey(p: string): string {
  const r = path.resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

function isUnder(file: string, root: string): boolean {
  const f = file.toLowerCase().replace(/\\/g, "/");
  const r = root.toLowerCase().replace(/\\/g, "/").replace(/\/$/, "");
  return f.startsWith(r + "/");
}
