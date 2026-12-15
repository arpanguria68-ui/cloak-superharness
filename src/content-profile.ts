// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What kind of content comes in, and what the slow checks need to read of it.
 *
 * The decision and text models are the slow part of a request (one model call per suspicious word),
 * and a word in code or a base64 blob is almost never a person: class names ("HttpClient"),
 * constants and encoded bytes. So before the models run, each text is sorted:
 *
 *   prose  ordinary writing: read in full
 *   data   JSON, XML, CSV, key: value: read in full (values are often people)
 *   log    log lines, stack traces: read in full (logs carry user names and emails)
 *   code   source code: only its comments and string literals are read
 *   blob   base64, hex, minified text: not read by the models
 *
 * Code blocks (```) and long encoded runs inside prose are handled the same way. The rules (regex
 * detectors: emails, phones, IDs, cards...) still read everything, so a value inside code or a blob
 * is still cloaked when the rules know its shape. The view keeps each kept piece at its place,
 * blanking the rest with spaces, so the models see a word with its real surroundings.
 *
 * Every request also records its content mix (characters per kind, images, files) so the dashboard
 * shows what the system is being fed, and where the time goes.
 */

export type TextKind = "prose" | "data" | "log" | "code" | "blob";
export const TEXT_KINDS: TextKind[] = ["prose", "data", "log", "code", "blob"];

/** characters looked at to decide the kind (a big paste is decided by its start) */
const SAMPLE = 8000;

const CODE_LINE =
  /^\s*(?:import\s.+from\s|from\s+\S+\s+import\s|#include\s*<|package\s+[\w.]+;|using\s+[\w.]+;|(?:export\s+)?(?:async\s+)?function\s+\w+\s*\(|(?:export\s+)?(?:const|let|var)\s+\w+\s*[=:]|def\s+\w+\s*\(|class\s+\w+[\s:({<]|(?:public|private|protected|static)\s+[\w<>[\]]+\s+\w+\s*\(|fn\s+\w+\s*[(<]|(?:if|elif|else|for|while|try|except|finally|with)\b[^\n]*:\s*$|return\b|[\w.[\]]+\s*(?:[+\-*/]?=)\s*[\w"'([{]|#\s|\/\/\s|func\s+\w+\s*\(|(?:if|for|while|switch)\s*\(.*\)\s*\{?\s*$|return\b.*;\s*$|\}\s*(?:else\b.*)?$|.*[;{]\s*$|.*=>\s*\{?\s*$)/;
const LOG_LINE =
  /^\s*(?:\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\[?\d{2}:\d{2}:\d{2}[.,]?\d*\]?\s|\[?(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL|CRITICAL)\]?[\s:]|at\s+[\w$.<>]+\s*\(.*:\d+(?::\d+)?\)|File\s+".+",\s+line\s+\d+|Traceback\s\(most recent call last\)|\w+(?:Error|Exception):\s)/;
const DATA_LINE = /^\s*(?:[{}[\],]|"[^"]+"\s*:|<\/?[\w:-]+[^>]*>|[\w .-]{1,40}:\s+\S|[^,\n]+(?:,[^,\n]*){2,}$|[^\t\n]+(?:\t[^\t\n]*){2,}$)/;
/** a run that is encoded bytes, not words: base64, hex, a long token without spaces */
const ENCODED_RUN = /[A-Za-z0-9+/_-]{120,}={0,2}|(?:[0-9a-fA-F]{2}[\s:]?){64,}/g;

/** The kind of one text */
export function textKind(input: string): TextKind {
  const text = input.length > SAMPLE ? input.slice(0, SAMPLE) : input;
  const t = text.trim();
  if (!t) return "prose";
  // mostly encoded bytes, or minified (very long lines, few spaces)
  const encoded = (t.match(ENCODED_RUN) ?? []).reduce((s, m) => s + m.length, 0);
  if (encoded / t.length > 0.6) return "blob";
  const spaces = (t.match(/\s/g) ?? []).length;
  if (t.length > 400 && spaces / t.length < 0.03) return "blob";
  if (/^[[{]/.test(t)) {
    try {
      JSON.parse(input);
      return "data";
    } catch {
      // not whole JSON: go by its lines
    }
  }
  const lines = t.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length === 0) return "prose";
  let code = 0;
  let log = 0;
  let data = 0;
  let sentence = 0;
  for (const l of lines) {
    if (LOG_LINE.test(l)) log++;
    else if (CODE_LINE.test(l)) code++;
    else if (DATA_LINE.test(l)) data++;
    if (isSentence(l)) sentence++;
  }
  const n = lines.length;
  if (log / n >= 0.4) return "log";
  if (code / n >= 0.4 && sentence / n < 0.4) return "code";
  if (data / n >= 0.6 && sentence / n < 0.3) return "data";
  return "prose";
}

/** a line of writing: ends like a sentence and has at least four words (linear: no backtracking) */
function isSentence(line: string): boolean {
  const t = line.trimEnd();
  if (!/[.!?]["')]?$/.test(t)) return false;
  let words = 0;
  for (const w of t.split(/\s+/)) if (/^\p{L}{2,}[.,!?;:'")]*$/u.test(w) && ++words >= 4) return true;
  return false;
}

const blank = (s: string) => s.replace(/[^\n]/g, " ");

/**
 * Code with only its comments and string literals left (the rest blanked, same length): where a
 * person's name or address in code actually is.
 */
export function focusCode(code: string): string {
  // one pass, left to right, so a quote inside a comment or a // inside a string is read right
  const re = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|(?<![\w$])#(?![!{[(])[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
  let out = "";
  let at = 0;
  for (const m of code.matchAll(re)) {
    out += blank(code.slice(at, m.index));
    out += keepPiece(m[0]);
    at = m.index! + m[0].length;
  }
  return out + blank(code.slice(at));
}

/**
 * A comment or string as the models should see it: markup tags inside it blanked (HTML templates),
 * a licence line blanked, and a string that is one lower-case token ("./http", "review-label",
 * "user_id") blanked whole: paths, keys and class names, not people.
 */
function keepPiece(piece: string): string {
  if (/SPDX-License-Identifier/.test(piece)) return blank(piece);
  const p = piece.replace(/<\/?[a-zA-Z][^<>]*>|\$\{[^}]*\}/g, blank);
  if (/^["'`]/.test(p)) {
    const inner = p.slice(1, -1).trim();
    if (!inner || /^[\p{Ll}\d./_:#?=&%-]+$/u.test(inner) || !/\p{L}{2}/u.test(inner)) return blank(p);
  }
  return p;
}

/**
 * What the slow models read of a text: code reduced to comments and strings, encoded runs and
 * blobs blanked; prose, data and logs whole. Same length as the input.
 */
export function modelView(text: string, kind: TextKind = textKind(text)): string {
  if (kind === "blob") return blank(text);
  if (kind === "code") return focusCode(text);
  // code blocks inside prose or logs, then long encoded runs
  return text
    .replace(/(^|\n)(\s*```[^\n]*\n)([\s\S]*?)(\n\s*```)(?=\s*(?:\n|$))/g, (_m, lead: string, open: string, body: string, close: string) => lead + blank(open) + focusCode(body) + blank(close))
    .replace(ENCODED_RUN, blank);
}

/** What one request held: characters of text per kind, images, attached files by extension */
export interface ContentMix {
  text: Partial<Record<TextKind, number>>;
  images: number;
  /** images whose text was read before (OCR skipped) */
  imagesCached: number;
  files: Record<string, number>;
  /** each image's document type and what the document policy did with it */
  documents?: { type: string; action: string; confidence: number }[];
}

export function emptyMix(): ContentMix {
  return { text: {}, images: 0, imagesCached: 0, files: {} };
}

export function addText(mix: ContentMix, text: string): void {
  if (!text.trim()) return;
  const k = textKind(text);
  mix.text[k] = (mix.text[k] ?? 0) + text.length;
}

export function addFile(mix: ContentMix, filename: string): void {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(filename)?.[1]?.toLowerCase() ?? "other";
  mix.files[ext] = (mix.files[ext] ?? 0) + 1;
}

/** The kinds a request held, for counting: each text kind present, "image", and "file:<ext>" */
export function mixKinds(mix: ContentMix): string[] {
  return [...TEXT_KINDS.filter((k) => (mix.text[k] ?? 0) > 0), ...(mix.images ? ["image"] : []), ...Object.keys(mix.files).map((e) => `file:${e}`)];
}

/** Content routing is on unless SWAPARANG_CONTENT_ROUTING=0 (then the models read every text whole) */
export function contentRoutingFromEnv(env = process.env): boolean {
  return !/^(0|false|no|off)$/i.test(env.SWAPARANG_CONTENT_ROUTING ?? "");
}
