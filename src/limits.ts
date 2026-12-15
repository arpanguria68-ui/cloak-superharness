// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Cloaking runs on the one thread that serves everybody. Long text is worked on in sections with a pause
 * between them (encoder.ts), and one request can hold only so much text.
 */

/** Let other requests run */
export const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

const DEFAULT_MAX_TEXT = 2_000_000;

/** Most characters of text in one request (SWAPARANG_MAX_TEXT_CHARS). Images and spreadsheets have their own limits. */
export function maxTextChars(): number {
  const n = Number(process.env.SWAPARANG_MAX_TEXT_CHARS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_TEXT;
}

/** What to tell the person when there is too much text; null when it fits */
export function tooMuchText(chars: number): string | null {
  const max = maxTextChars();
  if (chars <= max) return null;
  return `This request holds ${chars.toLocaleString("en-US")} characters of text; the limit is ${max.toLocaleString("en-US")}. Send less at once, or start a new chat. It was not sent.`;
}
