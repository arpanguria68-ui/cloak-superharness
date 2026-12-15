// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Review queue: the words the decision model was unsure about in real traffic, and misses people
 * report, kept so they can be judged (by an admin, or by a stronger model) and turned into new
 * fine-tuning rows for the decision model.
 *
 * Privacy:
 *  - off unless SWAPARANG_REVIEW_CAPTURE=1
 *  - the file is encrypted (AES-256-GCM, key SWAPARANG_REVIEW_SECRET or a key file next to it); items
 *    older than SWAPARANG_REVIEW_TTL_DAYS (default 30) are dropped; at most SWAPARANG_REVIEW_MAX items
 *  - only admins read the queue (it holds the real text around each word)
 *  - a judge model that is not on this machine or a private network sees the text with the other
 *    personal values swapped for stand-ins and the word itself masked to its shape ("Xxxxx 9999"),
 *    unless SWAPARANG_REVIEW_JUDGE_ALLOW_CLEAR=1
 *  - exported training rows swap every personal value for a stand-in, the judged word too when it
 *    is personal, so the dataset can go to a training machine
 *  - image lines the OCR may have misread (src/ocr-review.ts) keep a crop of the real image: the OCR
 *    dataset (ocrRows) holds real pixels and real text, since a reader can only learn from what it saw
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SwaparangState } from "./cache.js";
import {
  excerpt,
  decisionPrompt,
  SYSTEM_LETTER,
  PERSONAL_QUESTION,
  PERSONAL_OPTIONS,
  KIND_QUESTION,
  KIND_OPTIONS,
  KIND_LABELS,
  type DecisionTrace
} from "./decision.js";
import { encodeText, encodeValue } from "./encoder.js";
import { conceptForLabel, isPrivateEndpoint } from "./text-model.js";

export type ReviewKind = "PERSON" | "ADDRESS" | "ORG" | "ID" | "CONTACT";
const KINDS: ReviewKind[] = ["PERSON", "ADDRESS", "ORG", "ID", "CONTACT"];

export interface ReviewLabel {
  personal: boolean;
  kind?: ReviewKind;
  /** "admin:<name>" or "judge:<model>" */
  by: string;
  at: string;
  note?: string;
}

export interface ReviewItem {
  id: string;
  at: string;
  /** decision: unsure or failed in traffic; report: someone said it was missed or wrongly hidden;
   *  ocr: an image line the OCR may have misread (span is what it read) */
  source: "decision" | "report" | "ocr";
  span: string;
  /** the text around the word, as it was (real values) */
  context: string;
  pPersonal?: number;
  modelLabel?: string;
  method?: string;
  /** what the reporter expected */
  expected?: { personal: boolean; kind?: ReviewKind };
  reportedBy?: string;
  /** the judge model's answer */
  judge?: ReviewLabel & { reason?: string; saw: "clear" | "masked" };
  /** a person's final answer: wins over the judge */
  label?: ReviewLabel;
  /** ocr items: the line as an image and why it was kept */
  ocr?: OcrCapture;
  /** ocr items: what the line really says, typed by an admin */
  fix?: { text: string; by: string; at: string };
}

export type OcrWhy = "low-score" | "two-readings" | "no-label";
export interface OcrCapture {
  /** the line cut from the image, base64 PNG */
  crop: string;
  engine: string;
  score?: number;
  why: OcrWhy;
  /** another reading the OCR gave for the same place */
  alt?: string;
}

export type ReviewStatus = "open" | "judged" | "labelled";
export const statusOf = (i: ReviewItem): ReviewStatus => (i.source === "ocr" ? (i.fix ? "labelled" : "open") : i.label ? "labelled" : i.judge ? "judged" : "open");
/** the answer used for training: a person's, else the judge's */
export const answerOf = (i: ReviewItem): ReviewLabel | undefined => (i.source === "ocr" ? undefined : i.label ?? i.judge);

export interface ReviewQueueOptions {
  filePath?: string;
  secret?: string;
  max?: number;
  ttlDays?: number;
  /** pPersonal range captured: [low, high] (default 0.5 to 0.97) */
  band?: [number, number];
  /** characters of text kept each side of the word (default 160, as the decision model sees it) */
  radius?: number;
}

const isKind = (k: unknown): k is ReviewKind => typeof k === "string" && (KINDS as string[]).includes(k);

export class ReviewQueue {
  private items: ReviewItem[] = [];
  private keys = new Set<string>();
  private key: Buffer;
  private saveTimer?: ReturnType<typeof setTimeout>;
  readonly max: number;
  readonly ttlMs: number;
  readonly band: [number, number];
  readonly radius: number;

  constructor(private opts: ReviewQueueOptions = {}) {
    this.max = opts.max ?? 2000;
    this.ttlMs = (opts.ttlDays ?? 30) * 86_400_000;
    this.band = opts.band ?? [0.5, 0.97];
    this.radius = opts.radius ?? 160;
    this.key = ReviewQueue.loadKey(opts.filePath, opts.secret);
    this.load();
  }

  private static loadKey(filePath: string | undefined, secret: string | undefined): Buffer {
    if (secret && secret.length >= 16) return crypto.scryptSync(secret, "cloak-review-v1", 32);
    if (secret) throw new Error("SWAPARANG_REVIEW_SECRET must be at least 16 characters.");
    if (!filePath) return crypto.randomBytes(32);
    const keyFile = path.join(path.dirname(filePath), "review.key");
    if (fs.existsSync(keyFile)) {
      const buf = Buffer.from(fs.readFileSync(keyFile, "utf8").trim(), "hex");
      if (buf.length !== 32) throw new Error(`${keyFile} is not a 32-byte hex key.`);
      return buf;
    }
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    const buf = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, buf.toString("hex"), { mode: 0o600 });
    return buf;
  }

  private load() {
    const f = this.opts.filePath;
    if (!f || !fs.existsSync(f)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(f, "utf8"));
      const d = crypto.createDecipheriv("aes-256-gcm", this.key, Buffer.from(raw.iv, "base64"));
      d.setAuthTag(Buffer.from(raw.tag, "base64"));
      const body = Buffer.concat([d.update(Buffer.from(raw.body, "base64")), d.final()]).toString("utf8");
      this.items = (JSON.parse(body) as ReviewItem[]).filter((i) => i && typeof i.span === "string");
    } catch (e) {
      throw new Error(`Could not read review queue ${f}: ${(e as Error).message}`);
    }
    for (const i of this.items) this.keys.add(keyOf(i));
    this.prune();
  }

  /** write now (tests, shutdown); changes are otherwise written within a second */
  flush() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const f = this.opts.filePath;
    if (!f) return;
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([c.update(JSON.stringify(this.items), "utf8"), c.final()]);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, alg: "aes-256-gcm", iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), body: body.toString("base64") }), { mode: 0o600 });
    fs.renameSync(tmp, f);
  }

  private changed() {
    if (!this.opts.filePath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 1000);
    this.saveTimer.unref?.();
  }

  /** drop expired items, then the oldest unanswered ones (answered ones last) past the cap */
  private prune() {
    const cutoff = Date.now() - this.ttlMs;
    let kept = this.items.filter((i) => Date.parse(i.at) >= cutoff);
    if (kept.length > this.max) {
      const over = kept.length - this.max;
      const order = [...kept].sort((a, b) => Number(!!answerOf(a)) - Number(!!answerOf(b)) || a.at.localeCompare(b.at));
      const drop = new Set(order.slice(0, over).map((i) => i.id));
      kept = kept.filter((i) => !drop.has(i.id));
    }
    if (kept.length !== this.items.length) {
      this.items = kept;
      this.keys = new Set(kept.map(keyOf));
      this.changed();
    }
  }

  private add(item: Omit<ReviewItem, "id" | "at">): ReviewItem | undefined {
    const k = keyOf(item);
    if (this.keys.has(k)) return undefined;
    const full: ReviewItem = { id: crypto.randomUUID(), at: new Date().toISOString(), ...item };
    this.items.push(full);
    this.keys.add(k);
    this.prune();
    this.changed();
    return full;
  }

  /** from the decision model's answers on one text: keep the unsure ones and the ones it failed on */
  fromDecision(traces: DecisionTrace[], text: string): number {
    let n = 0;
    const [lo, hi] = this.band;
    for (const t of traces) {
      if (t.method === "hint") continue;
      if (t.method !== "error" && (t.pPersonal < lo || t.pPersonal > hi)) continue;
      const added = this.add({
        source: "decision",
        span: t.span,
        context: excerpt(text, t.span, this.radius),
        pPersonal: t.method === "error" ? undefined : round(t.pPersonal),
        modelLabel: t.label || undefined,
        method: t.method
      });
      if (added) n++;
    }
    return n;
  }

  /** an image line the OCR may have misread (see src/ocr-review.ts) */
  addOcr(input: { read: string; crop: string; engine: string; score?: number; why: OcrWhy; alt?: string }): ReviewItem | undefined {
    if (!input.crop) return undefined;
    return this.add({
      source: "ocr",
      span: input.read,
      context: "",
      ocr: { crop: input.crop, engine: input.engine, why: input.why, ...(typeof input.score === "number" ? { score: round(input.score) } : {}), ...(input.alt ? { alt: input.alt } : {}) }
    });
  }

  /** what an image line really says (the same text as read = the OCR read it right) */
  setFix(id: string, text: unknown, by: string): ReviewItem {
    const i = this.get(id);
    if (!i) throw new Error("No such item.");
    if (i.source !== "ocr") throw new Error("Only image lines take a corrected text.");
    const t = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!t) throw new Error("Type what the line says.");
    i.fix = { text: t.slice(0, 500), by, at: new Date().toISOString() };
    this.changed();
    return i;
  }

  /** a word someone says was missed (should be hidden) or hidden wrongly */
  report(input: { text: string; span: string; personal?: boolean; kind?: string; by?: string }): ReviewItem {
    const text = String(input.text ?? "");
    const span = String(input.span ?? "").trim();
    if (!span || !text.includes(span)) throw new Error("The word must appear in the text.");
    const expected = typeof input.personal === "boolean" ? { personal: input.personal, ...(isKind(input.kind) ? { kind: input.kind } : {}) } : undefined;
    const context = excerpt(text, span, this.radius);
    const existing = this.items.find((i) => dedupKey(i.span, i.context) === dedupKey(span, context));
    if (existing) {
      if (expected) existing.expected = expected;
      this.changed();
      return existing;
    }
    return this.add({ source: "report", span, context, expected, reportedBy: input.by })!;
  }

  list(filter?: { status?: ReviewStatus }): ReviewItem[] {
    this.prune();
    const all = [...this.items].reverse();
    return filter?.status ? all.filter((i) => statusOf(i) === filter.status) : all;
  }

  get(id: string): ReviewItem | undefined {
    return this.items.find((i) => i.id === id);
  }

  counts() {
    const c = { total: this.items.length, open: 0, judged: 0, labelled: 0, images: 0, imagesFixed: 0 };
    for (const i of this.items) {
      c[statusOf(i)]++;
      if (i.source === "ocr") {
        c.images++;
        if (i.fix) c.imagesFixed++;
      }
    }
    return c;
  }

  setLabel(id: string, input: { personal: boolean; kind?: string; note?: string }, by: string): ReviewItem {
    const i = this.get(id);
    if (!i) throw new Error("No such item.");
    if (i.source === "ocr") throw new Error("Image lines take the corrected text, not a personal/not personal answer.");
    if (typeof input.personal !== "boolean") throw new Error("personal must be true or false.");
    if (input.personal && !isKind(input.kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}.`);
    i.label = { personal: input.personal, ...(input.personal ? { kind: input.kind as ReviewKind } : {}), by, at: new Date().toISOString(), ...(input.note ? { note: String(input.note).slice(0, 500) } : {}) };
    this.changed();
    return i;
  }

  clearLabel(id: string): ReviewItem {
    const i = this.get(id);
    if (!i) throw new Error("No such item.");
    delete i.label;
    delete i.fix;
    this.changed();
    return i;
  }

  setJudge(id: string, j: NonNullable<ReviewItem["judge"]>) {
    const i = this.get(id);
    if (!i) return;
    i.judge = j;
    this.changed();
  }

  remove(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.id !== id);
    this.keys = new Set(this.items.map(keyOf));
    if (this.items.length !== before) this.changed();
    return this.items.length !== before;
  }
}

function round(p: number) {
  return Math.round(p * 1000) / 1000;
}

/** an image line: the same reading of the same pixels is one item */
function keyOf(i: Pick<ReviewItem, "span" | "context" | "ocr">) {
  return i.ocr ? dedupKey(i.span, `\u0001${crypto.createHash("sha256").update(i.ocr.crop).digest("base64url")}`) : dedupKey(i.span, i.context);
}

/** same word with the same surroundings (digits ignored) is one item */
function dedupKey(span: string, context: string) {
  return crypto.createHash("sha256").update(`${span}\u0000${context.replace(/\d/g, "0")}`).digest("base64url");
}

export interface KnownPersonal {
  span: string;
  kind?: ReviewKind;
}

/** every word answered personal (by a person, else the judge, else what a reporter expected) */
export function knownPersonal(items: ReviewItem[]): KnownPersonal[] {
  const out: KnownPersonal[] = [];
  for (const i of items) {
    const a = answerOf(i) ?? i.expected;
    if (a?.personal) out.push({ span: i.span, kind: a.kind });
  }
  return out.sort((a, b) => b.span.length - a.span.length);
}

/** a word's shape without its letters: "Rahul 98220" -> "Xxxxx 99999" */
export function shapeOf(span: string): string {
  return span.replace(/\p{Lu}/gu, "X").replace(/\p{Ll}/gu, "x").replace(/\p{L}/gu, "x").replace(/\d/g, "9");
}

/**
 * The item's text with the other personal values swapped for stand-ins (rules, in a scratch vault),
 * and the word itself as `mark(...)`. `word` is what goes in the mark: the word, its shape, or a stand-in.
 */
async function safeContext(item: ReviewItem, word: (scratch: SwaparangState) => string, known: KnownPersonal[] = []): Promise<string> {
  const scratch = new SwaparangState();
  // words answered personal elsewhere in the queue are stand-ins here too (the rules may not know them)
  for (const k of known) if (k.span !== item.span && item.context.includes(k.span)) encodeValue(k.span, conceptForLabel(k.kind ?? "PERSON"), scratch);
  const at = item.context.indexOf(item.span);
  const before = at >= 0 ? item.context.slice(0, at) : item.context;
  const after = at >= 0 ? item.context.slice(at + item.span.length) : "";
  const w = word(scratch);
  const [b, a] = [(await encodeText(before, scratch)).cloaked, (await encodeText(after, scratch)).cloaked];
  return `${b}${w}${a}`;
}

// ---------- judge model ----------

export interface JudgeConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** send the word itself, not its shape (always on for a private endpoint) */
  allowClear?: boolean;
  timeoutMs?: number;
}

export function judgeConfigFromEnv(env = process.env): JudgeConfig | undefined {
  const baseUrl = env.SWAPARANG_REVIEW_JUDGE_URL?.trim();
  if (!baseUrl) return undefined;
  return {
    baseUrl,
    model: env.SWAPARANG_REVIEW_JUDGE_MODEL?.trim() || "gpt-4o-mini",
    apiKey: env.SWAPARANG_REVIEW_JUDGE_API_KEY?.trim() || undefined,
    allowClear: /^(1|true|yes)$/i.test(env.SWAPARANG_REVIEW_JUDGE_ALLOW_CLEAR ?? ""),
    timeoutMs: Number(env.SWAPARANG_REVIEW_JUDGE_TIMEOUT_MS) || 60_000
  };
}

const JUDGE_SYSTEM = `You label data for a privacy filter that hides personal data before text goes to an AI provider.
Personal: the name of a private person (first name, surname, nickname, any case or spelling), a home address or the area someone lives in, an ID, account, policy or reference number, a phone, email, username or handle, or the employer, bank, school or clinic of a particular person.
Not personal: ordinary words, products, apps, brands or companies mentioned in general, public places mentioned as places, famous or public figures, job titles.
Reply with JSON only: {"personal": true or false, "kind": "PERSON" | "ADDRESS" | "ORG" | "ID" | "CONTACT" | "NONE", "reason": "a few words"}`;

export function judgeSeesClear(cfg: JudgeConfig): boolean {
  return !!cfg.allowClear || isPrivateEndpoint(cfg.baseUrl);
}

/** the question sent to the judge model (exported for tests) */
export async function judgeQuestion(item: ReviewItem, clear: boolean, known?: KnownPersonal[]): Promise<string> {
  const ctx = await safeContext(item, () => `⟦${clear ? item.span : shapeOf(item.span)}⟧`, known);
  const what = clear
    ? `the word "${item.span}" marked ⟦ ⟧`
    : "the word marked ⟦ ⟧. Its letters are hidden for privacy (X = capital letter, x = small letter, 9 = digit): judge it from the text around it";
  return `Text (other personal values were already swapped for made-up stand-ins):\n<<<\n${ctx}\n>>>\n\nIn this text, is ${what} personal data?`;
}

export async function judgeItem(
  cfg: JudgeConfig,
  item: ReviewItem,
  fetchImpl: typeof fetch = fetch,
  known?: KnownPersonal[]
): Promise<NonNullable<ReviewItem["judge"]>> {
  const clear = judgeSeesClear(cfg);
  const res = await fetchImpl(`${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0,
      messages: [
        { role: "system", content: JUDGE_SYSTEM },
        { role: "user", content: await judgeQuestion(item, clear, known) }
      ]
    }),
    signal: AbortSignal.timeout(cfg.timeoutMs ?? 60_000)
  });
  if (!res.ok) throw new Error(`judge model answered HTTP ${res.status}`);
  const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const text = body.choices?.[0]?.message?.content ?? "";
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("judge model gave no JSON");
  const parsed = JSON.parse(json) as { personal?: unknown; kind?: unknown; reason?: unknown };
  if (typeof parsed.personal !== "boolean") throw new Error("judge model gave no yes/no");
  const kind = isKind(parsed.kind) ? parsed.kind : parsed.personal ? (/\d/.test(item.span) ? "ID" : "PERSON") : undefined;
  return {
    personal: parsed.personal,
    ...(parsed.personal ? { kind } : {}),
    reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 300) : undefined,
    by: `judge:${cfg.model}`,
    at: new Date().toISOString(),
    saw: clear ? "clear" : "masked"
  };
}

// ---------- training rows ----------

export interface TrainingRow {
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
}

const LETTERS = "ABCDEFGHIJ";

/**
 * Fine-tuning rows in the decision model's exact prompt layout (eval/decision/finetune/train.jsonl),
 * from every answered item: the yes/no question, and the kind question when it is personal.
 * Every personal value is a stand-in; a word judged not personal stays as it is (it is the lesson).
 * `judged: false` leaves out items only a judge model answered.
 */
export async function trainingRows(items: ReviewItem[], opts?: { judged?: boolean }): Promise<TrainingRow[]> {
  const rows: TrainingRow[] = [];
  const known = knownPersonal(items);
  for (const item of items) {
    const ans = item.label ?? (opts?.judged === false ? undefined : item.judge);
    if (!ans) continue;
    let shown = item.span;
    const state = await safeContext(item, (scratch) => {
      if (!ans.personal) return item.span;
      const fake = encodeValue(item.span, conceptForLabel(ans.kind ?? "PERSON"), scratch);
      shown = fake && fake !== item.span ? likeOriginal(fake, item.span, ans.kind) : shapeOf(item.span);
      return shown;
    }, known);
    const row = (q: string, options: string[], letter: string): TrainingRow => ({
      messages: [
        { role: "system", content: SYSTEM_LETTER },
        { role: "user", content: decisionPrompt(state, q, options) },
        { role: "assistant", content: letter }
      ]
    });
    rows.push(row(PERSONAL_QUESTION(shown), PERSONAL_OPTIONS, ans.personal ? "B" : "A"));
    if (ans.personal && ans.kind) {
      const k = KIND_LABELS.indexOf(ans.kind);
      if (k >= 0) rows.push(row(KIND_QUESTION(shown), KIND_OPTIONS, LETTERS[k]));
    }
  }
  return rows;
}

export interface OcrRow {
  /** the line as a PNG data URL */
  image: string;
  /** what it says (the training target) */
  text: string;
  /** what the OCR read */
  read: string;
  engine: string;
  why: OcrWhy;
}

/**
 * Line images with their true text, for fine-tuning the OCR reader (Mirage), from every corrected
 * image line. These hold real pixels and real text: keep the file on the training machine only.
 */
export function ocrRows(items: ReviewItem[]): OcrRow[] {
  return items
    .filter((i) => i.source === "ocr" && i.ocr && i.fix)
    .map((i) => ({ image: `data:image/png;base64,${i.ocr!.crop}`, text: i.fix!.text, read: i.span, engine: i.ocr!.engine, why: i.ocr!.why }));
}

/**
 * A name's stand-in in the original's form, since the form is often the lesson: "bunty" (one word,
 * lower case) stays one lower-case word, not "Tushar Menon"
 */
export function likeOriginal(fake: string, original: string, kind?: string): string {
  if ((kind ?? "PERSON") !== "PERSON") return fake;
  const words = original.trim().split(/\s+/).length;
  let out = fake.trim().split(/\s+/).slice(0, Math.max(words, 1)).join(" ");
  if (original === original.toLowerCase()) out = out.toLowerCase();
  else if (original === original.toUpperCase()) out = out.toUpperCase();
  return out;
}

/** the queue from the environment, or undefined when capture is off */
export function reviewQueueFromEnv(env = process.env, defaults?: { dir?: string }): ReviewQueue | undefined {
  if (!/^(1|true|yes|on)$/i.test(env.SWAPARANG_REVIEW_CAPTURE ?? "")) return undefined;
  const band = (env.SWAPARANG_REVIEW_BAND ?? "").split(",").map(Number);
  return new ReviewQueue({
    filePath: env.SWAPARANG_REVIEW_PATH?.trim() || (defaults?.dir ? path.join(defaults.dir, "review-queue.enc") : undefined),
    secret: env.SWAPARANG_REVIEW_SECRET || undefined,
    max: Number(env.SWAPARANG_REVIEW_MAX) || undefined,
    ttlDays: Number(env.SWAPARANG_REVIEW_TTL_DAYS) || undefined,
    band: band.length === 2 && band.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) && band[0] <= band[1] ? [band[0], band[1]] : undefined
  });
}
