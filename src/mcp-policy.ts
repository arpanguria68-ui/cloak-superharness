// SPDX-License-Identifier: AGPL-3.0-only
/** swaparang-mcp settings: command-line flags combined with an administrator policy file */

export interface Settings {
  roots: string[];
  profiles: string[];
  audit?: string;
  allowTools: string[];
  denyTools: string[];
  readOnly: boolean;
  actor?: string;
  vault?: string;
  guardrails?: string;
  guard: boolean;
  allowImages: boolean;
  /** "lmstudio", "lmstudio:<model>" or an OpenAI-compatible base URL */
  classifier?: string;
  classifierSamples?: boolean;
  askUncertain?: boolean;
  allowKeepSensitive?: boolean;
}

export interface Policy extends Partial<Omit<Settings, "profiles" | "allowTools" | "denyTools" | "roots">> {
  profiles?: string[] | string;
  allowTools?: string[] | string;
  denyTools?: string[] | string;
  roots?: string[];
  locked?: boolean;
}

export const list = (v: string[] | string | undefined): string[] => (Array.isArray(v) ? v : (v ?? "").split(",")).map((s) => s.trim()).filter(Boolean);

/**
 * Policy and flags combined. Tightening always applies (profiles, denied tools, read-only are unions).
 * A locked policy also wins every setting that could loosen it: allowed tools, images, guardrails,
 * audit file and shared folders.
 */
export function mergePolicy(cli: Settings, p: Policy): Settings {
  const locked = p.locked === true;
  const pAllow = list(p.allowTools);
  return {
    roots: locked && p.roots?.length ? p.roots : [...(p.roots ?? []), ...cli.roots],
    profiles: [...new Set([...list(p.profiles), ...cli.profiles])],
    audit: p.audit ?? cli.audit,
    allowTools: locked && pAllow.length ? pAllow : cli.allowTools.length ? cli.allowTools : pAllow,
    denyTools: [...new Set([...list(p.denyTools), ...cli.denyTools])],
    readOnly: p.readOnly === true || cli.readOnly,
    actor: cli.actor ?? p.actor,
    vault: p.vault ?? cli.vault,
    guardrails: locked ? p.guardrails : cli.guardrails ?? p.guardrails,
    guard: locked ? p.guard !== false : cli.guard && p.guard !== false,
    allowImages: locked ? p.allowImages === true : cli.allowImages || p.allowImages === true,
    classifier: p.classifier ?? cli.classifier,
    classifierSamples: locked ? p.classifierSamples === true : cli.classifierSamples === true || p.classifierSamples === true,
    askUncertain: p.askUncertain === true || cli.askUncertain === true,
    allowKeepSensitive: locked ? p.allowKeepSensitive === true : cli.allowKeepSensitive === true || p.allowKeepSensitive === true
  };
}

