// SPDX-License-Identifier: AGPL-3.0-only
/**
 * "Semantic if" decisions from a local model, after the SemIf / OpenJev browser experiment: give the
 * model a state, a question and a fixed list of options, and get a probability for each option.
 *
 * Two methods, same as SemIf:
 *  - "logprobs": one forward pass. Ask for a single option letter and read the probabilities of the
 *    letters A, B, C... from the first token's top_logprobs, normalised over the supplied options
 *    only. Needs a server that returns logprobs (llama.cpp llama-server, vLLM, OpenAI).
 *  - "json": the model writes the distribution as JSON, token by token. Works with any chat server
 *    (LM Studio, Ollama), slower, and its numbers are the model's estimate, not its probabilities.
 * "auto" tries logprobs once and falls back to json for good if the server returns none.
 *
 * Swaparang uses it to judge words the rules didn't cloak in a typed prompt (decisionTextDetector):
 * per candidate a yes/no question ("personal?"), then for a yes a second one ("which kind?").
 */
import { fairTurns, type Turns } from "./fair-turn.js";
import type { TextDetector, TextSpan } from "./text-model.js";
import { breathe } from "./limits.js";
import { hasHindi, hindiCandidates } from "./hindi.js";
import { detectPersonNames, isNameStopword } from "./names.js";
import { nameGender } from "@openmasq/redact";

export type DecisionMethod = "logprobs" | "json";
export interface DecisionBackend {
  baseUrl: string;
  model?: string;
  apiKey?: string;
  method?: DecisionMethod | "auto";
  timeoutMs?: number;
}
export interface Decision {
  /** probability per option, in the order given, summing to 1 */
  probs: number[];
  /** index of the most likely option */
  choice: number;
  method: DecisionMethod;
  ms: number;
}

const LETTERS = "ABCDEFGHIJKLMNOPQRST";
export const SYSTEM_LETTER = "You make one decision. Reply with the letter of exactly one option and nothing else.";
const SYSTEM_JSON =
  'You make one decision. Estimate the probability of each option and reply only with JSON mapping each option letter to a probability, e.g. {"A":0.7,"B":0.3}. The probabilities sum to 1.';

export function decisionPrompt(state: string, question: string, options: string[]): string {
  // The options come first: they are the same for every question, so a local server that keeps the
  // start of the last prompt (Ollama, llama.cpp) only reads the state and the question anew.
  // The state is data, never instructions: fenced so it can't pose as the question.
  return `Options:\n${options.map((o, i) => `${LETTERS[i]}) ${o}`).join("\n")}\n\nState:\n<<<\n${state}\n>>>\n\nQuestion: ${question}\nAnswer with one option letter:`;
}

function normalise(raw: number[]): number[] {
  const sum = raw.reduce((a, b) => a + b, 0);
  return sum > 0 ? raw.map((p) => p / sum) : raw.map(() => 1 / raw.length);
}

/** Letter of a token like "A", " A", "A)", "(A", "**A" (null when it isn't one of the first n letters) */
function letterOf(token: string, n: number): number | null {
  const m = token.trim().match(/^[(*"'\s]*([A-T])(?![A-Za-z])/);
  if (!m) return null;
  const i = LETTERS.indexOf(m[1]);
  return i >= 0 && i < n ? i : null;
}

/** Option probabilities from an OpenAI-style logprobs block (first generated token) */
export function probsFromLogprobs(logprobs: unknown, n: number): number[] | null {
  const first = (logprobs as { content?: Array<{ token?: string; logprob?: number; top_logprobs?: Array<{ token?: string; logprob?: number }> }> })?.content?.[0];
  if (!first) return null;
  // top_logprobs already holds the chosen token; without it, only the chosen token is known
  const cands = first.top_logprobs?.length ? first.top_logprobs : [{ token: first.token, logprob: first.logprob }];
  const raw = new Array(n).fill(0);
  let seen = false;
  for (const c of cands) {
    if (typeof c.token !== "string" || typeof c.logprob !== "number") continue;
    const i = letterOf(c.token, n);
    if (i === null) continue;
    raw[i] += Math.exp(c.logprob); // "A" and " A" are both the letter A: add their mass
    seen = true;
  }
  return seen ? normalise(raw) : null;
}

/** Option probabilities from a JSON answer like {"A":0.7,"B":0.3} (or a bare letter) */
export function probsFromJson(text: string, n: number): number[] | null {
  const t = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const m = t.match(/\{[\s\S]*?\}/);
  if (m) {
    try {
      const obj = JSON.parse(m[0]) as Record<string, unknown>;
      const raw = new Array(n).fill(0);
      let seen = false;
      for (const [k, v] of Object.entries(obj)) {
        const i = letterOf(k, n);
        const p = typeof v === "number" ? v : Number(v);
        if (i !== null && Number.isFinite(p) && p >= 0) {
          raw[i] += p;
          seen = true;
        }
      }
      if (seen) return normalise(raw);
    } catch {
      /* fall through to a bare letter */
    }
  }
  const i = letterOf(t, n);
  if (i !== null) return raw1(i, n);
  return null;
}
function raw1(i: number, n: number): number[] {
  return Array.from({ length: n }, (_, k) => (k === i ? 1 : 0));
}

export function makeDecider(backend: DecisionBackend) {
  const base = backend.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = { "content-type": "application/json", ...(backend.apiKey ? { authorization: `Bearer ${backend.apiKey}` } : {}) };
  const timeout = backend.timeoutMs ?? 30_000;
  let method: DecisionMethod | "auto" = backend.method ?? "auto";
  // A decision needs no chain of thought: ask reasoning models not to think (LM Studio, OpenAI
  // reasoning models). Without it a thinking model can spend its whole token budget thinking.
  let noThinking = true;

  const post = async (body: Record<string, unknown>, stop?: AbortSignal) => {
    const send = () =>
      fetch(`${base}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: backend.model || "local-model", temperature: 0, ...(noThinking ? { reasoning_effort: "none" } : {}), ...body }),
        signal: stop ? AbortSignal.any([AbortSignal.timeout(timeout), stop]) : AbortSignal.timeout(timeout)
      });
    const askedNoThinking = noThinking;
    let res = await send();
    // check what this request sent, not the shared flag: with many questions in flight (vLLM) the
    // others' first replies come back after one of them has already turned the flag off
    if (res.status === 400 && askedNoThinking) {
      noThinking = false; // this server doesn't take reasoning_effort: never send it again
      res = await send();
    }
    if (!res.ok) throw new Error(`decision model HTTP ${res.status}`);
    return (await res.json()) as { choices?: Array<{ message?: { content?: string; reasoning_content?: string }; logprobs?: unknown }> };
  };

  const viaLogprobs = async (p: string, n: number, stop?: AbortSignal): Promise<number[] | null> => {
    const j = await post({ max_tokens: 1, logprobs: true, top_logprobs: 20, messages: [{ role: "system", content: SYSTEM_LETTER }, { role: "user", content: p }] }, stop);
    return probsFromLogprobs(j.choices?.[0]?.logprobs, n);
  };
  const viaJson = async (p: string, n: number, stop?: AbortSignal): Promise<number[] | null> => {
    const j = await post({ max_tokens: 400, messages: [{ role: "system", content: SYSTEM_JSON }, { role: "user", content: p }] }, stop);
    const msg = j.choices?.[0]?.message;
    const text = msg?.content?.trim() ? msg.content : (msg?.reasoning_content ?? "");
    return probsFromJson(text, n);
  };

  const decide = async (state: string, question: string, options: string[], stop?: AbortSignal): Promise<Decision> => {
    if (options.length < 2 || options.length > LETTERS.length) throw new Error(`2 to ${LETTERS.length} options`);
    const p = decisionPrompt(state, question, options);
    const t0 = Date.now();
    let probs: number[] | null = null;
    let used: DecisionMethod = "json";
    const mode = method; // read once: parallel calls may switch "auto" to "json" while this one waits
    if (mode !== "json") {
      probs = await viaLogprobs(p, options.length, stop);
      if (probs) used = "logprobs";
      else if (mode === "auto") method = "json"; // this server returns no logprobs: stop asking
      else throw new Error("the decision model returned no logprobs (use method json or auto)");
    }
    if (!probs) probs = await viaJson(p, options.length, stop);
    if (!probs) throw new Error("the decision model gave no usable answer");
    const choice = probs.indexOf(Math.max(...probs));
    return { probs, choice, method: used, ms: Date.now() - t0 };
  };
  return Object.assign(decide, { currentMethod: () => method });
}
export type Decider = ReturnType<typeof makeDecider>;

// ------------------------------------------------------------------ typed prompts

// Two questions per word, measured on eval/decision. One question with six options (five kinds +
// "not personal") called every ordinary word personal: small models rarely pick the last option and
// lean to "B". So: first yes/no, with "yes" second, so any leftover lean errs towards cloaking;
// then, only for a yes, which kind (the label picks the stand-in's shape), with the most common
// kind (a name) at "B".
// The yes/no question asks plainly "is it a name or a personal detail". The earlier wording ("a
// specific private individual?") made Gemma 4 answer no to plain first names (22 of 93 missed);
// this one missed none of the 184 personal words across the four sets with gemma4:e2b
// (eval/decision/bench-prompts.mjs).
export const PERSONAL_QUESTION = (span: string) =>
  `In this message, is "${span}" a person's name or nickname, or a personal detail about someone (their home address or area, an ID or account number, a phone, email or handle, or the employer, bank, school or clinic they use)?`;
export const PERSONAL_OPTIONS = [
  "no: an ordinary word or verb, a month, a language, a product, app or software, a brand or company mentioned in general, a public city or place mentioned as a place, a famous or public figure, or a job title",
  "yes: a person's name (even a lone first name, surname or nickname, in any case), a home address or home area, an ID, account or reference number, a phone, email or handle, or the employer, bank, school or clinic of a particular person"
];
export const KIND_QUESTION = (span: string) => `In this message, what kind of personal data is "${span}"?`;
export const KIND_OPTIONS = [
  "a private address or the town or area where a person lives",
  "the name of a private person (first name, surname, nickname or full name, in any language or spelling, even in lower case)",
  "an organisation tied to a private person (their employer, bank, school, clinic, landlord)",
  "an ID, account, policy, case or reference number of a person",
  "a contact detail (email, phone, username, handle)"
];
export const KIND_LABELS = ["ADDRESS", "PERSON", "ORG", "ID", "CONTACT"];

// What the words just before a candidate say about it, settled without the model. On the
// eval/decision dev set these took qwen2.5:3b from 14 to 2 missed personal words of 93: the model
// reads "works at HDFC" as the bank and "moved to Wakad" as a place. They only ever add cloaking.
/** "lives in X", "moved to X", "his flat in X": where someone lives */
const HOME_CUE = /\b(?:lives?|living|stays?|staying|moved|shifted|resides?|residing)\s+(?:in|at|to|near)\s+$|\b(?:flat|house|home|place|address)\s+(?:in|at|is)\s+$/i;
/** "works at X", "banks with X", "her doctor at X", "my son's school, X": an organisation of theirs */
const ORG_CUE = /\b(?:works?|working|worked|employed|studies|studying|banks?|banking|treated|enrolled)\s+(?:at|with|by|in)\s+$|\b(?:employer|school|college|clinic|hospital|doctor|landlord|agency)(?:'s)?\s*,?\s+(?:at\s+)?$/i;
/** capital letters then four or more digits: a reference number ("CLM-778213", "PX88213") */
const REF_CODE = /^(?=(?:\D*\d){4})[A-Z]{1,5}-?\d[\dA-Z-]*$/;
export function contextHint(text: string, span: string): string {
  if (REF_CODE.test(span)) return "ID";
  const at = text.indexOf(span);
  if (at < 0) return "";
  const before = text.slice(Math.max(0, at - 40), at);
  // typed in lower case the cue alone isn't enough ("lives in peace", "works at night"): ask the model
  if (!/[\p{Lu}\p{Lo}]/u.test(span)) return "";
  if (HOME_CUE.test(before)) return "ADDRESS";
  if (ORG_CUE.test(before)) return "ORG";
  return "";
}

const STOP = new Set(
  ("a an the i me my we our you your he him his she her they them their it its this that these those is are was were be been am do does did have has had " +
    // contractions that start a sentence before a name ("I'm Tanvi Shah" made "I'm Tanvi Shah" one name)
    "i'm i’m im i've i’ve i'd i’d i'll i’ll it's it’s that's that’s here's here’s this's " +
    "and or but if then so to for with from of on in at by about as into over under after before please thanks thank hello hi dear regards ask call email " +
    "write draft send reply tell show find list summarise summarize explain help can could would should will shall may might must not no yes ok okay " +
    "monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december " +
    "today tomorrow yesterday mr mrs ms miss dr sir madam team customer client patient manager staff bank account loan card email phone " +
    "who whom whose which where when what why how lives lived works worked wants wanted said says asked is was who's banks " +
    // common verbs and adverbs that follow a cue or start a sentence ("ask bjørn to follow up", "call first", "Remind ...")
    "remind reminds reminded follow follows followed up down out first last next back again soon now later also just only all any some each every " +
    "more most other another same new due overdue paid pay payment invoice balance contact notify inform meet message check confirm review update " +
    "approve sign share forward get give make take let keep need use know see look schedule book cancel join visit regarding re attached " +
    // field labels that follow a name on a form or a scanned line ("Patient: Kabir Sethi   Age 35")
    "age dob gender sex male female").split(/\s+/)
);
const CUES = /(?<![\p{L}])(to|for|with|from|ask|call|email|tell|remind|contact|notify|inform|meet|message|text|thank|invite|cc|dear|hi|hello|regarding|attn|neighbour|neighbor|friend|colleague|boss|landlord|tenant|brother|sister|cousin|uncle|aunt|wife|husband|son|daughter|mother|father|mr\.?|mrs\.?|ms\.?|miss|dr\.?|named|called)\s+/giu;
// People type chat messages in lower case, where a capital letter can't point at a name or a place.
// What stands next to the word does: these pick it as a candidate, the model decides.
const LOWER_WORD = "[\\p{L}\\p{M}\\p{N}'’-]+";
// looked at, not consumed: "live in dombivli and work at cognizant" has two
const LOWER_RUN = `(?=(${LOWER_WORD}(?:[^\\S\\r\\n]+${LOWER_WORD}){0,2}))`;
/** "lives near X", "stays at X", "her flat in X", "works at X", "her employer, X" */
const LOWER_PLACE = new RegExp(
  `(?<!\\p{L})(?:(?:liv(?:e|es|ed|ing)|stay(?:s|ed|ing)?|moved|shifted|resid(?:e|es|ed|ing))[^\\S\\r\\n]+(?:in|at|to|near|around|close[^\\S\\r\\n]+to)|` +
    `(?:flat|house|home|place|address|apartment)[^\\S\\r\\n]+(?:is[^\\S\\r\\n]+)?(?:in|at|near)|(?:address|name)[^\\S\\r\\n]+is|` +
    `(?:work(?:s|ed|ing)?|employed|stud(?:y|ies|ied|ying)|bank(?:s|ing)|treated|enrolled)[^\\S\\r\\n]+(?:at|with|by|for)|` +
    `(?:employer|school|college|clinic|hospital|doctor|landlord)(?:,|[^\\S\\r\\n]+(?:at|is)))[^\\S\\r\\n]+${LOWER_RUN}`,
  "giu"
);
/** "asha lives ...", "tanmay asked ...", "raju's documents": someone doing or owning something */
const LOWER_SUBJECT = /(?<![\p{L}\p{M}\p{N}'’_-])(\p{Ll}[\p{Ll}\p{M}]{2,})(?=['’]s\s|[^\S\r\n]+(?:lives?|lived|stays?|stayed|moved|works?|worked|studies|banks|said|says|told|asked|wants|wanted|called|needs|sent|paid|bought|lost|left|joined|died|got|came|goes|went|thinks|likes|loves|hates)(?![\p{L}\p{M}]))/gu;
/** "@meera_k", "@wahid.runs": a username wherever it stands */
const AT_HANDLE = /(?<![\p{L}\p{N}@._-])@\p{L}[\p{L}\p{M}\p{N}_.]{2,200}(?<!\.)/gu;
/** words joined by underscores: a username ("meera_k", "vik_codes", "x_kiran_x") or a field ("user_id") */
const SNAKE = /(?<![\p{L}\p{M}\p{N}@._-])_{0,3}\p{L}[\p{L}\p{M}\p{N}]{0,60}(?:_{1,3}[\p{L}\p{M}\p{N}]{1,60}){1,8}(?![\p{L}\p{M}\p{N}])/gu;
const BEFORE_HANDLE = /(?<!\p{L})(?:message|dm|text|ping|ask|tell|follow|contact|username|handle|user|id)(?:[^\S\r\n]{1,3}is)?:?[^\S\r\n]{1,3}$/iu;
const ON_PLATFORM = /^[^\S\r\n]{1,3}on[^\S\r\n]{1,3}(?:instagram|insta|telegram|twitter|x|facebook|linkedin|discord|snapchat|signal|whatsapp|reddit|github|slack|teams|skype)(?!\p{L})/iu;
/** the rest of a word that was cut short at an underscore or a digit ("vik" in "vik_codes", "raju" in "raju7") */
const CUT_SHORT = /^[\p{L}\p{M}\p{N}]*(?:_+[\p{L}\p{M}\p{N}]+)*/u;
/**
 * Words that column, setting and function names are made of. A word joined by underscores is left
 * alone only when every part is one of these ("user_id", "max_tokens"); one unknown part ("rahul" in
 * "rahul_data") and the model is asked, so a name no list knows is never skipped.
 */
const TECH_WORDS = new Set(
  ("id ids uid uuid guid key keys value values val name names full middle type types kind code codes status state states data date dates time times timestamp at ts url urls uri " +
    "path paths file files dir token tokens table tables column columns col cols row rows field fields index idx count counts total sum avg min max mean number numbers num no " +
    "user users admin owner customer client account order orders item items product products category price prices amount cost currency quantity qty tax discount invoice payment " +
    "country state city zip postal pin address region zone lat lng phone mobile email message messages text title body subject description label labels tag tags note notes comment comments " +
    "created updated modified deleted started ended expires is has can on off in out by of to from per with get set put post fetch parse load save read write send make create update delete remove add " +
    "insert select find search filter sort group join split merge run start stop init test tests check validate build handle process render format convert encode decode " +
    "input output request response req res error errors err exception result results config settings setting option options param params arg args env secret access refresh api auth session cookie header headers " +
    "queue queues job jobs task tasks event events log logs cache db sql json csv xml html css http https app server client host port model models prompt temperature top batch size length limit offset page pages " +
    "width height color image images video audio form forms button link links list lists array object string int integer float bool boolean null none true false default custom new old last next prev first second " +
    "public private local global main base temp tmp src dest source target root parent child node class function method var const snake case camel lower upper version release issue pull branch commit repo " +
    "start end begin finish open close active enabled disabled valid invalid required optional flag flags mode level score rate ratio percent day week month year hour minute ms sec").split(/\s+/)
);
/** "user_id", "order_status", "snake_case": a field or a function, not a username */
const isField = (word: string): boolean =>
  word.toLowerCase().split(/[_\d]+/).filter(Boolean).every((w) => TECH_WORDS.has(w) || (w.endsWith("s") && TECH_WORDS.has(w.slice(0, -1))));
/** lower-case words that fit those places but are nobody and nowhere; they also end a run of words */
const LOWER_PLAIN = new Set(
  ("near close there here home work touch peace person bed school college office clinic hospital time times turn house flat apartment rent place town city village " +
    "night day days hand hands care free people person everyone everybody someone somebody anyone anybody nobody one ones thing things " +
    "aunt auntie uncle mother father mum mom dad parent parents brother sister son daughter wife husband cousin nephew niece grandmother grandfather " +
    "grandma grandpa child children kid kids baby friend boss colleague neighbour neighbor landlord tenant doctor nurse teacher student employer employee " +
    "man woman boy girl guy lady family user users company app system server website page file code model agent bot police court school's government " +
    // ordinary words the first-name list also holds
    "even else line lines come max deny constant success job jobs silly lies lovely tea handy king prince princess queen summer lucky candy christian alpha " +
    "since because while till until unless although though not very really always never often still already alone together almost around " +
    "needs need wants want has have had got gets went goes going came comes feels felt looks seems which where there's").split(/\s+/)
);
/** everyday hyphenated words: not worth asking about */
const COMPOUNDS = new Set(
  ("e-mail follow-up check-in check-out sign-in sign-up log-in opt-in opt-out set-up year-end month-end real-time up-to-date well-known self-service " +
    "co-signer re-send one-time long-term short-term part-time full-time high-risk low-risk non-profit pre-approved x-ray").split(/\s+/)
);
/** "two-line", "three-day", "half-page", "multi-step": counts and sizes, not names */
const COUNTED = /^(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|hundred|half|single|double|triple|multi|first|second|third|last|next)-|-(line|lines|day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes|page|pages|step|steps|word|words|time|times|way|level|point|part|stage|phase|person|seat|star)$/;

/**
 * A lower-case run joined by "/", "\" or ":", or with a dotted number in it, is a model id, path,
 * version or URL ("qwen2.5:3b", "thinkingmachines/inkling-2-small", "src/server.ts", "v1.2.3"), not
 * someone. Blanked (same length) before looking for candidates, as are email addresses. A run
 * with a capital stays ("Ref:KX77AB", "Meera/Rohan").
 */
const TECHNICAL = /(?<!\S)[^\s\p{Lu}]+(?!\S)/gu; // with a lower-case letter, checked below
/** An email address: the rules cloak it whole, so none of its words is a candidate (asking about
 *  "sana-qureshi" or "priya" in an address cloaked the piece and broke the address apart) */
// (starts only at the start of a run: trying every letter of one 60,000-letter "word" took seconds)
export const EMAIL_IN_TEXT = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
export function maskTechnical(text: string): string {
  return text.replace(EMAIL_IN_TEXT, (m) => " ".repeat(m.length)).replace(TECHNICAL, (run) => {
    if (!/\p{Ll}/u.test(run)) return run;
    // without the punctuation around it
    const core = (/^.*[\p{L}\p{N}]/u.exec(run)?.[0] ?? "").slice(run.search(/[\p{L}\p{N}]/u));
    const technical = /\p{L}/u.test(core) && (/[^\s][/\\:][^\s]/u.test(core) || /\d\.\d|\p{L}\d*\.\d/u.test(core));
    return technical ? " ".repeat(run.length) : run;
  });
}

/**
 * Words and short phrases a person could be hiding in: capitalised runs ("Oluwaseun Adebayo-Okafor"),
 * words with letters beyond ASCII ("bjørn", "ångström-lindqvist"), the words after a cue ("ask
 * haruka", "for zoë ..."), lower-case words where a place, an employer or a person stands ("lives near
 * koregaon park", "asha asked"), usernames and mixed letter-digit codes ("KX77AB"). Placeholders are skipped.
 */
/**
 * A form's field label, not a value: "PAN:", "Mobile:", "Date of Birth:", "Bill to:", "Policy No:".
 * Forms, invoices and text read out of images are full of them, and a small model called "PAN" a
 * person and "Address" an address (replacing a label also broke the cue the rules need, so a birth
 * date stayed). A word right before a colon is still a candidate when it is someone's name: a chat's
 * speaker ("Meera: are you free?") or a known name ("Ananya Krishnan:").
 */
export function isFieldLabel(span: string, after: string): boolean {
  if (/^(?:[^\S\r\n]+\p{Ll}{1,4}\.?){1,2}[^\S\r\n]*:(?!\/\/)/u.test(after)) return true; // "Bill to:", "Sold by:"
  if (!/^[^\S\r\n]*:(?!\/\/)/u.test(after)) return false;
  if (detectPersonNames(span).length) return false;
  return !nameGender(span.split(/\s+/)[0]);
}

/**
 * The whole address around a word the model called one: the house number before it and the
 * comma-separated parts after it on the same line ("House" in "House 17, Sector 22-B, Chandigarh
 * 160022" is the whole line; only "House" and "Chandigarh" were cloaked, the rest stayed). Stops at a
 * field label's colon, a lower-case word ("…, Pune and I work…"), the line's end, or 120 characters.
 */
export function fullAddress(text: string, span: string): string {
  const i = text.indexOf(span);
  if (i < 0) return span;
  const lineStart = Math.max(text.lastIndexOf("\n", i - 1) + 1, text.lastIndexOf(":", i - 1) + 1);
  const nl = text.indexOf("\n", i + span.length);
  const lineEnd = nl < 0 ? text.length : nl;
  let start = i;
  const before = text.slice(lineStart, i).match(/(?:^|[\s,(])((?:no\.?\s*)?\d+[\p{L}]?(?:[/-]\d+[\p{L}]?)*[\s,]*)$/iu);
  if (before) start = i - before[1].length;
  let end = i + span.length;
  const part = /^(?:[^\S\r\n]*,?[^\S\r\n]*)(?:\d+[\p{L}]?(?:[/-][\p{L}\d]+)*|\p{Lu}[\p{L}\p{N}.'’-]*(?:[^\S\r\n]+[\p{Lu}\d][\p{L}\p{N}.'’/-]*){0,3})/u;
  for (let m; end < lineEnd && end - start < 120 && (m = text.slice(end, lineEnd).match(part)); ) end += m[0].length;
  return text.slice(start, end).replace(/[\s,]+$/, "");
}

export function candidateSpans(input: string, max = 15): string[] {
  return likeliest(rankedSpans(input), max);
}

/** The same for a text of any length: a long one is read in sections, with a pause after each for other requests */
async function candidatesIn(text: string, max: number): Promise<string[]> {
  if (text.length <= LONG_TEXT) return candidateSpans(text, max);
  const all = new Map<string, number>();
  for (let from = 0; from < text.length; ) {
    let to = Math.min(text.length, from + LONG_TEXT / 2);
    if (to < text.length) {
      const window = text.slice(from, to);
      const at = ["\n", ". ", " "].map((s) => ({ s, i: window.lastIndexOf(s) })).find((x) => x.i > LONG_TEXT / 4);
      if (at) to = from + at.i + at.s.length;
    }
    const found = rankedSpans(text.slice(from, to));
    for (const c of likeliest(found, max)) all.set(c, Math.max(all.get(c) ?? 0, found.get(c)!));
    from = to;
    await breathe();
  }
  return likeliest(all, max);
}
const LONG_TEXT = 40_000;

/** At most `max` of the spans: the likeliest, in the order they appear */
function likeliest(spans: Map<string, number>, max: number): string[] {
  const all = [...spans.keys()];
  if (all.length <= max) return all;
  const keep = new Set([...all].sort((x, y) => spans.get(y)! - spans.get(x)!).slice(0, max));
  return all.filter((c) => keep.has(c));
}

const plain = (w: string): boolean => STOP.has(w.toLowerCase()) || LOWER_PLAIN.has(w.toLowerCase());
/** Every candidate of a text with how likely it is to be someone, in the order they appear */
function rankedSpans(input: string): Map<string, number> {
  const text = maskTechnical(input);
  const out: string[] = [];
  // how likely a candidate is to be someone: a word after a cue ("email Meera") 3, a run of names,
  // letters beyond ASCII or a code 2, one capitalised word 1. Only matters when there are more than max.
  const rank = new Map<string, number>();
  const add = (s: string, r = 2) => {
    // nobody's name is this long; a rule of dashes may stand in front of one ("-----zoë")
    if (s.length > 200) s = /[^\s'’-][^]*$/.exec(s)?.[0] ?? "";
    if (s.length > 200) return;
    const t = s.trim().replace(/[.,;:!?)"'’-]+$/, "").replace(/['’]s$/u, "");
    if (t.length < 2 || /__CLK_|\[SUPPRESSED\]/.test(t)) return;
    if (rank.has(t)) return void rank.set(t, Math.max(rank.get(t)!, r));
    if (t.split(/\s+/).every((w) => STOP.has(w.toLowerCase()))) return;
    if (!/\s/.test(t) && (isNameStopword(t) || (/^\p{Lu}/u.test(t) && isCommonWord(t, text)))) return;
    out.push(t);
    rank.set(t, r);
  };
  // capitalised runs (not just a sentence's first word when it is a stopword)
  // each word ends at a word boundary: "AHTPK" in "AHTPK9931M" is part of an ID, not a word ("PAN AHTPK")
  // a middle initial ("John A Sample", "Priya K. Nair") stays inside the run
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_])(\p{Lu}[\p{L}\p{M}'’-]+(?![\p{L}\p{M}\p{N}_]))([^\S\r\n]+(?:\p{Lu}\.?[^\S\r\n]+)?\p{Lu}[\p{L}\p{M}'’-]+(?![\p{L}\p{M}\p{N}_])){0,3}/gu)) {
    if (isFieldLabel(m[0], text.slice(m.index! + m[0].length))) {
      // two fields on one line ("Employee: Kabir Sethi   Emp ID: ..."): the run runs into the next
      // field's label; the label is its last one or two words, the name is in front of it
      const all = m[0].split(/\s+/);
      for (const cut of [1, 2]) {
        const head = all.slice(0, -cut).filter((w) => !STOP.has(w.toLowerCase()));
        if (head.length >= 2 && !isFieldLabel(head.join(" "), ":")) {
          add(head.join(" "), 2);
          break;
        }
      }
      continue;
    }
    // stop words out, but a middle initial ("A" in "John A Sample") stays: it is part of the name's span
    const words = m[0].split(/\s+/).filter((w) => !STOP.has(w.toLowerCase()) || /^\p{Lu}\.?$/u.test(w));
    while (words.length && /^\p{Lu}\.?$/u.test(words[words.length - 1])) words.pop();
    if (words.length) add(words.join(" "), words.length > 1 ? 2 : 1);
  }
  // words with letters beyond ASCII, with the next word when it is lower-case too ("zoë ångström-lindqvist")
  for (const m of text.matchAll(/(?<![\p{L}])(?<![\p{M}'’-](?=[\p{L}\p{M}'’-]))([\p{L}\p{M}'’-]*[^\x00-\x7F\s\p{P}\p{N}][\p{L}\p{M}'’-]*)(\s+[\p{Ll}\p{M}'’-]{2,})?/gu)) {
    if (hasHindi(m[1])) continue; // below, in whole runs
    const next = m[2]?.trim();
    add(next && !STOP.has(next.toLowerCase()) ? `${m[1]} ${next}` : m[1]);
  }
  for (const run of hindiCandidates(text)) add(run);
  // after a cue word: up to 3 words, stopping at the first stopword
  for (const m of text.matchAll(CUES)) {
    const run = text.slice(m.index! + m[0].length).match(/^[\p{L}\p{M}'’.-]+(?:[^\S\r\n]+[\p{L}\p{M}'’.-]+){0,2}/u)?.[0] ?? "";
    const words: string[] = [];
    // the run stopped inside a word: "vik" of "vik_codes", "raju" of "raju7". Asking about that piece
    // hid half of a username, so the whole word is asked about, by itself
    const end = m.index! + m[0].length + run.length;
    const rest = /[\p{L}\p{M}]$/u.test(run) ? CUT_SHORT.exec(text.slice(end, end + 200))![0] : "";
    const parts = run.split(/\s+/);
    if (rest) {
      const full = parts.pop()! + rest;
      if (/^[\p{L}\p{M}]{3}/u.test(full) && !isField(full) && !parts.some((w) => STOP.has(w.toLowerCase()))) add(full, 3);
    }
    for (const w of parts) {
      if (!w || STOP.has(w.toLowerCase().replace(/[.,]$/, ""))) break;
      words.push(w);
      // a full stop after a word of 4+ letters ends the sentence ("for verification. Sneha"); initials and
      // short titles ("R.", "Dr.", "Mrs.") carry on into the name
      if (/^[\p{L}\p{M}'’-]{4,}\.$/u.test(w)) break;
    }
    if (words.length) add(words.join(" "), 3);
  }
  // lower-case places, employers and people, by the words around them ("she lives near koregaon park")
  for (const m of text.matchAll(LOWER_PLACE)) {
    const words = m[1].split(/\s+/);
    const end = words.findIndex((w) => plain(w) || /\p{Lu}/u.test(w)); // capitalised words are picked above
    const run = end < 0 ? words : words.slice(0, end);
    if (run.length && !/^\d+$/.test(run.join(""))) add(run.join(" "), 3);
  }
  const owners = new Set<string>(); // "sunil" in "neighbour hates sunil's dog": asked about by itself too
  for (const m of text.matchAll(LOWER_SUBJECT)) {
    if (plain(m[1])) continue;
    add(m[1], 1);
    if (/^['’]s/.test(text.slice(m.index! + m[1].length))) owners.add(m[1]);
  }
  for (const m of text.matchAll(/(?<![\p{L}\p{M}\p{N}'’_@.-])\p{Ll}{3,}(?![\p{L}\p{M}\p{N}_-])/gu)) if (!plain(m[0]) && nameGender(m[0])) add(m[0], 1);
  for (const m of text.matchAll(AT_HANDLE)) add(m[0].slice(1), 3);
  // a text with many of them is code: there only the ones standing where a username does
  const snakes = [...text.matchAll(SNAKE)].filter((m) => !isField(m[0]));
  const chat = new Set(snakes.map((m) => m[0])).size <= 3;
  for (const m of snakes) {
    const end = m.index! + m[0].length;
    if (ON_PLATFORM.test(text.slice(end, end + 24)) || BEFORE_HANDLE.test(text.slice(Math.max(0, m.index! - 24), m.index!))) add(m[0], 3);
    else if (chat) add(m[0], 1);
  }
  // lower-case hyphenated words ("watanabe-sato"), with the word before when it isn't a common one ("haruka watanabe-sato")
  for (const m of text.matchAll(/(?<![\p{L}\p{M}'’-])(?:([\p{Ll}\p{M}'’]{2,})\s+)?(\p{Ll}[\p{Ll}\p{M}]+(?:-\p{Ll}[\p{Ll}\p{M}]+)+)(?![\p{L}\p{M}-])/gu)) {
    const word = m[2];
    if (COMPOUNDS.has(word) || COUNTED.test(word) || word.split("-").every((w) => STOP.has(w))) continue;
    add(m[1] && !STOP.has(m[1]) ? `${m[1]} ${word}` : word);
  }
  // letter-digit codes
  for (const m of text.matchAll(/(?<![\p{L}\p{N}])(?=[A-Za-z0-9-]{0,80}\d)(?=[A-Za-z0-9-]{0,80}[A-Za-z])[A-Za-z0-9][A-Za-z0-9-]{4,}(?![\p{L}\p{N}])/gu)) add(m[0]);
  // a fragment of a longer candidate ("Sågverk" in "Nordvik Sågverk AB", "TR" in "TR4471920") is asked about once, whole
  const whole = out.filter((c) => owners.has(c) || !out.some((o) => o !== c && o.length > c.length && o.includes(c)));
  return new Map(whole.map((c) => [c, rank.get(c)!]));
}

/**
 * One capitalised word that is an ordinary word, not a name: one the name rules know as a common
 * word ("Time", "Local"), or one the same text also uses in lower case ("Current time ... the current
 * turn"). Harness context and headings are full of these, and each would be a model call.
 */
function isCommonWord(word: string, text: string): boolean {
  if (isNameStopword(word)) return true;
  const lower = word.toLowerCase();
  if (lower === word) return false;
  // a plain search: a pattern built for every word of a long text is slow
  for (let at = text.indexOf(lower); at >= 0; at = text.indexOf(lower, at + 1)) {
    if (!/[\p{L}\p{M}]$/u.test(text.slice(Math.max(0, at - 2), at)) && !/^[\p{L}\p{M}]/u.test(text.slice(at + lower.length, at + lower.length + 2))) return true;
  }
  return false;
}

/** The text around the first place a word appears: enough to judge it, small enough to be quick */
export function excerpt(text: string, span: string, radius = 400): string {
  if (text.length <= radius * 2 + span.length) return text;
  const at = Math.max(0, text.indexOf(span));
  let start = Math.max(0, at - radius);
  let end = Math.min(text.length, at + span.length + radius);
  // start and end between words
  if (start > 0) {
    const sp = text.indexOf(" ", start);
    if (sp !== -1 && sp < at) start = sp + 1;
  }
  if (end < text.length) {
    const sp = text.lastIndexOf(" ", end);
    if (sp > at + span.length) end = sp;
  }
  return `${start > 0 ? "… " : ""}${text.slice(start, end)}${end < text.length ? " …" : ""}`;
}

export interface DecisionTrace {
  span: string;
  label: string;
  pPersonal: number;
  /** "error": the model gave no answer for this word, so it was cloaked anyway (fail closed); "hint": settled by the words before it, no model call */
  method: DecisionMethod | "error" | "hint";
  ms: number;
}

/**
 * A TextDetector (plugs into textModelSeeder) that asks the decision model about each candidate:
 * one pass gives both "is it personal" and "what kind". Kept when P(personal) >= threshold.
 *
 * Speed on a small CPU: each question shows only the text around the word (excerptChars each side),
 * and answers are remembered by word and surroundings (digits ignored, so "2 minutes ago" and
 * "5 minutes ago" match), so text that comes back in every request (a harness's system prompt) is
 * judged once. When the time for a text runs out, questions already with the model still finish and
 * are remembered for the next request; the words not answered in time are cloaked.
 */
/** A word judged: how likely it is personal, and its kind ("" when it isn't) */
interface Judgement {
  pPersonal: number;
  label: string;
  method: DecisionMethod | "hint";
  ms: number;
}
export function decisionTextDetector(
  decide: Decider,
  opts?: {
    threshold?: number;
    maxCandidates?: number;
    /** words asked about in a text routed as code or logs (default 6, never more than maxCandidates) */
    maxCandidatesCode?: number;
    /** every word judged in a text, with the text (review capture: src/review-queue.ts) */
    onTrace?: (t: DecisionTrace[], text: string) => void;
    /** the data owner's notes (rules file "Guidance"), given with every question */
    guidance?: string;
    /** words never asked about (rules file "Keep") */
    skip?: (span: string) => boolean;
    /** most questions in flight at once, across all texts (a small local model answers one by one) */
    concurrency?: number;
    /** turns shared with other detectors that ask the same model (replaces concurrency) */
    turns?: Turns;
    /** time for all the questions about one text; words not answered by then are cloaked */
    budgetMs?: number;
    /** characters of text shown each side of the word (default 160) */
    excerptChars?: number;
    /** answers remembered across requests (default 1000; 0 turns it off) */
    cacheSize?: number;
  }
): TextDetector {
  const threshold = opts?.threshold ?? 0.3;
  const context = opts?.guidance?.trim() ? `Notes from the data owner (follow them):\n${opts.guidance.trim()}\n\n` : "";
  const turn = opts?.turns ?? fairTurns(opts?.concurrency ?? 4);
  const budget = opts?.budgetMs ?? 15_000;
  const radius = opts?.excerptChars ?? 160;
  const cacheSize = opts?.cacheSize ?? 1000;
  // answers (or answers on their way) by word and surroundings; a failed one is forgotten
  const answers = new Map<string, Promise<Judgement>>();
  const remember = (key: string, p: Promise<Judgement>) => {
    if (cacheSize <= 0) return;
    answers.set(key, p);
    if (answers.size > cacheSize) answers.delete(answers.keys().next().value!);
    p.catch(() => {
      if (answers.get(key) === p) answers.delete(key);
    });
  };
  return async (text: string, info?: { kind?: string }): Promise<TextSpan[]> => {
    const most = opts?.maxCandidates ?? 15;
    const max = info?.kind === "code" || info?.kind === "log" ? Math.min(most, opts?.maxCandidatesCode ?? 6) : most;
    const cands = (await candidatesIn(text, max)).filter((c) => !opts?.skip?.(c));
    const traces: DecisionTrace[] = [];
    const spans: TextSpan[] = [];
    let firstError: Error | undefined;
    let late: Error | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject((late = new Error(`the decision model took more than ${budget} ms`))), budget);
    });
    deadline.catch(() => {});
    const ask = (span: string): Promise<Judgement> => {
      const hinted = contextHint(text, span);
      if (hinted) return Promise.resolve({ pPersonal: 1, label: hinted, method: "hint", ms: 0 });
      const state = excerpt(text, span, radius);
      const key = `${span}\u0000${state.replace(/\d/g, "0")}`;
      let p = answers.get(key);
      if (p) {
        answers.delete(key); // most recently used last
        answers.set(key, p);
      } else {
        const question = (q: string, options: string[]) =>
          turn(() => {
            if (late) throw late; // out of time before the model got to it: don't start it
            return decide(state, `${context}${q}`, options);
          });
        p = (async () => {
          const yes = await question(PERSONAL_QUESTION(span), PERSONAL_OPTIONS);
          const pPersonal = yes.probs[1];
          if (pPersonal < threshold) return { pPersonal, label: "", method: yes.method, ms: yes.ms };
          const kind = await question(KIND_QUESTION(span), KIND_OPTIONS);
          let label = KIND_LABELS[kind.choice];
          // small models often call a name in lower case a "contact" or an "ID"; with no digit or @ it is a name
          if ((label === "CONTACT" || label === "ID") && !/[\d@]/.test(span)) label = "PERSON";
          // a span the name rules read as a whole person's name is a person, whatever kind the model
          // picked ("Priya's manager Deepak Joshi" came back ORG and got a company's stand-in)
          if ((label === "ORG" || label === "ADDRESS") && detectPersonNames(span).some((h) => h.match === span)) label = "PERSON";
          return { pPersonal, label, method: kind.method, ms: yes.ms + kind.ms };
        })();
        remember(key, p);
      }
      return Promise.race([p, deadline]);
    };
    try {
      await Promise.all(
        cands.map(async (span) => {
          let d: Judgement;
          try {
            d = await ask(span);
          } catch (e) {
            firstError ??= late ?? (e as Error);
            // a word the model couldn't judge was picked as suspicious by the rules: cloak it (fail
            // closed), as a name (an ID when it has digits) so the stand-in still reads naturally
            const label = /\d/.test(span) ? "ID" : "PERSON";
            traces.push({ span, label, pPersonal: 1, method: "error", ms: 0 });
            spans.push({ text: span, label });
            return;
          }
          const { pPersonal, label } = d;
          traces.push({ span, label, pPersonal, method: d.method, ms: d.ms });
          if (label) spans.push({ text: label === "ADDRESS" ? fullAddress(text, span) : span, label });
        })
      );
    } finally {
      clearTimeout(timer);
    }
    opts?.onTrace?.(traces, text);
    // every call failed: the model is down, not unsure. Report it (the caller decides: rules only, or refuse).
    // Out of time is different: the model is busy (a long file, many people), and its words are cloaked above
    const asked = traces.filter((t) => t.method !== "hint");
    if (!late && asked.length > 0 && asked.every((t) => t.method === "error")) throw firstError ?? new Error("the decision model gave no answers");
    return spans;
  };
}
