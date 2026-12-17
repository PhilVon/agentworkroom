import http from "node:http";

/**
 * `AgentWorkroom forward`: the packaged build's hook forwarder, the same contract as
 * hooks/agentworkroom-forward.cjs. Reads the Claude Code hook JSON on stdin and POSTs it to
 * the local server. Fail-open: never prints, always exits 0, hard exit after <= 1 s.
 */
export function runForward(port: number): void {
  const done = () => process.exit(0);
  setTimeout(done, 1000).unref();
  const chunks: Buffer[] = [];
  process.stdin.on("data", (c: Buffer) => chunks.push(c));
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
}
