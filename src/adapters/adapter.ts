import type { Store } from "../store.js";

/**
 * Vendor adapter contract. One file per vendor in src/adapters/. To add a vendor:
 *   1. implement Adapter (roots + accepts + open),
 *   2. register it in src/adapters/index.ts.
 * The watcher handles discovery, recency filtering, fs.watch/polling, byte-offset tailing,
 * partial lines and truncation; adapters only translate records into Store calls.
 */
export interface FileHandler {
  /** "jsonl": records delivered incrementally. "json": whole document re-delivered on change. */
  kind: "jsonl" | "json";
  onRecord?(rec: unknown): void;
  onJson?(doc: unknown): void;
  /** File shrank / was rewritten: drop derived state before records are replayed from 0. */
  onTruncate?(): void;
  /** Cheap pre-filter on the first 200 chars of a JSONL line; true = skip before JSON.parse. */
  skipLine?(prefix: string): boolean;
}

export interface AdapterContext {
  store: Store;
}

export interface Adapter {
  vendor: string;
  /** Absolute directories to watch recursively (missing ones are reported, not fatal). */
  roots: string[];
  /** Cheap path filter (called for every fs event). */
  accepts(file: string): boolean;
  /** Directory names to skip while scanning (e.g. tool output caches). */
  skipDir?(name: string): boolean;
  /** Lower first. Lets sessions load before their subagents on startup. */
  priority?(file: string): number;
  /** Create a handler for a file. Return null to ignore. */
  open(file: string, ctx: AdapterContext): FileHandler | null;
  /** Called once wiring is complete. */
  init?(ctx: AdapterContext): void;
}
