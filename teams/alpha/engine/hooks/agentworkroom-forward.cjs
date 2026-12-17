#!/usr/bin/env node
// AgentWorkroom hook forwarder (installed by `agentworkroom install-hooks`).
// Reads the Claude Code hook JSON from stdin and POSTs it to the local AgentWorkroom
// server. Fail-open by design: it prints nothing, always exits 0, and gives up after
// at most ~1 s, so a stopped server can never block or alter the agent.
"use strict";
const http = require("http");

const hardStop = setTimeout(() => process.exit(0), 1000);
const done = () => {
  clearTimeout(hardStop);
  process.exit(0);
};

let port = Number(process.env.AGENTWORKROOM_PORT) || 4777;
const i = process.argv.indexOf("--port");
if (i > 0 && Number(process.argv[i + 1])) port = Number(process.argv[i + 1]);

const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("error", done);
process.stdin.on("end", () => {
  try {
    const body = Buffer.concat(chunks);
    if (!body.length) return done();
    const req = http.request(
      { host: "127.0.0.1", port, path: "/hook/claude", method: "POST", timeout: 800,
        headers: { "content-type": "application/json", "content-length": body.length } },
      (res) => {
        res.resume();
        res.on("end", done);
        res.on("error", done);
      },
    );
    req.on("timeout", () => { req.destroy(); done(); });
    req.on("error", done);
    req.end(body);
  } catch {
    done();
  }
});
