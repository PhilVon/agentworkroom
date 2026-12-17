import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

export interface TailOptions {
  /** Bytes read per syscall. */
  chunkBytes: number;
  /** A single line longer than this is dropped (never buffered unbounded). */
  maxLineBytes: number;
  /** On first open, files bigger than this are read from (size - maxInitialBytes). */
  maxInitialBytes: number;
}

export const DEFAULT_TAIL_OPTIONS: TailOptions = {
  chunkBytes: 1 << 20,
  maxLineBytes: 16 << 20,
  maxInitialBytes: 64 << 20,
};

export interface TailResult {
  lines: number;
  bytes: number;
  truncated: boolean; // file shrank → caller should reset derived state
  skippedHead: boolean; // initial read started mid-file
}

/**
 * Incremental JSONL tailer by byte offset. Keeps an unterminated trailing line in `partial`
 * until its newline arrives, decodes UTF-8 safely across chunk boundaries, survives truncation.
 */
export class JsonlTail {
  offset = 0;
  size = 0;
  mtimeMs = 0;
  private partial = "";
  private dropping = false; // inside an oversize line: discard until next newline
  private decoder = new StringDecoder("utf8");
  private first = true;
  malformed = 0;
  skipped = 0;

  constructor(
    readonly file: string,
    private readonly opts: TailOptions = DEFAULT_TAIL_OPTIONS,
    /** cheap pre-filter on the first 200 chars of a line; return true to skip parsing it */
    private readonly skip?: (prefix: string) => boolean,
  ) {}

  /** Read new bytes and deliver each complete parsed record. Never throws for bad content. */
  read(onRecord: (rec: unknown) => void): TailResult {
    const res: TailResult = { lines: 0, bytes: 0, truncated: false, skippedHead: false };
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      return res;
    }
    if (st.size < this.offset) {
      res.truncated = true;
      this.offset = 0;
      this.partial = "";
      this.dropping = false;
      this.decoder = new StringDecoder("utf8");
    }
    this.mtimeMs = st.mtimeMs;
    this.size = st.size;
    if (st.size === this.offset) return res;
    if (this.first && st.size > this.opts.maxInitialBytes) {
      this.offset = st.size - this.opts.maxInitialBytes;
      this.dropping = true; // discard the partial first line
      res.skippedHead = true;
    }
    this.first = false;
    let fd: number;
    try {
      fd = fs.openSync(this.file, "r");
    } catch {
      return res;
    }
    try {
      const buf = Buffer.allocUnsafe(Math.min(this.opts.chunkBytes, Math.max(1, st.size - this.offset)));
      while (this.offset < st.size) {
        const want = Math.min(buf.length, st.size - this.offset);
        const n = fs.readSync(fd, buf, 0, want, this.offset);
        if (n <= 0) break;
        this.offset += n;
        res.bytes += n;
        res.lines += this.consume(this.decoder.write(buf.subarray(0, n)), onRecord);
      }
    } catch {
      // transient read error (file locked/rotating): retry on next poke
    } finally {
      fs.closeSync(fd);
    }
    return res;
  }

  private consume(text: string, onRecord: (rec: unknown) => void): number {
    let count = 0;
    let start = 0;
    for (;;) {
      const nl = text.indexOf("\n", start);
      if (nl < 0) break;
      let line = text.slice(start, nl);
      start = nl + 1;
      if (this.dropping) {
        this.dropping = false;
        this.partial = "";
        continue;
      }
      if (this.partial) {
        line = this.partial + line;
        this.partial = "";
      }
      if (this.emit(line, onRecord)) count++;
    }
    const rest = text.slice(start);
    if (rest && !this.dropping) {
      if (this.partial.length + rest.length > this.opts.maxLineBytes) {
        this.partial = "";
        this.dropping = true;
      } else this.partial += rest;
    }
    return count;
  }

  private emit(line: string, onRecord: (rec: unknown) => void): boolean {
    const t = line.trim();
    if (!t) return false;
    if (this.skip && this.skip(t.slice(0, 200))) {
      this.skipped++;
      return false;
    }
    let rec: unknown;
    try {
      rec = JSON.parse(t);
    } catch {
      this.malformed++;
      return false;
    }
    try {
      onRecord(rec);
    } catch (e) {
      this.malformed++;
      if (process.env.AGENTWORKROOM_DEBUG) console.error("[tail] handler error", this.file, e);
    }
    return true;
  }

  /** Bytes currently buffered for an unterminated line (for tests/diagnostics). */
  get pendingBytes(): number {
    return this.partial.length;
  }
}
