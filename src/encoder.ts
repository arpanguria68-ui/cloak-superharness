// SPDX-License-Identifier: AGPL-3.0-only
import { detectHealth, HEALTH, type HealthOpts } from "./health.js";
import { isLearnedFieldName } from "./header-words.js";
import { codeAfterLabels, isCodeValue, isTypeWord } from "./code-values.js";
import { casedNames, openEscapes } from "./escapes.js";
import { hideKnownFileNames, keepOrdinaryParts } from "./path-names.js";
import { detectLoneNames, isPlainWordUse, namesNobody } from "./plain-words.js";
import { escapeRegExp, pseudonymize, replaceStandalone, type Vault as OpenMasqVault } from "@openmasq/redact";
import crypto from "node:crypto";
import { SwaparangState, hmacKey, NAME_PART, type VaultRecord } from "./cache.js";
import { effectiveHandling } from "./compliance.js";
import { ontology } from "./context.js";
import { guessGivesWay, noteGuess } from "./open-labels.js";
import { FakeContext, generateFakeForConcept, inferIndianStatePrefix, isNonIdentifyingEmailDomain } from "./fakes.js";
import { breathe } from "./limits.js";
import { asciiDigits, detectHindiAddresses, detectHindiNames, hasHindi, insideHindiWord, isHindiCommon, sharesHindiWord } from "./hindi.js";
import { detectPersonNames, isNameStopword } from "./names.js";
import { detectStreetAddresses } from "./addresses.js";
import { detectPaymentAddresses, detectRegexHits, isDecimalPart, LOOPBACK, onlyDecimals, looksLikeSecret } from "./regex.js";
import { ColumnProfile, EncodedPayload, HandlingMode, Row } from "./types.js";

// v2: payload integrity is an HMAC keyed from the secret vault salt (v1 used a public key: forgeable)
export const ENCODER_VERSION = 2;

export interface EncodeValueOpts {
  identitySeed?: string;
  fakePan?: string;
  fakeCompany?: string;
  stateCode?: string;
  handlingOverride?: HandlingMode;
  /** words of other real names in the same text, not yet in the vault: a person's stand-in never
   *  reuses one ("Neha Bose, Karan Mehra" made Karan "Neha Mukherjee") */
  avoidNameWords?: Iterable<string>;
  /** hidden only because its column holds many different labels (open-labels.ts) */
  guess?: boolean;
}

function hasUsableSubstringOverlap(real: string, fake: string): boolean {
  const cleanReal = asciiDigits(real).toLowerCase().replace(/[^a-z0-9]/g, "");
  const cleanFake = asciiDigits(fake).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (cleanReal.length < 4 || cleanFake.length < 4) {
    return cleanReal === cleanFake && cleanReal.length > 0;
  }
  if (cleanFake.includes(cleanReal) || cleanReal.includes(cleanFake)) {
    return true;
  }
  // Check 5-char sliding window overlap to prevent partial token leaks
  const win = 5;
  if (cleanReal.length >= win && cleanFake.length >= win) {
    for (let i = 0; i <= cleanReal.length - win; i++) {
      const sub = cleanReal.slice(i, i + win);
      if (cleanFake.includes(sub)) return true;
    }
  }
  return false;
}

/**
 * Would the fake give away part of the real value? For an email on a domain that identifies no one
 * (gmail.com, example.com) only the part before "@" counts: the fake may share or keep the domain.
 */
function leaksReal(real: string, fake: string, concept: string): boolean {
  // a stand-in name never keeps a word of the real one, however short ("Meera Iyer" -> "Saanvi Iyer"
  // kept the surname: the 5-letter overlap check below misses names of 4 letters or fewer)
  if (concept === "PersonName") {
    const words = new Set(nameWords(fake));
    if (nameWords(real).some((w) => w.length >= 2 && words.has(w))) return true;
  }
  // nor a company the name of the real one ("Apex Realty" -> "Apex Manufacturing Pvt Ltd")
  if (concept === "CompanyName" && nameWords(real).includes(nameWords(fake)[0])) return true;
  if (concept === "Email") {
    const at = real.lastIndexOf("@");
    const fat = fake.lastIndexOf("@");
    if (at > 0 && fat > 0 && isNonIdentifyingEmailDomain(real.slice(at + 1))) {
      return hasUsableSubstringOverlap(real.slice(0, at), fake.slice(0, fat));
    }
  }
  return hasUsableSubstringOverlap(real, fake) || sharesHindiWord(real, fake);
}

/** Lower-case words of a person name ("Meera  R. Iyer" -> ["meera", "r", "iyer"]) */
const nameWords = (name: string): string[] => name.toLowerCase().split(/\s+/).map((w) => w.replace(/[^\p{L}\p{M}]/gu, "")).filter(Boolean);

/** The real name's words mapped to its stand-in's: first to first, last to last, middles by position */
function nameWordMap(real: string, fake: string): Map<string, string> | null {
  const r = nameWords(real);
  const f = nameWords(fake);
  if (r.length < 2 || f.length < 2) return null;
  const map = new Map<string, string>();
  // a middle word maps only to a middle word of the stand-in (else "I'm Tanvi Shah" -> "Shreya Gill"
  // mapped both "tanvi" and "shah" to "gill": "gill.gill@")
  r.forEach((w, i) => {
    const to = i === 0 ? f[0] : i === r.length - 1 ? f[f.length - 1] : i < f.length - 1 ? f[i] : undefined;
    if (to && !map.has(w)) map.set(w, to);
  });
  return map;
}

/** The part of an address before "@", split into words and the separators between them */
function emailLocalParts(email: string): { words: string[]; seps: string[] } | null {
  const at = email.lastIndexOf("@");
  if (at <= 0) return null;
  const pieces = email.slice(0, at).split(/([._-]+)/);
  const words = pieces.filter((_, i) => i % 2 === 0);
  if (!words.length || words.some((w) => !/^\p{L}+$/u.test(w))) return null;
  return { words, seps: pieces.filter((_, i) => i % 2 === 1) };
}

/** Each word of an address built from a name, in the stand-in's words; null unless every word is one of
 *  the name's words or initials, and at least one is a whole word ("m.iyer", "meera_iyer", "meera") */
function mapLocalWords(words: string[], map: Map<string, string>): string[] | null {
  const out: string[] = [];
  for (const w of words.map((x) => x.toLowerCase())) {
    const whole = map.get(w);
    if (whole) out.push(whole);
    else if (w.length === 1) {
      const key = [...map.keys()].find((k) => k[0] === w);
      if (!key) return null;
      out.push(map.get(key)![0]);
    } else return null;
  }
  return words.some((w) => w.length > 1 && map.has(w.toLowerCase())) ? out : null;
}

/**
 * The part before "@" for an address built from a name that is already cloaked: "meera.iyer@…" when
 * "Meera Iyer" became "Pallavi Dubey" gives "pallavi.dubey". Without it the model saw "Pallavi Dubey
 * (harsh.mukherjee@example.org)", two people, and said the address didn't match the name.
 */
function emailLocalFromKnownName(email: string, state: SwaparangState): string | null {
  const parts = emailLocalParts(email);
  if (!parts) return null;
  // the closest name wins: one with as many words as the address, then the shortest ("Tanvi Shah"
  // before "I'm Tanvi Shah" for tanvi.shah@)
  let best: { local: string; score: number } | null = null;
  for (const rec of state.vault.allRecords()) {
    if (rec.concept !== "PersonName" || rec.handling !== "replace") continue;
    const map = nameWordMap(rec.real, rec.fake);
    const out = map && mapLocalWords(parts.words, map);
    if (!out) continue;
    const n = nameWords(rec.real).length;
    const score = (n === parts.words.length ? 0 : 100) + n;
    if (!best || score < best.score) best = { local: out.map((w, i) => w + (parts.seps[i] ?? "")).join(""), score };
  }
  return best?.local ?? null;
}

/** The other way round: a name whose address was cloaked first takes its stand-in from that address's
 *  stand-in ("meera.iyer@…" -> "pallavi.dubey@…" makes "Meera Iyer" "Pallavi Dubey") */
function nameFromKnownEmail(name: string, state: SwaparangState): string | null {
  const real = nameWords(name);
  if (real.length < 2) return null;
  for (const rec of state.vault.allRecords()) {
    if (rec.concept !== "Email" || rec.handling !== "replace") continue;
    const r = emailLocalParts(rec.real);
    const f = emailLocalParts(rec.fake);
    // only an address made of the whole name, word for word ("meera.iyer", not "m.iyer")
    if (!r || !f || r.words.length !== real.length || f.words.length !== real.length) continue;
    if (!r.words.every((w, i) => w.toLowerCase() === real[i])) continue;
    return f.words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ");
  }
  return null;
}

/** True when a stand-in name holds a word of another real name in the same text. Only the same text:
 *  a table of thousands of customers holds nearly every common first name, and avoiding them all
 *  would leave no stand-in names to pick from. */
function reusesRealNameWord(fake: string, avoidWords?: Iterable<string>): boolean {
  if (!avoidWords) return false;
  const avoid = new Set([...avoidWords].map((w) => w.toLowerCase().replace(/[^\p{L}\p{M}]/gu, "")));
  return nameWords(fake).some((w) => w.length >= 3 && avoid.has(w));
}

export function encodeValue(
  realInput: unknown,
  concept: string,
  state: SwaparangState,
  opts?: EncodeValueOpts
): string {
  if (realInput === null || realInput === undefined) return "";
  const real = String(realInput).trim();
  if (!real) return "";

  const def = ontology.concepts[concept] ?? ontology.concepts.FreeText;
  const handling = opts?.handlingOverride ?? effectiveHandling(concept, def.handling);

  if (handling === "passthrough") return real;
  if (handling === "suppress") return "[SUPPRESSED]";
  // "The seller" under "Client": a role, nobody's name
  if (namesNobody(real, concept)) return real;
  // "str" under "Email": the column's type
  if (isTypeWord(real)) return real;

  const existing = state.vault.getByReal(concept, real);
  if (concept === "QuasiIdentifier") noteGuess(state.vault, real, !!opts?.guess, !existing);
  if (existing) return existing.fake;
  // A pupil named in the question and listed in a column read as codes is one pupil: one stand-in, whatever each place
  // took the value for. Only for values that mean the same thing everywhere: a full name, an address, a long number
  if (handling === "replace" && concept !== HEALTH && (/\S\s+\S|@/.test(real) || real.replace(/\D/g, "").length >= 7)) {
    const same = state.vault.knownAs(real);
    if (same && same.concept !== NAME_PART && !guessGivesWay(state.vault, same)) return same.fake;
  }

  if (handling === "generalise") {
    const gen = generateFakeForConcept(concept, `${state.vault.salt}::${concept}::${real}`, {
      identitySeed: opts?.identitySeed ?? real,
      realValue: real
    });
    return gen;
  }

  // Deterministic seed: identity-group concepts share the row identitySeed when present
  const useIdentitySeed = def.coherenceGroup === "identity" && opts?.identitySeed;
  const baseSeed = useIdentitySeed
    ? `${state.vault.salt}::identity::${opts.identitySeed}::${concept}`
    : `${state.vault.salt}::${concept}::${real.toLowerCase()}`;

  const ctx: FakeContext = {
    identitySeed: opts?.identitySeed ?? real,
    fakePan: opts?.fakePan,
    fakeCompany: opts?.fakeCompany,
    stateCode: opts?.stateCode ?? inferIndianStatePrefix(real),
    realValue: real
  };

  // An address built from a cloaked name (or a name whose address was cloaked first) follows that
  // stand-in, so the model sees one person; it still passes every guard below
  const fromName = concept === "Email" ? emailLocalFromKnownName(real, state) : null;
  const fromEmail = concept === "PersonName" ? nameFromKnownEmail(real, state) : null;

  for (let attempt = 0; attempt < 10; attempt++) {
    let candidate = generateFakeForConcept(concept, baseSeed, ctx, attempt);
    if (fromName && candidate.includes("@")) candidate = `${fromName}${attempt ? attempt + 1 : ""}${candidate.slice(candidate.lastIndexOf("@"))}`;
    if (fromEmail && attempt === 0) candidate = fromEmail;
    if (!candidate || candidate === "[SUPPRESSED]") continue;
    // "Epilepsy" and "epilepsy": one number, a letter more, and each comes back as it was written
    if (concept === HEALTH && state.vault.getByFake(candidate)?.real.toLowerCase() === real.toLowerCase()) {
      const letter = [..."BCDEFGHJK"].find((l) => !state.vault.hasFake(candidate + l));
      if (letter) candidate += letter;
    }
    // 1. No-leak guard
    if (leaksReal(real, candidate, concept)) continue;
    // 2. No-collision guard
    const collided = state.vault.getByFake(candidate);
    if (collided && (collided.real !== real || collided.concept !== concept)) continue;
    // 3. A fake must never be someone's real value: a patient's stand-in that is also a real
    //    customer's name would put that customer next to the patient's data
    if (state.vault.isKnownReal(candidate)) continue;
    // 4. nor reuse a word of another real person's name in the same text
    if (concept === "PersonName" && reusesRealNameWord(candidate, opts?.avoidNameWords)) continue;
    // 5. nor a word that stands for somebody's short name
    if (concept === "PersonName" && candidate.split(" ").some((w) => state.vault.getByFake(w)?.concept === NAME_PART)) continue;

    state.vault.put(real, candidate, concept, handling);
    return candidate;
  }

  // Fail closed on tier-4 if retries exhausted, else unique synthetic fallback
  if (def.tier === 4) return "[SUPPRESSED]";
  const fallback = `TOK-${hmacKey(state.vault.salt, `${concept}::${real}`).slice(0, 10).toUpperCase()}`;
  state.vault.put(real, fallback, concept, handling);
  return fallback;
}

// Name part -> fakes of the multi-word person names containing it; rebuilt only when the vault grows
type NameParts = {
  size: number;
  map: Map<string, VaultRecord[]>;
  /** how many stand-in names hold a word */
  fakeWords: Map<string, number>;
  /** short names saved so far */
  saved: number;
};
const partsCache = new WeakMap<object, NameParts>();
function personNameParts(state: SwaparangState): NameParts {
  const size = state.vault.size();
  const hit = partsCache.get(state.vault);
  if (hit && hit.size === size) return hit;
  const map = new Map<string, VaultRecord[]>();
  const fakeWords = new Map<string, number>();
  let saved = 0;
  for (const rec of state.vault.allRecords()) {
    if (rec.concept === NAME_PART) saved++;
    if (rec.concept !== "PersonName" || rec.handling !== "replace") continue;
    for (const w of new Set(nameWords(rec.fake))) fakeWords.set(w, (fakeWords.get(w) ?? 0) + 1);
    const words = rec.real.trim().split(/\s+/);
    if (words.length < 2) continue;
    for (const w of new Set(words.map((x) => x.toLowerCase()).filter((x) => x.length >= 3))) {
      const list = map.get(w) ?? [];
      list.push(rec);
      map.set(w, list);
    }
  }
  const parts = { size, map, fakeWords, saved };
  partsCache.set(state.vault, parts);
  return parts;
}

/** Most short names kept: new stand-ins avoid their words, and the pools hold only some 50 first and last names */
const MAX_NAME_PARTS = 24;

/**
 * The stand-in for a lone first or last name of a known person: the matching word of their stand-in
 * ("Priya" -> "Kiara" when "Priya Sharma" -> "Kiara Reddy"), kept in the vault so that it comes back as
 * written. Null when that word could be taken for someone else.
 */
function shortStandIn(word: string, owner: VaultRecord, parts: NameParts, state: SwaparangState, textLower: string): string | null {
  const real = owner.real.trim().split(/\s+/);
  const fake = owner.fake.trim().split(/\s+/);
  if (fake.length < 2) return null;
  const w = word.toLowerCase();
  const part = real[0].toLowerCase() === w ? fake[0] : real[real.length - 1].toLowerCase() === w ? fake[fake.length - 1] : "";
  const known = state.vault.getByReal(NAME_PART, word);
  if (known) return known.fake === part ? part : null;
  if (parts.saved >= MAX_NAME_PARTS || !/^(?:[A-Z][a-z]{2,}|[\u0900-\u0963\u0970-\u097F]{3,})$/.test(part) || isNameStopword(part)) return null;
  if (parts.fakeWords.get(part.toLowerCase()) !== 1 || parts.map.has(part.toLowerCase())) return null;
  if (state.vault.hasFake(part) || state.vault.isKnownReal(part) || textLower.includes(part.toLowerCase())) return null;
  state.vault.put(word, part, NAME_PART, "replace");
  parts.saved++;
  return part;
}

interface PreparedText {
  /** Text with vault + regex hits swapped for sentinels; openmasq still to run (if needsOpenMasq) */
  working: string;
  sentinelToFake: Map<string, string>;
  matches: number;
  needsOpenMasq: boolean;
}

/**
 * A remembered value worth replacing wherever it appears. Not a short bare number: 880000 remembered as a
 * PIN code is also a balance elsewhere (a real PIN beside its city or label is found again by its detector),
 * so only long numbers (accounts, phones, ID numbers: 9 digits or more) are. Not a value with layout in it
 * ("Salt Lake       Arjun Sen"), left by a table once read as plain text. Nor code, learned before it was told apart.
 */
export function replayable(real: string): boolean {
  if (/\s{3,}|[\t\n]/.test(real) || isCodeValue(real) || isLearnedFieldName(real)) return false;
  if (/^[\d\s,.+\-/]+$/.test(real)) return real.replace(/\D/g, "").length >= 9;
  return true;
}

/** Steps 1-2 of free-text cloaking: vault replay + our own regex detectors. */
/** True when the vault already replaces this exact value (any case) as a type other than a person name */
function knownAsOther(value: string, state: SwaparangState): boolean {
  if (!state.vault.isKnownReal(value)) return false;
  const v = value.trim().toLowerCase();
  return state.vault.findCandidateRealsForText(value).some((r) => r.concept !== "PersonName" && r.concept !== NAME_PART && r.handling === "replace" && r.real.trim().toLowerCase() === v);
}

// An email address in free text (a UPI id like name@okbank has no dot after the "@" and is not one)
const EMAIL_SPAN = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])/gu;

const LONG_URL = /\bhttps?:\/\/[^\s"'<>]{800,}/g;

/** Is the word next to another capitalised word that could be part of the same name ("Line" in "Green Line")? */
function insideLongerName(text: string, start: number, end: number, lastName: boolean): boolean {
  // the first word of a sentence has a capital anyway ("Yesterday Fatima asked"), but before a last name
  // it is a first name ("Sneha Zorvan agreed")
  const prev = (lastName ? /(?<![A-Za-z0-9_])([A-Z][a-z]+)[ \t]$/ : /[^\s.!?:][ \t]+([A-Z][a-z]+)[ \t]$/).exec(text.slice(Math.max(0, start - 40), start));
  const next = /^[ \t]([A-Z][a-z]+)(?![A-Za-z0-9_])/.exec(text.slice(end, end + 40));
  return [prev, next].some((m) => m !== null && !isNameStopword(m[1]));
}

type TextOpts = {
  identitySeed?: string;
  /** stand-ins of the people named in full anywhere in the text this is a section of */
  namedInText?: Set<string>;
  health?: HealthOpts;
};

/** Where people are named: by the detectors, or known already (from a table, a label or the model) */
function peopleIn(text: string, state: SwaparangState): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [...detectPersonNames(text), ...detectLoneNames(text), ...detectHindiNames(text)];
  for (const r of state.vault.findCandidateRealsForText(text)) {
    if (r.concept !== "PersonName" && r.concept !== NAME_PART) continue;
    for (const v of [r.real, r.fake]) for (let at = text.indexOf(v); v.length > 3 && at >= 0; at = text.indexOf(v, at + v.length)) out.push({ start: at, end: at + v.length });
  }
  return out;
}

const healthIn = (text: string, state: SwaparangState, opts?: HealthOpts) => detectHealth(text, () => peopleIn(text, state), opts);

function prepareText(text: string, state: SwaparangState, opts?: TextOpts): PreparedText {
  let working = text;
  const workingLower = working.toLowerCase();
  let matches = 0;

  // 1. Single-pass non-overlapping replacement against original text so shorter vault entries
  //    never double-cloak inside an already-substituted synthetic token.
  const claimed: Array<{ start: number; end: number; fake: string }> = [];
  // Email addresses are held back whole first: a name or a remembered value inside one ("priya" in
  // priya@corp.in) must not replace a piece of it ("Kiara Saxena@corp.in"). They are cloaked whole
  // after the names (1a2), so an address built from a name follows that name's stand-in.
  // A very long web address goes first, and whole: later steps see a long run only in pieces
  for (const m of working.matchAll(LONG_URL)) {
    if (LOOPBACK.test(m[0])) continue;
    claimed.push({ start: m.index!, end: m.index! + m[0].length, fake: encodeValue(m[0], "Url", state) });
    matches++;
  }
  // Street addresses, whole, before a name in one ("Albert Road") is taken for a person
  for (const a of [...detectHindiAddresses(working), ...detectStreetAddresses(working)]) {
    if (state.vault.hasFake(a.match) || claimed.some((c) => a.start < c.end && a.end > c.start)) continue;
    claimed.push({ start: a.start, end: a.end, fake: encodeValue(a.match, "StreetAddress", state) });
    matches++;
  }
  // Payment addresses, whole, before a remembered name in one ("meera" in meera.iyer@okhdfc)
  for (const a of detectPaymentAddresses(working)) {
    if (state.vault.hasFake(a.match) || claimed.some((c) => a.start < c.end && a.end > c.start)) continue;
    claimed.push({ start: a.start, end: a.end, fake: encodeValue(a.match, "UPI", state, { identitySeed: opts?.identitySeed }) });
    matches++;
  }
  // Somebody's illness or medicine, whole, before a name in one ("Parkinson's disease") is taken for a person
  for (const h of healthIn(working, state, opts?.health)) {
    if (claimed.some((c) => h.start < c.end && h.end > c.start)) continue;
    const fake = encodeValue(h.match, HEALTH, state);
    if (!fake || fake === h.match) continue;
    claimed.push({ start: h.start, end: h.end, fake });
    matches++;
  }
  const emails = [...working.matchAll(EMAIL_SPAN)]
    .map((m) => ({ start: m.index!, end: m.index! + m[0].length, value: m[0] }))
    .filter((em) => !claimed.some((c) => em.start < c.end && em.end > c.start));
  const overlapsClaimed = (s: number, e: number) =>
    claimed.some((c) => s < c.end && e > c.start) || emails.some((c) => s < c.end && e > c.start);

  // 1a. Whole person names claim their span FIRST. If vault replay ran first, a first-name-only
  //     vault entry ("Rahul") would split "Rahul Mehta" and leave the real surname uncloaked.
  //     Offline rules (honorifics, surnames, known first names, person cues). Names in prose belong
  //     to other people, so they're seeded by value (an existing PersonName entry is reused).
  const hindiNames = detectHindiNames(working);
  // full names first: a lone first name is then known to be theirs (1c), not somebody else's
  const placed = detectLoneNames(working);
  const alone = [...hindiNames, ...placed].filter((d) => !/\s/.test(d.match));
  const detectedNames = [...hindiNames.filter((d) => /\s/.test(d.match)), ...detectPersonNames(working), ...placed.filter((d) => /\s/.test(d.match)), ...alone];
  const textNameWords = detectedNames.flatMap((d) => nameWords(d.match));
  for (const detected of detectedNames) {
    // Prefer a known PersonName inside the run ("Escalate Aarav Sharma" -> "Aarav Sharma") so the
    // fake matches the one the structured column already produced
    let hit = detected;
    if (alone.includes(detected) && personNameParts(state).map.has(detected.match.toLowerCase())) continue;
    if (!state.vault.getByReal("PersonName", hit.match)) {
      const words = [...hit.match.matchAll(/\S+/g)];
      // Only narrow to a multi-word known name; a lone surname entry ("Rao") must not split the run
      for (let k = 1; k < words.length - 1; k++) {
        const sub = hit.match.slice(words[k].index!);
        if (state.vault.getByReal("PersonName", sub)) {
          hit = { match: sub, start: hit.start + words[k].index!, end: hit.end };
          break;
        }
      }
    }
    // No "already a fake" skip here: this runs on the raw input, so a real name that happens to equal
    // some other record's fake ("Rahul Mehta") is still real data and must be cloaked
    if (overlapsClaimed(hit.start, hit.end)) continue;
    // Already known as something else (a company from the rules file or a model: "Blue Harbour"):
    // leave it to the replay below, so it keeps its own fake instead of gaining a person's name
    if (!state.vault.getByReal("PersonName", hit.match) && knownAsOther(hit.match, state)) continue;
    const fake = encodeValue(hit.match, "PersonName", state, { avoidNameWords: textNameWords });
    if (!fake || fake === hit.match) continue;
    claimed.push({ start: hit.start, end: hit.end, fake });
    matches++;
  }

  // 1a2. The held-back email addresses, each cloaked whole
  for (const em of emails.splice(0)) {
    const fake = encodeValue(em.value, "Email", state, { identitySeed: opts?.identitySeed });
    if (!fake || fake === em.value) continue;
    claimed.push({ start: em.start, end: em.end, fake });
    matches++;
  }

  // 1a3. Known names in small or capital letters, where code compares without case ("asha" in name.lower()):
  //      the stand-in is written the same way, so that the code still works when it comes back
  const known = personNameParts(state);
  if (known.map.size > 0) {
    const cased = new Map<string, string>();
    for (const [w, owners] of known.map) {
      if (!workingLower.includes(w)) continue;
      for (const o of owners) if (workingLower.includes(o.real.toLowerCase())) cased.set(o.real.toLowerCase(), o.fake);
      const real = owners[0].real.trim().toLowerCase().split(/\s+/);
      const fake = owners[0].fake.trim().split(/\s+/);
      if (fake.length >= 2 && !isNameStopword(w)) cased.set(w, real[0] === w ? fake[0] : fake[fake.length - 1]);
    }
    for (const c of casedNames(working, cased)) {
      if (overlapsClaimed(c.start, c.end)) continue;
      claimed.push({ start: c.start, end: c.end, fake: c.text });
      matches++;
    }
  }

  // 1b. Replay every other value the vault already knows
  for (const rec of state.vault.findCandidateRealsForText(working)) {
    if (rec.real.length < 3 || rec.handling !== "replace" || rec.concept === NAME_PART) continue; // short names: 1c
    if (!replayable(rec.real) || guessGivesWay(state.vault, rec)) continue;
    const realLower = rec.real.toLowerCase();
    if (!workingLower.includes(realLower)) continue;

    // a value of thousands of characters (a whole long link) is too big for a pattern
    if (rec.real.length > 1000) {
      for (let at = working.indexOf(rec.real); at >= 0; at = working.indexOf(rec.real, at + rec.real.length)) {
        if (overlapsClaimed(at, at + rec.real.length)) continue;
        claimed.push({ start: at, end: at + rec.real.length, fake: rec.fake });
        matches++;
      }
      continue;
    }

    const rx = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(rec.real)}(?![A-Za-z0-9])`, "gi");
    let m: RegExpExecArray | null;
    while ((m = rx.exec(working)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (!overlapsClaimed(start, end) && !isPlainWordUse(rec.real, m[0]) && !insideHindiWord(working, start, end) && !isDecimalPart(working, start, end, true)) {
        claimed.push({ start, end, fake: rec.fake });
        matches++;
      }
    }
  }

  // 1c. A lone part of a known person's name ("What did Fatima ask for?"). If it belongs to exactly
  //     one person in the vault it becomes that person's fake full name (hidden, and retrieval still
  //     finds them; it decodes to the full real name). Shared by several people: its own fake.
  //     With the full name in the same text the model knows who is meant: the short form is used, and
  //     comes back as written. Likewise inside another name ("Green Line" beside "Blue Line", which
  //     came back as "Green Blue Line").
  const parts = personNameParts(state);
  if (parts.map.size > 0) {
    const inText = new Set(claimed.map((c) => c.fake));
    for (const m of working.matchAll(/(?<![A-Za-z0-9_'])[A-Z][a-z]{2,}(?![A-Za-z0-9_])|[\u0900-\u0963\u0970-\u097F]{3,}/g)) {
      const start = m.index!;
      const end = start + m[0].length;
      if (overlapsClaimed(start, end)) continue;
      const owners = parts.map.get(m[0].toLowerCase());
      if (!owners || isNameStopword(m[0]) || isHindiCommon(m[0])) continue;
      const only = owners.length === 1 ? owners[0] : undefined;
      const inName = only !== undefined && insideLongerName(working, start, end, only.real.toLowerCase().endsWith(` ${m[0].toLowerCase()}`));
      const short = only && (inName || inText.has(only.fake) || opts?.namedInText?.has(only.fake)) ? shortStandIn(m[0], only, parts, state, workingLower) : null;
      const fake = short ?? (only && !inName ? only.fake : encodeValue(m[0], "PersonName", state));
      if (!fake || fake === m[0]) continue;
      claimed.push({ start, end, fake });
      matches++;
    }
  }

  const sentinelToFake = new Map<string, string>();
  if (claimed.length > 0) {
    claimed.sort((a, b) => b.start - a.start);
    for (let i = 0; i < claimed.length; i++) {
      const { start, end, fake } = claimed[i];
      const sentinel = `__CLK_TOK_${i}__`;
      sentinelToFake.set(sentinel, fake);
      working = working.slice(0, start) + sentinel + working.slice(end);
    }
  }

  // Fast exit for short plain numbers/booleans/words that cannot match regex/openmasq structured PII.
  // Sentinels are placeholders for already-cloaked spans, so they don't count as content.
  const trimmedWorking = working.replace(/__CLK_[A-Z]+_\d+__/g, " ").trim();
  if (
    trimmedWorking.length < 5 ||
    (!/[@:/.\-_=]/.test(trimmedWorking) &&
      (trimmedWorking.match(/[\d०-९]/g)?.length ?? 0) < 4 &&
      !/pass|pwd|secret|credential|login|key/i.test(trimmedWorking) &&
      !/[A-Za-z0-9+]{20,}/.test(trimmedWorking)) // long opaque runs may be tokens (e.g. "Bearer abc...")
  ) {
    return { working, sentinelToFake, matches, needsOpenMasq: false };
  }

  // Code after a label ("Email:", r[3]) is kept away from the detectors below, and comes back as it is
  for (const c of codeAfterLabels(working).reverse()) {
    const sentinel = `__CLK_CODE_${sentinelToFake.size}__`;
    sentinelToFake.set(sentinel, working.slice(c.start, c.end));
    working = working.slice(0, c.start) + sentinel + working.slice(c.end);
  }

  // 2. Run our own Indian/enterprise regex detectors on remaining unstructured spans
  const regexHits = detectRegexHits(working);
  if (regexHits.length > 0) {
    // Replace from back to front so offsets stay valid
    const sortedDesc = [...regexHits].sort((a, b) => b.start - a.start);
    for (const hit of sortedDesc) {
      // Skip if already equal to a vault fake or sentinel
      if (state.vault.hasFake(hit.match) || hit.match.includes("__CLK_TOK_")) continue;
      const token = encodeValue(hit.match, hit.concept, state, { identitySeed: opts?.identitySeed });
      const sentinel = `__CLK_RX_${sentinelToFake.size}__`;
      sentinelToFake.set(sentinel, token);
      working = working.slice(0, hit.start) + sentinel + working.slice(hit.end);
      matches++;
    }
  }

  return { working, sentinelToFake, matches, needsOpenMasq: true };
}

function restoreSentinels(txt: string, sentinelToFake: Map<string, string>): string {
  let out = txt;
  for (const [sentinel, fake] of sentinelToFake.entries()) {
    out = out.split(sentinel).join(fake);
  }
  return out;
}

// openmasq's patterns get slow on three kinds of text: one unbroken run of thousands of characters, a line of
// bare numbers ("4 7 1 9 ..."), and a single line of many thousands of characters. Its time grows with the square of the length, so a pasted blob could
// hold up the whole server. Such a stretch is given to it in pieces; all other text is left as it is.
const SLOW_STRETCH = /[^\s]{1200,}|(?:\d[^\s\p{L}]{0,11}[^\S\r\n]+){40,}/gu;
const LONG_LINE = 6000;
const LINE_PIECE = 2500;
const NUMBER_PIECE = 120;
const RUN_PIECE = 800;
const MAX_PIECE = 3200;
const KEY_LIKE = /^(?=[^]*[G-Zg-z])(?=[^]*\d)/;
const PROBE = 60; // characters looked at on each side of a cut

/** Start and end of each long line. A pattern would try every letter of every shorter line as a start */
function longLines(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let from = 0;
  for (const line of text.split(/[\r\n]/)) {
    if (line.length >= LONG_LINE) out.push([from, from + line.length]);
    from += line.length + 1;
  }
  return out;
}

/** Where to cut the slow stretches of a text: never inside, or just in front of, something openmasq would hide */
async function slowStretchCuts(text: string, state: SwaparangState): Promise<number[]> {
  const cuts: number[] = [];
  const stretches = [
    ...[...text.matchAll(SLOW_STRETCH)].map((m) => ({ from: m.index!, end: m.index! + m[0].length, spaced: /\s/.test(m[0]), size: /\s/.test(m[0]) ? NUMBER_PIECE : RUN_PIECE })),
    ...longLines(text).map(([from, end]) => ({ from, end, spaced: true, size: LINE_PIECE }))
  ];
  for (const { from, end, spaced, size } of stretches) {
    for (let at = from + size; at < end - PROBE; at += size) {
      // after a space, or after the last character that separates things in JSON, code and addresses
      const near = text.slice(at - PROBE, at);
      const sep = spaced ? near.search(/\s\S*$/) : near.search(/[,;{}\[\]|<>"&?、。，][^,;{}\[\]|<>"&?、。，]*$/);
      const loose = sep >= 0 ? sep : near.search(/[^\p{L}\p{N}@][\p{L}\p{N}@]*$/u);
      let cut = loose >= 0 ? at - PROBE + loose + 1 : at;
      if (/[\uDC00-\uDFFF]/.test(text[cut])) cut++; // not through the middle of one character
      cuts.push(cut);
    }
  }
  if (!cuts.length) return cuts;
  cuts.sort((a, b) => a - b);
  return clearOfFindings(text, cuts, state);
}

/** Move cuts so that none falls inside, or just in front of, something openmasq would hide */
async function clearOfFindings(text: string, cuts: number[], state: SwaparangState): Promise<number[]> {
  // Look at the text around every cut in one go; where a finding lies across the cut or starts right after it
  // (its label is then in front of the cut), cut behind that finding instead
  const around = cuts.map((c) => text.slice(Math.max(0, c - PROBE), c + PROBE).replace(/[\r\n]/g, " "));
  const found = await openMasqMatches(around.join(SEGMENT_SEP), state);
  const moved = cuts.map((c, i) => {
    let to = PROBE;
    for (const v of found) {
      for (let k = around[i].indexOf(v); k >= 0; k = around[i].indexOf(v, k + 1)) {
        const stop = k + v.length;
        if (k > 0 && k < to + 20 && stop > to && stop < around[i].length) to = stop;
      }
    }
    return c - PROBE + to;
  });
  // A blob with digits and letters in it is hidden whole, as a key. Keep a cut inside one only where both
  // sides still look like that, or the piece would get too long
  const kept: number[] = [];
  moved.forEach((c, i) => {
    const from = kept[kept.length - 1] ?? 0;
    if (c >= text.length || c <= from) return;
    const before = /[\w-]*$/.exec(text.slice(Math.max(from, c - MAX_PIECE), c))![0];
    const after = /^[\w-]*/.exec(text.slice(c, moved[i + 1] ?? c + RUN_PIECE))![0];
    const inside = before !== "" && after !== "" && KEY_LIKE.test(before + after);
    if (inside && before.length < MAX_PIECE && !(KEY_LIKE.test(before) && KEY_LIKE.test(after))) return;
    kept.push(c);
  });
  return kept;
}

// Any span holding (part of) one of our sentinels: "__CLK_RX_0__", "Bearer __CLK_RX_0__", "CLK_RX_0__ and ..."
const SENTINEL_RX = /CLK_[A-Z]+_\d+__/;

const SENTINEL_SPLIT = /(__CLK_[A-Z]+_\d+__)/;
// Joins the text between sentinels for one openmasq call; distinct from the encodeTexts batch separator
const SEGMENT_SEP = "\n␟\n";

const openMasqKey = (state: SwaparangState) => state.vault.salt.padEnd(64, "0").slice(0, 64);
const OPENMASQ_OFF: NonNullable<NonNullable<Parameters<typeof pseudonymize>[1]>["disabledKinds"]> = ["name", "company", "address", "location", "date"];

/**
 * Step 3: openmasq over the text between our sentinels only. openmasq never sees a sentinel: it can
 * otherwise "detect" one and rewrite it (e.g. "__CLK_RX_6__" → "__CLK_RX_7__-2"), which made two
 * different values come back as the same fake once a text held many identifiers.
 */
async function runOpenMasq(
  text: string,
  state: SwaparangState
): Promise<{ text: string; placeholders: string[] } | null> {
  const parts: string[] = [];
  const plainIdx: number[] = [];
  const split = text.split(SENTINEL_SPLIT); // odd indices are sentinels
  for (let i = 0; i < split.length; i++) {
    const cuts = i % 2 === 0 ? await slowStretchCuts(split[i], state) : [];
    [0, ...cuts].forEach((from, k) => {
      const piece = split[i].slice(from, cuts[k]);
      if (i % 2 === 0 && piece.trim() !== "") plainIdx.push(parts.length);
      parts.push(piece);
    });
  }
  if (parts.length === 1) return runOpenMasqRaw(text, state);
  if (plainIdx.length === 0) return { text, placeholders: [] };
  // A connection string split at our credential sentinel ("postgres://admin:" + sentinel) is not a
  // finding of its own: the credential is already handled, the rest of it is not personal data.
  const skip = split.length > 1 ? new Set(["CONNECTION_STRING"]) : undefined;
  const res = await runOpenMasqRaw(plainIdx.map((i) => parts[i]).join(SEGMENT_SEP), state, skip);
  if (!res) return null;
  let pieces = res.text.split(SEGMENT_SEP);
  const placeholders = [...res.placeholders];
  if (pieces.length !== plainIdx.length) {
    // a detection crossed a separator: fall back to one call per segment
    pieces = [];
    placeholders.length = 0;
    for (const i of plainIdx) {
      const one = await runOpenMasqRaw(parts[i], state, skip);
      pieces.push(one ? one.text : parts[i]);
      if (one) placeholders.push(...one.placeholders);
    }
  }
  plainIdx.forEach((partIdx, k) => (parts[partIdx] = pieces[k]));
  return { text: parts.join(""), placeholders };
}

/** What openmasq would hide in a text, without changing anything */
async function openMasqMatches(text: string, state: SwaparangState): Promise<string[]> {
  try {
    const res = await pseudonymize(text, { vault: {}, mode: "fake", key: openMasqKey(state), disabledKinds: OPENMASQ_OFF });
    return res.matches.map((m) => m.value).filter((v) => v.length > 2);
  } catch {
    return [];
  }
}

/** One @openmasq/redact rules-only call; mirrors new detections into our vault. */
async function runOpenMasqRaw(
  text: string,
  state: SwaparangState,
  skipCategories?: Set<string>
): Promise<{ text: string; placeholders: string[] } | null> {
  // Only the candidate fakes present in the text (O(1) vs O(vaultSize))
  const omVault: OpenMasqVault = {};
  for (const rec of state.vault.findCandidateFakesForText(text)) {
    // it knows only Latin word ends and would replace "राम" in "रामपुर"; prepareText has done these.
    // It replaces what it knows inside a decimal too ("0.411001")
    if (rec.handling !== "in-place" && !hasHindi(rec.real) && !isCodeValue(rec.real) && !isLearnedFieldName(rec.real) && !onlyDecimals(text, rec.real)) omVault[rec.fake] = rec.real;
  }
  try {
    const res = await pseudonymize(text, {
      vault: omVault,
      mode: "fake",
      key: openMasqKey(state),
      disabledKinds: OPENMASQ_OFF
    });
    let out = res.text;
    const placeholders: string[] = [];
    for (const m of res.matches) {
      // openmasq may "detect" a span holding OUR sentinel ("password=__CLK_RX_0__", a connection
      // string around one). That span is already handled: undo openmasq's rewrite, never vault it.
      // a loopback address is not personal data either (see LOOPBACK)
      if (SENTINEL_RX.test(m.value) || LOOPBACK.test(m.value.trim()) || (m.category && skipCategories?.has(m.category)) || onlyDecimals(text, m.value)) {
        if (m.placeholder) out = out.split(m.placeholder).join(m.value);
        continue;
      }
      // a credential never gets a stand-in; "password: string" and "password is case-sensitive" hold none
      if (m.category === "SECRET" && m.placeholder) {
        out = out.split(m.placeholder).join(looksLikeSecret(m.value) ? "[SUPPRESSED]" : m.value);
        continue;
      }
      let shown = m.placeholder;
      if (m.category === "PATH" && shown && !state.vault.getByFake(shown)) {
        // "python\\python.exe" says nothing about anyone, and an agent needs to read its own commands
        shown = keepOrdinaryParts(m.value, shown);
        if (shown !== m.placeholder) out = out.split(m.placeholder).join(shown);
        if (shown === m.value) continue;
      }
      placeholders.push(shown);
      if (!state.vault.getByFake(shown)) {
        try {
          state.vault.put(m.value, shown, m.category || "FreeText", "replace");
        } catch {
          // ignore collision in openmasq mirror
        }
      }
    }
    return { text: out, placeholders };
  } catch {
    // If openmasq rejects due to model-gate policy, regex + vault pre-seeding already cloaked structured spans
    return null;
  }
}

/**
 * Pseudonymize free text using @openmasq/redact (rules-only safe path when no NER model is loaded)
 * pre-seeded with our SwaparangState vault pairs so structured fakes & free-text fakes stay consistent.
 */
// Guardrail markers ([REDACTED:rule-name], [REMOVED: reason]) are hidden from every detector while text is
// cloaked: a vault entry or a name detector must never rewrite them (the model would read
// "[REDACTED:Pooja Das]" as being about a person). Private-use characters hold no letters or digits.
const MARKER_RX = /\[(?:REDACTED|REMOVED)\b[^\]\n]{0,160}\]/g;
const MARK_OPEN = "\uE010";
const MARK_CLOSE = "\uE011";
const MARK_DIGITS = "\uE000\uE001\uE002\uE003\uE004\uE005\uE006\uE007\uE008\uE009";
const markIndex = (n: number) => [...String(n)].map((d) => MARK_DIGITS[Number(d)]).join("");

function shieldMarkers(text: string): { text: string; markers: string[] } {
  if (!text || text.search(MARKER_RX) === -1) return { text, markers: [] };
  const markers: string[] = [];
  const shielded = text.replace(MARKER_RX, (m) => `${MARK_OPEN}${markIndex(markers.push(m) - 1)}${MARK_CLOSE}`);
  return { text: shielded, markers };
}

function unshieldMarkers(text: string, markers: string[]): string {
  if (!markers.length) return text;
  return text.replace(new RegExp(`${MARK_OPEN}([${MARK_DIGITS}]+)${MARK_CLOSE}`, "g"), (whole, digits: string) => {
    const i = Number([...digits].map((c) => MARK_DIGITS.indexOf(c)).join(""));
    return markers[i] ?? whole;
  });
}

export async function encodeText(
  text: string,
  state: SwaparangState,
  opts?: { identitySeed?: string; health?: HealthOpts }
): Promise<{ cloaked: string; matchCount: number }> {
  const escapes = openEscapes(text);
  const shield = shieldMarkers(escapes.text);
  shield.text = hideKnownFileNames(shield.text, state.vault, (fake) => `${MARK_OPEN}${markIndex(shield.markers.push(fake) - 1)}${MARK_CLOSE}`);
  // a saved vault is written once per text, not once per new value
  state.vault.beginBatch();
  try {
    const out = shield.text.length > SECTION * 1.5 ? await encodeLongText(shield.text, state, opts) : await encodeTextUnshielded(shield.text, state, opts);
    return { cloaked: escapes.close(unshieldMarkers(hideKnownFileNames(out.cloaked, state.vault), shield.markers)), matchCount: out.matchCount };
  } finally {
    state.vault.endBatch(true);
  }
}

const SECTION = 20_000;

/** Cut a long text into sections at a paragraph, line, sentence or word end, never inside a value */
async function sectionsOf(text: string, state: SwaparangState): Promise<string[]> {
  const cuts: number[] = [];
  for (let from = 0; text.length - from > SECTION * 1.5; ) {
    const window = text.slice(from, from + SECTION);
    const at = ["\n\n", "\n", ". ", " "].map((s) => ({ s, i: window.lastIndexOf(s) })).find((x) => x.i > SECTION / 2);
    let cut = from + (at ? at.i + at.s.length : SECTION);
    if (/[\uDC00-\uDFFF]/.test(text[cut])) cut++;
    cuts.push(cut);
    from = cut;
  }
  // what our own detectors find may be long (a private key of many lines): look at a wide stretch around each cut
  const REACH = 5000;
  // a link can be longer than a whole section
  const links = [...text.matchAll(LONG_URL)].map((m) => ({ start: m.index!, end: m.index! + m[0].length }));
  const own: number[] = [];
  for (const c of cuts) {
    const from = Math.max(0, c - REACH);
    const around = text.slice(from, c + REACH);
    const spans = [
      ...detectRegexHits(around),
      ...detectPersonNames(around),
      ...detectStreetAddresses(around),
      ...[...around.matchAll(EMAIL_SPAN)].map((m) => ({ start: m.index!, end: m.index! + m[0].length })),
      ...links.map((l) => ({ start: l.start - from, end: l.end - from }))
    ].sort((a, b) => a.start - b.start);
    let cut = c - from;
    for (const s of spans) if (s.start < cut && s.end > cut) cut = s.end;
    own.push(from + cut);
    await breathe();
  }
  const ends = await clearOfFindings(text, own, state);
  return [0, ...ends].map((from, i) => text.slice(from, ends[i]));
}

/**
 * A long text, section by section, with a pause after each so that other people's requests run in between.
 * The result is as for the whole text: names and addresses of all sections are known before the first one is
 * cloaked ("Fatima" early on, "Fatima Khan" later), and a value found later is also replaced in what came before.
 */
async function encodeLongText(text: string, state: SwaparangState, opts?: TextOpts): Promise<{ cloaked: string; matchCount: number }> {
  const sections = await sectionsOf(text, state);
  // an illness named once as somebody's is hidden in every section
  const terms = new Set<string>();
  for (const s of sections) for (const h of healthIn(s, state, opts?.health)) if (h.match.length >= 4) terms.add(h.match.toLowerCase());
  const namedInText = new Set<string>();
  for (const s of sections) {
    const names = [...detectHindiNames(s).filter((d) => /\s/.test(d.match)), ...detectPersonNames(s), ...detectLoneNames(s).filter((d) => !personNameParts(state).map.has(d.match.toLowerCase()))];
    const words = names.flatMap((d) => nameWords(d.match));
    for (const d of names) {
      if (!state.vault.getByReal("PersonName", d.match) && !knownAsOther(d.match, state)) encodeValue(d.match, "PersonName", state, { avoidNameWords: words });
      const known = state.vault.getByReal("PersonName", d.match);
      if (known) namedInText.add(known.fake);
    }
    await breathe();
  }
  const out: string[] = [];
  const knownAfter: number[] = [];
  let matchCount = 0;
  for (const s of sections) {
    const r = await encodeTextUnshielded(s, state, { ...opts, namedInText, health: { ...opts?.health, terms } });
    out.push(r.cloaked);
    matchCount += r.matchCount;
    knownAfter.push(state.vault.size());
    await breathe();
  }
  const order = new Map(state.vault.allRecords().slice(knownAfter[0]).map((r, i) => [r, knownAfter[0] + i]));
  for (let i = 0; order.size && i < out.length - 1; i++) {
    for (const rec of state.vault.findCandidateRealsForText(out[i])) {
      const n = order.get(rec);
      if (n === undefined || n < knownAfter[i] || rec.handling !== "replace" || rec.real.length < 5 || rec.concept === "PersonName" || rec.concept === NAME_PART) continue;
      if (!out[i].includes(rec.real) || state.vault.hasFake(rec.real) || !replayable(rec.real) || guessGivesWay(state.vault, rec)) continue;
      const parts = splitStandalone(out[i], rec.real);
      matchCount += parts.length - 1;
      out[i] = parts.join(rec.fake);
    }
    await breathe();
  }
  return { cloaked: out.join(""), matchCount };
}

/** Split at each occurrence of a value that isn't part of a longer word or number */
function splitStandalone(text: string, value: string): string[] {
  const parts: string[] = [];
  let from = 0;
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + value.length)) {
    if (/[\p{L}\p{M}\p{N}]/u.test(text[at - 1] ?? "") || /[\p{L}\p{M}\p{N}]/u.test(text[at + value.length] ?? "") || isDecimalPart(text, at, at + value.length, true)) continue;
    parts.push(text.slice(from, at));
    from = at + value.length;
  }
  return [...parts, text.slice(from)];
}

async function encodeTextUnshielded(
  text: string,
  state: SwaparangState,
  opts?: TextOpts
): Promise<{ cloaked: string; matchCount: number }> {
  if (!text || !text.trim()) return { cloaked: text, matchCount: 0 };
  const prep = prepareText(text, state, opts);
  let { working, matches } = prep;
  if (prep.needsOpenMasq) {
    const om = await runOpenMasq(working, state);
    if (om) {
      working = om.text;
      matches += om.placeholders.length;
    }
  }
  return { cloaked: restoreSentinels(working, prep.sentinelToFake), matchCount: matches };
}

// Record separator placed between cells in one batched openmasq call. It holds no letters,
// digits or punctuation a detector anchors on, so no detection can span two cells.
const BATCH_SEP_CHAR = "␞";
const BATCH_SEP = `\n${BATCH_SEP_CHAR}\n`;
// A value found in one cell is also hidden in the others of its batch, so batches are large. Cells openmasq
// is slow on (SLOW_STRETCH) count ten times, so that such a batch doesn't hold up other requests.
const MAX_BATCH_CHARS = 200_000;

/**
 * Batched encodeText for many free-text cells. Equivalent to calling encodeText per cell, but the
 * openmasq pass (≈2ms fixed cost per call) runs once per ~200KB of text instead of once per cell.
 */
export async function encodeTexts(
  items: Array<{ text: string; identitySeed?: string; health?: HealthOpts }>,
  state: SwaparangState
): Promise<Array<{ cloaked: string; matchCount: number }>> {
  const escapes = items.map((it) => openEscapes(it.text));
  const shields = escapes.map((e) => shieldMarkers(e.text));
  state.vault.beginBatch();
  let out: Array<{ cloaked: string; matchCount: number }>;
  try {
    out = await encodeTextsUnshielded(items.map((it, i) => ({ ...it, text: shields[i].text })), state);
  } finally {
    state.vault.endBatch();
  }
  return out.map((r, i) => ({ cloaked: escapes[i].close(unshieldMarkers(r.cloaked, shields[i].markers)), matchCount: r.matchCount }));
}

/** A name that one cell marks as one ("Thanks,\nIshani") is known before the first cell is cloaked: it is hidden in the cells above too */
export async function nameFirst(texts: Iterable<string>, state: SwaparangState): Promise<void> {
  let since = 0;
  for (const text of texts) {
    if (!text) continue;
    const found = [...detectPersonNames(text), ...detectLoneNames(text)];
    const avoidNameWords = found.flatMap((d) => nameWords(d.match));
    for (const d of found) {
      if (state.vault.getByReal("PersonName", d.match) || knownAsOther(d.match, state)) continue;
      if (!/\s/.test(d.match) && personNameParts(state).map.has(d.match.toLowerCase())) continue;
      encodeValue(d.match, "PersonName", state, { avoidNameWords });
    }
    since += text.length;
    if (since > SECTION) {
      since = 0;
      await breathe();
    }
  }
}

async function encodeTextsUnshielded(
  items: Array<{ text: string; identitySeed?: string; health?: HealthOpts }>,
  state: SwaparangState
): Promise<Array<{ cloaked: string; matchCount: number }>> {
  const results: Array<{ cloaked: string; matchCount: number }> = new Array(items.length);
  const preps: Array<PreparedText | null> = [];
  let since = 0;
  for (const [i, it] of items.entries()) {
    const long = it.text && it.text.length > SECTION * 1.5;
    if (long) results[i] = await encodeLongText(it.text, state, { identitySeed: it.identitySeed, health: it.health });
    preps.push(long || !it.text || !it.text.trim() ? null : prepareText(it.text, state, { identitySeed: it.identitySeed, health: it.health }));
    since += it.text?.length ?? 0;
    if (since > SECTION) {
      since = 0;
      await breathe();
    }
  }

  const pending: number[] = [];
  preps.forEach((p, i) => {
    if (results[i]) return;
    if (!p) results[i] = { cloaked: items[i].text, matchCount: 0 };
    else if (!p.needsOpenMasq) results[i] = { cloaked: restoreSentinels(p.working, p.sentinelToFake), matchCount: p.matches };
    else pending.push(i);
  });

  const finishOne = (i: number, omText: string | null, placeholders: string[]) => {
    const p = preps[i]!;
    let matches = p.matches;
    if (omText !== null) {
      for (const ph of new Set(placeholders)) {
        if (ph) matches += omText.split(ph).length - 1;
      }
    }
    results[i] = { cloaked: restoreSentinels(omText ?? p.working, p.sentinelToFake), matchCount: matches };
  };

  const runSingly = async (group: number[]) => {
    for (const i of group) {
      const single = await runOpenMasq(preps[i]!.working, state);
      finishOne(i, single ? single.text : null, single ? single.placeholders : []);
    }
  };

  let groupStart = 0;
  while (groupStart < pending.length) {
    let groupEnd = groupStart;
    let chars = 0;
    while (groupEnd < pending.length) {
      const cell = preps[pending[groupEnd]]!.working;
      const weight = cell.length * (cell.search(SLOW_STRETCH) >= 0 ? 10 : 1);
      if (groupEnd > groupStart && chars + weight >= MAX_BATCH_CHARS) break;
      chars += weight + BATCH_SEP.length;
      groupEnd++;
    }
    const group = pending.slice(groupStart, groupEnd);
    await breathe();
    groupStart = groupEnd;

    if (group.length === 1 || group.some((i) => preps[i]!.working.includes(BATCH_SEP_CHAR))) {
      await runSingly(group);
      continue;
    }
    const om = await runOpenMasq(group.map((i) => preps[i]!.working).join(BATCH_SEP), state);
    const parts = om ? om.text.split(BATCH_SEP) : [];
    if (om && parts.length === group.length) {
      group.forEach((i, k) => finishOne(i, parts[k], om.placeholders));
    } else {
      // Separator altered or openmasq failed on the batch: per-cell path keeps behaviour identical
      await runSingly(group);
    }
  }
  return results;
}

/**
 * Per-purpose secret key derived from the vault salt (never sent anywhere) via HKDF-SHA256.
 * The epoch is public, so it only scopes the key; the salt is what makes it unforgeable.
 */
export function derivePurposeKey(state: SwaparangState, purpose: string, vaultEpoch: string): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", state.vault.salt, vaultEpoch, `cloak-superharness/${purpose}/v1`, 32));
}

/**
 * Authenticated integrity tag over every payload field (cloaked rows, column metadata, version,
 * epoch, timestamps, source digest). Only the vault holder can produce or verify it.
 */
export function computePayloadIntegrity(payload: Omit<EncodedPayload, "integrity">, state: SwaparangState): string {
  const canonical = JSON.stringify([
    payload.version,
    payload.createdAt,
    payload.vaultEpoch,
    payload.columns,
    payload.rows,
    payload.rowCount,
    payload.sourceDigest ?? null
  ]);
  return crypto
    .createHmac("sha256", derivePurposeKey(state, "payload-integrity", payload.vaultEpoch))
    .update(canonical)
    .digest("hex");
}

export function verifyPayloadIntegrity(payload: EncodedPayload, state: SwaparangState): boolean {
  if (typeof payload.integrity !== "string") return false;
  const expected = Buffer.from(computePayloadIntegrity(payload, state), "hex");
  const actual = Buffer.from(payload.integrity, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/**
 * Compute keyed HMAC-SHA256 over canonical reversible cells (pre-encode or post-decode)
 * so the local vault holder can cryptographically verify pre-encode === post-decode without exposing PII.
 */
export function computeSourceDigest(
  rows: Row[],
  columns: Array<{ name: string; handling: HandlingMode }>,
  state: SwaparangState,
  vaultEpoch: string,
  cloakedRows?: Row[]
): string {
  const reversibleCols = columns.filter((c) => c.handling !== "generalise" && c.handling !== "suppress");
  const canonical = rows.map((row, rIdx) => {
    const clkRow = cloakedRows?.[rIdx];
    const obj: Record<string, string> = {};
    for (const c of reversibleCols) {
      const clkVal = clkRow?.[c.name];
      const clkStr = clkVal === null || clkVal === undefined ? "" : String(clkVal);
      if (clkStr.includes("[SUPPRESSED]") || clkStr.startsWith("[GENERALISED")) {
        obj[c.name] = "__ONE_WAY__";
        continue;
      }
      const v = row[c.name];
      obj[c.name] = v === null || v === undefined ? "" : String(v).trim();
    }
    return obj;
  });
  return hmacKey(`${state.vault.salt}::source-${vaultEpoch}`, JSON.stringify(canonical));
}

export function encodePayload(
  cloakedRows: Row[],
  columns: ColumnProfile[],
  state: SwaparangState,
  originalRows?: Row[]
): EncodedPayload {
  const colsMeta: EncodedPayload["columns"] = columns.map((c) =>
    c.action === "ignore" && c.concept !== "FreeText"
      ? // Fail-closed column: cells were free-text scanned, so decode them as text
        { name: c.name, concept: c.concept, handling: "replace" as HandlingMode, tier: c.tier, textScan: true }
      : { name: c.name, concept: c.concept, handling: c.handling, tier: c.tier }
  );
  const unsigned: Omit<EncodedPayload, "integrity"> = {
    version: ENCODER_VERSION,
    createdAt: new Date().toISOString(),
    vaultEpoch: state.vault.epoch,
    columns: colsMeta,
    rows: cloakedRows,
    rowCount: cloakedRows.length,
    sourceDigest: originalRows
      ? computeSourceDigest(originalRows, colsMeta, state, state.vault.epoch, cloakedRows)
      : undefined
  };
  return { ...unsigned, integrity: computePayloadIntegrity(unsigned, state) };
}

export function encodePrompt(
  systemBlock: string,
  cloakedDataBlock: string,
  state: SwaparangState
): {
  systemPrompt: string;
  userPrompt: string;
  promptHash: string;
  cacheHit: boolean;
} {
  // Invariant system block stays FIRST so provider prefix caching hits across requests
  const fullCanonical = `${systemBlock}\n\n---\n${cloakedDataBlock}`;
  const promptHash = hmacKey(`prompt-cache-${state.vault.epoch}`, fullCanonical);
  const cached = state.promptCache.get(promptHash, state.vault.epoch);
  if (cached) {
    return {
      systemPrompt: systemBlock,
      userPrompt: cloakedDataBlock,
      promptHash,
      cacheHit: true
    };
  }
  state.promptCache.set(promptHash, state.vault.epoch, fullCanonical);
  return {
    systemPrompt: systemBlock,
    userPrompt: cloakedDataBlock,
    promptHash,
    cacheHit: false
  };
}
