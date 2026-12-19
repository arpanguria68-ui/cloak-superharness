// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a column's values say, when its header doesn't say enough. Untidy sheets name columns "Ref",
 * "Paid To" or nothing at all: a column of each row's own long number is an identifier, a column of whole
 * names is names, and a column of nothing but ordinary numbers is numbers.
 */
import { detectHindiNames } from "./hindi.js";
import { detectPersonNames, isKnownName, isNameStopword } from "./names.js";
import { detectLoneNames } from "./plain-words.js";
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
    // a single balance (one row looked up) says too little to be told from a PIN code: the header does
    if (vals.length && (p.action === "ignore" || p.concept === "Amount" || (p.concept === "Postcode" && p.action === "review")) && MEASURE_WORDS.test(headers[k].replace(/[_-]+/g, " ")) && vals.every((v) => PLAIN_NUMBER.test(v))) {
      rules.set(headers[k], { action: "keep", source: "model" });
      return;
    }
    if (p.action === "ignore" && !notNames.has(k) && peopleColumn(headers[k], vals)) {
      rules.set(headers[k], { action: "cloak", concept: "PersonName", source: "model" });
      return;
    }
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
    else if (share(wholeName) >= 0.6 || (p.concept !== "CompanyName" && manyNames(vals))) rules.set(headers[k], { action: "cloak", concept: "PersonName", source: "model" });
    // nothing but ordinary numbers (counts, minutes, amounts) under a header nobody recognised: a number
    // alone names no one, and scanned as text a 6-digit one would be taken for a PIN code
    else if (p.action === "ignore" && vals.every((v) => PLAIN_NUMBER.test(v))) rules.set(headers[k], { action: "keep", source: "model" });
  });
  return Object.fromEntries(rules);
}

// Headers that say who the row is about, without the word "name"
const PARTY =
  /^(?:(?:the|our|key|primary|joint|co)[\s_-]*)?(?:customers?|clients?|borrowers?|co-?borrowers?|patients?|payees?|payers?|beneficiar(?:y|ies)|paid (?:to|by)|received from|members?|employees?|staff|students?|pupils?|learners?|trainees?|residents?|attendees?|participants?|donors?|subscribers?|volunteers?|tenants?|guests?|nominees?|guarantors?|applicants?|policy ?holders?|account ?holders?|card ?holders?|depositors?|contact(?: person)?|owners?|debtors?|creditors?|passengers?|insured|relationship managers?|assigned to|approved by|handled by)$/i;
const NAME_SHAPE = /^\p{Lu}[\p{L}\p{M}'’.-]*(?:\s+\p{Lu}[\p{L}\p{M}'’.-]*){1,3}$/u;

/** Of those, the ones that hold a person rather than a company, a plan or a count: one word is enough */
const PERSON_HEADER = /^(?:(?:key|primary|main)[\s_-]*)?(?:contact(?: person)?|assigned to|approved by|handled by|relationship manager|patient|nominee|guarantor|student|pupil|learner|trainee|attendee|employee|guest|passenger)$/i;
/** Nearly every value is written like a full name, hardly any comes back, and a good part are known names: the rest are people too */
function manyNames(vals: string[]): boolean {
  if (vals.length < 5 || new Set(vals).size < vals.length * 0.7) return false;
  if (vals.filter((v) => NAME_SHAPE.test(v) && !v.split(/\s+/).some((w) => isNameStopword(w))).length < vals.length * 0.9) return false;
  const known = vals.filter((v) => wholeName(v) || isKnownName(v.split(/\s+/)[0])).length;
  return known >= vals.length * 0.4;
}
const loneName = (v: string) => /^\p{Lu}[\p{L}\p{M}'’-]{2,}$/u.test(v) && detectLoneNames(`Dear ${v},`).length > 0;

export const isPartyHeader = (header: string) => PARTY.test(header.trim().replace(/[\s_]+/g, " "));

/**
 * "Customer: Zorvane Mukta" in a lookup of one or two rows: too few for the name lists to settle an
 * uncommon name, but the header says who it is and the value is written like a name.
 */
export function peopleColumn(header: string, vals: string[]): boolean {
  if (!isPartyHeader(header)) return false;
  const one = PERSON_HEADER.test(header.trim().replace(/[\s_]+/g, " "));
  const like = vals.filter((v) => (NAME_SHAPE.test(v) && !v.split(/\s+/).some((w) => isNameStopword(w))) || (one && loneName(v)));
  return like.length > 0 && like.length >= vals.length * 0.6;
}

/** Words that name an amount or a count, not a place or a person */
export const MEASURE_WORDS = /\b(amount|amt|balance|total|sum|price|cost|fee|charges?|revenue|income|salary|spend|spent|limit|value|profit|loss|qty|quantity|count|score|units)\b/i;

/**
 * Names in a record printed field by field ("Customer: Zorvane Mukta", {'Customer': 'Zorvane Mukta'}):
 * the label says it is a person, as a column header does in a table.
 */
export function labelledPeople(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/["']?[ \t]{0,4}[:=][ \t]{0,4}["']?(?=\p{Lu})/gu)) {
    const before = /[A-Za-z][A-Za-z -]{0,24}$/.exec(text.slice(Math.max(0, m.index - 26), m.index))?.[0] ?? "";
    const words = before.trim().split(/[\s_]+/);
    const label = [1, 2].map((n) => words.slice(-n).join(" ")).find(isPartyHeader);
    if (!label) continue;
    const at = m.index + m[0].length;
    const value = /^[^\n"',;|{}[\]():=<>\d]{3,60}/.exec(text.slice(at, at + 60))?.[0].trim() ?? "";
    if (peopleColumn(label, [value])) found.add(value);
  }
  return [...found];
}

/**
 * Names in a list or a set of totals (['Asha Nair' 'Zorvane Mukta'], {'Asha Nair': 4200}, "Asha Nair: 4200" on
 * lines): when some are known names and nearly all are written like one, the rest are people too.
 */
export function listedPeople(text: string): string[] {
  const found = new Set<string>();
  const take = (items: string[], label: string) => {
    const unique = [...new Set(items)];
    if (unique.length < 2) return;
    const like = unique.filter((v) => NAME_SHAPE.test(v) && !v.split(/\s+/).some((w) => isNameStopword(w)));
    if (like.length < unique.length * 0.8) return;
    if (isPartyHeader(label) || like.filter(wholeName).length >= Math.max(1, like.length * 0.3)) for (const v of like) found.add(v);
  };
  for (const m of text.matchAll(/[[{(]([^[\]{}()]{8,50000})[\]})]/g)) {
    const items = [...m[1].matchAll(/"([^"\n]{3,60})"|'([^'\n]{3,60})'/g)].map((q) => q[1] ?? q[2]);
    const label = /([A-Za-z ]{3,24}?) ?[:=] ?$/.exec(text.slice(Math.max(0, m.index - 28), m.index))?.[1] ?? "";
    take(items, label.trim());
  }
  let run: string[] = [];
  for (const line of [...text.split("\n"), ""]) {
    const at = line.length < 120 ? line.search(/: *-?[\d,.]+\s*$/) : -1;
    if (at > 0) run.push(line.slice(0, at).trim());
    else {
      take(run, "");
      run = [];
    }
  }
  return [...found];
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
