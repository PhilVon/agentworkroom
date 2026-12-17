import type { Adapter } from "./adapter.js";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { GeminiAdapter } from "./gemini.js";

export interface AdapterRoots {
  claude?: string | false;
  codex?: string | false;
  gemini?: string | false;
}

/** Registry: add a vendor by writing src/adapters/<vendor>.ts and listing it here. */
export function createAdapters(roots: AdapterRoots = {}): Adapter[] {
  const out: Adapter[] = [];
  if (roots.claude !== false) out.push(new ClaudeAdapter(roots.claude || undefined));
  if (roots.codex !== false) out.push(new CodexAdapter(roots.codex || undefined));
  if (roots.gemini !== false) out.push(new GeminiAdapter(roots.gemini || undefined));
  return out;
}
