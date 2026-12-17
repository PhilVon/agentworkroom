import * as fs from "node:fs";

const CHUNK = 1 << 20; // 1 MiB
const NL = 0x0a;

export interface TailResult {
  /** bytes consumed this call */
  bytes: number;
  /** the file shrank or was replaced: caller should discard state derived from it */
  reset: boolean;
  /** complete lines delivered */
  lines: number;
  /** stopped at maxBytes with more data still to read */
  more?: boolean;
}

/**
 * Incremental JSONL reader. Keeps a byte offset and an unterminated trailing fragment,
 * so only appended bytes are ever read, and a half-written last line is held back until
 * its newline arrives. Detects truncation (size < offset) and replacement (inode change).
 */
export class Tailer {
  offset = 0;
  private partial: Buffer | null = null;
  private ino: number | bigint | undefined;

  constructor(
    readonly path: string,
    /** cheap pre-filter on the first ≤ 200 bytes of a line; return true to skip parsing it */
    private readonly skip?: (prefix: string) => boolean,
  ) {}

  /** Read everything appended since the last call, delivering complete lines. */
  read(onLine: (line: string) => void, maxBytes = Infinity): TailResult {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.path);
    } catch {
      return { bytes: 0, reset: false, lines: 0 };
    }
    let reset = false;
    if (this.ino !== undefined && st.ino !== 0 && this.ino !== st.ino) reset = true;
    if (st.size < this.offset) reset = true;
    this.ino = st.ino;
    if (reset) {
      this.offset = 0;
      this.partial = null;
    }
    if (st.size === this.offset) return { bytes: 0, reset, lines: 0 };

    let fd: number;
    try {
      fd = fs.openSync(this.path, "r");
    } catch {
      return { bytes: 0, reset, lines: 0 };
    }
    let bytes = 0;
    let lines = 0;
    let more = false;
    const buf = Buffer.allocUnsafe(CHUNK);
    try {
      for (;;) {
        const n = fs.readSync(fd, buf, 0, CHUNK, this.offset);
        if (n <= 0) break;
        this.offset += n;
        bytes += n;
        let data = buf.subarray(0, n);
        if (this.partial) {
          data = Buffer.concat([this.partial, data]);
          this.partial = null;
        }
        let start = 0;
        for (;;) {
          const nl = data.indexOf(NL, start);
          if (nl < 0) break;
          let end = nl;
          if (end > start && data[end - 1] === 0x0d) end--; // CRLF
          if (end > start) {
            lines++;
            this.deliver(data, start, end, onLine);
          }
          start = nl + 1;
        }
        if (start < data.length) this.partial = Buffer.from(data.subarray(start));
        if (n < CHUNK) break;
        if (bytes >= maxBytes) {
          more = this.offset < st.size;
          break;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return more ? { bytes, reset, lines, more } : { bytes, reset, lines };
  }

  private deliver(data: Buffer, start: number, end: number, onLine: (line: string) => void): void {
    if (this.skip) {
      const prefix = data.toString("utf8", start, Math.min(end, start + 200));
      if (this.skip(prefix)) return;
    }
    try {
      onLine(data.toString("utf8", start, end));
    } catch {
      /* a consumer error on one line must never stop the tail */
    }
  }

  /** Bytes held back because their line is not yet terminated (for tests/diagnostics). */
  pendingBytes(): number {
    return this.partial?.length ?? 0;
  }
}

/** Parse a JSONL line; malformed lines yield undefined. */
export function parseLine(line: string): any {
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
}
