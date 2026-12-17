#!/usr/bin/env node
// Real-time screenshot helper (headless Edge/Chrome over CDP; no deps — Node 22 global WebSocket).
// Unlike --screenshot + --virtual-time-budget, this lets the live WebSocket feed actually flow.
//
//   node shot.mjs <url> <out.png> [--wait 6000] [--size 1600x1000] [--eval "js"] [--after 1500] [--metrics]
//   --eval runs JS in the page after --wait, then waits --after ms before capturing.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [url, out, ...rest] = process.argv.slice(2);
const opt = (n, d) => { const i = rest.indexOf(`--${n}`); return i < 0 ? d : rest[i + 1] ?? true; };
const wait = Number(opt('wait', 6000));
const after = Number(opt('after', 1200));
const [W, H] = String(opt('size', '1600x1000')).split('x').map(Number);
const evalJs = opt('eval', null);
const metrics = rest.includes('--metrics');

const candidates = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const exe = candidates.find((p) => fs.existsSync(p));
if (!exe) { console.error('No Edge/Chrome found; set EDGE_PATH'); process.exit(1); }

const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'awr-shot-'));
const proc = spawn(exe, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${W},${H}`, 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200);
  try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'); } catch {}
}
if (!target) { console.error('CDP not reachable'); proc.kill(); process.exit(1); }

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let id = 0; const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const cmd = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });

await cmd('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await cmd('Page.enable');
await cmd('Page.navigate', { url });
await sleep(wait);
if (evalJs) {
  const r = await cmd('Runtime.evaluate', { expression: evalJs, awaitPromise: true, returnByValue: true });
  if (r.result?.result?.value !== undefined) console.log('eval →', JSON.stringify(r.result.result.value));
  await sleep(after);
}
if (metrics) {
  const r = await cmd('Runtime.evaluate', { expression: 'document.getElementById("perf")?.textContent', returnByValue: true });
  console.log('perf →', r.result?.result?.value);
}
const shot = await cmd('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
console.log('saved', out);
ws.close();
// Ask the browser to exit cleanly (otherwise headless children can linger), then make sure.
try {
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const bws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r) => bws.addEventListener('open', r, { once: true }));
  bws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
  await sleep(700);
} catch {}
// Kill the whole browser tree (renderer/GPU children otherwise keep the console attached on Windows).
if (process.platform === 'win32') spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
else proc.kill();
setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} process.exit(0); }, 500);
