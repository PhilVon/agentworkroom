import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { Store } from "./store.js";
import type { ServerMessage, SourceStatus } from "./types.js";
import { ingestClaudeHook } from "./hooks.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".txt": "text/plain; charset=utf-8", ".map": "application/json",
};

export interface ServerDeps {
  store: Store;
  port: number;
  host?: string;
  webDir: string;
  sources: () => SourceStatus[];
  poke?: (file: string) => void;
  extraHealth?: () => Record<string, unknown>;
}

const MAX_HOOK_BODY = 4 << 20;

/** Only same-machine browsers: blocks DNS-rebinding (Host) and cross-site pages (Origin). */
function hostOk(req: http.IncomingMessage): boolean {
  const h = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "";
}
function originOk(req: http.IncomingMessage): boolean {
  const o = req.headers.origin;
  if (!o) return true;
  try {
    const u = new URL(o);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

export function createServer(deps: ServerDeps): { server: http.Server; wss: WebSocketServer; close: () => Promise<void> } {
  const { store } = deps;
  const startedAt = Date.now();
  const webDir = path.resolve(deps.webDir);

  const json = (res: http.ServerResponse, code: number, body: unknown) => {
    const s = JSON.stringify(body);
    res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(s);
  };

  const server = http.createServer((req, res) => {
    if (!hostOk(req) || !originOk(req)) {
      res.writeHead(403).end("forbidden");
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    try {
      if (req.method === "GET" && p === "/api/floor") return json(res, 200, store.floor());
      if (req.method === "GET" && p.startsWith("/api/agents/")) {
        const id = decodeURIComponent(p.slice("/api/agents/".length));
        const d = store.detail(id);
        return d ? json(res, 200, d) : json(res, 404, { error: "not found" });
      }
      if (req.method === "GET" && p === "/api/health") {
        return json(res, 200, { ok: true, uptimeS: Math.round((Date.now() - startedAt) / 1000), sources: deps.sources(), ...(deps.extraHealth?.() ?? {}) });
      }
      if (req.method === "POST" && p === "/hook/claude") {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_HOOK_BODY) req.destroy();
          else chunks.push(c);
        });
        req.on("end", () => {
          try {
            ingestClaudeHook(store, JSON.parse(Buffer.concat(chunks).toString("utf8")), deps.poke);
          } catch { /* fail-open: never error back to the hook */ }
          res.writeHead(204).end();
        });
        return;
      }
      if (req.method === "GET" || req.method === "HEAD") return serveStatic(p, res, webDir, fs.existsSync(path.join(webDir, "index.html")));
      res.writeHead(405).end();
    } catch (e) {
      json(res, 500, { error: String((e as Error).message ?? e) });
    }
  });

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/ws" || !hostOk(req) || !originOk(req)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  wss.on("connection", (ws: WebSocket) => {
    ws.send(JSON.stringify({ t: "snapshot", floor: store.floor() } satisfies ServerMessage));
    ws.on("error", () => ws.terminate());
  });

  const onMsg = (m: ServerMessage) => {
    if (wss.clients.size === 0) return;
    const s = JSON.stringify(m);
    for (const c of wss.clients) {
      if (c.readyState !== 1) continue;
      if (c.bufferedAmount > 8 << 20) {
        c.terminate(); // slow consumer: drop rather than buffer unbounded; it can reconnect for a snapshot
        continue;
      }
      c.send(s);
    }
  };
  store.on("msg", onMsg);

  server.listen(deps.port, deps.host ?? "127.0.0.1");
  return {
    server,
    wss,
    close: () =>
      new Promise((resolve) => {
        store.off("msg", onMsg);
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

function serveStatic(p: string, res: http.ServerResponse, webDir: string, haveWeb: boolean): void {
  if (!haveWeb) {
    if (p === "/" || p === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PLACEHOLDER);
    } else res.writeHead(404).end("not found");
    return;
  }
  let rel = decodeURIComponent(p);
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.resolve(webDir, "." + rel);
  if (!file.startsWith(webDir + path.sep) && file !== webDir) {
    res.writeHead(403).end();
    return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream", "content-length": st.size, "cache-control": "no-cache" });
    fs.createReadStream(file).pipe(res);
  });
}

const PLACEHOLDER = `<!doctype html><html><head><meta charset="utf-8"><title>AgentWorkroom (engine)</title>
<style>body{font:14px system-ui;margin:2rem;background:#111;color:#ddd}h1{font-size:18px}td,th{padding:2px 8px;text-align:left}th{color:#888}
.thinking{color:#7cf}.tool{color:#fc6}.waiting_user{color:#f7a}.idle{color:#777}.done{color:#555}.error{color:#f55}</style></head>
<body><h1>AgentWorkroom engine</h1><p>The floor UI (<code>../web</code>) is not present. Live agent list:</p><p id="s"></p><table id="t"></table>
<script type="module">
const agents=new Map();let stats={};const esc=s=>String(s??"").replace(/[&<>]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]));
function draw(){document.getElementById("s").textContent=JSON.stringify(stats);
const rows=[...agents.values()].sort((a,b)=>b.lastActivity.localeCompare(a.lastActivity)).slice(0,200);
document.getElementById("t").innerHTML="<tr><th>vendor</th><th>kind</th><th>project</th><th>title</th><th>status</th><th>tool</th></tr>"+rows.map(a=>"<tr><td>"+esc(a.vendor)+"</td><td>"+esc(a.kind)+"</td><td>"+esc(a.projectId)+"</td><td>"+esc(a.title)+"</td><td class="+a.status+">"+a.status+"</td><td>"+esc(a.currentTool?a.currentTool.name+" "+a.currentTool.summary:"")+"</td></tr>").join("")}
let pending=false;const sched=()=>{if(!pending){pending=true;requestAnimationFrame(()=>{pending=false;draw()})}};
const ws=new WebSocket("ws://"+location.host+"/ws");ws.onmessage=e=>{const m=JSON.parse(e.data);
if(m.t==="snapshot"){agents.clear();m.floor.agents.forEach(a=>agents.set(a.id,a));stats=m.floor.stats}
else if(m.t==="agent")agents.set(m.agent.id,m.agent);else if(m.t==="agent_removed")agents.delete(m.id);else if(m.t==="stats")stats=m.stats;sched()};
</script></body></html>`;
