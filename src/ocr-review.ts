// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Image lines the OCR may have misread, kept in the review queue so an admin can type what they
 * really say: line images plus true text are the data for fine-tuning the reader (Mirage).
 *
 * A line is kept when:
 *  - its score is under the engine's cutoff (Mirage scores even clean text 0.3 to 0.5, RapidOCR
 *    above 0.9, so each engine has its own; SWAPARANG_REVIEW_OCR_SCORE sets one for all)
 *  - the OCR read the same place twice with different text (it was not sure what it saw)
 *  - it is only a long number: the label next to it was lost or misread
 * At most a few lines an image, cut out after the reply is on its way (never slows a request).
 */
import { bareNumber, type OcrClient, type OcrLine } from "./image-cloak.js";
import type { OcrWhy, ReviewQueue } from "./review-queue.js";

export const DEFAULT_CUTOFF: Record<string, number> = { mirage: 0.3, rapid: 0.85 };

export interface MisreadOptions {
  /** score under which a line is kept (default per engine) */
  cutoff?: number;
  /** lines kept per image (default 3) */
  perImage?: number;
}

/** the lines worth a second look, most doubtful first */
export function misreadSuspects(lines: OcrLine[], engine = "mirage", opts: MisreadOptions = {}): { line: OcrLine; why: OcrWhy }[] {
  const cutoff = opts.cutoff ?? DEFAULT_CUTOFF[engine] ?? 0.5;
  const out: { line: OcrLine; why: OcrWhy; rank: number }[] = [];
  for (const line of lines) {
    if (!line.text.trim()) continue;
    if (line.alt && line.alt.trim() !== line.text.trim()) out.push({ line, why: "two-readings", rank: 0 });
    else if (typeof line.score === "number" && line.score > 0 && line.score < cutoff) out.push({ line, why: "low-score", rank: 1 + line.score });
    else if (bareNumber(line.text)) out.push({ line, why: "no-label", rank: 3 });
  }
  return out.sort((a, b) => a.rank - b.rank).slice(0, opts.perImage ?? 3).map(({ line, why }) => ({ line, why }));
}

/** the OCR client, with doubtful lines sent to the review queue as they are read */
export function withMisreadCapture(client: OcrClient, queue: ReviewQueue, opts: MisreadOptions = {}): OcrClient {
  if (!client.crop) return client;
  const capture = async (image: Buffer, lines: OcrLine[], engine: string, turn?: number) => {
    const picks = misreadSuspects(lines, engine, opts);
    if (!picks.length) return;
    const crops = await client.crop!(image, picks.map((p) => p.line.box), turn);
    picks.forEach((p, k) => {
      if (crops[k]) queue.addOcr({ read: p.line.text, crop: crops[k], engine, score: p.line.score, why: p.why, alt: p.line.alt });
    });
  };
  return {
    ...client,
    async read(image) {
      const r = await client.read(image);
      // a copy of the lines: the caller may change its own
      const lines = r.lines.map((l) => ({ ...l, box: [...l.box] as OcrLine["box"] }));
      void capture(image, lines, r.engine ?? "mirage", r.turn).catch(() => undefined);
      return r;
    }
  };
}

/** options from the environment; undefined = OCR capture off (SWAPARANG_REVIEW_OCR=0) */
export function misreadOptionsFromEnv(env = process.env): MisreadOptions | undefined {
  if (/^(0|false|no|off)$/i.test(env.SWAPARANG_REVIEW_OCR ?? "")) return undefined;
  const cutoff = Number(env.SWAPARANG_REVIEW_OCR_SCORE);
  const perImage = Number(env.SWAPARANG_REVIEW_OCR_PER_IMAGE);
  return {
    ...(env.SWAPARANG_REVIEW_OCR_SCORE && cutoff >= 0 && cutoff <= 1 ? { cutoff } : {}),
    ...(perImage >= 1 ? { perImage: Math.min(10, Math.floor(perImage)) } : {})
  };
}
