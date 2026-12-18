// SPDX-License-Identifier: AGPL-3.0-only
import type { ColumnProfile, Row } from "./types.js";

const MIN_ROWS = 20; // a shorter table is read correctly as it is
/** A cell of a row that isn't sent, which was not encoded: counted, never shown */
export const UNREAD = "\u0000";
const TOP = 15;
const MAX_COLUMNS = 60;
export const PLAIN_NUMBER = /^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,20})?$/;

/** Sum of plain decimals, exact: 0.1 + 0.2 is 0.3 */
function exactSum(values: string[]): string {
  const places = Math.max(...values.map((v) => v.split(".")[1]?.length ?? 0));
  let sum = 0n;
  for (const v of values) {
    const [whole, part = ""] = v.split(".");
    sum += BigInt(whole + part.padEnd(places, "0"));
  }
  const digits = (sum < 0n ? -sum : sum).toString().padStart(places + 1, "0");
  const part = digits.slice(digits.length - places).replace(/0+$/, "");
  return (sum < 0n ? "-" : "") + digits.slice(0, digits.length - places) + (places && part ? `.${part}` : "");
}

/**
 * Counts and sums for an encoded sheet, over all its rows. An AI model can't count hundreds of rows, and
 * guesses; only the first rows of a big sheet reach it at all. Made from the encoded rows, so it shows
 * nothing that the rows don't.
 */
export function columnTotals(sheetName: string, columns: ColumnProfile[], rows: Row[]): string {
  if (rows.length < MIN_ROWS) return "";
  const lines: string[] = [];
  for (const c of columns.slice(0, MAX_COLUMNS)) {
    const counts = new Map<string, number>();
    const numbers: string[] = [];
    let blank = 0;
    let longest = 0;
    for (const r of rows) {
      const v = r[c.name];
      const s = v === null || v === undefined ? "" : String(v).trim();
      if (!s) {
        blank++;
        continue;
      }
      counts.set(s, (counts.get(s) ?? 0) + 1);
      longest = Math.max(longest, s.length);
      if (PLAIN_NUMBER.test(s)) numbers.push(s);
    }
    const filled = rows.length - blank;
    if (!filled) continue;
    const parts: string[] = [];
    // a stand-in may look like a number (a PIN code, an account): never added up
    const shown = c.action === "ignore" || c.handling === "passthrough";
    const numeric = shown && numbers.length >= 2 && numbers.length >= filled * 0.95;
    if (numeric) {
      const sum = exactSum(numbers);
      let min = numbers[0];
      let max = numbers[0];
      for (const n of numbers) {
        if (Number(n) < Number(min)) min = n;
        if (Number(n) > Number(max)) max = n;
      }
      parts.push(`sum ${sum}, average ${Number((Number(sum) / numbers.length).toPrecision(12))}, lowest ${min}, highest ${max}, ${numbers.length} numbers`);
    }
    // values that repeat; not each row's own value, and not long text
    if (longest <= 80 && counts.size <= (numeric ? 20 : filled * 0.9)) {
      const sorted = [...counts].sort((a, b) => b[1] - a[1]);
      const unread = sorted.some(([v]) => v.startsWith(UNREAD));
      // different cells become the same "[SUPPRESSED]": with some of them unread, its count would be too low
      const shownValue = ([v]: [string, number]) => !unread || !(v.startsWith(UNREAD) || v.includes("[SUPPRESSED]"));
      const top = sorted.filter(shownValue).slice(0, TOP);
      const listed = new Set(top.map(([v]) => v));
      const more = counts.size - top.length;
      const most = Math.max(top.at(-1)?.[1] ?? 0, sorted.find(([v]) => !listed.has(v))?.[1] ?? 0);
      if (top.length) parts.push(top.map(([v, n]) => `"${v}" = ${n}`).join("; ") + (more ? `; and ${more} other values with ${most} or fewer each` : ""));
    }
    if (!parts.length) continue;
    if (blank) parts.push(`blank = ${blank}`);
    lines.push(`- ${c.name}: ${parts.join("; ")}`);
  }
  if (!lines.length) return "";
  return `\n[Exact counts for sheet "${sheetName}", made by the gateway over all ${rows.length} rows. Use these; don't count the rows yourself. They are per column: for a count they don't hold, say it needs the full data.]\n${lines.join("\n")}`;
}
