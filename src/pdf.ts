// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A PDF attached to a chat: its text is sent in its place, never the file.
 *
 * The OCR sidecar reads the pages (MarkItDown for text and tables; a scanned page comes back as a picture,
 * which the same OCR as for images reads). Every page goes through the document rules, so a passport on
 * page 7 stops the request like a picture of one does. What is left is text like any other attached
 * text: the caller puts it in the message, where guardrails, masking and the reply check see it.
 */
import { bareNumber, documentText, mergeRows, type OcrClient } from "./image-cloak.js";
import { CARDS, type DocDecision, type DocumentGate, type GateOptions } from "./documents.js";

export class PdfError extends Error {
  constructor(public status: number, message: string, public code: string) {
    super(message);
  }
}

export const isPdf = (file: Buffer, name = "", mime = ""): boolean => file.subarray(0, 1024).includes("%PDF-") || /\.pdf$/i.test(name) || /^application\/(?:x-)?pdf\b/i.test(mime);

export interface PdfText {
  text: string;
  /** something on its pages is not in the text: pictures, scans, form fields */
  visuals: boolean;
}

/** The PDF's own text, still with real values. Throws PdfError when it can't be read or may not be sent. */
export async function pdfText(file: Buffer, name: string, opts: { ocr?: OcrClient; documents?: DocumentGate; allowScans?: boolean }): Promise<PdfText> {
  const { ocr, documents } = opts;
  if (!ocr?.pdf) throw new PdfError(415, "PDFs can't be checked for personal data on this server (it has no OCR service), so the request wasn't sent. Paste the text instead.", "unsupported_file_type");
  const unavailable = (e: unknown) => new PdfError(503, `Couldn't check a PDF for personal data, so the request wasn't sent: ${(e as Error).message}`, "ocr_unavailable");
  const read = await ocr.pdf(file).catch((e) => { throw unavailable(e); });
  if (read.refused) throw new PdfError(400, `This PDF wasn't sent: ${read.refused}.`, "pdf_unreadable");
  if (!opts.allowScans && read.pages.some((p) => p.image)) throw new PdfError(400, "This PDF has scanned pages, and this key doesn't accept images. An admin can create a key that allows them.", "media_not_allowed");

  const refuse = (d: DocDecision, page?: number): never => {
    const why = (d.message ?? "").replace(/^This image\b/, "This PDF").replace(/\bimages can't/i, "documents can't").replace(/^Images that look/, "Documents that look");
    throw new PdfError(d.retry ? 503 : 422, page ? `Page ${page} of the PDF: ${why}` : why, d.retry ? "document_check_unavailable" : "document_blocked");
  };
  const check = async (text: string, page?: number, how?: GateOptions) => {
    if (!documents || !text.trim()) return;
    const d = await documents(text, how);
    if (d.action === "block") refuse(d, page);
    // an admin may allow a card: a picture of one is redrawn with its printed words only, which a PDF's text can't be
    if (!d.unsure && CARDS.has(d.document.type)) refuse({ ...d, message: `${d.document.label} images can't be sent inside a PDF. Attach the card as an image.` }, page);
  };

  const texts: string[] = [];
  const several = read.pages.length > 1;
  for (const [i, p] of read.pages.entries()) {
    if (p.image) {
      const scan = await ocr.read(p.image).catch((e) => { throw unavailable(e); });
      const lines = mergeRows(scan.lines);
      await check(documentText(lines), several ? i + 1 : undefined);
      texts.push(lines.map((l) => (bareNumber(l.text) ? "[number hidden]" : l.text)).join("\n"));
    } else {
      // the clear signs on every page; the local model is asked once, about the whole file
      if (several) await check(p.text ?? "", i + 1, { quick: true, cards: "clear" });
      texts.push(p.text ?? "");
    }
  }
  if (read.pages.some((p) => !p.image)) await check(texts.join("\n"), undefined, { cards: several ? "none" : "clear" });

  const scans = read.pages.some((p) => p.image);
  const left = [read.pictures && "pictures", scans && "the scans themselves", read.forms && "filled-in form fields"].filter(Boolean).join(", ");
  const head = `[Attached PDF: ${name || "document.pdf"}. Only its text was shared${left ? `, not ${left}` : ""}.]`;
  const body = several ? texts.map((t, i) => `[Page ${i + 1}]\n${t.trim() || "(no text)"}`).join("\n\n") : texts[0]?.trim() || "(no readable text)";
  return { text: `${head}\n${body}`, visuals: read.pictures || scans || read.forms };
}
