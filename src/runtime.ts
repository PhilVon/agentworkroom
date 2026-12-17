import { spawn } from "node:child_process";
import path from "node:path";
import * as sea from "node:sea";
import { fileURLToPath } from "node:url";

/** True when running as the packaged single executable (AgentWorkroom.exe). */
export function isPackaged(): boolean {
  try {
    return sea.isSea();
  } catch {
    return false;
  }
}

/**
 * Directory to search upward from for web/ and hooks/: the executable's folder when
 * packaged, otherwise this module's folder (src/ or dist/src/).
 */
export function codeDir(): string {
  return isPackaged() ? path.dirname(process.execPath) : path.dirname(fileURLToPath(import.meta.url));
}

/** Open a URL in the default browser without waiting for it. */
export function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]]
    : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {
    /* no browser available: the URL is printed anyway */
  }
}
