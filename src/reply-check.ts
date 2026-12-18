// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The check a reply gets after its stand-ins are put back, before the person sees it.
 *
 * 1. A stand-in still in the reply (the model rewrote it a little, or split it) is put back if the vault
 *    knows it; the person never reads a made-up name or number as if it were theirs.
 * 2. A phone, account, card or ID number in the reply that is in neither the person's data nor the vault was
 *    made up by the model. The reply is not changed, but it says so, so nobody acts on an invented number.
 */
import type { SwaparangState } from "./cache.js";
import { detectRegexHits } from "./regex.js";

export type ReplyCheck = {
  /** stand-ins found after decoding and put back */
  fixed: number;
  /** personal-looking values that are not in the data the person sent */
  invented: Array<{ value: string; concept: string }>;
};

/** Values the model can't know unless they were in the data: worth flagging when they weren't */
const CHECKED = new Set(["Phone", "CardNumber", "PAN", "Aadhaar", "IBAN", "RecordId", "BankAccount", "UPI", "Passport", "Email", "GSTIN", "SSN", "NationalId"]);
/** Addresses on these domains are examples (in code a model writes), not someone's address */
const EXAMPLE_DOMAINS = ["example.com", "example.org", "example.net", "example.in", "test", "invalid", "localhost"];
const exampleAddress = (v: string) => {
  const domain = v.slice(v.lastIndexOf("@") + 1).toLowerCase();
  return EXAMPLE_DOMAINS.some((d) => domain === d || domain.endsWith("." + d));
};

const digits = (s: string) => s.replace(/\D/g, "");

/**
 * Every word, address and number in the text the person sent, normalised, to look values up in. One pass
 * over the words (no backtracking pattern): numbers written in groups ("+91 98450 12345") are joined.
 */
export function knownValues(realText: string): Set<string> {
  const out = new Set<string>();
  let run = "";
  for (const raw of realText.split(/[\s,;|"'<>()[\]{}]+/)) {
    if (!raw) continue;
    let end = raw.length;
    while (end > 0 && (raw[end - 1] === "." || raw[end - 1] === ":")) end--; // a full stop after a number
    const tok = raw.slice(0, end);
    if (tok.length >= 4) out.add(tok.toLowerCase());
    const d = digits(tok);
    if (d.length >= 6) out.add(d);
    // a number in groups: join the groups while each word is digits (with + . - /)
    if (d && /^[+\d][\d./-]*$/.test(tok)) {
      run = (run + d).slice(-24);
      if (run.length >= 6) {
        out.add(run);
        for (const n of [10, 11, 12]) if (run.length > n) out.add(run.slice(-n));
      }
    } else run = "";
  }
  return out;
}

export function checkReply(text: string, state: SwaparangState, known: Set<string>): { text: string; check: ReplyCheck } {
  const check: ReplyCheck = { fixed: 0, invented: [] };
  if (!text) return { text, check };
  let out = text;
  // 1. stand-ins left in the reply
  for (const r of state.vault.findCandidateFakesForText(out)) {
    if (r.fake.length < 4 || r.fake === r.real || state.vault.isKnownReal(r.fake)) continue;
    const at = wholeWord(out, r.fake);
    if (at < 0) continue;
    out = out.split(r.fake).join(r.real);
    check.fixed++;
  }
  // 2. values the model made up
  const seen = new Set<string>();
  for (const h of detectRegexHits(out)) {
    if (!CHECKED.has(h.concept) || h.confidence < 0.7) continue;
    const v = h.match.trim();
    const d = digits(v);
    if (seen.has(v)) continue;
    seen.add(v);
    // a time in milliseconds (2020-2035), which logs and tool output are full of, is nobody's number
    if (/^\d{13}$/.test(v) && Number(v) >= 1577836800000 && Number(v) < 2051222400000) continue;
    if (state.vault.isKnownReal(v) || known.has(v.toLowerCase()) || (d.length >= 6 && known.has(d))) continue;
    // a phone written with or without its country code
    if (h.concept === "Phone" && d.length > 10 && known.has(d.slice(-10))) continue;
    if (h.concept === "Email" && exampleAddress(v)) continue;
    const stand = state.vault.getByFake(v);
    if (stand && stand.real !== v) {
      out = out.split(v).join(stand.real);
      check.fixed++;
      continue;
    }
    check.invented.push({ value: v, concept: h.concept });
  }
  return { text: out, check };
}

function wholeWord(text: string, word: string): number {
  let i = text.indexOf(word);
  while (i >= 0) {
    const before = text[i - 1] ?? "";
    const after = text[i + word.length] ?? "";
    if (!/[\p{L}\d]/u.test(before) && !/[\p{L}\d]/u.test(after)) return i;
    i = text.indexOf(word, i + 1);
  }
  return -1;
}

/** The line added to a reply that has made-up values; empty when there are none or the note is off */
export function inventedNote(check: ReplyCheck, env: NodeJS.ProcessEnv = process.env): string {
  if (!check.invented.length || /^(?:0|off|false|no)$/i.test(env.SWAPARANG_REPLY_NOTE ?? "")) return "";
  const list = check.invented.slice(0, 5).map((x) => x.value).join(", ");
  const more = check.invented.length > 5 ? ` and ${check.invented.length - 5} more` : "";
  return `\n\n[Swaparang check: ${list}${more} ${check.invented.length === 1 ? "is" : "are"} not in the data you sent. The AI may have made ${check.invented.length === 1 ? "it" : "them"} up.]`;
}

/** A workbook that holds charts or pictures: the zip lists its parts by name, uncompressed */
export const holdsVisuals = (file: Buffer): boolean => file.includes("xl/charts/") || file.includes("xl/media/") || file.includes("xl/chartsheets/");

/**
 * The line that tells the client what was not handled: charts and pictures in a workbook are not read, sent
 * or changed here, so its own system updates them.
 * Not added to a reply that is JSON (a program reads it): the x-swaparang-notice header says it there.
 */
export function visualsNotice(reply: string, env: NodeJS.ProcessEnv = process.env): string {
  if (/^\s*(?:$|[{[]|```json)/i.test(reply) || /^(?:0|off|false|no)$/i.test(env.SWAPARANG_REPLY_NOTE ?? "")) return "";
  return "\n\n[Swaparang: only prompt text, spreadsheet data, PDF and Word text were handled, not charts or image files. The charts or images in the attached file were not sent or changed: please update them in your system.]";
}

/** For the x-swaparang-reply-check header and the traffic log */
export function checkSummary(checks: ReplyCheck[]): string {
  const fixed = checks.reduce((s, c) => s + c.fixed, 0);
  const invented = checks.reduce((s, c) => s + c.invented.length, 0);
  return !fixed && !invented ? "ok" : `fixed=${fixed}; not-in-data=${invented}`;
}
