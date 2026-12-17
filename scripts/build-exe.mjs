// Builds the standalone Windows app into build/app/:
//   AgentWorkroom.exe  (Node single-executable application with the bundled server)
//   web/               (the floor UI, served from beside the exe)
//   README.md, LICENSE-NOTICE.txt
// Usage: npm run build:exe
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "build");
const app = path.join(out, "app");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });

// 1. one CommonJS file (SEA entry points must be CJS). import.meta.url has no CJS meaning,
//    so it is rebuilt from __filename; packaged code paths use process.execPath instead.
const bundle = path.join(out, "agentworkroom.cjs");
await build({
  entryPoints: [path.join(root, "src", "cli.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  outfile: bundle,
  external: ["bufferutil", "utf-8-validate"], // optional ws accelerators
  define: { "import.meta.url": "__aw_import_meta_url" },
  banner: { js: 'const __aw_import_meta_url = require("node:url").pathToFileURL(__filename).href;' },
  logLevel: "warning",
});

// 2. SEA blob
const blob = path.join(out, "sea-prep.blob");
const seaConfig = path.join(out, "sea-config.json");
fs.writeFileSync(seaConfig, JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useCodeCache: false }));
execFileSync(process.execPath, ["--experimental-sea-config", seaConfig], { stdio: "inherit" });

// 3. copy this Node binary and inject the blob
const exe = path.join(app, "AgentWorkroom.exe");
fs.copyFileSync(process.execPath, exe);
const postject = path.join(root, "node_modules", "postject", "dist", "cli.js");
execFileSync(process.execPath, [postject, exe, "NODE_SEA_BLOB", blob, "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"], { stdio: "inherit" });

// 4. UI and docs beside the exe (dev-only files left out)
fs.cpSync(path.join(root, "web"), path.join(app, "web"), { recursive: true, filter: (src) => !src.includes(`${path.sep}dev`) && !src.endsWith("README.md") });
fs.copyFileSync(path.join(root, "README.md"), path.join(app, "README.md"));
fs.writeFileSync(path.join(app, "LICENSE-NOTICE.txt"),
  `AgentWorkroom ${pkg.version}\n\nAgentWorkroom.exe embeds the Node.js ${process.version} runtime (MIT licence, https://nodejs.org/en/about/license)\nand the ws library (MIT licence).\n`);

const mb = (f) => (fs.statSync(f).size / 1048576).toFixed(1);
console.log(`built ${path.relative(root, exe)} (${mb(exe)} MB), Node ${process.version}, AgentWorkroom ${pkg.version}`);
