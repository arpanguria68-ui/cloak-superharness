// SPDX-License-Identifier: AGPL-3.0-only
import { casedNames, wordContinues } from "./escapes.js";
import { pathParts } from "./path-names.js";
import { escapeRegExp, unredactReply, type Vault as OpenMasqVault } from "@openmasq/redact";
import { SwaparangState, hmacKey, NAME_PART, stripDigitsPunct } from "./cache.js";
import { computeSourceDigest, ENCODER_VERSION, verifyPayloadIntegrity } from "./encoder.js";
import { hasHindi, insideHindiWord, isHindiCommon } from "./hindi.js";
import { isNameStopword } from "./names.js";
import { detectRegexHits } from "./regex.js";
import { DecodePayloadResult, DecodeValueResult, EncodedPayload, Row } from "./types.js";

export function decodeValue(
  tokenInput: unknown,
  state: SwaparangState,
  opts?: { allowHybridFuzzy?: boolean }
): DecodeValueResult {
  if (tokenInput === null || tokenInput === undefined) {
    return { ok: true, value: "" };
  }
  const token = String(tokenInput).trim();
  if (!token) return { ok: true, value: "" };

  if (token === "[SUPPRESSED]") {
    return { ok: false, handling: "suppress", error: "suppressed value cannot be restored by design" };
  }
  if (token.startsWith("[GENERALISED") || /^INR\s[\d,]+-[\d,]+$/.test(token) || /^Born\s\d{4}$/.test(token)) {
    return { ok: false, handling: "generalise", error: "generalised value cannot be restored by design" };
  }

  if (opts?.allowHybridFuzzy) {
    const hit = state.vault.lookupFakeHybrid(token);
    if (hit.record) {
      return { ok: true, value: hit.record.real, handling: hit.record.handling, matchType: hit.matchType };
    }
  } else {
    const exact = state.vault.getByFake(token);
    if (exact) {
      return { ok: true, value: exact.real, handling: exact.handling, matchType: "exact" };
    }
  }

  return { ok: false, error: "unknown token" };
}

/**
 * Restore all fake tokens inside free-text or an LLM reply.
 * Supports exact vault lookup + Variant 2 hybrid matching for LLM formatting drift
 * (possessives, markdown bolding, phone hyphen/space changes).
 */
/**
 * Models often shorten a fake full name to one part ("Dear Pari," for the fake "Pari Desai"). Map
 * each fake name part to the real part in the same position (first->first, last->last), keeping
 * only parts that belong to one person and aren't also a real name part (so nothing is guessed).
 */
const fakePartsCache = new WeakMap<object, { size: number; map: Map<string, string> }>();
function fakeNameParts(state: SwaparangState): Map<string, string> {
  const size = state.vault.size();
  const hit = fakePartsCache.get(state.vault);
  if (hit && hit.size === size) return hit.map;
  const map = namePartMap(state.vault.allRecords());
  fakePartsCache.set(state.vault, { size, map });
  return map;
}

/**
 * The same map built only from the people whose stand-ins were in the request (`context`). A vault
 * that has grown over many chats holds many fake names sharing a first name, so a lone "Nikhil" is
 * ambiguous across the vault but not within the conversation that the reply answers.
 */
type Scoped = { vault: object; size: number; map: Map<string, string>; /** also whole names and places, in small letters */ cased: Map<string, string> };
const scopedPartsCache = new Map<string, Scoped>();
const WORDS_ONLY = /^\p{L}[\p{L}\p{M}\s.'’-]{2,}$/u;
function contextNameParts(state: SwaparangState, context: string): Scoped {
  const size = state.vault.size();
  const hit = scopedPartsCache.get(context);
  if (hit && hit.vault === state.vault && hit.size === size) return hit;
  const recs = state.vault.findCandidateFakesForText(context).filter((r) => r.fake && context.includes(r.fake));
  const map = namePartMap(recs);
  const cased = new Map(map);
  for (const r of recs) {
    if (r.handling === "replace" && r.concept !== NAME_PART && WORDS_ONLY.test(r.fake) && WORDS_ONLY.test(r.real) && !state.vault.isKnownReal(r.fake)) cased.set(r.fake.toLowerCase(), r.real);
  }
  const made: Scoped = { vault: state.vault, size, map, cased };
  scopedPartsCache.delete(context);
  scopedPartsCache.set(context, made);
  if (scopedPartsCache.size > 32) scopedPartsCache.delete(scopedPartsCache.keys().next().value!);
  return made;
}

function namePartMap(records: Iterable<VaultRecordLike>): Map<string, string> {
  const found = new Map<string, Set<string>>();
  const realParts = new Set<string>();
  for (const rec of records) {
    if (rec.concept !== "PersonName" || rec.handling !== "replace") continue;
    const fw = rec.fake.trim().split(/\s+/);
    const rw = rec.real.trim().split(/\s+/);
    for (const w of rw) realParts.add(w.toLowerCase());
    if (fw.length < 2 || rw.length < 2) continue;
    const pairs: Array<[string, string]> = [[fw[0], rw[0]], [fw[fw.length - 1], rw[rw.length - 1]]];
    for (const [f, r] of pairs) {
      if (f.length < 3) continue;
      const key = f.toLowerCase();
      const set = found.get(key) ?? new Set<string>();
      set.add(r);
      found.set(key, set);
    }
  }
  const map = new Map<string, string>();
  for (const [f, reals] of found) {
    if (reals.size === 1 && !realParts.has(f) && !isNameStopword(f) && !isHindiCommon(f)) map.set(f, [...reals][0]);
  }
  return map;
}
type VaultRecordLike = { concept: string; handling: string; fake: string; real: string };

/** A reply over 20,000 characters in parts of up to 5,000, cut at a line, sentence or word end */
function replySections(text: string): string[] {
  if (text.length <= 20_000) return [text];
  const out: string[] = [];
  for (let from = 0; from < text.length; ) {
    let to = Math.min(text.length, from + 5000);
    if (to < text.length) {
      const window = text.slice(from, to);
      const at = ["\n", ". ", ", ", " "].map((s) => ({ s, i: window.lastIndexOf(s) })).find((x) => x.i > 2500);
      if (at) to = from + at.i + at.s.length;
      // no such place: at least not inside one of our own placeholders
      else to = from + (/_*(?:D(?:E(?:C(?:_(?:T(?:O(?:K(?:_\d*)?)?)?)?)?)?)?)?_{0,2}$/.exec(window)?.index || window.length);
    }
    out.push(text.slice(from, to));
    from = to;
  }
  return out;
}

export function decodeText(
  cloakedText: string,
  state: SwaparangState,
  opts?: {
    allowHybridFuzzy?: boolean;
    /** the cloaked text the reply answers (the request as sent): settles lone name parts that are
     *  ambiguous across the whole vault but not within this conversation */
    context?: string;
  }
): { restored: string; restoredCount: number; residualWarnings: string[] } {
  if (!cloakedText) return { restored: "", restoredCount: 0, residualWarnings: [] };

  let out = cloakedText;
  let restoredCount = 0;

  // 1. Single-pass exact longest-first replacement from our Vault (prevents double-decoding)
  const records = state.vault.findCandidateFakesForText(out);
  const decClaimed: Array<{ start: number; end: number; real: string }> = [];
  const taken = new Uint8Array(records.length ? out.length : 0); // characters already claimed
  const overlapsDec = (s: number, e: number) => taken.subarray(s, e).includes(1);
  const inWord = (c: string | undefined) => c !== undefined && /[A-Za-z0-9]/.test(c);
  for (const rec of records) {
    if (!rec.fake || rec.fake.startsWith("[")) continue;
    for (let start = out.indexOf(rec.fake); start >= 0; ) {
      const end = start + rec.fake.length;
      const whole = !wordContinues(out, start) && !inWord(out[end]) && !insideHindiWord(out, start, end);
      if (whole && !overlapsDec(start, end)) {
        taken.fill(1, start, end);
        decClaimed.push({ start, end, real: rec.real });
        restoredCount++;
      }
      start = out.indexOf(rec.fake, whole ? end : start + 1);
    }
  }
  // 1a. Parts of a hidden path: the file's name alone, or the path with other slashes
  for (const [fake, real] of pathParts(records, (s) => state.vault.isKnownReal(s))) {
    for (let start = out.indexOf(fake); start >= 0; start = out.indexOf(fake, start + fake.length)) {
      const end = start + fake.length;
      if (wordContinues(out, start) || inWord(out[end]) || overlapsDec(start, end)) continue;
      taken.fill(1, start, end);
      decClaimed.push({ start, end, real });
      restoredCount++;
    }
  }
  const sentinelToReal = new Map<string, string>();
  if (decClaimed.length > 0) {
    decClaimed.sort((a, b) => a.start - b.start);
    const pieces: string[] = [];
    let from = 0;
    decClaimed.forEach(({ start, end, real }, i) => {
      const sentinel = `__DEC_TOK_${i}__`;
      sentinelToReal.set(sentinel, real);
      pieces.push(out.slice(from, start), sentinel);
      from = end;
    });
    out = pieces.join("") + out.slice(from);
  }

  // 1b. Lone parts of a fake name ("Dear Pari,") back to the matching real part
  const parts = fakeNameParts(state);
  const inContext = opts?.context ? contextNameParts(state, opts.context) : undefined;
  const scoped = inContext?.map;
  if (parts.size > 0 || scoped?.size) {
    out = out.replace(/(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]|\[[\d;]{0,12}m))[A-Z][a-z]{2,}(?![A-Za-z0-9_])|[\u0900-\u0963\u0970-\u097F]{3,}/g, (w) => {
      const real = parts.get(w.toLowerCase()) ?? scoped?.get(w.toLowerCase());
      if (!real) return w;
      restoredCount++;
      return real;
    });
  }

  // 1c. A stand-in in small or capital letters, where code compares without case ("kiara" in name.lower())
  if (inContext) {
    for (const c of casedNames(out, inContext.cased).reverse()) {
      out = out.slice(0, c.start) + c.text + out.slice(c.end);
      restoredCount++;
    }
  }

  // 2. Run openmasq unredactReply for any openmasq-generated tokens
  if (records.length > 0) {
    // it tries every value at every letter, so a long reply goes in sections, each with the values it may hold
    const sections = replySections(out);
    try {
      const unredacted = sections
        .map((s) => {
          const omVault: OpenMasqVault = {};
          for (const rec of sections.length > 1 ? state.vault.findCandidateFakesForText(s) : records) if (rec.concept !== NAME_PART && !hasHindi(rec.fake)) omVault[rec.fake] = rec.real;
          return unredactReply(s, omVault);
        })
        .join("");
      if (unredacted !== out) {
        out = unredacted;
        restoredCount++;
      }
    } catch {
      // ignore
    }
  }

  // 3. Variant 2/3 Hybrid drift recovery (e.g., "+91 98765-43210", "**Reyansh Gupta's**", "REYANSH GUPTA")
  if (opts?.allowHybridFuzzy) {
    let outLower = out.toLowerCase();
    const hasLongDigits = /\d[\d\s-]{7,}\d/.test(out);
    const fuzzyCandidates = hasLongDigits ? state.vault.allFakesLongestFirst() : records;
    for (const rec of fuzzyCandidates) {
      if (!rec.fake || rec.fake.startsWith("[") || rec.concept === NAME_PART) continue;

      if (outLower.includes(rec.fake.toLowerCase())) {
        // Case-insensitive match with optional possessive `'s`
        const ciRx = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(rec.fake)}(['’]s)?(?![A-Za-z0-9])`, "gi");
        if (ciRx.test(out)) {
          out = out.replace(ciRx, (_full, poss) => `${rec.real}${poss ?? ""}`);
          outLower = out.toLowerCase();
          restoredCount++;
        }
      }

      // Phone / Card / Aadhaar punctuation drift (e.g., +91 98765-43210 vs +919876543210)
      if (hasLongDigits && (rec.concept === "Phone" || rec.concept === "CardNumber" || rec.concept === "Aadhaar")) {
        const fakeDigits = stripDigitsPunct(rec.fake);
        if (fakeDigits.length >= 10) {
          const flexPattern = fakeDigits.split("").map((d) => escapeRegExp(d)).join("[\\s-]*");
          const flexRx = new RegExp(`\\+?${flexPattern}`, "g");
          if (flexRx.test(out)) {
            out = out.replace(flexRx, rec.real);
            outLower = out.toLowerCase();
            restoredCount++;
          }
        }
      }
    }
  }

  if (sentinelToReal.size) out = out.replace(/__DEC_TOK_\d+__/g, (s) => sentinelToReal.get(s) ?? s);

  // 4. Post-decode residual fake check: an email stand-in that slipped through (one the vault knows, as
  //    a stand-in may keep a public domain like gmail.com) or one on a reserved domain (the model made
  //    one up). A real address the vault knows is never flagged, even on example.com
  const residualWarnings: string[] = [];
  const remainingHits = detectRegexHits(out);
  for (const h of remainingHits) {
    if (!h.match.includes("@") || state.vault.isKnownReal(h.match)) continue;
    if (state.vault.getByFake(h.match) || /@(example\.|(mail|inbox)\.test\b|corp\.invalid\b)/i.test(h.match)) {
      residualWarnings.push(`Unrestored synthetic email artifact detected: ${h.match}`);
    }
  }

  return { restored: out, restoredCount, residualWarnings };
}

export function decodePayload(
  payload: EncodedPayload,
  state: SwaparangState,
  opts?: { allowHybridFuzzy?: boolean }
): DecodePayloadResult {
  if (!payload || typeof payload.version !== "number" || payload.version > ENCODER_VERSION || payload.version < 2) {
    return {
      ok: false,
      rows: [],
      restoredCount: 0,
      unknownTokens: [],
      residualWarnings: [],
      error:
        payload?.version === 1
          ? "payload v1 used an unauthenticated integrity check; re-encode it with this version"
          : `unsupported payload version ${payload?.version}; upgrade before decoding`
    };
  }

  if (!verifyPayloadIntegrity(payload, state)) {
    return {
      ok: false,
      rows: [],
      restoredCount: 0,
      unknownTokens: [],
      residualWarnings: [],
      error: "payload integrity verification failed (tampering or vault epoch mismatch detected)"
    };
  }

  const colMap = new Map(payload.columns.map((c) => [c.name, c]));
  const restoredRows: Row[] = [];
  const unknownTokens: Array<{ rowIndex: number; column: string; token: string }> = [];
  const residualWarnings: string[] = [];
  let restoredCount = 0;

  for (let i = 0; i < payload.rows.length; i++) {
    const row = payload.rows[i];
    const outRow: Row = {};
    for (const [col, val] of Object.entries(row)) {
      const colMeta = colMap.get(col);
      if (!colMeta || colMeta.handling === "passthrough" || colMeta.handling === "generalise" || colMeta.handling === "suppress") {
        outRow[col] = val;
        continue;
      }
      if (colMeta.concept === "FreeText" || colMeta.textScan) {
        if (val === null || val === undefined || val === "") {
          outRow[col] = val;
          continue;
        }
        const res = decodeText(String(val), state, opts);
        // Keep the original cell type (e.g. numbers in fail-closed scanned columns) when nothing changed
        outRow[col] = res.restoredCount === 0 && res.restored === String(val) ? val : res.restored;
        restoredCount += res.restoredCount;
        residualWarnings.push(...res.residualWarnings);
        continue;
      }
      if (val === null || val === undefined || String(val).trim() === "") {
        outRow[col] = val;
        continue;
      }
      const dv = decodeValue(val, state, opts);
      if (dv.ok) {
        outRow[col] = dv.value !== undefined ? dv.value : val;
        if (dv.value && dv.value !== String(val)) restoredCount++;
      } else {
        outRow[col] = val;
        if (val !== null && val !== undefined && String(val).trim() !== "") {
          unknownTokens.push({ rowIndex: i, column: col, token: String(val) });
        }
      }
    }
    restoredRows.push(outRow);
  }

  const sourceDigestActual = computeSourceDigest(
    restoredRows,
    payload.columns,
    state,
    payload.vaultEpoch,
    payload.rows
  );
  const sourceIntegrityMatch = payload.sourceDigest
    ? payload.sourceDigest === sourceDigestActual
    : undefined;

  return {
    ok: true,
    rows: restoredRows,
    restoredCount,
    unknownTokens,
    residualWarnings,
    sourceDigestExpected: payload.sourceDigest,
    sourceDigestActual,
    sourceIntegrityMatch
  };
}

export function decodeAnswer(
  cloakedAnswer: string,
  state: SwaparangState,
  opts?: { allowHybridFuzzy?: boolean; semanticCacheKey?: string; entities?: string[]; vector?: Map<string, number> }
): {
  restored: string;
  cacheHit: boolean;
  restoredCount: number;
  residualWarnings: string[];
} {
  const answerKey = hmacKey(`answer-cache-${state.vault.epoch}`, cloakedAnswer);
  const cached = state.answerCache.get(answerKey, state.vault.epoch);
  if (cached) {
    return {
      restored: cached,
      cacheHit: true,
      restoredCount: 0,
      residualWarnings: []
    };
  }

  const res = decodeText(cloakedAnswer, state, opts);
  state.answerCache.set(answerKey, state.vault.epoch, res.restored, {
    entities: opts?.entities,
    vector: opts?.vector
  });
  return {
    restored: res.restored,
    cacheHit: false,
    restoredCount: res.restoredCount,
    residualWarnings: res.residualWarnings
  };
}
