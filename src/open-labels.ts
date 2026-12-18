// SPDX-License-Identifier: AGPL-3.0-only
import { classifyColumns } from "./context.js";
import { namesNobody } from "./plain-words.js";
import { sampleRows } from "./stream.js";
import type { SheetTable } from "./types.js";

/**
 * A column of many different labels is hidden whole, on a guess. A summary sheet's first column is one, and it
 * lists the plain words of the data sheet ("Male", "Married", "Gender"). Hidden there, they were then hidden in
 * the data sheet too, and the AI could not tell one column from another. So the guess is remembered as one, and
 * gives way to what the request shows anyway: its headers, sheet names and columns of a few repeated labels.
 */
const labels = new WeakMap<object, { guessed: Set<string>; open: Set<string>; typed: Map<string, string> }>();
const labelKey = (v: string) => v.trim().toLowerCase();
const labelsOf = (vault: object) => {
  let l = labels.get(vault);
  if (!l) labels.set(vault, (l = { guessed: new Set(), open: new Set(), typed: new Map() }));
  return l;
};

/** Hidden on a guess, or (guess = false) on purpose: a value once hidden on purpose stays hidden */
export function noteGuess(vault: object, real: string, guess: boolean, isNew: boolean): void {
  const { guessed } = labelsOf(vault);
  if (!guess) guessed.delete(labelKey(real));
  else if (isNew) guessed.add(labelKey(real));
}

export const isOpenLabel = (vault: object, v: string): boolean => labels.get(vault)?.open.has(labelKey(v)) ?? false;
/** What a column of its own type calls this value (a city, a company): the guess then uses that type, so both
 *  sheets show one stand-in and it looks like what it is */
export const labelType = (vault: object, v: string): string | undefined => labels.get(vault)?.typed.get(labelKey(v));
/** Remembered as hidden, but only on a guess the request itself contradicts: not replaced elsewhere */
export const guessGivesWay = (vault: object, rec: { concept: string; real: string }): boolean =>
  namesNobody(rec.real, rec.concept) || (rec.concept === "QuasiIdentifier" && isOpenLabel(vault, rec.real) && labelsOf(vault).guessed.has(labelKey(rec.real)));

const LABEL_TYPES = new Set(["PersonName", "City", "StreetAddress", "CompanyName", "SupplierName"]);

/** Read every sheet of a request before the first one is encoded */
export function noteOpenLabels(vault: object, tables: SheetTable[]): void {
  const { open, typed } = labelsOf(vault);
  if (open.size > 20_000) open.clear();
  if (typed.size > 100_000) typed.clear();
  for (const t of tables) {
    for (const h of [t.sheetName, ...t.headers]) if (h) open.add(labelKey(h));
    for (const c of classifyColumns(t.headers, sampleRows(t.rows, 60))) {
      if (c.action !== "ignore") {
        if (!LABEL_TYPES.has(c.concept) || c.handling !== "replace") continue;
        for (const r of t.rows) {
          const v = r[c.name];
          if (typeof v === "string" && v.trim()) typed.set(labelKey(v), c.concept);
        }
        continue;
      }
      const seen = new Set<string>();
      let filled = 0;
      for (const r of t.rows) {
        const v = r[c.name];
        if (typeof v !== "string" || !v.trim()) continue;
        filled++;
        seen.add(labelKey(v));
        if (seen.size > 1000) break;
      }
      // a set of labels, not many different values (classifyColumns draws the line at a fifth too, on its sample)
      if (filled < 10 || seen.size > 1000 || seen.size >= filled * 0.2) continue;
      for (const v of seen) if (v.length <= 40) open.add(v);
    }
  }
}
