import path from "node:path";

/** Fixed-capacity ring buffer (O(1) push, bounded memory). */
export class Ring<T> {
  private buf: (T | undefined)[];
  private start = 0;
  private len = 0;
  constructor(readonly capacity: number) {
    this.buf = new Array(capacity);
  }
  push(v: T): void {
    if (this.len < this.capacity) {
      this.buf[(this.start + this.len) % this.capacity] = v;
      this.len++;
    } else {
      this.buf[this.start] = v;
      this.start = (this.start + 1) % this.capacity;
    }
  }
  get size(): number {
    return this.len;
  }
  toArray(): T[] {
    const out: T[] = new Array(this.len);
    for (let i = 0; i < this.len; i++) out[i] = this.buf[(this.start + i) % this.capacity] as T;
    return out;
  }
  clear(): void {
    this.buf = new Array(this.capacity);
    this.start = 0;
    this.len = 0;
  }
}

/** Map with LRU eviction by insertion/touch order. */
export class LruMap<K, V> extends Map<K, V> {
  constructor(readonly max: number) {
    super();
  }
  override set(k: K, v: V): this {
    if (super.has(k)) super.delete(k);
    super.set(k, v);
    if (this.size > this.max) {
      const first = this.keys().next();
      if (!first.done) super.delete(first.value);
    }
    return this;
  }
}

/** Collapse whitespace to one line and cap length (adds an ellipsis when cut). */
export function oneLine(s: unknown, max = 200): string {
  if (s === undefined || s === null) return "";
  let t = typeof s === "string" ? s : String(s);
  if (t.length > max * 4) t = t.slice(0, max * 4); // avoid regex over huge strings
  t = t.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

export function firstLine(s: unknown, max = 200): string {
  if (typeof s !== "string") return oneLine(s, max);
  const nl = s.search(/\S/);
  const body = nl > 0 ? s.slice(nl) : s;
  const end = body.indexOf("\n");
  return oneLine(end >= 0 ? body.slice(0, end) : body, max);
}

/** Contract project id: normalised absolute cwd (lower-case drive, forward slashes, no trailing slash). */
export function normalizePath(p: string): string {
  let s = p.replace(/\\/g, "/");
  if (/^[A-Za-z]:/.test(s)) s = s[0].toLowerCase() + s.slice(1);
  if (s.length > 1 && s.endsWith("/") && !/^[a-z]:\/$/.test(s)) s = s.slice(0, -1);
  return s;
}

const WORKTREE_RE = /^(.*?)[\\/]\.(?:claude|codex)[\\/]worktrees[\\/][^\\/]+(?:[\\/].*)?$/i;

/** Resolve a cwd to its project root; folds `<repo>/.claude/worktrees/<name>` into `<repo>`. */
export function projectRootOf(cwd: string): { root: string; worktree?: string } {
  const m = WORKTREE_RE.exec(cwd);
  if (m && m[1]) return { root: m[1], worktree: cwd };
  return { root: cwd };
}

export function baseName(p: string): string {
  const s = p.replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i >= 0 ? s.slice(i + 1) || s : s;
}

/** Project-relative path with forward slashes; absolute (normalised) when outside the project. */
export function relPath(file: string, cwd?: string): string {
  if (!file) return "";
  const f = normalizePath(file);
  if (cwd) {
    const c = normalizePath(cwd);
    if (f.toLowerCase().startsWith(c.toLowerCase() + "/")) return f.slice(c.length + 1);
  }
  return f;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** Tool argument summary per contract conventions. Works across vendors (input shape sniffed). */
export function summarizeTool(name: string, input: unknown, cwd?: string): string {
  const inp: Record<string, unknown> =
    input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const n = name || "";
  if (n.startsWith("mcp__")) {
    const parts = n.slice(5).split("__");
    const tool = parts.pop() ?? "";
    return oneLine(`${parts.join("__")} › ${tool}`);
  }
  const lower = n.toLowerCase();
  // shell-like
  if (lower === "bash" || lower === "powershell" || lower === "run_shell_command" || lower === "shell" ||
      lower === "local_shell" || lower === "exec_command" || lower === "exec") {
    let cmd: unknown = inp.command ?? inp.cmd ?? inp.script;
    if (Array.isArray(cmd)) cmd = cmd.join(" ");
    if (typeof input === "string") cmd = input;
    return firstLine(cmd ?? "");
  }
  const filePath = str(inp.file_path) ?? str(inp.notebook_path) ?? str(inp.absolute_path) ?? str(inp.path);
  if (["read", "edit", "write", "multiedit", "notebookedit", "read_file", "write_file", "replace", "read_many_files"].includes(lower) && filePath) {
    return oneLine(relPath(filePath, cwd));
  }
  if (lower === "grep" || lower === "glob" || lower === "search_file_content" || lower === "glob_tool") {
    return oneLine(str(inp.pattern) ?? str(inp.query) ?? "");
  }
  if (lower === "agent" || lower === "task") {
    return oneLine(str(inp.description) ?? str(inp.subagent_type) ?? "");
  }
  if (lower === "webfetch" || lower === "web_fetch") return oneLine(str(inp.url) ?? str(inp.prompt) ?? "");
  if (lower === "websearch" || lower === "web_search" || lower === "google_web_search") return oneLine(str(inp.query) ?? "");
  if (lower === "apply_patch") {
    const text = typeof input === "string" ? input : str(inp.input) ?? str(inp.patch) ?? "";
    const files = patchFiles(text);
    return oneLine(files.map((f) => relPath(f, cwd)).join(", "));
  }
  if (typeof input === "string") return firstLine(input);
  if (filePath) return oneLine(relPath(filePath, cwd));
  const firstStr = Object.values(inp).find((v) => typeof v === "string");
  return firstLine(firstStr ?? "");
}

/** Files named in a Codex apply_patch envelope. */
export function patchFiles(text: string): string[] {
  const out: string[] = [];
  const re = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) && out.length < 20) out.push(m[1].trim());
  return out;
}

export function isoOf(ts: unknown, fallback?: string): string {
  if (typeof ts === "string" && ts.length >= 10) {
    const d = Date.parse(ts);
    if (!Number.isNaN(d)) return new Date(d).toISOString();
  }
  if (typeof ts === "number" && Number.isFinite(ts)) {
    return new Date(ts < 1e12 ? ts * 1000 : ts).toISOString();
  }
  return fallback ?? new Date().toISOString();
}

export function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function joinPath(...p: string[]): string {
  return path.join(...p);
}
