// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Tables inside text: what an agent's tools print when they read a spreadsheet or a database (pandas,
 * openpyxl rows, CSV, Markdown, JSON records, PowerShell tables). Read as plain text, a value is judged
 * on its own: a 14-digit number without a label, "C-10021" or a lone "Sunita" pass, and stand-ins of
 * another length shift the columns. Here each table is found by its shape (no header or format is
 * assumed), its columns are classified and cloaked like an attached sheet, and it is written back in
 * the same layout. The rest of the text is cloaked as before.
 */
import { detectStreetAddresses } from "./addresses.js";
import { isKnownName } from "./names.js";
import { isDecimalPart } from "./regex.js";
import type { SwaparangState } from "./cache.js";
import { NAME_PART } from "./cache.js";
import { headerWords } from "./header-words.js";
import { isPlainWordUse } from "./plain-words.js";
import { classifyColumns } from "./context.js";
import { guessGivesWay } from "./open-labels.js";
import { encodeText, encodeValue, replayable } from "./encoder.js";
import { detectHindiNames } from "./hindi.js";
import { detectPersonNames } from "./names.js";
import { SwaparangEngine } from "./engine.js";
import { escapeEndsAt } from "./escapes.js";
import type { ColumnRule, Row } from "./types.js";
import { labelledPeople, listedPeople, peopleColumn, valueRules } from "./column-values.js";
export { valueRules };

type Cell = string;
export interface FoundTable {
  format: "markdown" | "delimited" | "python" | "json" | "jsonl" | "fixed" | "dashed";
  start: number;
  end: number;
  /** names the columns are classified by */
  headers: string[];
  rows: Cell[][];
  render: (rows: Cell[][]) => string;
}

const MAX_TEXT = 2_000_000;
const MAX_LINE = 4000;

interface Line {
  start: number;
  end: number;
  text: string;
}

function linesOf(text: string): Line[] {
  const out: Line[] = [];
  let at = 0;
  for (const raw of text.split("\n")) {
    // "\r\r\n" too: Python on Windows printing text that already ends its lines with "\r\n"
    const t = raw.replace(/\r+$/, "");
    out.push({ start: at, end: at + t.length, text: t });
    at += raw.length + 1;
  }
  return out;
}

/** A column name: short, with letters, not code (= { ; < (unclosed) and not part of a sentence */
const looksLikeHeader = (h: string) => {
  const t = h.trim();
  return (
    t.length > 0 &&
    t.length <= 48 &&
    /\p{L}/u.test(t) &&
    t.split(/\s+/).length <= 5 &&
    !/[={};<>]/.test(t) &&
    (t.match(/\(/g) ?? []).length === (t.match(/\)/g) ?? []).length &&
    !/[.:,!?]$/.test(t) &&
    !/\b(?:and|the|with|is|are|was|were|we|our|will|this|that|at)\b/i.test(t)
  );
};
const headerish = (cells: string[]) => cells.length >= 2 && cells.filter(looksLikeHeader).length >= Math.max(2, Math.ceil(cells.length * 0.6));

/** "0, 1, 2, …": the column labels of a frame read without a header row (pandas header=None) */
const numberedHeaders = (h: string[]) => h.every((x, i) => x.trim() === String(i));
/** Column labels that aren't names: numbered, or mostly pandas' "Unnamed: 3" */
const placeholderHeaders = (h: string[]) => numberedHeaders(h) || h.filter((x) => /^Unnamed: \d+$/.test(x.trim())).length >= Math.max(1, h.length / 2);
const EMPTY_CELL = /^(?:nan|NaN|None|NaT|null|<NA>)$/;

function finish(format: FoundTable["format"], start: number, end: number, headers: string[], rows: Cell[][], render: FoundTable["render"]): FoundTable | null {
  if (!rows.length) return null;
  // the frame was read without a header row: its first row names the columns, and stays as it is
  // the frame was read without its real header row (pandas header=None, or a title above the table in
  // Excel: "Unnamed: 1", …): the first row that names the columns does, and it and the rows above stay as they are
  if (placeholderHeaders(headers) && rows.length >= 2) {
    const h = rows.slice(0, 6).findIndex((r) => headerish(r.filter((c) => c.trim() && !EMPTY_CELL.test(c.trim()))) && r.filter((c) => c.trim()).length >= headers.length * 0.6);
    if (h >= 0 && h < rows.length - 1) {
      const top = rows.slice(0, h + 1);
      const names = rows[h].map((c, k) => (c.trim() && !EMPTY_CELL.test(c.trim()) ? c : headers[k]));
      return { format, start, end, headers: names, rows: rows.slice(h + 1), render: (r) => render([...top, ...r]) };
    }
  }
  return { format, start, end, headers, rows, render };
}

// ---------------------------------------------------------------- Markdown

const MD_ROW = /^\s*\|.*\|\s*$/;
const MD_SEP = /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/;
const mdCells = (l: string) => l.trim().slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim());

function markdownAt(lines: Line[], i: number): { found: FoundTable | null; next: number } | null {
  if (!MD_ROW.test(lines[i].text) || !lines[i + 1] || !MD_SEP.test(lines[i + 1].text)) return null;
  const headers = mdCells(lines[i].text);
  let j = i + 2;
  const rows: Cell[][] = [];
  // a row followed by a separator is the header of the next table
  while (j < lines.length && MD_ROW.test(lines[j].text) && lines[j].text.length <= MAX_LINE && !(lines[j + 1] && MD_SEP.test(lines[j + 1].text))) {
    const c = mdCells(lines[j].text);
    rows.push(headers.map((_, k) => c[k] ?? ""));
    j++;
  }
  const indent = /^\s*/.exec(lines[i].text)![0];
  const padded = rows.length > 0 && lines[i].text.length === lines[i + 2].text.length;
  const sep = lines[i + 1].text;
  const spaced = /^\s*\|\s/.test(sep); // "| --- |" or "|---|", as it came
  const marks = mdCells(sep);
  const dashes = (w: number, k: number) => {
    const c = marks[k] ?? "";
    return (c.startsWith(":") ? ":" : "-") + "-".repeat(Math.max(1, w - 2)) + (c.endsWith(":") && c.length > 1 ? ":" : "-");
  };
  const render = (r: Cell[][]) => {
    const all = [headers, ...r];
    const w = headers.map((_, k) => Math.max(3, ...all.map((row) => (row[k] ?? "").length)));
    const line = (row: Cell[]) => `${indent}| ${row.map((c, k) => (padded ? c.padEnd(w[k]) : c)).join(" | ")} |`;
    return [line(headers), padded ? `${indent}|${w.map((x, k) => (spaced ? ` ${dashes(x, k)} ` : dashes(x + 2, k))).join("|")}|` : sep, ...r.map(line)].join("\n");
  };
  return { found: finish("markdown", lines[i].start, lines[j - 1].end, headers, rows, render), next: j };
}

// ---------------------------------------------------------------- CSV, TSV, ;-separated

function splitDelimited(line: string, d: string): { cells: string[]; quoted: boolean[] } | null {
  const cells: string[] = [];
  const quoted: boolean[] = [];
  let cur = "";
  let inQ = false;
  let wasQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else inQ = false;
      } else cur += c;
    } else if (c === '"' && !cur.trim()) {
      inQ = true;
      wasQ = true;
      cur = "";
    } else if (c === d) {
      cells.push(cur);
      quoted.push(wasQ);
      cur = "";
      wasQ = false;
    } else cur += c;
  }
  if (inQ) return null;
  cells.push(cur);
  quoted.push(wasQ);
  return { cells, quoted };
}

/**
 * Wrapped lines of a sentence or a list that happen to hold as many commas each ("key people, org chart, IT
 * budget" over "outsourcing, contracts, SLA reports"): a space after every comma, cells that start in lower
 * case or run on like a sentence, no column that names a kind of value, and nothing a sheet would hold (numbers,
 * addresses, codes).
 */
function runningWords(rows: string[][], lines: string[], d: string): boolean {
  if (d === "\t" || !lines.every((l) => !new RegExp(`${d}\\S`).test(l))) return false;
  const data = rows.slice(1).flat().map((c) => c.trim()).filter(Boolean);
  if (data.some((c) => /^[-+]?[\d.,%]+$|@|\d{4}/.test(c))) return false;
  if (data.filter((c) => /^\p{Ll}/u.test(c) || c.split(/\s+/).length >= 5).length < data.length * 0.5) return false;
  return !classifyColumns(uniqueHeaders(rows[0]), []).some((p) => p.action !== "ignore" && p.concept !== "FreeText" && (headerWords(p.name).length === 1 || /\bname\b/i.test(p.name)));
}

/**
 * Lines of a form or a letter with a comma each ("Address: 27 Orchard Lane, Nashik 422005" over "Guarantor: Noor
 * Vaidya, phone 98…"). A heading is sent as it is, so a line that holds a value is never taken for one.
 */
function privateHeading(rows: string[][], line: string): boolean {
  if (/@|\d{6}/.test(line) || detectStreetAddresses(line).length) return true;
  const labelled = (r: string[]) => /^\s*\p{L}[\p{L} .\/'’-]{0,30}:\s*\S/u.test(r[0] ?? "");
  return labelled(rows[0]) && (/\d/.test(line) || rows.slice(1).some(labelled));
}

/**
 * Paragraphs of a report that hold as many commas each, often under a heading with a date ("# Review, November 2026").
 * Cut at the comma, a name and what is said about it end up in two cells, and neither says enough to be hidden.
 */
function paragraphs(lines: string[], d: string): boolean {
  if (d === "\t") return false;
  // a separator between columns is also written without a space; in prose only a number has that ("1,450")
  if (lines.some((l) => [...l.matchAll(new RegExp(`\\${d}(?=\\S)`, "g"))].some((m) => !/^\d$/.test(l[m.index! - 1] ?? "") || !/^\d{2,3}(?!\d)/.test(l.slice(m.index! + 1))))) return false;
  const rows = lines.slice(1);
  return rows.filter((l) => /[.!?]["')\]]*\s*$/.test(l) && l.slice(0, l.indexOf(d)).trim().split(/\s+/).length >= 4).length >= rows.length * 0.5;
}

/** A comma inside a list ("columns: ['Name', 'City']") separates no columns */
function cutsList(p: { cells: string[]; quoted: boolean[] }): boolean {
  let depth = 0;
  return p.cells.some((c, k) => {
    if (!p.quoted[k]) for (const ch of c) depth += ch === "[" || ch === "{" ? 1 : ch === "]" || ch === "}" ? -1 : 0;
    return depth > 0 && k < p.cells.length - 1;
  });
}

function delimitedAt(lines: Line[], i: number): { found: FoundTable | null; next: number } | null {
  for (const d of ["\t", ",", ";"]) {
    if (!lines[i].text.includes(d) || lines[i].text.length > MAX_LINE) continue;
    const head = splitDelimited(lines[i].text, d);
    if (!head || head.cells.length < 2 || !headerish(head.cells) || cutsList(head)) continue;
    const n = head.cells.length;
    const parsed = [head];
    let j = i + 1;
    while (j < lines.length && lines[j].text.length <= MAX_LINE && lines[j].text.trim()) {
      const p = splitDelimited(lines[j].text, d);
      if (!p || p.cells.length !== n || cutsList(p)) break;
      parsed.push(p);
      j++;
    }
    const dataRows = parsed.length - 1;
    if (!(dataRows >= 2 || (dataRows >= 1 && n >= 3))) continue;
    if (privateHeading(parsed.map((p) => p.cells), lines[i].text)) continue;
    if (paragraphs(lines.slice(i, j).map((l) => l.text), d)) continue;
    if (runningWords(parsed.map((p) => p.cells), lines.slice(i, j).map((l) => l.text), d)) continue;
    const quotedCol = head.cells.map((_, k) => parsed.slice(1).some((p) => p.quoted[k]));
    const out = (c: string, k: number) => (quotedCol[k] || c.includes(d) || c.includes('"') ? `"${c.replace(/"/g, '""')}"` : c);
    const headerLine = lines[i].text;
    const render = (r: Cell[][]) => [headerLine, ...r.map((row) => row.map(out).join(d))].join("\n");
    return { found: finish("delimited", lines[i].start, lines[j - 1].end, head.cells.map((c) => c.trim()), parsed.slice(1).map((p) => p.cells), render), next: j };
  }
  return null;
}

// ---------------------------------------------------------------- Python rows: ('a', 1), ['a', 1], {'k': 'v'}

interface PyCell {
  value: string;
  /** written as it was when unchanged: numbers, None, datetime.date(…) */
  raw: string;
  str: boolean;
  /** a list or record in a cell: masked as text, written without quotes */
  nested?: boolean;
}

const PY_OPAQUE = /^(?:(?:datetime\.)?(?:datetime|date|time|timedelta)\([^()]*\)|(?:pd\.)?Timestamp\('[^']*'\)|Decimal\('[^']*'\)|np\.\w+\([^()]*\))/;
const PY_NUM = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/;
const PY_WORD = /^(?:None|True|False|null|true|false|nan|NaN|NaT|inf|-inf|-?Infinity)\b/;
/** "row 12: " before a printed row. Only plain words: this part is sent as it is */
const ROW_LABEL = /^\s*(?:(?:row|record|rec|line|item|entry|index|idx|sample|no|r)[ _#]{0,2})?#?\d{1,9}\s*(?::|=|->|-|\)|\.)?\s*(?=[[({])/iu;

/** A list or record inside a cell, to its closing bracket */
function nestedAt(s: string): string | null {
  let depth = 0;
  let q = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\") i++;
      else if (c === q) q = "";
    } else if (c === "'" || c === '"') q = c;
    else if (c === "[" || c === "{" || c === "(") depth++;
    else if ((c === "]" || c === "}" || c === ")") && --depth === 0) return s.slice(0, i + 1);
  }
  return null;
}

function pyValue(s: string, at: number): { cell: PyCell; end: number } | null {
  const rest = s.slice(at);
  const q = rest[0];
  if (q === "'" || q === '"') {
    let v = "";
    let i = 1;
    for (; i < rest.length && rest[i] !== q; i++) {
      if (rest[i] === "\\" && i + 1 < rest.length) {
        const e = rest[++i];
        const code = e === "u" ? /^[0-9a-fA-F]{4}/.exec(rest.slice(i + 1, i + 5)) : e === "x" ? /^[0-9a-fA-F]{2}/.exec(rest.slice(i + 1, i + 3)) : null;
        if (code) {
          v += String.fromCharCode(parseInt(code[0], 16));
          i += code[0].length;
          continue;
        }
        v += e === "n" ? "\n" : e === "t" ? "\t" : e === "r" ? "\r" : e;
      } else v += rest[i];
    }
    if (i >= rest.length) return null;
    return { cell: { value: v, raw: rest.slice(0, i + 1), str: true }, end: at + i + 1 };
  }
  if (q === "[" || q === "{" || q === "(") {
    const raw = nestedAt(rest);
    return raw ? { cell: { value: raw, raw, str: false, nested: true }, end: at + raw.length } : null;
  }
  const m = PY_OPAQUE.exec(rest) ?? PY_NUM.exec(rest) ?? PY_WORD.exec(rest);
  return m ? { cell: { value: m[0], raw: m[0], str: false }, end: at + m[0].length } : null;
}

type PyRow = { /** what stands before the row: spaces, "row 3: " */ lead: string; open: string; keys?: PyCell[]; cells: PyCell[]; single: boolean };

function parsePyRow(line: string): PyRow | null {
  const lead = ROW_LABEL.exec(line)?.[0] ?? /^\s*/.exec(line)![0];
  const s = line.slice(lead.length).trim();
  const open = s[0];
  const close = ({ "(": ")", "[": "]", "{": "}" } as Record<string, string>)[open];
  if (!close || s[s.length - 1] !== close || s.length > MAX_LINE) return null;
  const keys: PyCell[] = [];
  const cells: PyCell[] = [];
  let i = 1;
  let trailing = false;
  const ws = () => {
    while (s[i] === " ") i++;
  };
  ws();
  while (i < s.length - 1) {
    if (open === "{") {
      const k = pyValue(s, i);
      if (!k || !k.cell.str) return null;
      i = k.end;
      ws();
      if (s[i] !== ":") return null;
      i++;
      ws();
      keys.push(k.cell);
    }
    const v = pyValue(s, i);
    if (!v) return null;
    cells.push(v.cell);
    i = v.end;
    ws();
    trailing = false;
    if (s[i] === ",") {
      i++;
      trailing = true;
      ws();
    } else if (i !== s.length - 1) return null;
  }
  if (!cells.length) return null;
  return { lead, open, keys: open === "{" ? keys : undefined, cells, single: trailing && cells.length === 1 };
}

/** In the quotes the cell had, so that a row of JSON stays JSON */
const pyStr = (v: string, like = "'") => {
  const q = like[0] === '"' || (v.includes("'") && !v.includes('"')) ? '"' : "'";
  return q + v.replace(/\\/g, "\\\\").replace(new RegExp(q, "g"), `\\${q}`).replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/\r/g, "\\r") + q;
};

function pythonAt(lines: Line[], i: number): { found: FoundTable | null; next: number } | null {
  const first = parsePyRow(lines[i].text);
  if (!first) return null;
  const sig = (r: PyRow) => r.open + (r.keys ? r.keys.map((k) => k.value).join("\u0000") : r.cells.length);
  const parsed = [first];
  let j = i + 1;
  while (j < lines.length) {
    const p = parsePyRow(lines[j].text);
    if (!p || sig(p) !== sig(first)) break;
    parsed.push(p);
    j++;
  }
  if (parsed.length < 2 || first.cells.length < 2 || parsed.every((p) => p.cells.every((c) => c.nested))) return null;
  const close = ({ "(": ")", "[": "]", "{": "}" } as Record<string, string>)[first.open];
  const cellOut = (c: PyCell, v: string) => (v === c.value ? c.raw : c.nested ? v : !c.str && PY_NUM.test(v) && PY_NUM.exec(v)![0] === v ? v : pyStr(v, c.raw));
  const render = (r: Cell[][]) =>
    parsed
      .slice(0, r.length)
      .map((p, k) => {
        const vals = r[k] ?? p.cells.map((c) => c.value);
        const body = p.keys ? p.cells.map((c, n) => `${p.keys![n].raw}: ${cellOut(c, vals[n])}`).join(", ") : p.cells.map((c, n) => cellOut(c, vals[n])).join(", ");
        return `${p.lead}${first.open}${body}${p.single ? "," : ""}${close}`;
      })
      .join("\n");
  const all = parsed.map((p) => p.cells.map((c) => c.value));
  const start = lines[i].start;
  const end = lines[j - 1].end;
  if (first.keys) return { found: finish("python", start, end, first.keys.map((k) => k.value), all, render), next: j };
  // tuples or lists: the first row names the columns when it is all text and the rest is not
  if (first.cells.every((c) => c.str) && headerish(first.cells.map((c) => c.value))) {
    const names = all[0];
    return { found: finish("python", start, end, names, all.slice(1), (r) => render([names, ...r])), next: j };
  }
  return { found: finish("python", start, end, first.cells.map((_, k) => `column ${k + 1}`), all, render), next: j };
}

// ---------------------------------------------------------------- pandas print / to_string

/** pandas: a header line starting with spaces (the index has no name), each row starting with its index */
function fixedAt(lines: Line[], i: number): { found: FoundTable | null; next: number } | null {
  const head = lines[i].text;
  if (!/^ +\S/.test(head) || head.length > MAX_LINE) return null;
  let j = i + 1;
  // each row: its index label, then at least two spaces (a title line under the table is not a row)
  while (j < lines.length && /^\S+ {2,}\S/.test(lines[j].text) && lines[j].text.length <= MAX_LINE) j++;
  if (j - i === 2) return oneRowAt(lines, i);
  if (j - i < 3) return null;
  const block = lines.slice(i, j).map((l) => l.text);
  const width = Math.max(...block.map((l) => l.length));
  const blank = new Array<boolean>(width);
  for (let c = 0; c < width; c++) blank[c] = block.every((l) => c >= l.length || l[c] === " ");
  let segs: Array<{ s: number; e: number }> = [];
  for (let c = 0; c < width; ) {
    while (c < width && blank[c]) c++;
    const s = c;
    while (c < width && !blank[c]) c++;
    if (c > s) segs.push({ s, e: c });
  }
  if (segs.length < 2) return null;
  const textIn = (l: string, g: { s: number; e: number }) => l.slice(g.s, g.e).trim();
  if (textIn(head, segs[0])) return null; // the index column has no header
  // values are right-aligned under their header: a part with no header belongs to the column on its right
  const merged = [segs[0]];
  let carry: { s: number; e: number } | null = null;
  for (const g of segs.slice(1)) {
    const cur: { s: number; e: number } = carry ? { s: carry.s, e: g.e } : g;
    if (!textIn(head, cur)) {
      carry = cur;
      continue;
    }
    carry = null;
    merged.push(cur);
  }
  if (carry) merged[merged.length - 1] = { s: merged[merged.length - 1].s, e: carry.e };
  segs = merged;
  if (segs.length < 2) return null;
  const headers = segs.slice(1).map((g) => textIn(head, g));
  const index = block.slice(1).map((l) => textIn(l, segs[0]));
  if (!headerish(headers) && !numberedHeaders(headers)) return null;
  if (!index.every((x) => x.length <= 24 && !/\s/.test(x))) return null;
  const rows = block.slice(1).map((l) => segs.slice(1).map((g) => textIn(l, g)));
  const render = (r: Cell[][]) => {
    const iw = Math.max(...index.map((x) => x.length));
    const w = headers.map((h, k) => Math.max(h.length, ...r.map((row) => row[k].length)));
    const line = (ix: string, cells: string[]) => [ix.padEnd(iw), ...cells.map((c, k) => c.padStart(w[k]))].join("  ").trimEnd();
    return [line("", headers), ...r.map((row, n) => line(index[n], row))].join("\n");
  };
  return { found: finish("fixed", lines[i].start, lines[j - 1].end, headers, rows, render), next: j };
}

/** Parts of a line with two or more spaces between them, and where each ends */
const partsOf = (l: string) => [...l.matchAll(/\S+(?: \S+)*/g)].map((m) => ({ text: m[0], end: m.index! + m[0].length }));

/** The same printout with a single row, what looking up one person gives: every value ends where its header ends */
function oneRowAt(lines: Line[], i: number): { found: FoundTable | null; next: number } | null {
  const head = partsOf(lines[i].text);
  const [index, ...vals] = partsOf(lines[i + 1].text);
  if (head.length < 2 || !/^\d{1,9}$/.test(index.text) || vals.length !== head.length || !head.every((h, k) => h.end === vals[k].end)) return null;
  const headers = head.map((h) => h.text);
  if (!headerish(headers) && !numberedHeaders(headers)) return null;
  const render = (r: Cell[][]) => {
    const w = headers.map((h, k) => Math.max(h.length, ...r.map((row) => row[k].length)));
    const line = (ix: string, cells: string[]) => [ix.padEnd(index.text.length), ...cells.map((c, k) => c.padStart(w[k]))].join("  ").trimEnd();
    return [line("", headers), ...r.map((row) => line(index.text, row))].join("\n");
  };
  return { found: finish("fixed", lines[i].start, lines[i + 1].end, headers, [vals.map((v) => v.text)], render), next: i + 2 };
}

const FOOTER = /^(?:Name: (.*), )?(?:Length: \d+, )?dtype: \w+\s*$/;

/** Do these words name columns ("Mobile", "Balance"), rather than being values (the customers a total is listed by)? */
function columnNames(names: string[]): boolean {
  if (!headerish(names) || names.some((n) => peopleColumn("customer", [n]) && detectPersonNames(n).length > 0)) return false;
  const known = classifyColumns(names, [{}]).filter((c) => c.concept !== "FreeText").length;
  return known >= 2;
}

/** Columns one record can have; a longer run of pairs is a listing */
const MAX_FIELDS = 300;
/** How far a run of numbered lines was read in vain: a later start in it ends at the same place */
const noColumn = new WeakMap<Line[], number>();
const noRecord = new WeakMap<Line[], number>();

/** pandas, one row on its own ("print(df.iloc[0])"): a line per column, values ending at one place */
function seriesAt(lines: Line[], i: number): { found: FoundTable | null; next: number } | null {
  if (i < (noRecord.get(lines) ?? 0)) return null;
  let j = i;
  const pairs: Array<[string, string]> = [];
  let end = -1;
  while (j < lines.length && lines[j].text.length <= MAX_LINE && !/^\s/.test(lines[j].text)) {
    const p = partsOf(lines[j].text);
    if (p.length !== 2 || (end >= 0 && p[1].end !== end)) break;
    end = p[1].end;
    pairs.push([p[0].text, p[1].text]);
    j++;
  }
  if (pairs.length < 2 || (pairs.length < 3 && !FOOTER.test(lines[j]?.text ?? ""))) return null;
  const headers = pairs.map((p) => p[0]);
  if (pairs.length > MAX_FIELDS || !columnNames(headers)) {
    noRecord.set(lines, j);
    return null;
  }
  const render = (r: Cell[][]) => {
    const row = r[0] ?? pairs.map((p) => p[1]);
    const kw = Math.max(...headers.map((h) => h.length));
    const vw = Math.max(...row.map((v) => v.length));
    return headers.map((h, k) => `${h.padEnd(kw)}    ${row[k].padStart(vw)}`).join("\n");
  };
  return { found: finish("fixed", lines[i].start, lines[j - 1].end, headers, [pairs.map((p) => p[1])], render), next: j };
}

/** pandas, one column on its own ("print(df['Customer'])"): the name of the column is under its values */
function columnAt(lines: Line[], i: number): { found: FoundTable | null; next: number } | null {
  if (i < (noColumn.get(lines) ?? 0)) return null;
  let j = i;
  const rows: Array<[string, string]> = [];
  for (; j < lines.length && lines[j].text.length <= MAX_LINE; j++) {
    const p = partsOf(lines[j].text);
    if (p.length === 1 && /^\.{2,3}$/.test(p[0].text)) rows.push(["", p[0].text]);
    else if (p.length === 2 && /^\d{1,9} /.test(lines[j].text)) rows.push([p[0].text, p[1].text]);
    else break;
  }
  const name = FOOTER.exec(lines[j]?.text ?? "")?.[1];
  if (!rows.length || !name) {
    noColumn.set(lines, j);
    return null;
  }
  const render = (r: Cell[][]) => {
    const iw = Math.max(...rows.map((x) => x[0].length));
    const vw = Math.max(...r.map((x) => x[0].length));
    return r.map((x, n) => `${rows[n][0].padEnd(iw)}    ${x[0].padStart(vw)}`).join("\n");
  };
  return { found: finish("fixed", lines[i].start, lines[j - 1].end, [name], rows.map((x) => [x[1]]), render), next: j };
}

/**
 * pandas, totals by customer or branch (groupby, pivot_table, set_index, value_counts): the names of the
 * row labels stand on a line of their own, at the left, above labels that start in the same place. Without
 * this the labels are loose text: an uncommon name is missed, and a total of 219500 is taken for a PIN code.
 */
function groupedAt(lines: Line[], i: number): { found: FoundTable | null; next: number } | null {
  const starts = (l: string) => partsOf(l).map((p) => ({ ...p, start: p.end - p.text.length }));
  const line = (n: number) => (lines[n] && lines[n].text.length <= MAX_LINE ? lines[n].text : "");
  // with columns: their names above, the labels' names below
  let top = starts(line(i));
  let labels = starts(line(i + 1));
  let from = i + 2;
  const framed = top.length > 0 && labels.length > 0 && labels.length <= 4 && labels[0].start === 0 && labels[labels.length - 1].end <= top[top.length - 1].end;
  const read = (n: number, idx: typeof labels, ends: number[] | null): { cells: string[]; ends: number[] } | null => {
    const parts = starts(line(n));
    const count = ends?.length ?? 1;
    const vals = parts.slice(-count);
    if (parts.length < count || vals.length < count || (ends && vals.some((v, k) => v.end !== ends[k]))) return null;
    if (vals[0].start <= idx[idx.length - 1].start) return null;
    const cells = idx.map((h, k) => line(n).slice(h.start, k + 1 < idx.length ? idx[k + 1].start : vals[0].start).trim());
    // a label ends before the next one starts
    if (idx.some((h, k) => k > 0 && line(n)[h.start - 1] !== undefined && line(n)[h.start - 1] !== " ")) return null;
    return cells.some(Boolean) ? { cells: [...cells, ...vals.map((v) => v.text)], ends: vals.map((v) => v.end) } : null;
  };
  let heads: string[] = [];
  const rows: string[][] = [];
  let corner = "";
  if (framed) {
    if (top[0].start === 0) {
      corner = top[0].text; // pivot_table: the name of what runs across
      top = top.slice(1);
    }
    for (let r = top.length ? read(from, labels, top.map((t) => t.end)) : null; r; r = read(++from, labels, top.map((t) => t.end))) rows.push(r.cells);
    heads = top.map((t) => t.text);
  }
  const series = !rows.length;
  if (series) {
    labels = starts(line(i));
    if (!labels.length || labels.length > 4 || labels[0].start !== 0) return null;
    from = i + 1;
    let ends: number[] | null = null;
    for (let r = read(from, labels, ends); r && (NUMBER.test(r.cells[r.cells.length - 1]) || EMPTY.test(r.cells[r.cells.length - 1])); r = read(++from, labels, ends)) {
      ends = r.ends;
      rows.push(r.cells);
    }
    const footer = FOOTER.exec(line(from));
    if (!rows.length || (rows.length < 2 && !footer)) return null;
    // a total with no name is an amount
    heads = [footer?.[1] || "amount"];
  }
  const names = labels.map((l) => l.text);
  if (!names.every(looksLikeHeader)) return null;
  const render = (r: Cell[][]) => {
    const w = [...names, ...heads].map((h, k) => Math.max(series && k >= names.length ? 0 : h.length, k === 0 ? corner.length : 0, ...r.map((row) => row[k].length)));
    const put = (cells: string[]) => cells.map((c, k) => (k < names.length ? c.padEnd(w[k]) : c.padStart(w[k]))).join("  ").trimEnd();
    const blank = names.map((_, k) => (k ? "" : corner));
    return [...(series ? [] : [put([...blank, ...heads])]), put([...names, ...heads.map(() => "")]), ...r.map(put)].join("\n");
  };
  return { found: finish("fixed", lines[i].start, lines[from - 1].end, [...names, ...heads], rows, render), next: from };
}

/** PowerShell and SQL clients: a header line, a line of dashes under each column, then the rows */
function dashedAt(lines: Line[], i: number): { found: FoundTable | null; next: number } | null {
  const under = lines[i + 1]?.text ?? "";
  if (!/^[\s-]*-{2,}[\s-]*$/.test(under) || !/-+\s+-+/.test(under) || lines[i].text.length > MAX_LINE) return null;
  const dashes: Array<{ s: number; e: number }> = [];
  for (const m of under.matchAll(/-+/g)) dashes.push({ s: m.index!, e: m.index! + m[0].length });
  let j = i + 2;
  while (j < lines.length && lines[j].text.trim() && lines[j].text.length <= MAX_LINE) j++;
  if (j - i < 3) return null;
  // the dashes underline the header, not the values (PowerShell right-aligns numbers and dates):
  // each run of text in the rows belongs to the dashes it overlaps, or else the nearest
  const block = [lines[i].text, ...lines.slice(i + 2, j).map((l) => l.text)];
  const width = Math.max(...block.map((l) => l.length), under.length);
  const cols = dashes.map((d) => ({ ...d }));
  for (let c = 0; c < width; ) {
    while (c < width && block.every((l) => c >= l.length || l[c] === " ")) c++;
    const s = c;
    while (c < width && !block.every((l) => c >= l.length || l[c] === " ")) c++;
    if (c <= s) continue;
    const dist = (d: { s: number; e: number }) => (c <= d.s ? d.s - c : s >= d.e ? s - d.e : -1);
    let best = 0;
    for (let k = 1; k < dashes.length; k++) if (dist(dashes[k]) < dist(dashes[best])) best = k;
    cols[best].s = Math.min(cols[best].s, s);
    cols[best].e = Math.max(cols[best].e, c);
  }
  for (let k = 1; k < cols.length; k++) if (cols[k].s < cols[k - 1].e) return null; // columns overlap: not a clean table
  const cut = (l: string, k: number) => l.slice(cols[k].s, k === cols.length - 1 ? undefined : cols[k + 1].s).trim();
  const headers = cols.map((_, k) => cut(lines[i].text, k));
  if (!headerish(headers)) return null;
  const rows = lines.slice(i + 2, j).map((l) => cols.map((_, k) => cut(l.text, k)));
  const head = lines[i].text;
  const right = cols.map((_, k) => rows.every((r) => !r[k] || /^-?[\d.,]+$/.test(r[k])));
  const render = (r: Cell[][]) => {
    const w = headers.map((h, k) => Math.max(h.length, cols[k].e - cols[k].s, ...r.map((row) => row[k].length)));
    const line = (cells: string[]) => cells.map((c, k) => (right[k] ? c.padStart(w[k]) : c.padEnd(w[k]))).join(" ").trimEnd();
    return [head.length ? line(headers) : head, w.map((x) => "-".repeat(x)).join(" "), ...r.map(line)].join("\n");
  };
  return { found: finish("dashed", lines[i].start, lines[j - 1].end, headers, rows, render), next: j };
}

// ---------------------------------------------------------------- JSON records

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => x === null || ["string", "number", "boolean"].includes(typeof x));

function recordsTable(records: Record<string, unknown>[]): { headers: string[]; rows: Cell[][]; types: Array<Array<string>> } | null {
  const headers: string[] = [];
  for (const r of records) for (const k of Object.keys(r)) if (!headers.includes(k)) headers.push(k);
  if (headers.length < 2) return null;
  return {
    headers,
    rows: records.map((r) => headers.map((h) => (r[h] === null || r[h] === undefined ? "" : String(r[h])))),
    types: records.map((r) => headers.map((h) => (h in r ? typeof r[h] : "absent")))
  };
}

const jsonCell = (v: string, type: string, orig: unknown) => (v === String(orig ?? "") ? orig : type === "number" && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v);

function jsonArraysIn(text: string): FoundTable[] {
  const out: FoundTable[] = [];
  const opener = /\[\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = opener.exec(text))) {
    // the matching "]", outside strings
    let depth = 0;
    let inS = false;
    let end = -1;
    for (let i = m.index; i < text.length && i < m.index + MAX_TEXT; i++) {
      const c = text[i];
      if (inS) {
        if (c === "\\") i++;
        else if (c === '"') inS = false;
      } else if (c === '"') inS = true;
      else if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") {
        if (--depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end < 0) break; // not closed: nothing later closes either
    let arr: unknown;
    try {
      arr = JSON.parse(text.slice(m.index, end));
    } catch {
      continue;
    }
    if (!Array.isArray(arr) || !arr.length || !arr.every(isRecord)) continue;
    const t = recordsTable(arr);
    if (!t) continue;
    const pretty = text.slice(m.index, end).includes("\n");
    const recs = arr;
    out.push({
      format: "json",
      start: m.index,
      end,
      headers: t.headers,
      rows: t.rows,
      render: (r) => JSON.stringify(recs.slice(0, r.length).map((rec, n) => Object.fromEntries(Object.keys(rec).map((k) => [k, jsonCell(r[n][t.headers.indexOf(k)], t.types[n][t.headers.indexOf(k)], rec[k])]))), null, pretty ? 2 : undefined)
    });
    opener.lastIndex = end;
  }
  return out;
}

function jsonLinesAt(lines: Line[], i: number): { found: FoundTable | null; next: number } | null {
  const parse = (l: string) => {
    const s = l.trim();
    if (!s.startsWith("{") || !s.endsWith("}") || s.length > MAX_LINE) return null;
    try {
      const v = JSON.parse(s);
      return isRecord(v) ? v : null;
    } catch {
      return null;
    }
  };
  const recs: Record<string, unknown>[] = [];
  let j = i;
  for (let r; j < lines.length && (r = parse(lines[j].text)); j++) recs.push(r);
  if (recs.length < 2) return null;
  const t = recordsTable(recs);
  if (!t) return null;
  const render = (r: Cell[][]) => recs.slice(0, r.length).map((rec, n) => JSON.stringify(Object.fromEntries(Object.keys(rec).map((k) => [k, jsonCell(r[n][t.headers.indexOf(k)], t.types[n][t.headers.indexOf(k)], rec[k])])))).join("\n");
  return { found: finish("jsonl", lines[i].start, lines[j - 1].end, t.headers, t.rows, render), next: j };
}

/** Every table in the text, in order, none overlapping */
export function findTables(text: string): FoundTable[] {
  if (!text || text.length > MAX_TEXT) return [];
  const found = jsonArraysIn(text);
  const inJson = (pos: number) => found.some((f) => pos >= f.start && pos < f.end);
  const lines = linesOf(text);
  for (let i = 0; i < lines.length; ) {
    if (!lines[i].text.trim() || inJson(lines[i].start)) {
      i++;
      continue;
    }
    const hit = markdownAt(lines, i) ?? jsonLinesAt(lines, i) ?? pythonAt(lines, i) ?? dashedAt(lines, i) ?? seriesAt(lines, i) ?? columnAt(lines, i) ?? groupedAt(lines, i) ?? fixedAt(lines, i) ?? delimitedAt(lines, i);
    if (hit && !inJson(lines[hit.next - 1].start)) {
      const f = hit.found;
      if (f) {
        // written back with the line ends it came with
        const eol = /\r+\n/.exec(text.slice(f.start, f.end))?.[0];
        if (eol) {
          const render = f.render;
          f.render = (r) => render(r).replace(/\r*\n/g, eol);
        }
        found.push(f);
      }
      i = hit.next;
    } else i++;
  }
  return found.sort((a, b) => a.start - b.start);
}

// ---------------------------------------------------------------- cloaking

/** Cells that mean "no value" in printouts */
const EMPTY = /^(?:|nan|NaN|NaT|None|null|<NA>|\.\.\.|…|-)$/;
const NUMBER = /^[-+]?[\d,]*\.?\d+(?:[eE][-+]?\d+)?$/;
/** Types whose values are never a bare number: a count or a mean under such a header (describe()) is not one */
const FILE_LIKE = /\S\.[A-Za-z0-9]{2,5}$/;
/** Clearly not a person's name: a file, a path, a number, a lower-case program name ("node") */
const notNameLike = (v: string) =>
  FILE_LIKE.test(v) || /[\d\\/:@_=]/.test(v) || (/^\p{Ll}/u.test(v) && !detectPersonNames(v).length && !detectHindiNames(v).length);


/** Types whose values are words only */
const LETTERS_ONLY = new Set(["PersonName", "City", "State", "Country"]);
const WORDY = new Set(["PersonName", "Email", "StreetAddress", "City", "State", "Country", "CompanyName", "SupplierName", "Username", "Url", "Diagnosis"]);

const SOMEBODYS_NAME = /\b(?:full|first|last|middle|sur|given|family|customer|cust|client|patient|employee|emp|staff|student|applicant|borrower|member|contact|holder|nominee|guest|user|person|beneficiary|candidate|father|mother|spouse) ?name\b/;

function uniqueHeaders(headers: string[]): string[] {
  const seen = new Map<string, number>();
  return headers.map((h, k) => {
    const base = h.trim() || `column ${k + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} (${n})`;
  });
}

/**
 * Rows of a table in tool output sent to the AI service (SWAPARANG_TABLE_ROWS, default 50; "off" for all).
 * An agent understands a sheet from its columns and a sample, and works on the whole file with code that
 * runs on the user's machine: the other rows never need to leave it.
 */
export function tableRowLimit(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const v = (env.SWAPARANG_TABLE_ROWS ?? "").trim();
  if (/^(off|none|all|0)$/i.test(v)) return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 50;
}

/** One table, column by column; null when nothing in it changed and nothing was left out */
async function cloakFound(found: FoundTable, state: SwaparangState, maxRows?: number): Promise<{ text: string; replaced: number } | null> {
  const total = found.rows.length;
  const t = maxRows && total > maxRows ? { ...found, rows: found.rows.slice(0, maxRows) } : found;
  const headers = uniqueHeaders(t.headers);
  const profiles = classifyColumns(headers, t.rows.slice(0, 60).map((r) => Object.fromEntries(headers.map((h, k) => [h, r[k]]))));
  // a column taken for names by its header alone ("Name", "ProcessName") must hold names: in a folder
  // listing or a process table it holds files and programs, which the plain text checks handle
  const notNames = new Set<number>();
  profiles.forEach((p, k) => {
    if (p.concept !== "PersonName") return;
    const vals = t.rows.map((r) => (r[k] ?? "").trim()).filter((v) => v && !EMPTY.test(v) && !NUMBER.test(v)); // counts in describe() say nothing
    // "customer name", "first_name" is somebody's, also in lower case; "name" alone may list programs
    const somebody = SOMEBODYS_NAME.test(headerWords(headers[k]).join(" "));
    const odd = vals.filter((v) => notNameLike(v) && !(somebody && /^\p{Ll}[\p{L}\p{M}\s.'’-]*$/u.test(v) && !FILE_LIKE.test(v)));
    if (odd.length >= vals.length / 2) notNames.add(k);
  });
  // a value whose shape doesn't fit what the column holds: a count under "Name" (describe()), a file under "Name" (a folder listing)
  const skip = (v: string, k: number) => {
    const t = v.trim();
    const concept = profiles[k]?.concept ?? "";
    return EMPTY.test(t) || notNames.has(k) || (NUMBER.test(t) && WORDY.has(concept)) || (LETTERS_ONLY.has(concept) && (!/^\p{L}[\p{L}\p{M}\s.'’-]*$/u.test(t) || FILE_LIKE.test(t)));
  };
  const rows: Row[] = t.rows.map((r) => Object.fromEntries(headers.map((h, k) => [h, skip(r[k] ?? "", k) ? null : (r[k] ?? "").trim()])));
  const engine = new SwaparangEngine(state);
  const table = { sheetName: "printed table", headers, rows };
  const columnRules: Record<string, ColumnRule> = valueRules(
    headers,
    headers.map((_, k) => t.rows.map((r) => r[k] ?? "")),
    profiles,
    notNames
  );
  // headings are written back as they are: one that holds a value ("| Field | Asha Iyer | Rohan Mehta |") makes it
  // known here, and the last pass over the text replaces it
  for (const h of t.headers) {
    const words = h.trim().split(/\s+/);
    if (/@|\d{6}/.test(h) || detectStreetAddresses(h).length) await encodeText(h, state);
    else if (words.length >= 2 && words.length <= 4 && words.every((w) => /^\p{Lu}\p{Ll}+$/u.test(w) && isKnownName(w))) encodeValue(h.trim(), "PersonName", state);
  }
  let out = await engine.cloakTable(table, { columnRules });
  const ruled = Object.keys(columnRules).length;
  // A column the classifier couldn't place, where most cells turned out to be one kind of value as a whole
  // (two of three names found by the name detector): the rest of the column is that kind too
  out.columns.forEach((c, k) => {
    if ((c.handling !== "passthrough" && c.action !== "ignore") || columnRules[headers[k]]) return;
    const kinds = new Map<string, number>();
    let filled = 0;
    for (const r of rows) {
      const v = r[headers[k]];
      if (v === null || v === undefined || v === "") continue;
      filled++;
      const rec = state.vault.findCandidateRealsForText(String(v)).find((x) => x.real === v && x.handling === "replace" && x.concept !== NAME_PART);
      if (rec) kinds.set(rec.concept, (kinds.get(rec.concept) ?? 0) + 1);
    }
    const [concept, n] = [...kinds].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
    if (concept && n >= 2 && n < filled && n >= filled * 0.6) columnRules[headers[k]] = { action: "cloak", concept, source: "model" };
  });
  if (Object.keys(columnRules).length > ruled) out = await engine.cloakTable(table, { columnRules });
  const person = out.columns.some((c) => c.action !== "ignore" && (c.concept === "PersonName" || c.concept === "Email" || c.concept === "CustomerId"));
  let replaced = 0;
  const next: Cell[][] = [];
  for (let n = 0; n < t.rows.length; n++) {
    const row: Cell[] = [];
    // no column of people, but this row names one
    let named: boolean | undefined;
    const aboutSomebody = () => person || (named ??= detectPersonNames(t.rows[n].join(" ; ")).length > 0);
    for (let k = 0; k < t.rows[n].length; k++) {
      const orig = t.rows[n][k] ?? "";
      let s: string;
      if (EMPTY.test(orig.trim())) s = orig.trim();
      else if (skip(orig, k)) s = (await encodeText(orig.trim(), state, { health: { person: aboutSomebody() } })).cloaked;
      else s = String(out.cloakedRows[n]?.[headers[k]] ?? orig.trim());
      if (s === orig.trim()) row.push(orig);
      else {
        replaced++;
        // generalised ("Born 1984") is kept out of the vault: remembered here, so it isn't sent as it was elsewhere
        if (out.columns[k]?.handling === "generalise" && orig.trim().length >= 6) generalisedOf(state).set(orig.trim(), s);
        row.push(/^\s*/.exec(orig)![0] + s + /\s*$/.exec(orig)![0]);
      }
    }
    next.push(row);
  }
  if (t === found) return replaced ? { text: t.render(next), replaced } : null;
  const text = t.render(next);
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  return {
    text: `${text}${nl}[Swaparang: the first ${maxRows} of ${total} rows of this table were sent; the other ${total - maxRows!} were not. To use every row, run code on the full file and print only the results.]`,
    replaced
  };
}

const SHIELD_OPEN = "";
const SHIELD_CLOSE = "";
const SHIELD_DIGITS = "";

const generalised = new WeakMap<object, Map<string, string>>();
/** Real values shown in a general form ("Born 1984"), in the order they were met */
export const generalisedValues = (state: SwaparangState): string[] => [...(generalised.get(state.vault)?.keys() ?? [])];
const generalisedOf = (state: SwaparangState) => {
  let m = generalised.get(state.vault);
  if (!m) generalised.set(state.vault, (m = new Map()));
  if (m.size > 50_000) m.clear();
  return m;
};

/** A value the vault already knows as real, left anywhere in the text, is replaced by its stand-in */
export function replayKnownReals(text: string, state: SwaparangState): { text: string; replaced: number } {
  const lower = text.toLowerCase();
  const fakes: Array<[number, number]> = [];
  for (const rec of state.vault.findCandidateFakesForText(text)) {
    if (!rec.fake || rec.fake.length < 3) continue;
    const f = rec.fake.toLowerCase();
    for (let at = lower.indexOf(f); at >= 0; at = lower.indexOf(f, at + f.length)) fakes.push([at, at + f.length]);
  }
  const hits: Array<{ start: number; end: number; fake: string }> = [];
  const free = (s: number, e: number) => !fakes.some(([a, b]) => s < b && e > a) && !hits.some((h) => s < h.end && e > h.start);
  const word = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);
  const within = (at: number) => word(text[at - 1]) && !escapeEndsAt(text, at);
  for (const rec of state.vault.findCandidateRealsForText(text)) {
    // generalised values too ("1984-03-12" -> "Born 1984"): one-way, but never sent as they were
    if (rec.concept === NAME_PART || rec.real.length < 4 || !rec.fake) continue;
    if (rec.handling !== "replace" && !(rec.handling === "generalise" && rec.real.length >= 6)) continue;
    if (!replayable(rec.real) || guessGivesWay(state.vault, rec)) continue;
    const r = rec.real.toLowerCase();
    for (let at = lower.indexOf(r); at >= 0; at = lower.indexOf(r, at + r.length)) {
      const end = at + r.length;
      if (within(at) || word(text[end]) || !free(at, end) || isDecimalPart(text, at, end, true) || isPlainWordUse(rec.real, text.slice(at, end))) continue;
      hits.push({ start: at, end, fake: rec.fake });
    }
  }
  for (const [real, shown] of generalised.get(state.vault) ?? []) {
    const r = real.toLowerCase();
    if (!lower.includes(r)) continue;
    for (let at = lower.indexOf(r); at >= 0; at = lower.indexOf(r, at + r.length)) {
      const end = at + r.length;
      if (within(at) || word(text[end]) || !free(at, end)) continue;
      hits.push({ start: at, end, fake: shown });
    }
  }
  if (!hits.length) return { text, replaced: 0 };
  hits.sort((a, b) => a.start - b.start);
  let out = "";
  let at = 0;
  for (const h of hits) {
    out += text.slice(at, h.start) + h.fake;
    at = h.end;
  }
  return { text: out + text.slice(at), replaced: hits.length };
}

/**
 * Cloak text that may hold printed tables: each table column by column in its own layout, the rest
 * as free text, then a last pass for any value already known to be real.
 */
export async function encodeWithTables(
  text: string,
  state: SwaparangState,
  opts?: { identitySeed?: string; /** tool output: send at most this many rows of each table */ maxRows?: number }
): Promise<{ cloaked: string; matchCount: number }> {
  for (const name of [...labelledPeople(text), ...listedPeople(text)]) if (!state.vault.isKnownReal(name) && !state.vault.hasFake(name)) encodeValue(name, "PersonName", state);
  const tables = findTables(text);
  if (!tables.length) {
    const enc = await encodeText(text, state, opts);
    const last = replayKnownReals(enc.cloaked, state);
    return { cloaked: last.text, matchCount: enc.matchCount + last.replaced };
  }
  let matchCount = 0;
  const done: string[] = [];
  let shielded = "";
  let at = 0;
  for (const t of tables) {
    const c = await cloakFound(t, state, opts?.maxRows);
    if (!c) continue;
    matchCount += c.replaced;
    const mark = `${SHIELD_OPEN}${[...String(done.push(c.text) - 1)].map((d) => SHIELD_DIGITS[Number(d)]).join("")}${SHIELD_CLOSE}`;
    shielded += text.slice(at, t.start) + mark;
    at = t.end;
  }
  shielded += text.slice(at);
  const enc = await encodeText(shielded, state, opts);
  matchCount += enc.matchCount;
  const rx = new RegExp(`${SHIELD_OPEN}([${SHIELD_DIGITS}]+)${SHIELD_CLOSE}`, "g");
  const joined = enc.cloaked.replace(rx, (whole, d: string) => done[Number([...d].map((x) => SHIELD_DIGITS.indexOf(x)).join(""))] ?? whole);
  const last = replayKnownReals(joined, state);
  return { cloaked: last.text, matchCount: matchCount + last.replaced };
}
