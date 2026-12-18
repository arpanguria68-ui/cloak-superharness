// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a column's values say, when its header doesn't say enough. Untidy sheets name columns "Ref",
 * "Paid To" or nothing at all: a column of each row's own long number is an identifier, a column of whole
 * names is names, and a column of nothing but ordinary numbers is numbers.
 */
import { detectHindiNames } from "./hindi.js";
import { detectPersonNames } from "./names.js";
import type { ColumnProfile, ColumnRule } from "./types.js";

const EMPTY = /^(?:|nan|NaN|NaT|None|null|<NA>|\.\.\.|…|-)$/;

/**
 * What the values say, for columns the header doesn't place with confidence (unsure, or only "some
 * identifying value"): each row's own long number or code is an identifier, a column of whole names is names.
 */
export function valueRules(headers: string[], columns: unknown[][], profiles: ColumnProfile[], notNames = new Set<number>()): Record<string, ColumnRule> {
  // a Map while building: a column header is the person's text, and may be "__proto__" or "constructor"
  const rules = new Map<string, ColumnRule>();
  profiles.forEach((p, k) => {
    const vals = (columns[k] ?? []).map((v) => (v === null || v === undefined ? "" : String(v).trim())).filter((v) => v && !EMPTY.test(v));
    if (vals.length < 2) return;
    const share = (f: (v: string) => boolean) => vals.filter(f).length / vals.length;
    // six-digit numbers taken for PIN codes on their values alone (the header doesn't say so): money is
    // mostly round (880000, 120500), PIN codes almost never are (560034, 400076)
    if (p.concept === "Postcode" && p.action === "review" && share((v) => /^[1-9]\d{3}00$/.test(v)) >= 0.6) {
      rules.set(headers[k], { action: "keep", source: "model" });
      return;
    }
    if ((p.action !== "ignore" && p.concept !== "QuasiIdentifier") || notNames.has(k)) return;
    if (share(idLike) >= 0.9 && new Set(vals).size >= vals.length * 0.9) rules.set(headers[k], { action: "cloak", concept: "RecordId", source: "model" });
    else if (share(wholeName) >= 0.6) rules.set(headers[k], { action: "cloak", concept: "PersonName", source: "model" });
    // nothing but ordinary numbers (counts, minutes, amounts) under a header nobody recognised: a number
    // alone names no one, and scanned as text a 6-digit one would be taken for a PIN code
    else if (p.action === "ignore" && vals.every((v) => PLAIN_NUMBER.test(v))) rules.set(headers[k], { action: "keep", source: "model" });
  });
  return Object.fromEntries(rules);
}

/** An ordinary number: not an identifier (no leading zero, under 9 digits before any decimals) */
const PLAIN_NUMBER = /^-?(?:[1-9]\d{0,7}|0)(?:\.\d+)?$|^-?[1-9]\d{0,2}(?:,\d{2,3}){1,3}(?:\.\d+)?$/;

/** A long number of its own (an account) or a code with one (LN0098812345, P-70000), not a date or an amount */
const idLike = (v: string) => {
  const t = v.replace(/[\s-]/g, "");
  return (/^\d{9,}$/.test(t) || /^[A-Za-z]{1,5}\/?\d{4,}$/.test(t)) && !/^\d{4}-\d{2}-\d{2}/.test(v);
};
/** The whole value is a person's name to the name detectors */
const wholeName = (v: string) => [...detectPersonNames(v), ...detectHindiNames(v)].some((h) => h.match.length >= v.length - 1);
