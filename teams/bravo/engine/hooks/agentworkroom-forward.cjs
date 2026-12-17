#!/usr/bin/env node
// AgentWorkroom hook forwarder (fail-open). Reads the Claude Code hook JSON from stdin and POSTs it
// to the local AgentWorkroom server. Never prints, never blocks: hard exit after <= 1 s, exit code 0 always.
"use strict";
const http = require("http");

let port = Number(process.env.AGENTWORKROOM_PORT) || 4777;
const i = process.argv.indexOf("--port");
if (i > 0 && process.argv[i + 1]) port = Number(process.argv[i + 1]) || port;

const done = () => process.exit(0);
const hard = setTimeout(done, 1000);
hard.unref();

const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("error", done);
process.stdin.on("end", () => {
  const body = Buffer.concat(chunks);
  if (!body.length) return done();
  try {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/hook/claude", method: "POST", timeout: 800,
        headers: { "content-type": "application/json", "content-length": body.length } },
      (res) => { res.resume(); res.on("end", done); },
    );
    req.on("error", done);
    req.on("timeout", () => { req.destroy(); done(); });
    req.end(body);
  } catch {
    done();
  }
});
