import * as path from "node:path";

/** Normalised absolute path: forward slashes, lower-case drive letter, no trailing slash. */
export function normPath(p: string): string {
  if (!p) return "";
  let s = p.replace(/\\/g, "/");
  if (/^[A-Za-z]:/.test(s)) s = s[0]!.toLowerCase() + s.slice(1);
  if (s.length > 1 && s.endsWith("/") && !/^[a-z]:\/$/.test(s)) s = s.slice(0, -1);
  return s;
}

/**
 * Split a cwd into the project root and an optional worktree path. Claude desktop
 * worktrees live under `<repo>/.claude/worktrees/<name>`; agents working there belong
 * to `<repo>`'s cubicle block.
 */
export function projectFromCwd(cwd: string): { projectId: string; worktree?: string } {
  const n = normPath(cwd);
  const m = /^(.*?)\/\.(?:claude|codex|git)\/worktrees\/[^/]+/i.exec(n);
  if (m && m[1]) return { projectId: m[1], worktree: n };
  return { projectId: n };
}

export function baseName(p: string): string {
  const n = normPath(p);
  const b = n.split("/").filter(Boolean).pop();
  return b || n || "unknown";
}

/** First line, whitespace collapsed, truncated with an ellipsis. */
export function oneLine(s: unknown, max = 200): string {
  if (s == null) return "";
  let str = typeof s === "string" ? s : JSON.stringify(s);
  str = str.replace(/\s+/g, " ").trim();
  if (str.length > max) str = str.slice(0, max - 1) + "…";
  return str;
}

export function firstLine(s: unknown, max = 200): string {
  if (typeof s !== "string") return oneLine(s, max);
  const line = s.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
  const more = s.trim().includes("\n") ? " …" : "";
  return oneLine(line + more, max);
}

/** Project-relative path if inside the project, else the normalised absolute path. */
export function relPath(file: string, projectId: string): string {
  const f = normPath(file);
  if (!projectId) return f;
  const root = projectId.endsWith("/") ? projectId : projectId + "/";
  if (f.toLowerCase().startsWith(root.toLowerCase())) return f.slice(root.length);
  return f;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length ? v : undefined;
}

/**
 * Tool argument summary following the contract conventions:
 * Bash → command first line; Read/Edit/Write → project-relative path; Grep/Glob → pattern;
 * Agent/Task → description; WebFetch/WebSearch → url/query; MCP → "server › tool".
 */
export function toolSummary(name: string, input: unknown, projectId = ""): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const p = (v: unknown) => (typeof v === "string" ? relPath(v, projectId) : "");
  if (name.startsWith("mcp__")) {
    const parts = name.split("__");
    const server = parts[1] ?? "mcp";
    const tool = parts.slice(2).join("__") || "?";
    const arg = str(i.url) ?? str(i.query) ?? str(i.path) ?? str(i.command) ?? str(i.action) ?? str(i.text);
    return oneLine(`${server} › ${tool}${arg ? " · " + arg : ""}`);
  }
  switch (name) {
    case "Bash":
    case "PowerShell":
    case "BashOutput":
    case "shell":
    case "exec":
    case "exec_command":
    case "run_shell_command": {
      const c = i.command ?? i.cmd ?? (typeof input === "string" ? input : undefined);
      if (Array.isArray(c)) return firstLine(c.join(" "));
      return firstLine(c ?? i.description ?? "");
    }
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
    case "NotebookRead":
    case "read_file":
    case "write_file":
    case "replace":
    case "edit":
      return oneLine(p(i.file_path ?? i.notebook_path ?? i.path ?? i.absolute_path));
    case "Grep":
    case "Glob":
    case "search_file_content":
    case "glob":
      return oneLine(`${i.pattern ?? ""}${i.path ? " in " + p(i.path) : ""}`);
    case "Agent":
    case "Task":
      return oneLine(i.description ?? i.subagent_type ?? i.prompt ?? "");
    case "WebFetch":
    case "web_fetch":
      return oneLine(i.url ?? i.prompt ?? "");
    case "WebSearch":
    case "google_web_search":
      return oneLine(i.query ?? "");
    case "Skill":
      return oneLine(i.skill ?? i.name ?? "");
    case "TodoWrite":
      return Array.isArray(i.todos) ? `${i.todos.length} todos` : "";
    case "SendMessage":
      return oneLine(i.to ?? i.agent ?? i.recipient ?? "");
    case "ToolSearch":
      return oneLine(i.query ?? "");
    case "Monitor":
    case "TaskStop":
      return oneLine(i.description ?? i.taskId ?? i.task_id ?? "");
    case "AskUserQuestion":
      return "asking the user a question";
    case "apply_patch": {
      const s = typeof input === "string" ? input : String(i.input ?? i.patch ?? "");
      const m = /\*\*\* (?:Update|Add|Delete) File: (.+)/.exec(s);
      return m ? p(m[1]!.trim()) : "patch";
    }
    default: {
      const v =
        str(i.file_path) ?? str(i.path) ?? str(i.command) ?? str(i.url) ?? str(i.query) ??
        str(i.pattern) ?? str(i.description) ?? str(i.name);
      if (v) return oneLine(v.includes("/") || v.includes("\\") ? p(v) : v);
      if (typeof input === "string") return firstLine(input);
      return "";
    }
  }
}

/** File path a tool writes to (for filesTouched), if any. */
export function toolWrittenFile(name: string, input: unknown): string | undefined {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  switch (name) {
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "write_file":
    case "replace":
    case "edit":
      return str(i.file_path) ?? str(i.path) ?? str(i.absolute_path);
    case "NotebookEdit":
      return str(i.notebook_path);
    default:
      return undefined;
  }
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function parseTs(v: unknown, fallback: number): number {
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
  }
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  return fallback;
}

export function joinPath(...p: string[]): string {
  return path.join(...p);
}

/** Text content from a message `content` (string or blocks). */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const out: string[] = [];
    for (const b of content) {
      if (b && typeof b === "object" && (b as any).type === "text" && typeof (b as any).text === "string") out.push((b as any).text);
      else if (b && typeof b === "object" && (b as any).type === "input_text" && typeof (b as any).text === "string") out.push((b as any).text);
      else if (b && typeof b === "object" && (b as any).type === "output_text" && typeof (b as any).text === "string") out.push((b as any).text);
    }
    return out.join("\n");
  }
  return "";
}
