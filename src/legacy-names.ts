/**
 * The product was called Cloak before it became Swaparang. Everything already set up under the old
 * name keeps working: CLOAK_* settings, ck_ keys, cloak_* tool names, ~/.cloak folders.
 *
 * Importing this file copies each old CLOAK_* setting to its SWAPARANG_* name when the new one is
 * missing or blank. Entry points import it first, before any module reads its settings.
 *
 * Not renamed, on purpose: the "cloak-…-v1" labels mixed into encryption keys (access-requests.ts,
 * encoder.ts, gateway-store.ts, review-queue.ts, sso.ts). Changing one makes saved data unreadable.
 */
import fs from "node:fs";

export function adoptLegacyEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const used: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith("CLOAK_") || !v) continue;
    const now = `SWAPARANG_${k.slice("CLOAK_".length)}`;
    if (env[now]) continue;
    env[now] = v;
    used.push(k);
  }
  return used;
}

/** The new path, unless only the old one exists */
export function pathOrLegacy(now: string, before: string): string {
  return !fs.existsSync(now) && fs.existsSync(before) ? before : now;
}

const LEGACY_TOOLS: Record<string, string> = { cloak_file: "swaparang_file", cloak_status: "swaparang_status" };
const OLD_TOOL = new Map(Object.entries(LEGACY_TOOLS).map(([before, now]) => [now, before]));
/** A tool called by its old name runs under the new one */
export const currentToolName = (name: string) => LEGACY_TOOLS[name] ?? name;
/** Every name an allow or deny rule may use for this tool */
export const toolNames = (name: string) => [name, ...(OLD_TOOL.has(name) ? [OLD_TOOL.get(name)!] : [])];

adoptLegacyEnv();
