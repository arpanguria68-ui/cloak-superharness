// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Images through the gateway: read the text in an image (OCR sidecar, deploy/ocr), find personal
 * values with the same rules, vault and text model as typed text, and paint each one's stand-in over
 * it. The model reads "Name: Ritvik Garg" where the image said the real name, and the reply is
 * decoded like any other, so stand-ins in images and in text stay one person.
 *
 * Faces the sidecar finds are covered with a plain grey figure, also in a picture without any text.
 * Signatures are not detected. A key still has to allow images; with OCR set up those images are
 * cloaked instead of passed through unchanged.
 */
import crypto from "node:crypto";
import type { SwaparangState } from "./cache.js";
import { encodeText } from "./encoder.js";
import { isKnownName } from "./names.js";
import type { TextModelSeeder } from "./text-model.js";
import { cardLineText, isCard, type DocDecision, type DocumentGate } from "./documents.js";

/** The document policy refused this image (an ID card, a cheque, ...): the request is not sent */
export class DocumentBlockedError extends Error {
  constructor(public decision: DocDecision) {
    super(decision.message ?? "This image can't be sent to AI models.");
  }
}

export interface OcrLine {
  text: string;
  /** x0, y0, x1, y1 in image pixels */
  box: [number, number, number, number];
  score?: number;
  /** another reading the OCR gave for the same place (it read the line twice, differently) */
  alt?: string;
  /** a line joined from several boxes: where each piece sits in `text` and in the image */
  parts?: Array<{ start: number; end: number; box: [number, number, number, number] }>;
}

export interface ImageEdit {
  box: [number, number, number, number];
  /** stand-in to paint; null blacks the box out */
  text: string | null;
  /** how much of the box, left and right, is only there because the value's place in its line is an
   *  estimate: the painter moves that side to the gap between words it finds there */
  slack?: [number, number];
  /** a person's face: covered with a plain figure */
  face?: true;
}

export interface OcrRead {
  width: number;
  height: number;
  lines: OcrLine[];
  /** boxes around the faces in the picture (an older sidecar doesn't look for them) */
  faces?: OcrLine["box"][];
  engine?: string;
  /** read before: this answer came from the cache, the OCR did not run */
  cached?: boolean;
  /** degrees counter-clockwise that bring the picture upright. width, height and every box are the
   *  upright picture's, so the edits and crops made from them go back with the same turn. */
  turn?: number;
}

export interface OcrClient {
  read(image: Buffer): Promise<OcrRead>;
  /** blank: nothing of the picture is kept, only the edits are drawn, on a plain card */
  render(image: Buffer, edits: ImageEdit[], turn?: number, blank?: boolean): Promise<Buffer>;
  /** the given boxes cut out of the image, as base64 PNGs (for the review queue) */
  crop?(image: Buffer, boxes: OcrLine["box"][], turn?: number): Promise<string[]>;
  /** a PDF's pages (pdf.ts) */
  pdf?(file: Buffer): Promise<PdfRead>;
}

export interface PdfRead {
  /** a page's text, or a scanned page as a picture */
  pages: Array<{ text?: string; image?: Buffer }>;
  /** text pages show pictures too */
  pictures: boolean;
  /** the file has fill-in fields, which are not in the text */
  forms: boolean;
  /** why the file can't be read ("it is locked with a password") */
  refused?: string;
}

/** The OCR sidecar at OCR_URL (e.g. http://ocr:8090), or undefined when not set up */
export function ocrClientFromEnv(env: NodeJS.ProcessEnv): OcrClient | undefined {
  const base = env.OCR_URL?.trim().replace(/\/+$/, "");
  if (!base) return undefined;
  const timeout = Number(env.OCR_TIMEOUT_MS) > 0 ? Number(env.OCR_TIMEOUT_MS) : 60_000;
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new Error(`OCR ${path}: ${String(j.error ?? r.status)}`);
    return j;
  };
  return {
    async read(image) {
      const j = await post("/ocr", { image: image.toString("base64") });
      return { width: Number(j.width), height: Number(j.height), lines: (j.lines as OcrLine[]) ?? [], faces: (j.faces as OcrLine["box"][]) ?? [], engine: typeof j.engine === "string" ? j.engine : undefined, turn: Number(j.turn) || 0 };
    },
    async crop(image, boxes, turn = 0) {
      const j = await post("/crop", { image: image.toString("base64"), boxes, turn });
      return Array.isArray(j.crops) ? j.crops.map(String) : [];
    },
    async pdf(file) {
      const r = await fetch(`${base}/pdf`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pdf: file.toString("base64") }), signal: AbortSignal.timeout(timeout) });
      const j = (await r.json().catch(() => ({}))) as { pages?: Array<{ text?: string; image?: string }>; pictures?: boolean; forms?: boolean; reason?: string; error?: string };
      if (r.status === 422 && j.reason) return { pages: [], pictures: false, forms: false, refused: String(j.error) };
      if (r.status === 413) return { pages: [], pictures: false, forms: false, refused: "it is too large" };
      if (!r.ok || !Array.isArray(j.pages)) throw new Error("this OCR service can't read PDFs, update it");
      return { pages: j.pages.map((p) => (p.image ? { image: Buffer.from(p.image, "base64") } : { text: String(p.text ?? "") })), pictures: !!j.pictures, forms: !!j.forms };
    },
    async render(image, edits, turn = 0, blank = false) {
      const j = await post("/render", { image: image.toString("base64"), edits, turn, blank });
      // an older sidecar would keep the face and the QR code
      if (blank && j.blank !== true) throw new Error("OCR /render: this OCR service can't redraw cards, update it");
      return Buffer.from(String(j.image ?? ""), "base64");
    }
  };
}

/**
 * The OCR's reading of an image, remembered by the image's hash: a chat sends every earlier image
 * again with each new message, and reading one takes about a second on a small server (one at a
 * time). Kept in memory only (the lines hold the image's real text, like the vault), at most `max`
 * images for `ttlMs`. A failed read is not remembered. The painted result is remembered too (same
 * image, same stand-ins: same picture), up to `renderBytes` of PNGs.
 */
export function cachedOcr(client: OcrClient, opts: { max?: number; ttlMs?: number; renderBytes?: number } = {}): OcrClient {
  const max = opts.max ?? 64;
  const ttl = opts.ttlMs ?? 30 * 60_000;
  const renderCap = opts.renderBytes ?? 64 * 1024 * 1024;
  const seen = new Map<string, { at: number; read: Promise<OcrRead> }>();
  const painted = new Map<string, { at: number; png: Buffer }>();
  let paintedBytes = 0;
  // a chat sends its PDFs again with every message too; few are kept, a scanned one is large
  const pdfs = new Map<string, { at: number; read: Promise<PdfRead> }>();
  const hash = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest("base64url");
  const copy = (r: OcrRead): OcrRead => ({ ...r, lines: r.lines.map((l) => ({ ...l, box: [...l.box] as OcrLine["box"] })) });
  return {
    ...client,
    ...(client.pdf && {
      async pdf(file: Buffer) {
        const k = hash(file);
        let hit = pdfs.get(k);
        if (!hit || Date.now() - hit.at >= ttl) hit = { at: Date.now(), read: client.pdf!(file) };
        pdfs.delete(k); // most recently used last
        pdfs.set(k, hit);
        if (pdfs.size > 8) pdfs.delete(pdfs.keys().next().value!);
        try {
          return await hit.read;
        } catch (e) {
          if (pdfs.get(k) === hit) pdfs.delete(k);
          throw e;
        }
      }
    }),
    async render(image, edits, turn = 0, blank = false) {
      const k = `${hash(image)}.${hash(JSON.stringify([turn, blank, edits]))}`;
      const hit = painted.get(k);
      if (hit && Date.now() - hit.at < ttl) return hit.png;
      const png = await client.render(image, edits, turn, blank);
      if (hit) {
        painted.delete(k);
        paintedBytes -= hit.png.length;
      }
      if (png.length <= renderCap / 4) {
        painted.set(k, { at: Date.now(), png });
        paintedBytes += png.length;
        for (const [old, v] of painted) {
          if (paintedBytes <= renderCap) break;
          painted.delete(old);
          paintedBytes -= v.png.length;
        }
      }
      return png;
    },
    async read(image) {
      const k = hash(image);
      const hit = seen.get(k);
      if (hit && Date.now() - hit.at < ttl) {
        seen.delete(k); // most recently used last
        seen.set(k, hit);
        return { ...copy(await hit.read), cached: true };
      }
      const read = client.read(image);
      seen.set(k, { at: Date.now(), read });
      if (seen.size > max) seen.delete(seen.keys().next().value!);
      try {
        return copy(await read);
      } catch (e) {
        if (seen.get(k)?.read === read) seen.delete(k);
        throw e;
      }
    }
  };
}

/**
 * The changed part of a line: common prefix and suffix kept, the middle replaced. Several values on
 * one line ("Bank: HDFC0001234 A/c 50100234567812") make one edit spanning them, painted as the
 * cloaked middle ("FAKE A/c FAKE"): more is covered, never less.
 */
export function changedSpan(real: string, cloaked: string): { start: number; end: number; text: string } | null {
  if (real === cloaked) return null;
  let p = 0;
  while (p < real.length && p < cloaked.length && real[p] === cloaked[p]) p++;
  let s = 0;
  while (s < real.length - p && s < cloaked.length - p && real[real.length - 1 - s] === cloaked[cloaked.length - 1 - s]) s++;
  // start and end on word edges: a stand-in sharing a first letter with the real value
  // ("Ananya" -> "Aarav") would otherwise leave that letter of the real value showing
  while (p > 0 && /[\p{L}\p{M}\p{N}@._%+-]/u.test(real[p - 1])) p--;
  while (s > 0 && /[\p{L}\p{M}\p{N}@._%+-]/u.test(real[real.length - s])) s--;
  return { start: p, end: real.length - s, text: cloaked.slice(p, cloaked.length - s) };
}

/** Rough width of a character in a proportional font, relative to an average one */
function charWeight(c: string, i?: number, all?: string[]): number {
  // Hindi vowel signs above and below a letter take no room; a letter joined to the next one takes half
  if (/\p{Mn}/u.test(c)) return 0;
  if (/\p{Mc}/u.test(c) || (i !== undefined && all?.[i + 1] === "\u094d")) return 0.5;
  if (/[ilj.,:;'!|\s()[\]]/.test(c)) return 0.45;
  if (/[ftrI1"-]/.test(c)) return 0.65;
  if (/[mwMW@]/.test(c)) return 1.45;
  if (/[\p{Lu}%&]/u.test(c)) return 1.2;
  return 1;
}

/**
 * Box of characters start..end of a line, placed by their estimated share of its width (narrow and
 * wide letters weighted: "Bill to: " is mostly narrow, and evenly spaced estimates started the paint a
 * few letters into the name after it), padded so the edges are covered.
 */
export function subBox(line: OcrLine, start: number, end: number, pad = 1.3): [number, number, number, number] {
  // A joined line knows where each piece really is: estimate only inside the pieces the edit touches
  const parts = line.parts?.filter((p) => p.start < end && p.end > start);
  if (parts?.length) {
    const boxes = parts.map((p) => subBox({ text: line.text.slice(p.start, p.end), box: p.box }, Math.max(0, start - p.start), Math.min(p.end, end) - p.start, pad));
    return [Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])), Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3]))];
  }
  const [x0, y0, x1, y1] = line.box;
  const w = [...line.text].map(charWeight);
  const total = w.reduce((a, b) => a + b, 0) || 1;
  const unit = (x1 - x0) / total;
  const at = (i: number) => x0 + w.slice(0, Math.max(0, i)).reduce((a, b) => a + b, 0) * unit;
  const n = w.length;
  // the OCR's box can stop inside the last letter, so an edit up to the edge goes a little past it
  const edge = Math.max(2, unit * 0.5);
  const a = start <= 0 ? x0 - 2 : at(start) - pad * unit;
  const b = end >= n ? x1 + edge : at(end) + pad * unit;
  const ph = (y1 - y0) * 0.12;
  return [Math.max(x0 - 2, a), y0 - ph, Math.min(x1 + edge, b), y1 + ph];
}

export interface ImageResult {
  image: Buffer;
  /** values painted over, and faces covered */
  replaced: number;
  /** the image's text as the model will read it (stand-ins), for the trace */
  text: string;
  /** the OCR reading came from the cache */
  cached?: boolean;
  /** what kind of document it is and what the policy said (when a document check is set up) */
  document?: DocDecision;
  /** the policy says only the cloaked text may go: send `text` in place of the image */
  textOnly?: boolean;
}

/**
 * Join pieces of one line the OCR split into separate boxes ("70098 1" and "16623": a phone number
 * read as two pieces was recognised in neither). Boxes join when they share a row and the gap between
 * them is under two characters wide; table columns, further apart, stay separate.
 */
export function mergeRows(lines: OcrLine[]): OcrLine[] {
  // Left to right, so a piece always finds the one before it. Going top to bottom, a second half
  // sitting a pixel higher ("12345" after "+91 98450 1") came first and was never joined.
  const out: Array<OcrLine & { parts: NonNullable<OcrLine["parts"]> }> = [];
  // "HDFC0001234A/c 5010..." : the OCR lost the space before the label, and with it what the number is
  const apart = (t: string) => t.replace(/(?<=\d)(?=a\/c\b)/gi, " ");
  const read = lines.map((l) => ({ ...l, text: apart(l.text), ...(l.alt ? { alt: apart(l.alt) } : {}) }));
  for (const l of read.sort((a, b) => a.box[0] - b.box[0] || a.box[1] - b.box[1])) {
    let prev: (typeof out)[number] | undefined;
    let nearest = Infinity;
    for (const p of out) {
      const last = p.parts[p.parts.length - 1];
      const h = Math.min(last.box[3] - last.box[1], l.box[3] - l.box[1]);
      const shared = Math.min(last.box[3], l.box[3]) - Math.max(last.box[1], l.box[1]);
      const cw = (last.box[2] - last.box[0]) / Math.max(1, last.end - last.start);
      const gap = l.box[0] - p.box[2];
      if (h > 0 && shared >= 0.5 * h && gap < 2 * cw && Math.abs(gap) < nearest) {
        prev = p;
        nearest = Math.abs(gap);
      }
    }
    if (prev) {
      const last = prev.parts[prev.parts.length - 1];
      // Overlapping boxes can read the same letters twice ("98450 1" + "12345"): keep them once
      const cw = (last.box[2] - last.box[0]) / Math.max(1, last.end - last.start);
      let twice = Math.min(Math.round((prev.box[2] - l.box[0]) / cw), last.end - last.start - 1, l.text.length);
      while (twice > 0 && !l.text.startsWith(prev.text.slice(-twice))) twice--;
      if (twice > 0) {
        prev.text = prev.text.slice(0, -twice);
        last.end -= twice;
      }
      const start = prev.text.length + (twice > 0 ? 0 : 1);
      prev.text = `${prev.text}${twice > 0 ? "" : " "}${l.text}`;
      if (l.alt) prev.alt = prev.alt ? `${prev.alt} ${l.alt}` : l.alt;
      prev.parts.push({ start, end: prev.text.length, box: [...l.box] as OcrLine["box"] });
      prev.box = [Math.min(prev.box[0], l.box[0]), Math.min(prev.box[1], l.box[1]), Math.max(prev.box[2], l.box[2]), Math.max(prev.box[3], l.box[3])];
    } else out.push({ ...l, box: [...l.box] as OcrLine["box"], parts: [{ start: 0, end: l.text.length, box: [...l.box] as OcrLine["box"] }] });
  }
  for (const l of out) l.text = fixCapitalI(l.text);
  return out.sort((a, b) => a.box[1] + a.box[3] - (b.box[1] + b.box[3]) || a.box[0] - b.box[0]);
}

/** Lower-case words that do start with l and a consonant */
const L_WORDS = new Set(["ltd", "lbs", "llp", "llc", "llb", "llm", "lcd", "lng", "lpg", "lhs", "lvl"]);

/**
 * A capital I looks like a small L in most fonts, and the OCR returns "Meera lyer" for "Meera Iyer".
 * A lower-case word is no name to anything after it, so the surname stayed in the picture. Put the I
 * back where an l can't be right: before a consonant ("lmran", "lFSC"), or where it spells a known
 * name right after a capitalised word. One letter for one letter: positions in the line don't move.
 */
export function fixCapitalI(text: string): string {
  return text.replace(/(?<![\p{L}\p{M}\p{N}_@./\\-])l(\p{L}{2,})(?![\p{L}\p{M}\p{N}_@])/gu, (word, rest: string, at: number) => {
    if (L_WORDS.has(word)) return word;
    if (/^(?:[bcdfghjklmnpqrstvwxz]\p{Ll}+|\p{Lu}+)$/u.test(rest)) return `I${rest}`;
    return /\p{Lu}[\p{L}\p{M}.'’-]*[^\S\r\n]+$/u.test(text.slice(Math.max(0, at - 60), at)) && isKnownName(`I${rest}`) ? `I${rest}` : word;
  });
}

/** A line that is only a long number (7+ digits) and not an amount: a phone, account or ID number
 *  whose label the OCR lost or misread. Nothing says what it is, so it is blacked out. */
export function bareNumber(text: string): boolean {
  const t = text.trim();
  return /^[\s\d+\-()/:.#]*$/.test(t) && (t.match(/\d/g) ?? []).length >= 7 && !/\d,\d{3}|\.\d{2}$/.test(t);
}

/** The text the document check reads: both readings of a line the OCR read twice, since a card's name
 *  can be right in only one of them */
export function documentText(lines: OcrLine[]): string {
  return lines.flatMap((l) => (l.alt ? [l.text, l.alt] : [l.text])).join("\n");
}

/**
 * Cloak one image. Throws when OCR fails: an image that couldn't be checked is not sent. With a
 * document check, the image's type decides first: a blocked type throws DocumentBlockedError, a
 * text-only type comes back with textOnly (the picture is not repainted, its text is cloaked).
 */
export async function cloakImage(image: Buffer, state: SwaparangState, ocr: OcrClient, textModel?: TextModelSeeder, opts: { documents?: DocumentGate } = {}): Promise<ImageResult> {
  const read = await ocr.read(image);
  const cached = read.cached === true;
  const lines = mergeRows(read.lines);
  const document = opts.documents ? await opts.documents(documentText(lines)) : undefined;
  if (document?.action === "block") throw new DocumentBlockedError(document);
  const textOnly = document?.action === "text";
  const faces: ImageEdit[] = (read.faces ?? []).map((box) => ({ box, text: null, face: true }));
  if (!lines.length) {
    const hide = faces.length > 0 && !textOnly;
    return { image: hide ? await ocr.render(image, faces, read.turn ?? 0) : image, replaced: hide ? faces.length : 0, text: "", cached, document, textOnly };
  }
  // the text model sees the whole image's text at once (names without a cue, kinds from context)
  if (textModel) await textModel([{ text: lines.map((l) => l.text).join("\n"), typed: true }], state);
  const edits: ImageEdit[] = [];
  const out: string[] = [];
  for (const line of lines) {
    const enc = await encodeText(line.text, state);
    out.push(enc.cloaked);
    const span = changedSpan(line.text, enc.cloaked);
    if (span) {
      const box = subBox(line, span.start, span.end);
      const exact = subBox(line, span.start, span.end, 0);
      edits.push({ box, text: span.text.trim() || null, slack: [exact[0] - box[0], box[2] - exact[2]] });
    }
    else if (bareNumber(line.text)) {
      edits.push({ box: subBox(line, 0, line.text.length), text: null });
      out[out.length - 1] = "[number hidden]"; // the text may go in the picture's place
    }
  }
  // An identity card that the admin lets through: a face, a signature, a QR code or a name in a script the
  // OCR can't read is not in its text. So the card is redrawn with its printed words and the stand-ins only.
  if (document && isCard(document)) {
    const shown = lines.map((l, i) => ({ box: subBox(l, 0, l.text.length), text: cardLineText(l.text, out[i], l.score) })).filter((l) => l.text);
    const text = shown.map((l) => l.text).join("\n");
    return { image: textOnly ? image : await ocr.render(image, shown, read.turn ?? 0, true), replaced: edits.length, text, cached, document, textOnly };
  }
  if (textOnly) return { image, replaced: edits.length, text: out.join("\n"), cached, document, textOnly };
  edits.push(...faces);
  if (!edits.length) return { image, replaced: 0, text: out.join("\n"), cached, document };
  return { image: await ocr.render(image, edits, read.turn ?? 0), replaced: edits.length, text: out.join("\n"), cached, document };
}

/** Told to the sender when a picture, sound or video can't be opened here, so it isn't sent, whatever the key allows */
export const UNCHECKABLE_IMAGE = "This image is a link or a file ID, so it can't be checked for personal data and wasn't sent. Attach the image itself (PNG or JPEG).";
export const UNCHECKABLE_DOCUMENT = "Only a PDF or Word document attached as a file, or plain text, can be checked for personal data. A document sent as a link or a file ID wasn't sent.";
export const UNCHECKABLE_MEDIA = "Audio, video and other media can't be checked for personal data, so the request wasn't sent. Remove it and try again.";

/** data:image/png;base64,... -> bytes and media type; null for remote URLs and non-images */
export function parseImageDataUrl(url: string): { mime: string; data: Buffer } | null {
  const m = /^data:(image\/[\w.+-]+);base64,(.*)$/s.exec(url);
  return m ? { mime: m[1], data: Buffer.from(m[2], "base64") } : null;
}
