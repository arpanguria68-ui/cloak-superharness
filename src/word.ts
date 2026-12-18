// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A Word document (.docx, .docm, .dotx) attached to a chat: its text is sent in its place, never the file.
 * A .docx is a zip of XML files, read here without any outside program: body, tables, headers, footers,
 * footnotes, endnotes and comments. Left out: pictures, charts, embedded files, deleted and hidden text,
 * link targets and the file's own properties (its author, company and so on).
 */
import zlib from "node:zlib";
import { CARDS, type DocumentGate } from "./documents.js";
import { PdfError } from "./pdf.js";

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
/** The container of old .doc files, and of a .docx with a password */
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);

const NAME = /\.(?:docx|docm|dotx|dotm|doc|dot)$/i;
const MIME = /^application\/(?:msword|vnd\.openxmlformats-officedocument\.wordprocessingml\.|vnd\.ms-word\.)/i;

export const isWord = (name = "", mime = ""): boolean => NAME.test(name) || MIME.test(mime);

const MAX_PART = 40 * 1024 * 1024;
const MAX_TEXT = 4_000_000;
const MAX_PARTS = 5000;

const unreadable = (why: string) => new PdfError(400, `This Word document wasn't sent: ${why}.`, "word_unreadable");
const DAMAGED = "it is damaged or incomplete. Open it in Word, save it again as .docx and attach the new copy";

/** The files in a zip, opened one at a time. Sizes are capped while unpacking: what the zip says about itself isn't trusted */
class Zip {
  private entries = new Map<string, { at: number; size: number; method: number; flags: number }>();

  constructor(private file: Buffer) {
    let end = -1;
    for (let i = file.length - 22; i >= Math.max(0, file.length - 22 - 65_535); i--) {
      if (file.readUInt32LE(i) === 0x06054b50) {
        end = i;
        break;
      }
    }
    if (end < 0) throw unreadable(DAMAGED);
    const count = file.readUInt16LE(end + 10);
    if (count > MAX_PARTS) throw unreadable("it holds too many parts");
    let at = file.readUInt32LE(end + 16);
    for (let n = 0; n < count; n++) {
      if (at + 46 > file.length || file.readUInt32LE(at) !== 0x02014b50) throw unreadable(DAMAGED);
      const nameLength = file.readUInt16LE(at + 28);
      const name = file.toString("utf8", at + 46, at + 46 + nameLength).replace(/\\/g, "/").replace(/^\//, "");
      this.entries.set(name.toLowerCase(), { at: file.readUInt32LE(at + 42), size: file.readUInt32LE(at + 20), method: file.readUInt16LE(at + 10), flags: file.readUInt16LE(at + 8) });
      at += 46 + nameLength + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
    }
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  text(name: string): string | undefined {
    const e = this.entries.get(name.replace(/^\//, "").toLowerCase());
    if (!e) return undefined;
    if (e.flags & 1) throw unreadable("it is protected with a password. Save a copy without one and attach that");
    const f = this.file;
    if (e.at + 30 > f.length || f.readUInt32LE(e.at) !== 0x04034b50) throw unreadable(DAMAGED);
    const from = e.at + 30 + f.readUInt16LE(e.at + 26) + f.readUInt16LE(e.at + 28);
    const data = f.subarray(from, from + e.size);
    if (data.length < e.size || (e.method !== 0 && e.method !== 8)) throw unreadable(DAMAGED);
    let out: Buffer;
    try {
      out = e.method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: MAX_PART });
    } catch (err) {
      throw unreadable((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? "it is too large once unpacked" : DAMAGED);
    }
    if (out.length > MAX_PART) throw unreadable("it is too large once unpacked");
    if (out[0] === 0xff && out[1] === 0xfe) return out.toString("utf16le", 2);
    return out.toString("utf8").replace(/^\uFEFF/, "");
  }
}

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (s: string): string =>
  s.includes("&")
    ? s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{2,4}));/gi, (whole, hex?: string, dec?: string, name?: string) => {
        if (name) return ENTITY[name] ?? whole;
        const n = hex ? parseInt(hex, 16) : Number(dec);
        return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
      })
    : s;

const attribute = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`[\\s:]${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return m ? unescapeXml(m[1] ?? m[2]) : undefined;
};

type OnTag = (name: string, kind: "open" | "close" | "empty", tag: string) => void;

/** Walks the tags and texts of an XML file in order; never looks anything up outside it */
function walkXml(xml: string, onTag: OnTag, onText: (text: string) => void): void {
  let at = 0;
  while (at < xml.length) {
    const open = xml.indexOf("<", at);
    if (open !== at) onText(unescapeXml(xml.slice(at, open < 0 ? xml.length : open)));
    if (open < 0) return;
    if (xml.startsWith("<!--", open)) {
      const end = xml.indexOf("-->", open + 4);
      if (end < 0) throw unreadable(DAMAGED);
      at = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", open)) {
      const end = xml.indexOf("]]>", open + 9);
      if (end < 0) throw unreadable(DAMAGED);
      onText(xml.slice(open + 9, end));
      at = end + 3;
      continue;
    }
    if (xml.startsWith("<!", open)) throw unreadable(DAMAGED); // a Word file never declares its own entities
    const end = xml.indexOf(">", open);
    if (end < 0) throw unreadable(DAMAGED);
    const tag = xml.slice(open + 1, end);
    at = end + 1;
    if (tag[0] === "?") continue;
    const name = /^\/?(?:[\w.-]+:)?([\w.-]+)/.exec(tag)?.[1];
    if (name) onTag(name, tag[0] === "/" ? "close" : tag.endsWith("/") ? "empty" : "open", tag);
  }
}

const off = (tag: string) => /^(?:0|false|off|none)$/i.test(attribute(tag, "val") ?? "");

interface TableCell {
  text: string[];
  span: number;
  /** goes on from the cell above */
  merged: boolean;
}
interface Table {
  rows: TableCell[][];
  header: boolean;
}

/** Nothing in these is text the reader sees on the page */
const SKIPPED = new Set(["Fallback", "del", "moveFrom", "instrText", "delText", "delInstrText", "sectPr", "tblPr", "tblGrid", "pict", "object", "binData", "posOffset", "align", "pctWidth", "pctHeight"]);

export interface WordRead {
  text: string;
  /** pictures, charts or embedded files that were left out */
  visuals: boolean;
  hidden: boolean;
}

interface Part {
  lines: string[];
  hidden: boolean;
  visuals: boolean;
}

/** A label a form puts before its value: "Name", "Date of birth:", "नाम" */
const labelLike = (s: string) => s.length > 0 && s.length <= 48 && !/\d{3}|@/.test(s) && s.split(/\s+/).length <= 6;

/** "Name | Meera Das" down the page is a form: written as "Name: Meera Das", so that each value keeps its label */
function asForm(grid: string[][], header: boolean): string[] | null {
  const width = Math.max(...grid.map((r) => r.length));
  if (header || width % 2 || width > 6 || !grid.length) return null;
  const labels: string[] = [];
  const out: string[] = [];
  let marked = 0;
  for (const r of grid) {
    for (let c = 0; c < width; c += 2) {
      const label = (r[c] ?? "").trim();
      const value = (r[c + 1] ?? "").trim();
      if (!label && !value) continue;
      if (!label || !labelLike(label.replace(/\s*[:：]$/, ""))) return null;
      if (/[:：]$/.test(label)) marked++;
      labels.push(label.toLowerCase());
      out.push(value ? `${label.replace(/\s*[:：]$/, "")}: ${value}` : label);
    }
  }
  if (!out.length || new Set(labels).size < labels.length) return null;
  if (marked >= labels.length / 2) return out;
  return labels.filter((l) => FORM_LABEL.test(l)).length >= Math.max(2, labels.length / 3) ? out : null;
}

const FORM_LABEL =
  /\b(?:name|father|mother|spouse|guardian|date|dob|birth|age|sex|gender|address|city|state|country|pin|postcode|zip|phone|mobile|tel|contact|e-?mail|id|no|number|account|bank|ifsc|pan|aadhaar|passport|diagnosis|allerg\w+|medication|doctor|occupation|employer|company|designation|department|salary|nationality|religion|status|amount|signature)\b|नाम|पता|फ़ोन|फोन|मोबाइल|जन्म/i;

function renderTable(t: Table): string[] {
  const grid: string[][] = [];
  for (const row of t.rows) {
    const cells: string[] = [];
    for (const c of row) {
      const col = cells.length;
      const above = c.merged ? (grid[grid.length - 1]?.[col] ?? "") : "";
      cells.push(above || c.text.map((x) => x.trim()).filter(Boolean).join(" ").replace(/\s*\n\s*/g, " ").replace(/\|/g, "/"));
      for (let i = 1; i < Math.min(c.span, 64); i++) cells.push("");
    }
    if (cells.some(Boolean)) grid.push(cells);
  }
  if (!grid.length) return [];
  const width = Math.max(...grid.map((r) => r.length));
  if (width === 1) return grid.map((r) => r[0]); // a frame around text
  const form = asForm(grid, t.header);
  if (form) return ["", ...form, ""];
  // a title across the whole table is a line above it, not its header
  const before: string[] = [];
  while (grid.length > 2 && grid[0].filter(Boolean).length === 1) before.push(grid.shift()!.find(Boolean)!);
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, c) => r[c] ?? "").join(" | ")} |`;
  return [...before, "", line(grid[0]), `|${" --- |".repeat(width)}`, ...grid.slice(1).map(line), ""];
}

/** One XML part of the document as lines of text */
function readPart(xml: string): Part {
  const part: Part = { lines: [], hidden: false, visuals: false };
  const tables: Table[] = [];
  /** paragraphs being written: a text box sits inside another paragraph */
  const paragraphs: Array<{ text: string; list: boolean; heading: number }> = [];
  let skip = 0;
  let skipTag = "";
  let inText = false;
  let runHidden = false;
  let size = 0;

  const put = (line: string) => {
    const cell = tables[tables.length - 1]?.rows.at(-1)?.at(-1);
    if (cell) cell.text.push(line);
    else part.lines.push(line);
  };
  const add = (s: string) => {
    const p = paragraphs[paragraphs.length - 1];
    if (!p) return;
    if (runHidden) {
      if (s.trim()) part.hidden = true;
      return;
    }
    size += s.length;
    if (size > MAX_TEXT) throw unreadable("it holds too much text. Attach the part you need");
    p.text += s;
  };

  walkXml(
    xml,
    (name, kind, tag) => {
      if (skip) {
        if (name === skipTag) skip += kind === "open" ? 1 : kind === "close" ? -1 : 0;
        return;
      }
      if (name === "blip" || name === "chart" || name === "pict" || name === "object" || name === "imagedata" || name === "relIds") part.visuals = true;
      // <w:del/> in a paragraph's properties only marks its end as deleted: an empty tag skips nothing
      if (SKIPPED.has(name)) {
        // old text boxes are inside <w:pict>: their text is on the page
        if (kind === "open" && name !== "pict") {
          skip = 1;
          skipTag = name;
        }
        return;
      }
      const last = paragraphs[paragraphs.length - 1];
      switch (name) {
        case "p":
          if (kind === "open") paragraphs.push({ text: "", list: false, heading: 0 });
          else if (kind === "close" && last) {
            paragraphs.pop();
            const text = last.text.replace(/[ \t]+$/gm, "");
            put(text.trim() ? (last.heading ? `${"#".repeat(last.heading)} ${text.trim()}` : last.list ? `- ${text.trim()}` : text) : "");
          } else if (kind === "empty") put("");
          break;
        case "pStyle":
          if (last) {
            const level = /^(?:heading|überschrift|titre|título|titolo)\s?(\d)/i.exec(attribute(tag, "val") ?? "");
            if (level) last.heading = Math.min(6, Number(level[1]));
            else if (/^title$/i.test(attribute(tag, "val") ?? "")) last.heading = 1;
          }
          break;
        case "numPr":
          if (last && kind !== "close") last.list = true;
          break;
        case "r":
          runHidden = false;
          break;
        case "vanish":
        case "webHidden":
          if (kind !== "close" && !off(tag)) runHidden = true;
          break;
        case "t":
          inText = kind === "open";
          break;
        case "tab":
          // <w:tab w:val="left" w:pos="…"/> in the properties only sets a tab stop
          if (!/[\s:]pos\s*=/.test(tag)) add("\t");
          break;
        case "br":
        case "cr":
          add("\n");
          break;
        case "noBreakHyphen":
          add("-");
          break;
        case "tbl":
          if (kind === "open") tables.push({ rows: [], header: false });
          else if (kind === "close" && tables.length) for (const l of renderTable(tables.pop()!)) put(l);
          break;
        case "tr":
          if (kind === "open") tables[tables.length - 1]?.rows.push([]);
          break;
        case "tblHeader":
          if (tables.length && !off(tag)) tables[tables.length - 1].header = true;
          break;
        case "tc":
          if (kind === "open") tables[tables.length - 1]?.rows.at(-1)?.push({ text: [], span: 1, merged: false });
          break;
        case "gridSpan": {
          const c = tables[tables.length - 1]?.rows.at(-1)?.at(-1);
          if (c) c.span = Math.max(1, Number(attribute(tag, "val")) || 1);
          break;
        }
        case "vMerge": {
          const c = tables[tables.length - 1]?.rows.at(-1)?.at(-1);
          if (c && !/^restart$/i.test(attribute(tag, "val") ?? "")) c.merged = true;
          break;
        }
      }
    },
    (text) => {
      if (!skip && inText) add(text);
    }
  );
  return part;
}

const tidy = (lines: string[]) => lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

/** The files a part points to, by kind ("footnotes" → its path) */
function relations(zip: Zip, part: string): Array<{ type: string; path: string }> {
  const slash = part.lastIndexOf("/");
  const folder = part.slice(0, slash + 1);
  const xml = zip.text(`${folder}_rels/${part.slice(slash + 1)}.rels`);
  const out: Array<{ type: string; path: string }> = [];
  if (!xml) return out;
  walkXml(
    xml,
    (name, _kind, tag) => {
      if (name !== "Relationship" || /^external$/i.test(attribute(tag, "TargetMode") ?? "")) return;
      const target = attribute(tag, "Target") ?? "";
      const steps: string[] = [];
      for (const s of (target.startsWith("/") ? target : folder + target).split("/")) {
        if (s === "..") steps.pop();
        else if (s && s !== ".") steps.push(s);
      }
      out.push({ type: (attribute(tag, "Type") ?? "").split("/").pop()!, path: steps.join("/") });
    },
    () => undefined
  );
  return out;
}

/** The text of a Word file, still with real values. Throws PdfError when it can't be read */
export function readWord(file: Buffer): WordRead {
  if (file.subarray(0, 4).equals(OLE)) throw unreadable("it is an old .doc file or protected with a password. Save it in Word as .docx without a password and attach that");
  if (!file.subarray(0, 4).equals(ZIP)) throw unreadable(DAMAGED);
  const zip = new Zip(file);
  const main = relations(zip, "").find((r) => r.type === "officeDocument")?.path ?? "word/document.xml";
  const xml = zip.text(main);
  if (xml === undefined || !/<(?:[\w.-]+:)?document[\s>]/.test(xml)) throw unreadable("it isn't a Word document, whatever its name says");
  const body = readPart(xml);
  let visuals = body.visuals || zip.names().some((n) => /\/(?:charts|embeddings)\//.test(n));
  let hidden = body.hidden;

  const linked = relations(zip, main);
  const section = (type: string): string => {
    const seen = new Set<string>();
    for (const r of linked) {
      if (r.type !== type) continue;
      const part = zip.text(r.path);
      if (part === undefined) continue;
      const read = readPart(part);
      visuals ||= read.visuals;
      hidden ||= read.hidden;
      const text = tidy(read.lines);
      if (text) seen.add(text); // the same header on the first, odd and even pages is said once
    }
    return [...seen].join("\n");
  };
  const sections: Array<[string, string]> = [
    ["Header", section("header")],
    ["", tidy(body.lines)],
    ["Footnotes", section("footnotes")],
    ["Endnotes", section("endnotes")],
    ["Comments", section("comments")],
    ["Footer", section("footer")]
  ];
  return { text: sections.filter(([, t]) => t).map(([title, t]) => (title ? `[${title}]\n${t}` : t)).join("\n\n"), visuals, hidden };
}

export interface WordText {
  text: string;
  visuals: boolean;
}

/** What is sent in place of the file. The document rules of the Guardrails page count here as for a PDF */
export async function wordText(file: Buffer, name: string, opts: { documents?: DocumentGate }): Promise<WordText> {
  const read = readWord(file);
  if (opts.documents && read.text) {
    const d = await opts.documents(read.text, { cards: "clear" });
    const blocked = d.action === "block";
    if (blocked || (!d.unsure && CARDS.has(d.document.type))) {
      const why = blocked
        ? (d.message ?? "").replace(/^This image\b/, "This Word document").replace(/\bimages can't/i, "documents can't").replace(/^Images that look/, "Documents that look")
        : `${d.document.label} images can't be sent inside a Word document. Attach the card as an image.`;
      throw new PdfError(d.retry ? 503 : 422, why, d.retry ? "document_check_unavailable" : "document_blocked");
    }
  }
  const left = [read.visuals && "pictures, charts or embedded files", read.hidden && "hidden text"].filter(Boolean).join(" or ");
  return { text: `[Attached Word document: ${name || "document.docx"}. Only its text was shared${left ? `, not ${left}` : ""}.]\n${read.text || "(no readable text)"}`, visuals: read.visuals };
}
