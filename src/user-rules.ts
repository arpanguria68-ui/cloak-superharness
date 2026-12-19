// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Your own rules for Swaparang, in one plain file the data owner can write without code:
 *
 *   # Swaparang rules
 *   ## Hide            terms always cloaked with consistent fakes (and restored in replies)
 *   - Project Falcon
 *   - Acme Holdings (company)
 *   - /EMP-\d{5}/ (id)
 *   ## Keep            words the models must not cloak (the built-in rules still apply)
 *   - Swaparang
 *   ## Block           requests holding these are refused
 *   - internal only
 *   ## Health          "keep" lets people's medical conditions, medicines and allergies through (default: hide)
 *   - keep
 *   ## Guidance        told to the local text / decision model with every check
 *   Village names in our data are home addresses.
 *
 * Markdown (swaparang-rules.md) or the same in JSON (swaparang-rules.json):
 *   {"hide": ["Project Falcon", {"term": "Acme Holdings", "type": "company"}, "/EMP-\\d{5}/"],
 *    "health": "hide", "keep": ["Swaparang"], "block": ["internal only"], "guidance": "Village names ... addresses."}
 */
import { noteHidden } from "./header-words.js";
import fs from "node:fs";
import path from "node:path";
import { looksCatastrophic, type GuardRule } from "./guardrails.js";
import { textModelSeeder, type TextDetector, type TextModelSeeder, type TextSpan } from "./text-model.js";
import type { SheetTable } from "./types.js";

export interface HideRule {
  /** a term, matched as a whole word, any case */
  term?: string;
  /** or a pattern written /like this/ */
  pattern?: RegExp;
  /** kind of value, for the fake: name, company, address, city, email, phone, id, ... (default: other) */
  label: string;
}

export interface UserRules {
  hide: HideRule[];
  keep: string[];
  block: Array<{ term?: string; pattern?: string }>;
  guidance: string;
  /** medical conditions, medicines and allergies of people: hidden unless this says "keep" */
  health?: "hide" | "keep";
  /** file it came from, for messages */
  source: string;
}

const SECTION: Array<[RegExp, keyof Omit<UserRules, "source">]> = [
  [/^(health|medical)\b/i, "health"],
  [/^(always\s+)?(hide|cloak|mask|protect|sensitive|secret|private)\b/i, "hide"],
  [/^(keep|never\s+hide|don'?t\s+hide|do\s+not\s+hide|allow|public|safe|ignore)\b/i, "keep"],
  [/^(block|refuse|stop|forbid|deny)\b/i, "block"],
  [/^(guidance|instructions?|context|notes?|hints?|about)\b/i, "guidance"]
];

const MAX_TERMS = 2000;
const MAX_GUIDANCE = 2000;

function asPattern(raw: string, where: string): RegExp | undefined {
  const m = raw.match(/^\/(.+)\/([imsu]*)$/);
  if (!m) return undefined;
  if (m[1].length > 300) throw new Error(`${where}: "${raw.slice(0, 40)}…" is longer than 300 characters`);
  // Same guard as the guardrail editor: these run on every request, so a pattern that backtracks
  // catastrophically could stall the server on a crafted message
  if (looksCatastrophic(m[1])) throw new Error(`${where}: "${raw}" has nested quantifiers (catastrophic backtracking risk)`);
  try {
    return new RegExp(m[1], m[2].includes("i") ? m[2] : m[2] + "i");
  } catch (e) {
    throw new Error(`${where}: "${raw}" is not a valid pattern (${(e as Error).message})`);
  }
}

/** "Acme Holdings (company)" -> { term: "Acme Holdings", label: "company" } */
function hideItem(raw: string, where: string, type?: string): HideRule | undefined {
  let value = raw.trim();
  let label = type?.trim() || "";
  const typed = value.match(/^(.*?)\s*\((name|person|company|org|organi[sz]ation|business|employer|bank|address|street|city|town|place|postcode|email|phone|mobile|id|number|account|card|passport|dob|date of birth|ip|other)\)$/i);
  if (!label && typed) {
    value = typed[1].trim();
    label = typed[2].trim();
  }
  if (!value) return undefined;
  const pattern = asPattern(value, where);
  if (pattern) return { pattern, label: label || "other" };
  if (value.length < 3) throw new Error(`${where}: "${value}" is too short to hide (3 characters or more)`);
  return { term: value, label: label || "other" };
}

function blockItem(raw: string, where: string): { term?: string; pattern?: string } | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  const p = asPattern(value, where);
  return p ? { pattern: value } : { term: value };
}

function finish(r: UserRules, allowEmpty = false): UserRules {
  if (r.hide.length + r.keep.length + r.block.length > MAX_TERMS) throw new Error(`${r.source}: more than ${MAX_TERMS} terms`);
  r.guidance = r.guidance.trim();
  if (r.guidance.length > MAX_GUIDANCE) throw new Error(`${r.source}: guidance is longer than ${MAX_GUIDANCE} characters; keep it to a few sentences`);
  if (!allowEmpty && !r.hide.length && !r.keep.length && !r.block.length && !r.guidance && !r.health) {
    throw new Error(`${r.source}: no rules found. Use the headings "## Hide", "## Keep", "## Block" and "## Guidance" (or the JSON keys hide, keep, block, guidance).`);
  }
  return r;
}

function healthChoice(raw: string, where: string): "hide" | "keep" {
  const v = raw.trim().toLowerCase();
  if (v !== "hide" && v !== "keep") throw new Error(`${where}: use "hide" or "keep"`);
  return v;
}

/** Reads rules from markdown or JSON text */
export const MAX_RULES_CHARS = 200_000;
const MAX_RULE_LINE = 2_000;

export function parseUserRules(text: string, source = "rules", opts?: { allowEmpty?: boolean }): UserRules {
  const rules: UserRules = { hide: [], keep: [], block: [], guidance: "", source };
  if (text.length > MAX_RULES_CHARS) throw new Error(`${source} is too long (over ${MAX_RULES_CHARS.toLocaleString("en")} characters)`);
  const trimmed = text.replace(/^﻿/, "").trim();

  if (trimmed.startsWith("{")) {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(trimmed);
    } catch (e) {
      throw new Error(`${source}: not valid JSON (${(e as Error).message})`);
    }
    const list = (k: string): unknown[] => {
      const v = j[k];
      if (v === undefined) return [];
      if (!Array.isArray(v)) throw new Error(`${source}: "${k}" must be a list`);
      return v;
    };
    list("hide").forEach((v, i) => {
      const where = `${source} hide[${i}]`;
      const item =
        typeof v === "string" ? hideItem(v, where)
        : v && typeof v === "object" && typeof (v as { term?: unknown }).term === "string" ? hideItem((v as { term: string }).term, where, String((v as { type?: unknown }).type ?? ""))
        : undefined;
      if (!item) throw new Error(`${where}: use a string or {"term": "...", "type": "..."}`);
      rules.hide.push(item);
    });
    list("keep").forEach((v, i) => {
      if (typeof v !== "string" || !v.trim()) throw new Error(`${source} keep[${i}]: use a string`);
      rules.keep.push(v.trim());
    });
    list("block").forEach((v, i) => {
      const item = typeof v === "string" ? blockItem(v, `${source} block[${i}]`) : undefined;
      if (!item) throw new Error(`${source} block[${i}]: use a string`);
      rules.block.push(item);
    });
    if (j.health !== undefined) rules.health = healthChoice(String(j.health), `${source} health`);
    const g = j.guidance;
    rules.guidance = Array.isArray(g) ? g.map(String).join("\n") : typeof g === "string" ? g : "";
    return finish(rules, opts?.allowEmpty);
  }

  let section: keyof Omit<UserRules, "source"> | undefined;
  const guidance: string[] = [];
  let inFence = false;
  trimmed.split(/\r?\n/).forEach((line, i) => {
    const where = `${source} line ${i + 1}`;
    if (line.length > MAX_RULE_LINE) throw new Error(`${where} is too long (over ${MAX_RULE_LINE.toLocaleString("en")} characters)`);
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const heading = line.match(/^\s*#{1,6}\s+(.*?)\s*#*\s*$/);
    if (heading) {
      const hit = SECTION.find(([rx]) => rx.test(heading[1].replace(/[*_:]/g, "").trim()));
      section = hit?.[1];
      return;
    }
    if (!section || /^\s*<!--.*-->\s*$/.test(line)) return;
    if (section === "guidance") {
      guidance.push(line.replace(/^\s*[-*+]\s+/, "").trimEnd());
      return;
    }
    const item = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (!item) return; // prose under a list heading is ignored
    const value = item[1].replace(/^`(.*)`$/, "$1").replace(/\s+#\s.*$/, "").trim();
    if (!value) return;
    if (section === "hide") {
      const h = hideItem(value, where);
      if (h) rules.hide.push(h);
    } else if (section === "health") rules.health = healthChoice(value, where);
    else if (section === "keep") rules.keep.push(value);
    else {
      const b = blockItem(value, where);
      if (b) rules.block.push(b);
    }
  });
  rules.guidance = guidance.join("\n").replace(/\n{3,}/g, "\n\n");
  return finish(rules, opts?.allowEmpty);
}

/** Reads the rules file (.md, .markdown, .txt or .json) */
export function loadUserRules(file: string): UserRules {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`Rules file not found: ${file}`);
  return parseUserRules(fs.readFileSync(abs, "utf8"), path.basename(abs));
}

/** Rules from SWAPARANG_RULES_FILE, or undefined when it isn't set */
export function userRulesFromEnv(env = process.env): UserRules | undefined {
  const f = env.SWAPARANG_RULES_FILE?.trim();
  return f ? loadUserRules(f) : undefined;
}

export function describeUserRules(r: UserRules): string {
  const lines = r.guidance ? r.guidance.split("\n").filter((l) => l.trim()).length : 0;
  return `Rules from ${r.source}: ${r.hide.length} to hide, ${r.keep.length} to keep, ${r.block.length} to block${lines ? `, guidance (${lines} line${lines === 1 ? "" : "s"})` : ""}`;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Finds the Hide terms and patterns in a text (no model involved, never fails) */
export function hideDetector(rules: UserRules): TextDetector {
  const compiled = rules.hide.map((h) => ({
    rx: h.pattern ? new RegExp(h.pattern.source, h.pattern.flags.includes("g") ? h.pattern.flags : h.pattern.flags + "g") : new RegExp(`(?<![\\p{L}\\p{N}_])${escape(h.term!)}(?![\\p{L}\\p{N}_])`, "giu"),
    label: h.label
  }));
  return async (text) => {
    const out: TextSpan[] = [];
    for (const { rx, label } of compiled) {
      rx.lastIndex = 0;
      for (const m of text.matchAll(rx)) {
        if (!m[0].trim()) continue;
        noteHidden(m[0]);
        out.push({ text: m[0], label });
      }
    }
    return out;
  };
}

/** Every distinct text and number cell of some tables, for detectors that look inside cells */
export function tableCellTexts(tables: SheetTable[]): string[] {
  const out = new Set<string>();
  for (const t of tables) {
    for (const row of t.rows) {
      for (const h of t.headers) {
        const v = row[h];
        if ((typeof v === "string" && v.trim()) || typeof v === "number") out.add(String(v));
      }
    }
  }
  return [...out];
}

/**
 * Hidden words for data, not just questions: every cell of an uploaded sheet or file is checked against
 * the Always-hide terms and patterns, and what they find goes into the vault, so the cell is cloaked
 * like any other known value (a custom ID such as /EMP-\d{6}/ is a company's own format; no built-in
 * detector knows it). Exact patterns only, so it is quick on large sheets and needs no model.
 */
export function hiddenWordsTableSeeder(getRules: () => UserRules | undefined): (tables: SheetTable[], state: Parameters<TextModelSeeder>[1]) => Promise<number> {
  return async (tables, state) => {
    const r = getRules();
    if (!r?.hide.length) return 0;
    const cells = tableCellTexts(tables);
    if (cells.length === 0) return 0;
    return (await textModelSeeder(hideDetector(r), { cacheSize: 0 })(cells, state)).added;
  };
}

/** True when a word or span the models picked is on the Keep list (whole span, any case) */
export function keepFilter(rules: UserRules | undefined): (span: string) => boolean {
  if (!rules?.keep.length) return () => false;
  const keep = new Set(rules.keep.map((k) => k.toLowerCase()));
  return (span) => keep.has(span.trim().toLowerCase());
}

/** The Block section as guardrail rules (refuse requests and data that contain them) */
export function blockGuardRules(rules: UserRules | undefined): GuardRule[] {
  if (!rules?.block.length) return [];
  const out: GuardRule[] = [];
  const terms = rules.block.filter((b) => b.term).map((b) => b.term!);
  const base = { enabled: true, scopes: ["query", "data"] as GuardRule["scopes"], action: "block" as const, severity: "high" as const, message: `Blocked by your rules file (${rules.source}).` };
  if (terms.length) out.push({ ...base, id: "file-block-terms", name: `Blocked terms (${rules.source})`, kind: "keyword", keywords: terms, wholeWord: true, caseSensitive: false });
  rules.block.filter((b) => b.pattern).forEach((b, i) => {
    const m = b.pattern!.match(/^\/(.+)\/([imsu]*)$/)!;
    out.push({ ...base, id: `file-block-pattern-${i + 1}`, name: `Blocked pattern ${b.pattern} (${rules.source})`, kind: "regex", pattern: m[1], caseSensitive: false });
  });
  return out;
}

/** What the four boxes on the Rules page hold: one item per line (lists) or free text (guidance) */
export interface RuleFields {
  hide?: string | string[];
  keep?: string | string[];
  block?: string | string[];
  guidance?: string;
  health?: string;
}

const BOX = { hide: "Always hide", keep: "Never hide", block: "Stop if a message contains", guidance: "Notes for the checker" } as const;

const lines = (v: string | string[] | undefined): string[] => {
  const all = Array.isArray(v) ? v.map(String) : String(v ?? "").split(/\r?\n/);
  if (all.reduce((n, l) => n + l.length + 1, 0) > MAX_RULES_CHARS) throw new Error(`A box is too long (over ${MAX_RULES_CHARS.toLocaleString("en")} characters)`);
  return all.map((l) => {
    if (l.length > MAX_RULE_LINE) throw new Error(`A line is too long (over ${MAX_RULE_LINE.toLocaleString("en")} characters)`);
    return l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim();
  });
};

/**
 * Rules from the page's boxes. Errors name the box and line in plain words
 * ('Always hide, line 3: "ab" is too short ...'). All boxes empty is allowed: no rules.
 */
export function rulesFromFields(f: RuleFields, source = "Rules page"): UserRules {
  const r: UserRules = { hide: [], keep: [], block: [], guidance: String(f.guidance ?? ""), source };
  if (f.health) r.health = healthChoice(String(f.health), "Medical conditions");
  lines(f.hide).forEach((l, i) => {
    if (!l) return;
    const h = hideItem(l, `${BOX.hide}, line ${i + 1}`);
    if (h) r.hide.push(h);
  });
  lines(f.keep).forEach((l) => l && r.keep.push(l));
  lines(f.block).forEach((l, i) => {
    if (!l) return;
    const b = blockItem(l, `${BOX.block}, line ${i + 1}`);
    if (b) r.block.push(b);
  });
  return finish(r, true);
}

/** One line per Hide item, as typed on the page: "Acme Holdings (company)", "/EMP-\d{5}/ (id)" */
export function hideLines(r: UserRules | undefined): string[] {
  return (r?.hide ?? []).map((h) => `${h.term ?? `/${h.pattern!.source}/`}${h.label && h.label !== "other" ? ` (${h.label})` : ""}`);
}

export function blockLines(r: UserRules | undefined): string[] {
  return (r?.block ?? []).map((b) => b.term ?? b.pattern!);
}

/** The rules as a Markdown file anyone can read, edit and load again */
export function toMarkdown(r: UserRules | undefined): string {
  const list = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join("\n") : "<!-- none -->");
  return [
    "# Swaparang rules",
    "",
    "<!-- Edit this file or the Rules page in Swaparang. One item per line under each heading. -->",
    "",
    "## Hide",
    "",
    "<!-- Always replaced with stand-ins before anything is sent, and put back in replies. Add (name), (company), (place), (email), (phone) or (id) for a better stand-in. -->",
    "",
    list(hideLines(r)),
    "",
    "## Keep",
    "",
    "<!-- Words the checker should never hide. -->",
    "",
    list(r?.keep ?? []),
    "",
    "## Block",
    "",
    "<!-- A message that contains any of these is not sent. -->",
    "",
    list(blockLines(r)),
    "",
    "## Health",
    "",
    "<!-- hide: people's medical conditions, medicines and allergies are replaced with codes. keep: they are sent as written. -->",
    "",
    `- ${r?.health ?? "hide"}`,
    "",
    "## Guidance",
    "",
    "<!-- Notes for the checker, in your own words. -->",
    "",
    r?.guidance || "",
    ""
  ].join("\n");
}
