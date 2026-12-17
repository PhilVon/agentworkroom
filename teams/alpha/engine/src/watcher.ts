import * as fs from "node:fs";
import * as path from "node:path";
import type { Adapter } from "./adapters/adapter.js";

export interface WatchOpts {
  /** how often known files are re-checked (safety net / polling mode) */
  pollMs: number;
  /** how often roots are rescanned for new files */
  rescanMs: number;
  /** disable fs.watch entirely (forces polling) */
  noWatch?: boolean;
}

/**
 * fs.watch(recursive) per adapter root (native on Windows/macOS), debounced per path.
 * A slow poll of known files plus a periodic rescan cover missed events and platforms
 * where recursive watch is unavailable; if fs.watch fails the poll speeds up.
 */
export class Watcher {
  private watchers: fs.FSWatcher[] = [];
  private timers: NodeJS.Timeout[] = [];
  private pending = new Map<string, { adapter: Adapter; timer: NodeJS.Timeout }>();
  readonly mode = new Map<string, "watch" | "poll">();

  constructor(
    private adapters: Adapter[],
    private opts: WatchOpts,
  ) {}

  start(): void {
    for (const a of this.adapters) {
      let ok = false;
      if (!this.opts.noWatch && fs.existsSync(a.root)) {
        try {
          const w = fs.watch(a.root, { recursive: true, persistent: true }, (_ev, filename) => {
            if (!filename) {
              this.pollAdapter(a);
              return;
            }
            const f = String(filename);
            if (!/\.(jsonl|json)$/.test(f)) return;
            this.schedule(a, path.join(a.root, f));
          });
          w.on("error", () => {
            this.mode.set(a.vendor, "poll");
            try {
              w.close();
            } catch {
              /* already closed */
            }
          });
          this.watchers.push(w);
          ok = true;
        } catch {
          ok = false;
        }
      }
      this.mode.set(a.vendor, ok ? "watch" : "poll");
    }
    // safety-net poll of known files: fast when any adapter is in poll mode
    const t1 = setInterval(() => {
      for (const a of this.adapters) if (this.mode.get(a.vendor) === "poll") this.pollAdapter(a);
    }, this.opts.pollMs);
    const t2 = setInterval(() => {
      for (const a of this.adapters) if (this.mode.get(a.vendor) === "watch") this.pollAdapter(a);
    }, Math.max(this.opts.pollMs * 5, 5000));
    const t3 = setInterval(() => {
      for (const a of this.adapters) safe(() => a.scan());
    }, this.opts.rescanMs);
    this.timers.push(t1, t2, t3);
    for (const t of this.timers) t.unref?.();
  }

  private schedule(a: Adapter, file: string): void {
    const p = this.pending.get(file);
    if (p) return; // already queued; the read picks up everything appended so far
    const timer = setTimeout(() => {
      this.pending.delete(file);
      safe(() => a.onFile(file));
    }, 40);
    this.pending.set(file, { adapter: a, timer });
  }

  private pollAdapter(a: Adapter): void {
    safe(() => (a as Adapter & { poll?: () => void }).poll?.());
  }

  stop(): void {
    for (const w of this.watchers) safe(() => w.close());
    for (const t of this.timers) clearInterval(t);
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.watchers = [];
    this.timers = [];
    this.pending.clear();
  }
}

function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    /* a failing adapter must not take the server down */
  }
}
