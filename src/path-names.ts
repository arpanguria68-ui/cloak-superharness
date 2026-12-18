// SPDX-License-Identifier: AGPL-3.0-only
import type { Vault } from "./cache.js";

/**
 * A hidden path is kept in the vault whole ("C:\Users\asha\clients.xlsx"), but people, tools and models
 * also write it with other slashes, escaped, or use the file's name alone. These put its parts in step.
 */
const PATH = "PATH";
const split = (p: string) => p.split(/[\\/]+/);
const EXT = /\.[A-Za-z0-9]{1,5}$/;

type Rec = { concept: string; real: string; fake: string };

/** [stand-in, real] for each folder or file name that differs, file names without their extension */
function partsOf(rec: Rec): Array<[string, string]> {
  const f = split(rec.fake);
  const r = split(rec.real);
  if (f.length !== r.length) return [];
  const out: Array<[string, string]> = [];
  f.forEach((fake, i) => {
    let real = r[i];
    const ext = EXT.exec(fake)?.[0];
    if (ext && real.endsWith(ext)) {
      fake = fake.slice(0, -ext.length);
      real = real.slice(0, -ext.length);
    }
    if (fake !== real && fake.length >= 5 && real) out.push([fake, real]);
  });
  return out;
}

/** Stand-in path parts among these records that mean one thing only, longest first */
export function pathParts(records: Iterable<Rec>, isReal: (s: string) => boolean): Array<[string, string]> {
  const found = new Map<string, string | null>();
  for (const rec of records) {
    if (rec.concept !== PATH) continue;
    for (const [f, r] of partsOf(rec)) found.set(f, found.has(f) && found.get(f) !== r ? null : r);
  }
  return [...found].filter((p): p is [string, string] => p[1] !== null && !isReal(p[0])).sort((a, b) => b[0].length - a[0].length);
}

const WORD = /[^\s\\/:*?"'`<>|,;()[\]{}=]+/g;
const MAX_NAME = 255;

/** The longest known file name this word starts with ("report.xlsx" in "report.xlsx."), looking no further than a name can be long */
function knownNameAt(word: string, map: Map<string, string>): string | undefined {
  let found: string | undefined;
  for (let dot = word.indexOf("."); dot >= 0 && dot < MAX_NAME; dot = word.indexOf(".", dot + 1)) {
    const ext = /^\.[A-Za-z0-9]{1,5}(?![A-Za-z0-9])/.exec(word.slice(dot, dot + 7))?.[0];
    const name = ext && word.slice(0, dot + ext.length);
    if (name && map.has(name)) found = name;
  }
  return found;
}
const cache = new WeakMap<Vault, { size: number; map: Map<string, string> }>();

/**
 * A file whose path is hidden gets the same stand-in when only its name is written ("dir" output).
 * `bare` is asked about each name standing alone, real or stand-in: the detectors must not see it,
 * or the file gets a second stand-in and the model takes it for another file.
 */
export function hideKnownFileNames(text: string, vault: Vault, bare?: (fake: string) => string): string {
  let hit = cache.get(vault);
  if (!hit || hit.size !== vault.size()) {
    const map = new Map<string, string>();
    for (const rec of vault.allRecords()) {
      if (rec.concept !== PATH) continue;
      const real = split(rec.real).at(-1)!;
      const fake = split(rec.fake).at(-1)!;
      if (real !== fake && EXT.test(real) && EXT.exec(real)![0] === EXT.exec(fake)?.[0]) map.set(real, fake).set(fake, fake);
    }
    cache.set(vault, (hit = { size: vault.size(), map }));
  }
  const { map } = hit;
  if (!map.size) return text;
  return text.replace(WORD, (word, at: number) => {
    const name = knownNameAt(word, map);
    if (!name || (bare && /[\\/]/.test(text[at - 1] ?? ""))) return word;
    const fake = map.get(name)!;
    return (bare ? bare(fake) : fake) + word.slice(name.length);
  });
}

/** mapJsonStrings with an async change, one string at a time */
export async function mapJsonStringsAsync(json: string, change: (s: string) => Promise<string>): Promise<string> {
  const changed = new Map<string, string>();
  for (const m of json.matchAll(/"(?:[^"\\]|\\.)*(?:"|\\?$)/gs)) {
    if (changed.has(m[0])) continue;
    let s: string;
    try {
      s = JSON.parse(m[0]) as string;
    } catch {
      s = m[0];
    }
    changed.set(m[0], await change(s));
  }
  return json.replace(/"(?:[^"\\]|\\.)*(?:"|\\?$)/gs, (lit) => {
    const out = changed.get(lit);
    if (out === undefined) return lit;
    let s: string;
    try {
      s = JSON.parse(lit) as string;
    } catch {
      return out; // cut off, or not quite JSON: read as plain text
    }
    return out === s ? lit : JSON.stringify(out);
  });
}

/**
 * Change the string values of a JSON text in place. Read as plain text, "C:\\Users" has two backslashes
 * and matches nothing, and a value with a quote would break the JSON. Works on cut-off JSON too.
 */
export function mapJsonStrings(json: string, change: (s: string) => string): string {
  return json.replace(/"(?:[^"\\]|\\.)*(?:"|\\?$)/gs, (lit) => {
    let s: string;
    try {
      s = JSON.parse(lit) as string;
    } catch {
      return change(lit); // cut off, or not quite JSON: read it as plain text
    }
    const out = change(s);
    return out === s ? lit : JSON.stringify(out);
  });
}
