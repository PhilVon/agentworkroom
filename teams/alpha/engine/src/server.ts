import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { ingestClaudeHook } from "./hooks.js";
import type { Store } from "./store.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

const PLACEHOLDER = `<!doctype html><meta charset="utf-8"><title>AgentWorkroom engine</title>
<style>body{font:14px system-ui;margin:2rem;background:#111;color:#ddd}code{color:#9cf}pre{background:#1b1b1b;padding:1rem;max-height:70vh;overflow:auto}</style>
<h1>AgentWorkroom engine is running</h1>
<p>No UI found in <code>../web</code>. API: <a href="/api/floor">/api/floor</a> · <a href="/api/health">/api/health</a> · WebSocket <code>/ws</code></p>
<pre id="o">connecting…</pre>
<script>const o=document.getElementById('o');const ws=new WebSocket('ws://'+location.host+'/ws');let n=0;
ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.t==='snapshot'){o.textContent=m.floor.agents.map(a=>a.status.padEnd(13)+a.vendor.padEnd(7)+a.title).join('\\n')}else if(m.t==='stats'){document.title='AgentWorkroom · '+m.stats.agentsActive+' active'}};</script>`;

export interface ServerOpts {
  port: number;
  host: string;
  webDir: string;
}

const MAX_HOOK_BODY = 2 * 1024 * 1024;

export function startServer(store: Store, opts: ServerOpts): Promise<http.Server> {
  const webDir = path.resolve(opts.webDir);
  const hasWeb = fs.existsSync(path.join(webDir, "index.html"));

  const server = http.createServer((req, res) => {
    // DNS-rebinding guard: only answer requests addressed to the loopback host
    const host = String(req.headers.host ?? "").replace(/:\d+$/, "");
    if (host && !["127.0.0.1", "localhost", "[::1]"].includes(host)) {
      res.writeHead(403).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    try {
      if (req.method === "GET" && p === "/api/floor") return json(res, store.floor());
      if (req.method === "GET" && p === "/api/health") return json(res, store.health());
      if (req.method === "GET" && p.startsWith("/api/agents/")) {
        const id = decodeURIComponent(p.slice("/api/agents/".length));
        const d = store.detail(id);
        return d ? json(res, d) : json(res, { error: "not found" }, 404);
      }
      if (req.method === "POST" && p === "/hook/claude") return hook(req, res, store);
      if (req.method === "GET" || req.method === "HEAD") return serveStatic(res, webDir, hasWeb, p);
      res.writeHead(405).end();
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const host = String(req.headers.host ?? "").replace(/:\d+$/, "");
    if (url.pathname !== "/ws" || (host && !["127.0.0.1", "localhost", "[::1]"].includes(host))) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onClient(ws, store));
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => resolve(server));
  });
}

function onClient(ws: WebSocket, store: Store): void {
  ws.send(JSON.stringify({ t: "snapshot", floor: store.floor() }));
  const unsub = store.subscribe((msg) => {
    if (ws.readyState !== ws.OPEN) return;
    // a slow client gets dropped rather than buffering unboundedly
    if (ws.bufferedAmount > 8 * 1024 * 1024) {
      ws.terminate();
      return;
    }
    ws.send(JSON.stringify(msg));
  });
  ws.on("close", unsub);
  ws.on("error", unsub);
}

function json(res: http.ServerResponse, body: unknown, status = 200): void {
  const s = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(s);
}

function hook(req: http.IncomingMessage, res: http.ServerResponse, store: Store): void {
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (c: Buffer) => {
    size += c.length;
    if (size <= MAX_HOOK_BODY) chunks.push(c);
  });
  req.on("end", () => {
    try {
      if (size <= MAX_HOOK_BODY) ingestClaudeHook(store, JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      /* malformed hook payloads are ignored */
    }
    res.writeHead(204).end();
  });
  req.on("error", () => {
    if (!res.headersSent) res.writeHead(204).end();
  });
}

function serveStatic(res: http.ServerResponse, webDir: string, hasWeb: boolean, p: string): void {
  if (!hasWeb) {
    if (p === "/" || p === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PLACEHOLDER);
    } else res.writeHead(404).end();
    return;
  }
  let rel = decodeURIComponent(p);
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.resolve(webDir, "." + rel);
  if (!file.startsWith(webDir)) {
    res.writeHead(403).end();
    return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-cache" });
    fs.createReadStream(file).pipe(res);
  });
}
