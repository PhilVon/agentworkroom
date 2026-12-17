// Compiles installer/AgentWorkroom.iss with Inno Setup 6 into build/installer/.
// Run `npm run build:installer` (which builds the exe first). Needs Inno Setup 6:
//   winget install --id JRSoftware.InnoSetup --scope user
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

const candidates = [
  process.env.ISCC,
  path.join(os.homedir(), "AppData", "Local", "Programs", "Inno Setup 6", "ISCC.exe"),
  "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
  "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
].filter(Boolean);
const iscc = candidates.find((p) => fs.existsSync(p));
if (!iscc) {
  console.error("Inno Setup 6 (ISCC.exe) not found. Install it with: winget install --id JRSoftware.InnoSetup --scope user\nor set ISCC to its path.");
  process.exit(1);
}
if (!fs.existsSync(path.join(root, "build", "app", "AgentWorkroom.exe"))) {
  console.error("build/app/AgentWorkroom.exe is missing: run `npm run build:exe` first.");
  process.exit(1);
}
execFileSync(iscc, ["/Q", `/DAppVersion=${pkg.version}`, path.join(root, "installer", "AgentWorkroom.iss")], { stdio: "inherit" });
const out = path.join(root, "build", "installer", `AgentWorkroom-Setup-${pkg.version}.exe`);
console.log(`built ${path.relative(root, out)} (${(fs.statSync(out).size / 1048576).toFixed(1)} MB)`);
