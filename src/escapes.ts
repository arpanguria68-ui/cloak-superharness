// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Values written inside code and logs. In `print("\nAsha Rao")` the text holds a backslash and an "n" right
 * before the name, so "Asha" looks like the middle of the word "nAsha". And a script that compares without
 * case (`"asha" in name.lower()`) holds the name in small letters. These read both for what they are.
 */

const COLOUR = "(?:\\\\x1b|\\\\033|\\\\u001b|\\\\e|\\x1b)\\[[\\d;]{0,12}m";
const BEFORE = new RegExp(`(?:\\\\[nrt]|${COLOUR})$`, "i");
const ANY = new RegExp(`\\\\[nrt]|${COLOUR}`, "gi");
const STARTS_VALUE = new RegExp(`(?:\\\\[nrt]|${COLOUR})(?=[\\p{Lu}\\p{Lo}\\d+])`, "gu");

/** Does an escape (\n, \t, \r or a colour code, as written in code) end right here? */
export const escapeEndsAt = (text: string, at: number): boolean => /[nrtm]/i.test(text[at - 1] ?? "") && BEFORE.test(text.slice(Math.max(0, at - 24), at));

/** Is the character before this place part of a word the text here would continue? */
export const wordContinues = (text: string, at: number): boolean => /[A-Za-z0-9]/.test(text[at - 1] ?? "") && !escapeEndsAt(text, at);

/** The text with its escapes blanked out, for finding words in it */
export const withoutEscapes = (text: string): string => (/[\\\x1b]/.test(text) ? text.replace(ANY, (m) => " ".repeat(m.length)) : text);

const GAP = "\u2028";
/** A line break after each escape that a value follows, so that the detectors see where the value starts */
export function openEscapes(text: string): { text: string; close: (s: string) => string } {
  const same = { text, close: (s: string) => s };
  if (!text || !/[\\\x1b]/.test(text) || text.includes(GAP)) return same;
  const opened = text.replace(STARTS_VALUE, (m, at: number) => {
    // "C:\Temp\r2024": a folder, not a line break
    const run = /[^\s"'`]*$/.exec(text.slice(Math.max(0, at - 260), at))![0];
    return /(?:^|[^A-Za-z])[A-Za-z]:\\|^\\\\/.test(run) ? m : m + GAP;
  });
  return opened === text ? same : { text: opened, close: (s) => s.replaceAll(GAP, "") };
}

const IGNORES_CASE = /lower|upper|casefold|\bilike\b|\blike\b|contains|ignore_?case|\bre\.I\b|\bcase\s*=|startswith|endswith|\btitle\(/i;
const SEARCHES = /\b(?:grep|egrep|rg|findstr|select-string|sls)\b/i;
const QUOTED = /(["'])((?:(?!\1)[^\\\n]|\\.){1,300})\1/g;
/** Names that are also everyday words in code */
const CODE_WORDS = new Set(["dev"]);

/**
 * Names in small or capital letters that code compares with: in quotes on a line that ignores case (or within
 * two lines of one), or anywhere in a search command. `names`: the name in small letters, and what takes its place.
 */
export function casedNames(text: string, names: Map<string, string>): Array<{ start: number; end: number; text: string }> {
  const out: Array<{ start: number; end: number; text: string }> = [];
  if (!names.size || (!IGNORES_CASE.test(text) && !SEARCHES.test(text))) return out;
  const longest = [...names.keys()].sort((a, b) => b.length - a.length);
  const lines = text.split("\n");
  const hint = lines.map((l) => IGNORES_CASE.test(l));
  let from = 0;
  const look = (piece: string, base: number) => {
    const lower = piece.toLowerCase();
    if (lower.length !== piece.length) return;
    for (const n of longest) {
      if (CODE_WORDS.has(n)) continue;
      for (let at = lower.indexOf(n); at >= 0; at = lower.indexOf(n, at + n.length)) {
        const end = at + n.length;
        const w = piece.slice(at, end);
        const isLower = w === n;
        if (!isLower && w !== n.toUpperCase()) continue; // written as a name: decoded and masked as one
        if ((/[\p{L}\p{N}_]/u.test(piece[at - 1] ?? "") && !escapeEndsAt(piece, at)) || /[\p{L}\p{N}_@]/u.test(piece[end] ?? "")) continue;
        if (out.some((o) => base + at < o.end && base + end > o.start)) continue;
        const real = names.get(n)!;
        out.push({ start: base + at, end: base + end, text: isLower ? real.toLowerCase() : real.toUpperCase() });
      }
    }
  };
  lines.forEach((line, i) => {
    if (SEARCHES.test(line)) look(line, from);
    else if (hint.slice(Math.max(0, i - 2), i + 3).some(Boolean)) for (const m of line.matchAll(QUOTED)) look(m[2], from + m.index! + 1);
    from += line.length + 1;
  });
  return out.sort((a, b) => a.start - b.start);
}
