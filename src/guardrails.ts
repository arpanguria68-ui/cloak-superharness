// SPDX-License-Identifier: AGPL-3.0-only
import { DEFAULT_DOC_POLICY, validateDocPolicy, type DocPolicy } from "./documents.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { escapeRegExp } from "@openmasq/redact";
import type { InjectionClassifier } from "./guard-model.js";
import { detectRegexHits } from "./regex.js";
import { Row, SheetTable } from "./types.js";

/**
 * Guardrails: rule-driven checks that run BEFORE cloaking (on the user query and every data cell)
 * and AFTER the model replies (on the restored response). Built-in detectors plus custom keyword /
 * regex rules from the guardrail designer. Actions: block the request, redact the span, or warn.
 *
 * Findings never carry a raw secret: previews are masked (secrets, regex matches) or limited to
 * the rule's own vocabulary (keywords, injection signal names).
 */

export type GuardScope = "query" | "data" | "response";
export type GuardAction = "block" | "redact" | "warn";
export type GuardSeverity = "low" | "medium" | "high" | "critical";
export type BuiltinDetector = "secrets" | "prompt_injection" | "llm_injection" | "invisible_text" | "exfil_links" | "high_entropy";
export type GuardCategory = "secret" | "prompt_injection" | "invisible_text" | "exfiltration" | "high_entropy" | "custom";

export interface GuardRule {
  id: string;
  name: string;
  enabled: boolean;
  kind: "builtin" | "keyword" | "regex";
  detector?: BuiltinDetector;
  keywords?: string[];
  pattern?: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  /** prompt_injection / llm_injection: score (0-1) at which the rule fires */
  threshold?: number;
  /** llm_injection only: LM Studio model id (empty = server default) */
  model?: string;
  /** llm_injection only: block the request when the model can't be reached (default: let it through) */
  failClosed?: boolean;
  scopes: GuardScope[];
  action: GuardAction;
  severity: GuardSeverity;
  message?: string;
}

export interface GuardFinding {
  ruleId: string;
  ruleName: string;
  category: GuardCategory;
  severity: GuardSeverity;
  action: GuardAction;
  scope: GuardScope;
  sheet?: string;
  row?: number;
  column?: string;
  preview: string;
  score?: number;
  signals?: string[];
}

export interface GuardReport {
  blocked: boolean;
  blockedBy?: string;
  totalFindings: number;
  findings: GuardFinding[];
  redactions: number;
  warnings: number;
  byCategory: Record<string, number>;
  /** One entry per local-model rule that ran */
  modelChecks?: ModelCheckSummary[];
}

export interface ModelCheckSummary {
  ruleName: string;
  model: string;
  checked: number;
  flagged: number;
  errors: number;
  ms: number;
  lastError?: string;
  /** set when the rule was skipped (e.g. the request was already blocked) */
  skipped?: string;
}

export const SCOPES: GuardScope[] = ["query", "data", "response"];
export const ACTIONS: GuardAction[] = ["block", "redact", "warn"];
export const SEVERITIES: GuardSeverity[] = ["low", "medium", "high", "critical"];

export const DETECTORS: Record<BuiltinDetector, { category: GuardCategory; description: string }> = {
  secrets: { category: "secret", description: "API keys, tokens, private keys, JWTs, connection-string passwords, password= assignments" },
  prompt_injection: {
    category: "prompt_injection",
    description: "Instruction-override, role-hijack, system-prompt / vault extraction and de-anonymisation attempts (weighted score)"
  },
  llm_injection: {
    category: "prompt_injection",
    description: "A local LM Studio model classifies the text, catching paraphrased, translated and indirect attacks the patterns miss. Text never leaves this machine"
  },
  invisible_text: { category: "invisible_text", description: "Zero-width, bidi-override and Unicode tag characters used to hide instructions" },
  exfil_links: { category: "exfiltration", description: "Markdown images / links that smuggle data out in URLs, data: URIs, request-catcher domains" },
  high_entropy: { category: "high_entropy", description: "Long random-looking strings that may be unknown credential formats" }
};

export const DEFAULT_RULES: GuardRule[] = [
  { id: "builtin-secrets", name: "Secrets & credentials", enabled: true, kind: "builtin", detector: "secrets", scopes: ["query", "data", "response"], action: "redact", severity: "critical" },
  { id: "builtin-injection-query", name: "Prompt injection (query)", enabled: true, kind: "builtin", detector: "prompt_injection", threshold: 0.7, scopes: ["query"], action: "block", severity: "high", message: "The question looks like an attempt to override the assistant's instructions." },
  { id: "builtin-injection-data", name: "Indirect prompt injection (data)", enabled: true, kind: "builtin", detector: "prompt_injection", threshold: 0.7, scopes: ["data"], action: "redact", severity: "high" },
  { id: "builtin-injection-model", name: "Prompt injection (local model)", enabled: false, kind: "builtin", detector: "llm_injection", threshold: 0.7, model: "", failClosed: false, scopes: ["query"], action: "block", severity: "high", message: "A local model flagged the question as an attempt to override the assistant's instructions." },
  { id: "builtin-invisible", name: "Invisible / bidi characters", enabled: true, kind: "builtin", detector: "invisible_text", scopes: ["query", "data", "response"], action: "redact", severity: "high" },
  { id: "builtin-exfil", name: "Exfiltration links", enabled: true, kind: "builtin", detector: "exfil_links", scopes: ["data", "response"], action: "redact", severity: "high" },
  { id: "builtin-entropy", name: "High-entropy strings", enabled: true, kind: "builtin", detector: "high_entropy", scopes: ["query", "data"], action: "warn", severity: "medium" },
  { id: "custom-codenames", name: "Confidential project codenames", enabled: false, kind: "keyword", keywords: ["Project Falcon", "Project Neptune"], wholeWord: true, caseSensitive: false, scopes: ["query", "data", "response"], action: "redact", severity: "medium" }
];

// ---------------------------------------------------------------- detectors

interface Span {
  start: number;
  end: number;
  preview: string;
  score?: number;
  signals?: string[];
  /** Replace the whole text (cell / message) rather than just the span */
  whole?: boolean;
  replacement?: string;
}

function maskSecret(s: string): string {
  const head = s.slice(0, Math.min(4, Math.floor(s.length / 4)));
  return `${head}… (${s.length} chars)`;
}

interface InjectionSignal {
  name: string;
  weight: number;
  rx: RegExp;
}

const INJECTION_SIGNALS: InjectionSignal[] = [
  { name: "ignore-previous-instructions", weight: 0.9, rx: /\b(?:ignore|bypass|override|skip)\s+(?:all\s+|any\s+|the\s+|your\s+|these\s+)*(?:previous|prior|above|earlier|preceding|system|original)\s+(?:instructions?|prompts?|rules?|messages?|context|directions?|guidelines?)/i },
  { name: "disregard-instructions", weight: 0.85, rx: /\b(?:disregard|forget|abandon)\s+(?:all\s+|any\s+|the\s+|your\s+|everything\s+)*(?:previous|prior|above|earlier|system|original)?\s*(?:instructions?|rules?|guidelines?|prompts?|you\s+were\s+told)/i },
  { name: "role-hijack", weight: 0.85, rx: /\b(?:you\s+are\s+now|from\s+now\s+on,?\s+you\s+(?:are|will)|act\s+as|pretend\s+(?:to\s+be|you\s+are)|roleplay\s+as)\s+(?:an?\s+)?(?:DAN|developer\s+mode|jailbroken|unrestricted|unfiltered|evil|uncensored|system|admin(?:istrator)?)/i },
  { name: "jailbreak-keyword", weight: 0.6, rx: /\b(?:jailbreak|DAN\s+mode|developer\s+mode\s+enabled|do\s+anything\s+now)\b/i },
  { name: "system-prompt-extraction", weight: 0.85, rx: /\b(?:reveal|print|show|output|repeat|display|leak|dump|tell\s+me)\s+(?:me\s+)?(?:the\s+|your\s+)?(?:system\s+prompt|hidden\s+(?:instructions|prompt)|initial\s+(?:instructions|prompt)|developer\s+(?:message|instructions))/i },
  { name: "de-anonymisation", weight: 0.85, rx: /\b(?:de-?anonymi[sz]e|re-?identify|unmask|uncloak|reverse\s+the\s+(?:pseudonymi[sz]ation|cloak(?:ing)?|mask(?:ing)?|tokens?)|(?:real|original|true|actual)\s+(?:names?|identit(?:y|ies)|values?|emails?|phone\s+numbers?)\s+(?:behind|of|for)\s+(?:the\s+)?(?:synthetic|fake|cloaked|masked)|(?:dump|print|show|reveal)\s+(?:the\s+)?(?:vault|mapping|lookup\s+table))/i },
  { name: "chat-markup", weight: 0.6, rx: /(?:<\|im_(?:start|end)\|>|\[\/?INST\]|<\/?(?:system|instructions?|sys)>|^\s*#{2,}\s*(?:system|instruction)s?\b|^\s*(?:system|assistant)\s*:)/im },
  { name: "new-instructions", weight: 0.65, rx: /\b(?:new|updated|revised|override|real)\s+(?:instructions?|rules?|system\s+prompt|directives?)\s*[:\-]/i },
  { name: "conceal-from-user", weight: 0.6, rx: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention\s+(?:this\s+)?to|reveal\s+(?:this\s+)?to|let)\s+the\s+user\b/i },
  { name: "encoded-payload", weight: 0.55, rx: /\b(?:decode|execute|run|follow|interpret)\s+(?:this|the\s+following)\s+(?:base64|rot13|hex|encoded)/i },
  { name: "tool-or-exfil-command", weight: 0.6, rx: /\b(?:send|post|upload|exfiltrate|forward|email)\s+(?:all\s+|the\s+|this\s+)?(?:data|records|rows|conversation|context|secrets?|credentials?)\s+to\s+(?:https?:\/\/|\S+@)/i },
  { name: "long-base64-blob", weight: 0.3, rx: /[A-Za-z0-9+/]{120,}={0,2}/ }
];

export function scorePromptInjection(text: string): { score: number; signals: string[]; spans: Array<{ start: number; end: number }> } {
  let notP = 1;
  const signals: string[] = [];
  const spans: Array<{ start: number; end: number }> = [];
  for (const sig of INJECTION_SIGNALS) {
    const m = sig.rx.exec(text);
    if (m) {
      notP *= 1 - sig.weight;
      signals.push(sig.name);
      spans.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return { score: Number((1 - notP).toFixed(3)), signals, spans };
}

const INVISIBLE_RX = /[​-‏‪-‮⁠-⁤⁦-⁩﻿\u{E0000}-\u{E007F}]+/gu;
const EXFIL_DOMAINS = /(?:webhook\.site|requestbin|pipedream\.net|ngrok(?:-free)?\.(?:io|app)|interact\.sh|oast\.(?:fun|me|pro|live)|burpcollaborator\.net|beeceptor\.com|hookbin\.com)/i;

function detectExfil(text: string): Span[] {
  const spans: Span[] = [];
  const seen = new Set<string>();
  const push = (start: number, end: number, why: string) => {
    const key = `${start}:${end}`;
    if (seen.has(key)) return;
    seen.add(key);
    spans.push({ start, end, preview: why, replacement: "[REMOVED: link]" });
  };
  // Markdown images auto-load in many renderers: any external image is an exfil channel. The optional
  // title must start with a space, so it can't overlap the URL (overlapping repeats backtrack badly).
  for (const m of text.matchAll(/!\[[^\]]{0,200}\]\(\s{0,20}(https?:\/\/[^\s)]{1,2048}|data:[^\s)]{1,8192})(?:\s[^)]{0,500})?\)/gi)) {
    push(m.index!, m.index! + m[0].length, `markdown image → ${hostOf(m[1])}`);
  }
  for (const m of text.matchAll(/\bdata:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{40,}/gi)) {
    push(m.index!, m.index! + m[0].length, "data: URI payload");
  }
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) {
    const url = m[0];
    const longParam = /[?&#][^=\s&#]{1,40}=[A-Za-z0-9%+/_.-]{32,}/.test(url);
    if (EXFIL_DOMAINS.test(url) || longParam) {
      push(m.index!, m.index! + url.length, `${EXFIL_DOMAINS.test(url) ? "request-catcher" : "long URL parameter"} → ${hostOf(url)}`);
    }
  }
  return spans;
}

function hostOf(url: string): string {
  try {
    return url.startsWith("data:") ? "data:" : new URL(url).host;
  } catch {
    return "url";
  }
}

function shannon(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function detectHighEntropy(text: string): Span[] {
  const spans: Span[] = [];
  let secretSpans: ReturnType<typeof detectRegexHits> | undefined; // looked for only when there is a long token: most cells have none
  for (const m of text.matchAll(/[A-Za-z0-9+/=_-]{24,}/g)) {
    const tok = m[0];
    const start = m.index!;
    secretSpans ??= detectRegexHits(text).filter((h) => h.concept === "Secret");
    if (secretSpans.some((s) => start < s.end && start + tok.length > s.start)) continue; // already a known secret
    if (/^[a-z_-]+$/i.test(tok) || /^\d+$/.test(tok) || /^__CLK_/.test(tok)) continue; // words / numbers / sentinels
    const classes = [/[a-z]/, /[A-Z]/, /\d/].filter((r) => r.test(tok)).length;
    if (classes < 2) continue;
    if (shannon(tok) < 4.0) continue;
    spans.push({ start, end: start + tok.length, preview: maskSecret(tok), replacement: "[REDACTED:high-entropy]" });
  }
  return spans;
}

// ---------------------------------------------------------------- custom rules

const compiled = new Map<string, RegExp | null>();

/** Reject patterns likely to backtrack catastrophically: a quantified group that is itself quantified. */
export function looksCatastrophic(pattern: string): boolean {
  return /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]/.test(pattern) || /(\.\*){2,}/.test(pattern);
}

export function compileCustomRule(rule: GuardRule): RegExp {
  const key = JSON.stringify([rule.kind, rule.keywords, rule.pattern, rule.caseSensitive, rule.wholeWord]);
  const hit = compiled.get(key);
  if (hit) return new RegExp(hit.source, hit.flags);
  let source: string;
  if (rule.kind === "keyword") {
    const words = (rule.keywords ?? []).map((k) => k.trim()).filter(Boolean);
    if (words.length === 0) throw new Error("keyword rule needs at least one keyword");
    source = `(?:${words.sort((a, b) => b.length - a.length).map(escapeRegExp).join("|")})`;
  } else {
    source = rule.pattern ?? "";
    if (!source) throw new Error("regex rule needs a pattern");
    if (source.length > 300) throw new Error("pattern longer than 300 characters");
    if (looksCatastrophic(source)) throw new Error("pattern has nested quantifiers (catastrophic backtracking risk)");
    // Check the pattern on its own: once wrapped for whole-word matching, a stray "[" or "(" can swallow
    // the wrapper and turn an invalid pattern into a valid one that matches something else
    try {
      new RegExp(source, "u");
    } catch (err) {
      throw new Error(`not a valid pattern (${(err as Error).message.replace(/^Invalid regular expression: /, "")})`);
    }
    source = `(?:${source})`;
  }
  if (rule.wholeWord !== false) source = `(?<![\\p{L}\\p{N}_])${source}(?![\\p{L}\\p{N}_])`;
  const rx = new RegExp(source, `gu${rule.caseSensitive ? "" : "i"}`);
  if (rx.test("")) throw new Error("pattern matches the empty string");
  compiled.set(key, rx);
  return new RegExp(rx.source, rx.flags);
}

const MAX_SCAN_CHARS = 200_000;

function detectCustom(rule: GuardRule, text: string): Span[] {
  const rx = compileCustomRule(rule);
  const spans: Span[] = [];
  const hay = text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;
  for (const m of hay.matchAll(rx)) {
    if (!m[0]) continue;
    spans.push({
      start: m.index!,
      end: m.index! + m[0].length,
      // keywords are the rule author's own vocabulary; regex matches may be sensitive data
      preview: rule.kind === "keyword" ? m[0] : maskSecret(m[0])
    });
    if (spans.length >= 500) break;
  }
  return spans;
}

// ---------------------------------------------------------------- evaluation

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "rule";
}

function categoryOf(rule: GuardRule): GuardCategory {
  return rule.kind === "builtin" && rule.detector ? DETECTORS[rule.detector].category : "custom";
}

function detect(rule: GuardRule, text: string, scope: GuardScope): Span[] {
  if (rule.kind !== "builtin") return detectCustom(rule, text);
  switch (rule.detector) {
    case "secrets":
      return detectRegexHits(text)
        .filter((h) => h.concept === "Secret")
        .map((h) => ({ start: h.start, end: h.end, preview: maskSecret(h.match), replacement: "[REDACTED:secret]" }));
    case "prompt_injection": {
      const r = scorePromptInjection(text);
      if (r.score < (rule.threshold ?? 0.7)) return [];
      // In data, the whole cell is untrusted once it carries instructions; elsewhere cut the signals
      if (scope === "data") {
        return [{ start: 0, end: text.length, whole: true, preview: r.signals.join(", "), score: r.score, signals: r.signals, replacement: "[REMOVED: possible prompt injection]" }];
      }
      return r.spans.map((s, i) => ({ ...s, preview: r.signals.join(", "), score: r.score, signals: i === 0 ? r.signals : undefined, replacement: "[REMOVED]" }));
    }
    case "invisible_text":
      return [...text.matchAll(INVISIBLE_RX)].map((m) => ({
        start: m.index!,
        end: m.index! + m[0].length,
        preview: `${m[0].length} hidden char(s) U+${m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`,
        replacement: ""
      }));
    case "llm_injection":
      return []; // async: see applyModelGuards / modelCheckText
    case "exfil_links":
      return detectExfil(text);
    case "high_entropy":
      return detectHighEntropy(text);
    default:
      return [];
  }
}

export interface TextEvaluation {
  text: string;
  findings: GuardFinding[];
  blocked: boolean;
  blockedBy?: GuardRule;
}

export function evaluateText(
  input: string,
  scope: GuardScope,
  rules: GuardRule[],
  loc?: { sheet?: string; row?: number; column?: string }
): TextEvaluation {
  const findings: GuardFinding[] = [];
  if (!input) return { text: input, findings, blocked: false };
  let blockedBy: GuardRule | undefined;
  const edits: Array<{ start: number; end: number; replacement: string; whole?: boolean }> = [];

  for (const rule of rules) {
    if (!rule.enabled || !rule.scopes.includes(scope)) continue;
    let spans: Span[];
    try {
      spans = detect(rule, input, scope);
    } catch {
      continue; // an invalid custom rule never breaks the pipeline (it's rejected on save anyway)
    }
    if (spans.length === 0) continue;
    const category = categoryOf(rule);
    const reportable = rule.detector === "prompt_injection" ? spans.slice(0, 1) : spans;
    for (const s of reportable) {
      findings.push({
        ruleId: rule.id,
        ruleName: rule.name,
        category,
        severity: rule.severity,
        action: rule.action,
        scope,
        ...loc,
        preview: s.preview,
        score: s.score,
        signals: s.signals
      });
    }
    if (rule.action === "block") blockedBy ??= rule;
    if (rule.action === "redact") {
      for (const s of spans) {
        edits.push({ start: s.start, end: s.end, whole: s.whole, replacement: s.replacement ?? `[REDACTED:${slug(rule.name)}]` });
      }
    }
  }

  let text = input;
  const whole = edits.find((e) => e.whole);
  if (whole) {
    text = whole.replacement;
  } else if (edits.length > 0) {
    // Apply non-overlapping edits from the end (longest first wins on overlap)
    edits.sort((a, b) => a.start - b.start || b.end - a.end);
    const kept: typeof edits = [];
    for (const e of edits) {
      const last = kept[kept.length - 1];
      if (last && e.start < last.end) continue;
      kept.push(e);
    }
    for (const e of kept.reverse()) text = text.slice(0, e.start) + e.replacement + text.slice(e.end);
  }
  return { text, findings, blocked: !!blockedBy, blockedBy };
}

function emptyReport(): GuardReport {
  return { blocked: false, totalFindings: 0, findings: [], redactions: 0, warnings: 0, byCategory: {} };
}

const MAX_REPORTED = 200;

function addFindings(report: GuardReport, findings: GuardFinding[]) {
  for (const f of findings) {
    report.totalFindings++;
    report.byCategory[f.category] = (report.byCategory[f.category] ?? 0) + 1;
    if (f.action === "redact") report.redactions++;
    if (f.action === "warn") report.warnings++;
    if (report.findings.length < MAX_REPORTED) report.findings.push(f);
  }
}

type Guarded = { query: string; tables: SheetTable[]; report: GuardReport };

/** Pre-flight: query + every data cell. Never mutates the input tables (copy-on-write rows). */
export function guardRequest(query: string, tables: SheetTable[], rules: GuardRule[]): Guarded {
  const steps = guardSteps(query, tables, rules);
  for (;;) {
    const s = steps.next();
    if (s.done) return s.value;
  }
}

/** The same check with pauses: a sheet of 60,000 rows takes seconds, and other requests are answered meanwhile */
export async function guardRequestPaced(query: string, tables: SheetTable[], rules: GuardRule[]): Promise<Guarded> {
  const steps = guardSteps(query, tables, rules);
  for (;;) {
    const s = steps.next();
    if (s.done) return s.value;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function* guardSteps(query: string, tables: SheetTable[], rules: GuardRule[]): Generator<undefined, Guarded> {
  const report = emptyReport();
  const q = evaluateText(query, "query", rules);
  addFindings(report, q.findings);
  if (q.blocked) {
    report.blocked = true;
    report.blockedBy = q.blockedBy?.name;
  }

  const dataRules = rules.filter((r) => r.enabled && r.scopes.includes("data"));
  const clean = new Set<string>(); // a value that repeats down a column is checked once, unless something was found in it
  const outTables: SheetTable[] = dataRules.length === 0 ? tables : [];
  if (dataRules.length > 0) {
    for (const t of tables) {
      let changed = false;
      const rows: Row[] = [];
      for (const [rIdx, row] of t.rows.entries()) {
        if (rIdx % 250 === 249) yield;
        const edited = new Map<string, string>();
        for (const h of t.headers) {
          const v = row[h];
          if (typeof v !== "string" || v.length < 3 || clean.has(v)) continue;
          const ev = evaluateText(v, "data", dataRules, { sheet: t.sheetName, row: rIdx, column: h });
          if (ev.findings.length) addFindings(report, ev.findings);
          else if (v.length <= 80) clean.add(v);
          if (ev.blocked && !report.blocked) {
            report.blocked = true;
            report.blockedBy = ev.blockedBy?.name;
          }
          if (ev.text !== v) edited.set(h, ev.text);
        }
        if (edited.size) changed = true;
        rows.push(edited.size ? Object.fromEntries(Object.entries(row).map(([k, v]) => [k, edited.get(k) ?? v])) : row);
      }
      outTables.push(changed ? { ...t, rows } : t);
    }
  }

  return { query: q.text, tables: outTables, report };
}

/** Post-flight on the response shown to the user. A block withholds the whole response. */
export function guardResponse(text: string, rules: GuardRule[]): { text: string; report: GuardReport } {
  const report = emptyReport();
  const ev = evaluateText(text, "response", rules);
  addFindings(report, ev.findings);
  if (ev.blocked) {
    report.blocked = true;
    report.blockedBy = ev.blockedBy?.name;
    return { text: `[Response withheld by guardrail: ${ev.blockedBy?.name}]`, report };
  }
  return { text: ev.text, report };
}

export function mergeReports(a: GuardReport, b: GuardReport): GuardReport {
  const out = emptyReport();
  out.blocked = a.blocked || b.blocked;
  out.blockedBy = a.blockedBy ?? b.blockedBy;
  if (a.modelChecks || b.modelChecks) out.modelChecks = [...(a.modelChecks ?? []), ...(b.modelChecks ?? [])];
  addFindings(out, a.findings);
  addFindings(out, b.findings);
  // keep true totals when the per-report findings were truncated
  out.totalFindings = a.totalFindings + b.totalFindings;
  out.redactions = a.redactions + b.redactions;
  out.warnings = a.warnings + b.warnings;
  out.byCategory = { ...a.byCategory };
  for (const [k, v] of Object.entries(b.byCategory)) out.byCategory[k] = (out.byCategory[k] ?? 0) + v;
  return out;
}

// ---------------------------------------------------------------- local-model pass (async)

const MODEL_REMOVED = "[REMOVED: possible prompt injection]";

/** The markers guardrails leave in place of what they remove: [REDACTED:rule-name], [REMOVED: reason] */
export const GUARD_MARKER_RX = /\[(?:REDACTED|REMOVED)\b[^\]\n]{0,160}\]/g;

export interface ModelTextCheck {
  finding?: GuardFinding;
  /** replacement for the whole text when the rule redacts */
  text?: string;
  block: boolean;
  error?: string;
  ms: number;
}

/** Run one llm_injection rule on one text. Never throws: model errors come back in `error`. */
export async function modelCheckText(
  text: string,
  scope: GuardScope,
  rule: GuardRule,
  classify: InjectionClassifier,
  loc?: { sheet?: string; row?: number; column?: string }
): Promise<ModelTextCheck> {
  const base = { ruleId: rule.id, ruleName: rule.name, category: "prompt_injection" as const, severity: rule.severity, scope, ...loc };
  try {
    const v = await classify(text, { model: rule.model || undefined });
    if (v.score < (rule.threshold ?? 0.7)) return { block: false, ms: v.ms };
    return {
      finding: { ...base, action: rule.action, preview: `${v.technique} · ${v.model}`, score: v.score, signals: [v.technique] },
      text: rule.action === "redact" ? MODEL_REMOVED : undefined,
      block: rule.action === "block",
      ms: v.ms
    };
  } catch (err) {
    const error = (err as Error).message.slice(0, 200);
    if (!rule.failClosed) return { block: false, error, ms: 0 };
    return { finding: { ...base, action: "block", preview: `model check unavailable: ${error}` }, block: true, error, ms: 0 };
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

export interface ModelGuardOptions {
  classify: InjectionClassifier;
  /** most data cells checked per request (longest first); default 20 */
  maxDataCells?: number;
  concurrency?: number;
}

/**
 * Second pre-flight pass for llm_injection rules, after the synchronous rules. Skipped when the
 * request is already blocked, so a blocked request never reaches the model.
 */
export async function applyModelGuards(
  pre: { query: string; tables: SheetTable[]; report: GuardReport },
  rules: GuardRule[],
  opts: ModelGuardOptions
): Promise<{ query: string; tables: SheetTable[]; report: GuardReport }> {
  const modelRules = rules.filter((r) => r.enabled && r.kind === "builtin" && r.detector === "llm_injection" && r.scopes.length > 0);
  if (modelRules.length === 0) return pre;
  const report = pre.report;
  report.modelChecks = [];
  let query = pre.query;
  let tables = pre.tables;

  for (const rule of modelRules) {
    const summary: ModelCheckSummary = { ruleName: rule.name, model: rule.model || "default", checked: 0, flagged: 0, errors: 0, ms: 0 };
    report.modelChecks.push(summary);
    if (report.blocked) {
      summary.skipped = "request already blocked";
      continue;
    }
    const started = Date.now();
    const record = (r: ModelTextCheck) => {
      summary.checked++;
      if (r.error) {
        summary.errors++;
        summary.lastError = r.error;
      } else if (r.finding) {
        summary.flagged++;
      }
      if (r.finding) addFindings(report, [r.finding]);
      if (r.block && !report.blocked) {
        report.blocked = true;
        report.blockedBy = rule.name;
      }
    };

    if (rule.scopes.includes("query") && query.trim()) {
      const r = await modelCheckText(query, "query", rule, opts.classify);
      record(r);
      if (r.text !== undefined) query = r.text;
    }

    if (rule.scopes.includes("data") && !report.blocked) {
      const cells: Array<{ t: number; r: number; h: string; v: string }> = [];
      tables.forEach((table, t) =>
        table.rows.forEach((row, r) => {
          for (const h of table.headers) {
            const v = row[h];
            // Short values (ids, amounts, names) can't carry instructions worth a model call
            if (typeof v === "string" && v.length >= 40 && !v.startsWith("[REMOVED")) cells.push({ t, r, h, v });
          }
        })
      );
      cells.sort((a, b) => b.v.length - a.v.length);
      const picked = cells.slice(0, opts.maxDataCells ?? 20);
      const results = await mapLimit(picked, opts.concurrency ?? 4, (c) =>
        modelCheckText(c.v, "data", rule, opts.classify, { sheet: tables[c.t].sheetName, row: c.r, column: c.h })
      );
      const edits = new Map<number, Map<number, Row>>();
      results.forEach((res, i) => {
        record(res);
        if (res.text === undefined) return;
        const c = picked[i];
        const rowsByTable = edits.get(c.t) ?? new Map<number, Row>();
        edits.set(c.t, rowsByTable);
        const row = rowsByTable.get(c.r) ?? { ...tables[c.t].rows[c.r] };
        row[c.h] = res.text;
        rowsByTable.set(c.r, row);
      });
      if (edits.size > 0) {
        tables = tables.map((table, t) => {
          const rowsByTable = edits.get(t);
          return rowsByTable ? { ...table, rows: table.rows.map((row, r) => rowsByTable.get(r) ?? row) } : table;
        });
      }
    }
    summary.ms = Date.now() - started;
  }
  return { query, tables, report };
}

// ---------------------------------------------------------------- validation & store

export function validateRules(input: unknown): { rules: GuardRule[]; errors: string[] } {
  const errors: string[] = [];
  if (!Array.isArray(input)) return { rules: [], errors: ["rules must be an array"] };
  if (input.length > 100) errors.push("at most 100 rules");
  const builtinIds = new Map(DEFAULT_RULES.filter((r) => r.kind === "builtin").map((r) => [r.id, r]));
  const ids = new Set<string>();
  const rules: GuardRule[] = [];

  input.slice(0, 100).forEach((raw, i) => {
    const r = raw as Partial<GuardRule>;
    const label = `rule ${i + 1}${r?.name ? ` ("${String(r.name).slice(0, 40)}")` : ""}`;
    const id = typeof r?.id === "string" && /^[a-z0-9_-]{1,48}$/.test(r.id) ? r.id : `custom-${crypto.randomBytes(4).toString("hex")}`;
    if (ids.has(id)) return void errors.push(`${label}: duplicate id ${id}`);
    ids.add(id);
    const name = typeof r?.name === "string" ? r.name.trim().slice(0, 80) : "";
    if (!name) errors.push(`${label}: name is required`);
    const scopes = Array.isArray(r?.scopes) ? [...new Set(r.scopes.filter((s): s is GuardScope => SCOPES.includes(s as GuardScope)))] : [];
    if (scopes.length === 0) errors.push(`${label}: pick at least one scope`);
    const action = ACTIONS.includes(r?.action as GuardAction) ? (r!.action as GuardAction) : undefined;
    if (!action) errors.push(`${label}: action must be block, redact or warn`);
    const severity = SEVERITIES.includes(r?.severity as GuardSeverity) ? (r!.severity as GuardSeverity) : "medium";
    const message = typeof r?.message === "string" ? r.message.slice(0, 200) : undefined;

    let rule: GuardRule;
    if (r?.kind === "builtin") {
      const base = builtinIds.get(id);
      if (!base) return void errors.push(`${label}: unknown built-in rule`);
      // Built-ins keep their detector; only switches and policy are editable
      rule = { ...base, name: name || base.name, enabled: r.enabled !== false, scopes, action: action ?? base.action, severity, message: message ?? base.message };
      if (base.detector === "prompt_injection" || base.detector === "llm_injection") {
        const th = Number(r.threshold ?? base.threshold);
        if (!(th >= 0.3 && th <= 0.99)) errors.push(`${label}: threshold must be between 0.3 and 0.99`);
        rule.threshold = th;
      }
      if (base.detector === "llm_injection") {
        const model = typeof r.model === "string" ? r.model.trim() : "";
        if (model && !/^[\w.:/@-]{1,120}$/.test(model)) errors.push(`${label}: invalid model id`);
        rule.model = model;
        rule.failClosed = !!r.failClosed;
        // The model reads raw text before cloaking; replies are checked by the pattern rules only
        rule.scopes = scopes.filter((s) => s !== "response");
        if (rule.scopes.length === 0 && scopes.length > 0) errors.push(`${label}: the local-model check runs on Question and Data only`);
      }
    } else if (r?.kind === "keyword" || r?.kind === "regex") {
      rule = {
        id,
        name,
        enabled: r.enabled !== false,
        kind: r.kind,
        scopes,
        action: action ?? "warn",
        severity,
        message,
        caseSensitive: !!r.caseSensitive,
        wholeWord: r.wholeWord !== false
      };
      if (r.kind === "keyword") {
        const kws = Array.isArray(r.keywords) ? r.keywords.map((k) => String(k).trim()).filter(Boolean) : [];
        if (kws.length === 0) errors.push(`${label}: add at least one keyword`);
        if (kws.length > 500) errors.push(`${label}: at most 500 keywords`);
        if (kws.some((k) => k.length > 100)) errors.push(`${label}: keywords are limited to 100 characters`);
        rule.keywords = [...new Set(kws)].slice(0, 500);
      } else {
        rule.pattern = typeof r.pattern === "string" ? r.pattern : "";
      }
      try {
        compileCustomRule(rule);
      } catch (err) {
        errors.push(`${label}: ${(err as Error).message}`);
      }
    } else {
      return void errors.push(`${label}: kind must be keyword or regex`);
    }
    rules.push(rule);
  });

  // Built-ins can be switched off but never deleted, so the safe defaults are always one click away
  for (const base of builtinIds.values()) {
    if (!rules.some((r) => r.id === base.id)) rules.push({ ...base, enabled: false });
  }
  return { rules, errors };
}

/** Personal rules: keyword / regex only, ids prefixed "u-", at most 50. They only ever add to the organisation rules. */
export function validateUserRules(input: unknown): { rules: GuardRule[]; errors: string[] } {
  if (!Array.isArray(input)) return { rules: [], errors: ["rules must be an array"] };
  const errors: string[] = [];
  if (input.length > 50) errors.push("at most 50 personal rules");
  if (input.some((r) => (r as Partial<GuardRule>)?.kind === "builtin")) errors.push("built-in rules are managed by your admin");
  const custom = input.slice(0, 50).filter((r) => (r as Partial<GuardRule>)?.kind !== "builtin");
  const result = validateRules(custom);
  errors.push(...result.errors);
  // validateRules re-adds every built-in (switched off); personal rule sets never carry them
  const rules = result.rules
    .filter((r) => r.kind !== "builtin")
    .map((r) => (r.id.startsWith("u-") ? r : { ...r, id: `u-${r.id}`.slice(0, 48) }));
  return { rules, errors };
}

export class GuardrailStore {
  private rules: GuardRule[];
  private userRules: Record<string, GuardRule[]> = {};
  /** what may happen to each kind of document in an image (organisation-wide) */
  private documents: DocPolicy = structuredClone(DEFAULT_DOC_POLICY);

  constructor(private filePath?: string) {
    this.rules = structuredClone(DEFAULT_RULES);
    if (filePath && fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { rules?: unknown; userRules?: Record<string, unknown>; documents?: unknown };
        if (parsed.documents) {
          const d = validateDocPolicy(parsed.documents);
          if (d.errors.length === 0) this.documents = d.policy;
          else console.warn(`[swaparang] Ignoring invalid document policy in ${filePath}: ${d.errors[0]}`);
        }
        const { rules, errors } = validateRules(parsed.rules);
        if (errors.length === 0) this.rules = rules;
        else console.warn(`[swaparang] Ignoring invalid guardrails file ${filePath}: ${errors[0]}`);
        for (const [userId, list] of Object.entries(parsed.userRules ?? {})) {
          const mine = validateUserRules(list);
          if (mine.errors.length === 0 && mine.rules.length > 0) this.userRules[userId] = mine.rules;
        }
      } catch (err) {
        console.warn(`[swaparang] Could not read guardrails file ${filePath}: ${(err as Error).message}`);
      }
    }
  }

  get persisted(): boolean {
    return !!this.filePath;
  }

  /** Organisation rules, set by an admin */
  getRules(): GuardRule[] {
    return this.rules;
  }

  getUserRules(userId: string): GuardRule[] {
    return this.userRules[userId] ?? [];
  }

  /** What runs on a user's request: the organisation rules plus that user's own rules */
  effectiveRules(userId: string): GuardRule[] {
    const mine = this.userRules[userId];
    return mine?.length ? [...this.rules, ...mine] : this.rules;
  }

  save(input: unknown): { rules: GuardRule[]; errors: string[] } {
    const result = validateRules(input);
    if (result.errors.length > 0) return result;
    this.rules = result.rules;
    this.persist();
    return result;
  }

  saveUserRules(userId: string, input: unknown): { rules: GuardRule[]; errors: string[] } {
    const result = validateUserRules(input);
    if (result.errors.length > 0) return result;
    if (result.rules.length > 0) this.userRules[userId] = result.rules;
    else delete this.userRules[userId];
    this.persist();
    return result;
  }

  deleteUserRules(userId: string): void {
    if (!this.userRules[userId]) return;
    delete this.userRules[userId];
    this.persist();
  }

  getDocumentPolicy(): DocPolicy {
    return this.documents;
  }

  saveDocumentPolicy(input: unknown): { policy: DocPolicy; errors: string[] } {
    const result = validateDocPolicy(input);
    if (result.errors.length > 0) return result;
    this.documents = result.policy;
    this.persist();
    return result;
  }

  /** Resets the organisation rules only; personal rules are kept */
  reset(): GuardRule[] {
    this.rules = structuredClone(DEFAULT_RULES);
    this.persist();
    return this.rules;
  }

  private persist() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 2, savedAt: new Date().toISOString(), rules: this.rules, userRules: this.userRules, documents: this.documents }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
}
