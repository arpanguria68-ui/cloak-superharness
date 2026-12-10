// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Images through the gateway: read the text in an image (OCR sidecar, deploy/ocr), find personal
 * values with the same rules, vault and text model as typed text, and paint each one's stand-in over
 * it. The model reads "Name: Ritvik Garg" where the image said the real name, and the reply is
 * decoded like any other, so stand-ins in images and in text stay one person.
 *
 * Only text is handled: faces, signatures and photos on an ID card are not detected. A key still has
 * to allow images; with OCR set up those images are cloaked instead of passed through unchanged.
 */
import type { CloakState } from "./cache.js";
import { encodeText } from "./encoder.js";
import type { TextModelSeeder } from "./text-model.js";

export interface OcrLine {
  text: string;
  /** x0, y0, x1, y1 in image pixels */
  box: [number, number, number, number];
  score?: number;
}

export interface ImageEdit {
  box: [number, number, number, number];
  /** stand-in to paint; null blacks the box out */
  text: string | null;
}

export interface OcrClient {
  read(image: Buffer): Promise<{ width: number; height: number; lines: OcrLine[] }>;
  render(image: Buffer, edits: ImageEdit[]): Promise<Buffer>;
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
      return { width: Number(j.width), height: Number(j.height), lines: (j.lines as OcrLine[]) ?? [] };
    },
    async render(image, edits) {
      const j = await post("/render", { image: image.toString("base64"), edits });
      return Buffer.from(String(j.image ?? ""), "base64");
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
  while (p > 0 && /[\p{L}\p{N}@._%+-]/u.test(real[p - 1])) p--;
  while (s > 0 && /[\p{L}\p{N}@._%+-]/u.test(real[real.length - s])) s--;
  return { start: p, end: real.length - s, text: cloaked.slice(p, cloaked.length - s) };
}

/** Box of characters start..end of a line, by their share of its width, padded so edges are covered */
export function subBox(line: OcrLine, start: number, end: number, pad = 1.3): [number, number, number, number] {
  const [x0, y0, x1, y1] = line.box;
  const n = Math.max(1, line.text.length);
  const cw = (x1 - x0) / n;
  const a = start === 0 ? x0 - 2 : x0 + (start - pad) * cw;
  const b = end >= n ? x1 + 2 : x0 + (end + pad) * cw;
  const ph = (y1 - y0) * 0.12;
  return [Math.max(x0 - 2, a), y0 - ph, Math.min(x1 + 2, b), y1 + ph];
}

export interface ImageResult {
  image: Buffer;
  /** values painted over */
  replaced: number;
  /** the image's text as the model will read it (stand-ins), for the trace */
  text: string;
}

/** Cloak one image. Throws when OCR fails: an image that couldn't be checked is not sent. */
export async function cloakImage(image: Buffer, state: CloakState, ocr: OcrClient, textModel?: TextModelSeeder): Promise<ImageResult> {
  const { lines } = await ocr.read(image);
  if (!lines.length) return { image, replaced: 0, text: "" };
  // the text model sees the whole image's text at once (names without a cue, kinds from context)
  if (textModel) await textModel([{ text: lines.map((l) => l.text).join("\n"), typed: true }], state);
  const edits: ImageEdit[] = [];
  const out: string[] = [];
  for (const line of lines) {
    const enc = await encodeText(line.text, state);
    out.push(enc.cloaked);
    const span = changedSpan(line.text, enc.cloaked);
    if (span) edits.push({ box: subBox(line, span.start, span.end), text: span.text.trim() || null });
  }
  if (!edits.length) return { image, replaced: 0, text: out.join("\n") };
  return { image: await ocr.render(image, edits), replaced: edits.length, text: out.join("\n") };
}

/** data:image/png;base64,... -> bytes and media type; null for remote URLs and non-images */
export function parseImageDataUrl(url: string): { mime: string; data: Buffer } | null {
  const m = /^data:(image\/[\w.+-]+);base64,(.*)$/s.exec(url);
  return m ? { mime: m[1], data: Buffer.from(m[2], "base64") } : null;
}
