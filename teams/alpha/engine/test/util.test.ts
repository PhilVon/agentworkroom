import { test } from "node:test";
import assert from "node:assert/strict";
import { normPath, projectFromCwd, toolSummary } from "../src/util.js";

test("normPath / projectFromCwd", () => {
  assert.equal(normPath("D:\\Development\\Foo\\"), "d:/Development/Foo");
  assert.deepEqual(projectFromCwd("D:\\Dev\\Repo\\.claude\\worktrees\\brave-otter"), { projectId: "d:/Dev/Repo", worktree: "d:/Dev/Repo/.claude/worktrees/brave-otter" });
  assert.deepEqual(projectFromCwd("/home/u/repo"), { projectId: "/home/u/repo" });
});

test("tool summary conventions", () => {
  const P = "d:/proj";
  assert.equal(toolSummary("Bash", { command: "git status\ngit diff" }, P), "git status …");
  assert.equal(toolSummary("Read", { file_path: "D:\\proj\\src\\x.ts" }, P), "src/x.ts");
  assert.equal(toolSummary("Edit", { file_path: "C:\\elsewhere\\y.ts" }, P), "c:/elsewhere/y.ts");
  assert.equal(toolSummary("Grep", { pattern: "TODO", path: "D:/proj/src" }, P), "TODO in src");
  assert.equal(toolSummary("Glob", { pattern: "**/*.md" }, P), "**/*.md");
  assert.equal(toolSummary("Agent", { description: "Audit deps", prompt: "long" }, P), "Audit deps");
  assert.equal(toolSummary("WebFetch", { url: "https://example.com/a" }, P), "https://example.com/a");
  assert.equal(toolSummary("WebSearch", { query: "node streams" }, P), "node streams");
  assert.equal(toolSummary("mcp__github__create_issue", { title: "x" }, P), "github › create_issue");
  assert.equal(toolSummary("Bash", { command: "x".repeat(500) }, P).length, 200);
  assert.equal(toolSummary("SomethingNew", 42 as any, P), "");
});
