// Headless Edge screenshot helper (dev only). Retries: headless Edge occasionally
// exits without writing a file when other browser instances are busy.
//   node dev/shoot.mjs <url> <out.png> [width] [height] [budgetMs]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [url, out, w = 1600, h = 1000, budget = 6000] = process.argv.slice(2);
// Edge first; fall back to Chrome (Edge sometimes refuses headless while it is updating).
const exes = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(existsSync);
if (!exes.length) { console.error('No Edge/Chrome found'); process.exit(1); }
const target = resolve(out);

for (let attempt = 0; attempt < exes.length * 2; attempt++) {
  const exe = exes[Math.floor(attempt / 2)];
  try { rmSync(target); } catch {}
  const profile = mkdtempSync(join(tmpdir(), 'aw-alpha-shot-'));
  spawnSync(exe, ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--hide-scrollbars',
    `--window-size=${w},${h}`, `--virtual-time-budget=${budget}`, `--screenshot=${target}`, url], { stdio: 'ignore', timeout: 60000 });
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  if (existsSync(target)) { console.log('wrote', target, 'via', exe.split('/').pop()); process.exit(0); }
}
console.error('screenshot failed', target);
process.exit(1);
