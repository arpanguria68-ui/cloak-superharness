// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The local models that look at typed text before it is cloaked, set up once from the environment
 * and shared by every way in: the gateway (/v1), the Anthropic API, MCP (remote and local) and the
 * workbench question.
 *
 *  - Text model (SWAPARANG_TEXT_MODEL_URL): one call per chunk, returns the personal values it sees.
 *  - Decision model (SWAPARANG_DECISION_URL): SemIf-style, per candidate word the rules didn't catch a
 *    yes/no question ("personal?"), then for a yes which kind (address / person / organisation / ID / contact).
 *
 * Both only ADD to the rules: what they find is seeded in the vault, so the normal encoder replaces it
 * with consistent fakes everywhere it appears. With both set up, their findings are combined.
 */
import { GUARD_MARKER_RX } from "./guardrails.js";
import { decisionTextDetector, makeDecider, type DecisionMethod, type DecisionTrace } from "./decision.js";
import { contentRoutingFromEnv, modelView, textKind } from "./content-profile.js";
import { hideDetector, keepFilter, userRulesFromEnv, type UserRules } from "./user-rules.js";
import { isFieldName } from "./header-words.js";
import { isPartyHeader } from "./column-values.js";
import { findTables } from "./text-tables.js";
import { turnsAt } from "./fair-turn.js";
import { isPrivateEndpoint, makeTextDetector, textModelFromEnv, textModelSeeder, type TextDetector, type TextModelSeeder, type TextSpan } from "./text-model.js";

export interface DecisionModelConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  method: DecisionMethod | "auto";
  timeoutMs?: number;
  /** keep a word when P(personal) is at least this (default 0.3) */
  threshold?: number;
  /** candidate words asked about per text (default 15) */
  maxWords?: number;
  /** words asked about in code and logs (fewer: mostly technical; default 6) */
  maxWordsCode?: number;
  /** the server may be off this machine / private network (it reads text before it is cloaked) */
  allowRemote: boolean;
  /** refuse the request when the model can't answer, instead of using the rules alone */
  required: boolean;
  /** time for all the questions about one text (default 15 s); words not answered by then are cloaked */
  budgetMs?: number;
  /** questions in flight at once (default 4) */
  concurrency?: number;
  /** characters of text shown each side of a word (default 160) */
  excerptChars?: number;
}

const on = (v: string | undefined) => /^(1|true|yes)$/i.test(v ?? "");

/** Configuration from the environment, or undefined when no decision model is set up */
export function decisionModelFromEnv(env = process.env): DecisionModelConfig | undefined {
  const baseUrl = env.SWAPARANG_DECISION_URL?.trim();
  if (!baseUrl) return undefined;
  const model = env.SWAPARANG_DECISION_MODEL?.trim();
  if (!model) throw new Error("SWAPARANG_DECISION_URL is set but SWAPARANG_DECISION_MODEL is not: name the model to ask.");
  const method = (env.SWAPARANG_DECISION_METHOD?.trim().toLowerCase() || "auto") as DecisionModelConfig["method"];
  if (!["auto", "logprobs", "json"].includes(method)) throw new Error(`SWAPARANG_DECISION_METHOD must be auto, logprobs or json, not "${env.SWAPARANG_DECISION_METHOD}".`);
  const threshold = env.SWAPARANG_DECISION_THRESHOLD?.trim() ? Number(env.SWAPARANG_DECISION_THRESHOLD) : undefined;
  if (threshold !== undefined && !(threshold > 0 && threshold <= 1)) throw new Error("SWAPARANG_DECISION_THRESHOLD must be a number above 0 and at most 1.");
  const maxWords = env.SWAPARANG_DECISION_MAX_WORDS?.trim() ? Math.floor(Number(env.SWAPARANG_DECISION_MAX_WORDS)) : undefined;
  if (maxWords !== undefined && !(maxWords >= 1)) throw new Error("SWAPARANG_DECISION_MAX_WORDS must be 1 or more.");
  const maxWordsCode = env.SWAPARANG_DECISION_MAX_WORDS_CODE?.trim() ? Math.floor(Number(env.SWAPARANG_DECISION_MAX_WORDS_CODE)) : undefined;
  if (maxWordsCode !== undefined && !(maxWordsCode >= 1)) throw new Error("SWAPARANG_DECISION_MAX_WORDS_CODE must be 1 or more.");
  const budgetMs = env.SWAPARANG_DECISION_BUDGET_MS?.trim() ? Number(env.SWAPARANG_DECISION_BUDGET_MS) : undefined;
  if (budgetMs !== undefined && !(budgetMs >= 100)) throw new Error("SWAPARANG_DECISION_BUDGET_MS must be at least 100 (milliseconds).");
  const concurrency = env.SWAPARANG_DECISION_CONCURRENCY?.trim() ? Math.floor(Number(env.SWAPARANG_DECISION_CONCURRENCY)) : undefined;
  if (concurrency !== undefined && !(concurrency >= 1)) throw new Error("SWAPARANG_DECISION_CONCURRENCY must be 1 or more.");
  const excerptChars = env.SWAPARANG_DECISION_EXCERPT_CHARS?.trim() ? Math.floor(Number(env.SWAPARANG_DECISION_EXCERPT_CHARS)) : undefined;
  if (excerptChars !== undefined && !(excerptChars >= 20)) throw new Error("SWAPARANG_DECISION_EXCERPT_CHARS must be 20 or more.");
  return {
    baseUrl,
    model,
    apiKey: env.SWAPARANG_DECISION_KEY || undefined,
    method,
    timeoutMs: Number(env.SWAPARANG_DECISION_TIMEOUT_MS) || undefined,
    threshold,
    maxWords,
    maxWordsCode,
    allowRemote: on(env.SWAPARANG_DECISION_ALLOW_REMOTE),
    required: on(env.SWAPARANG_DECISION_REQUIRED),
    budgetMs,
    concurrency,
    excerptChars
  };
}

/**
 * Runs several detectors on the same text and returns everything they found. A detector that fails
 * is skipped, unless it is required; when all of them fail, the error is passed on (the seeder then
 * uses the rules alone, or refuses the request when a model is required).
 */
export function combineDetectors(parts: Array<{ detect: TextDetector; required?: boolean; typedOnly?: boolean }>): TextDetector {
  if (parts.length === 1 && !parts[0].typedOnly) return parts[0].detect;
  return async (text, info) => {
    // the models read only what the person typed; the rules read everything
    const run = info?.typed === false ? parts.filter((p) => !p.typedOnly) : parts;
    if (!run.length) return [];
    if (run.length === 1) return run[0].detect(text, info);
    const results = await Promise.allSettled(run.map((p) => p.detect(text, info)));
    const spans: TextSpan[] = [];
    let firstError: unknown;
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === "fulfilled") spans.push(...r.value);
      else {
        if (run[i].required) throw r.reason;
        firstError ??= r.reason;
      }
    }
    if (firstError !== undefined && spans.length === 0 && results.every((r) => r.status === "rejected")) throw firstError;
    return spans;
  };
}

/**
 * A model reads only what can hold a person (src/content-profile.ts): code's comments and strings,
 * not its identifiers; nothing of a base64 blob. A text with nothing left costs no model call.
 */
export function routed(detect: TextDetector): TextDetector {
  return async (text, info) => {
    const kind = textKind(text);
    const view = modelView(text, kind);
    if (view.trim().length < 3) return [];
    return detect(view, { ...info, kind });
  };
}

/**
 * Findings that occur only inside a guardrail marker are dropped. Otherwise a rule's name in
 * "[REDACTED:t1-codenames]" can be taken for a person and swapped, and the model reads
 * "[REDACTED:Pooja Das]" as being about someone.
 */
export function outsideGuardMarkers(detect: TextDetector): TextDetector {
  return async (text, info) => {
    const spans = await detect(text, info);
    if (text.search(GUARD_MARKER_RX) === -1) return spans;
    const rest = text.replace(GUARD_MARKER_RX, (m) => " ".repeat(m.length)).toLowerCase();
    return spans.filter((s) => s.text.trim() !== "" && rest.includes(s.text.trim().toLowerCase()));
  };
}

/** A model's findings minus the words on the Keep list and the names of fields */
function keeping(detect: TextDetector, isKept: (span: string) => boolean): TextDetector {
  return async (text, info) => {
    const spans = await detect(text, info);
    const found = new Set(spans.flatMap((s) => (/^\S*[_,;|]\S*$/.test(s.text.trim()) ? [] : s.text.toLowerCase().split(/[^\p{L}]+/u))));
    // "Learner" or "Sl,Volunteer,Contact" over a table here. The words must read as headings too: people's names can head columns
    let headings: Set<string> | undefined;
    const isHeading = (span: string) =>
      span.toLowerCase().split(/[,;|\t]/).map((c) => c.trim())
        .every((c) => (isFieldName(c) || isPartyHeader(c)) && (headings ??= new Set(findTables(text).flatMap((t) => t.headers.map((h) => h.trim().toLowerCase())))).has(c));
    return spans.filter((s) => !isKept(s.text) && !isFieldName(s.text, text, found) && !isHeading(s.text));
  };
}

/**
 * The seeder for typed text, built from the environment, or undefined when nothing is set up:
 *  - your rules file (SWAPARANG_RULES_FILE): Hide terms always cloaked, Keep words never cloaked by a
 *    model, Guidance passed to the models (Block becomes guardrails: see blockGuardRules)
 *  - the text model and/or the decision model
 * `textDetector` replaces the env text model (tests, embedding); `rules` replaces SWAPARANG_RULES_FILE.
 */
export function promptSeederFromEnv(
  env = process.env,
  opts?: {
    textDetector?: TextDetector;
    log?: (line: string) => void;
    rules?: UserRules | null;
    /** every word the decision model judged, with its text (the review queue picks the unsure ones) */
    onDecision?: (traces: DecisionTrace[], text: string) => void;
  }
): TextModelSeeder | undefined {
  const log = opts?.log ?? (() => {});
  const rules = opts?.rules === null ? undefined : opts?.rules ?? userRulesFromEnv(env);
  const isKept = keepFilter(rules);
  const guidance = rules?.guidance || undefined;
  const parts: Array<{ detect: TextDetector; required?: boolean; typedOnly?: boolean }> = [];

  if (rules?.hide.length) parts.push({ detect: hideDetector(rules) });

  // the models read only typed text unless SWAPARANG_MODEL_SCOPE=all (system prompts and tool output
  // too: slower, and harness boilerplate is mostly ordinary words). The rules always read everything.
  const typedOnly = (env.SWAPARANG_MODEL_SCOPE ?? "").trim().toLowerCase() !== "all";
  // SWAPARANG_CONTENT_ROUTING=0: the models read every text whole (code identifiers and blobs too)
  const route = contentRoutingFromEnv(env) ? routed : (d: TextDetector) => d;
  if (opts?.textDetector) parts.push({ detect: keeping(route(opts.textDetector), isKept), typedOnly });
  else {
    const t = textModelFromEnv(env);
    if (t) {
      parts.push({ detect: keeping(route(makeTextDetector({ ...t, guidance })), isKept), required: t.required, typedOnly });
      log(`Text model for prompts: ${t.kind} at ${new URL(t.baseUrl).host}${t.model ? ` (${t.model})` : ""}${t.required ? ", required" : ""}`);
    }
  }

  const d = decisionModelFromEnv(env);
  if (d) {
    if (!d.allowRemote && !isPrivateEndpoint(d.baseUrl)) {
      throw new Error(`The decision model at ${new URL(d.baseUrl).host} is not on this machine or a private network: it would read prompts before they are cloaked. Use a local model, or set SWAPARANG_DECISION_ALLOW_REMOTE=1 if you trust that host.`);
    }
    const decide = makeDecider({ baseUrl: d.baseUrl, model: d.model, apiKey: d.apiKey, method: d.method, timeoutMs: d.timeoutMs });
    const detect = decisionTextDetector(decide, { threshold: d.threshold, maxCandidates: d.maxWords, maxCandidatesCode: d.maxWordsCode, guidance, skip: isKept, budgetMs: d.budgetMs, turns: turnsAt(`${d.baseUrl} ${d.model}`, d.concurrency ?? 4), excerptChars: d.excerptChars, onTrace: opts?.onDecision });
    parts.push({ detect: keeping(route(detect), isKept), required: d.required, typedOnly });
    log(`Decision model for prompts: ${d.model} at ${new URL(d.baseUrl).host} (${d.method}${d.threshold !== undefined ? `, threshold ${d.threshold}` : ""})${d.required ? ", required" : ""}`);
  }

  if (!parts.length) return undefined;
  return textModelSeeder(outsideGuardMarkers(combineDetectors(parts)), { required: parts.some((p) => p.required) });
}
