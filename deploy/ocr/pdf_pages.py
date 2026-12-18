# SPDX-License-Identifier: AGPL-3.0-only
"""
Reads one PDF (bytes on stdin) and writes its pages as JSON on stdout. Run by server.py in a process of its
own, with limits on time and memory: a PDF is somebody else's file, and a broken or hostile one must not
take the OCR service down. Opens nothing but the bytes it is given, and stores nothing.

  {"pages": [{"text": "..."} | {"image": "<base64 jpeg>"}, ...], "pictures": bool, "forms": bool}

MarkItDown (Microsoft, MIT) reads each page that has text, tables included. A page whose words are in a
picture is a scan: it comes back as a picture for the OCR. "pictures" says a text page also shows pictures, "forms" that
the file has fill-in fields; neither is in the text.
"""
import base64, io, json, os, re, sys

MAX_PAGES = int(os.environ.get("OCR_PDF_PAGES", 100))
MAX_SCANS = int(os.environ.get("OCR_PDF_SCANS", 6))  # each takes 5 to 9 seconds on a small server
LONG_SIDE = 2200  # pixels of a scanned page's longer side: small print stays readable

try:
    import resource  # not on Windows, where only tests run this
    memory = int(os.environ.get("OCR_PDF_MEMORY_MB", 1024)) * 1024 * 1024
    resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
except ImportError:
    pass

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c
from markitdown import StreamInfo
from markitdown.converters import PdfConverter


def stop(reason, error):
    json.dump({"reason": reason, "error": error}, sys.stdout)
    sys.exit(0)


def picture_share(page):
    """How much of the page its largest picture covers"""
    w, h = page.get_size()
    best = 0.0
    for o in page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_IMAGE], max_depth=4):
        l, b, r, t = o.get_bounds()
        best = max(best, max(0, min(r, w) - max(l, 0)) * max(0, min(t, h) - max(b, 0)) / max(1, w * h))
    return best


def picture(page):
    w, h = page.get_size()
    shot = page.render(scale=min(200 / 72, LONG_SIDE / max(1, w, h))).to_pil().convert("RGB")
    buf = io.BytesIO()
    shot.save(buf, "JPEG", quality=92)
    return base64.b64encode(buf.getvalue()).decode()


def markdown(doc, i):
    """One page through MarkItDown, so the pages keep their order and each can be checked on its own"""
    one = pdfium.PdfDocument.new()
    one.import_pages(doc, [i])
    buf = io.BytesIO()
    one.save(buf)
    one.close()
    buf.seek(0)
    text, unknown = re.subn(r"\(cid:\d+\)", "", PdfConverter().convert(buf, StreamInfo(extension=".pdf", mimetype="application/pdf")).markdown)
    return text.strip(), unknown  # letters the file gives no meaning for


def main():
    try:
        doc = pdfium.PdfDocument(sys.stdin.buffer.read())
    except pdfium.PdfiumError as e:
        if "password" in str(e).lower():
            stop("locked", "it is locked with a password")
        stop("damaged", "it is damaged or not a PDF")
    if len(doc) > MAX_PAGES:
        stop("long", f"it has {len(doc)} pages and {MAX_PAGES} is the most")
    pages, pictures, scans = [], False, 0
    for i in range(len(doc)):
        page = doc[i]
        share = picture_share(page)
        text, unknown = markdown(doc, i)
        letters = len(re.sub(r"\W", "", text))
        shapes = sum(1 for _ in page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_PATH], max_depth=4))
        # no text, or so little that the words must be in a picture or drawn as shapes; a full-page picture
        # with a caption; letters without a meaning
        if (letters < 80 and (share > 0.1 or shapes > 200)) or (share > 0.5 and letters < 400) or unknown > letters or (not letters and (share or shapes)):
            scans += 1
            if scans > MAX_SCANS:
                stop("scans", f"it has more than {MAX_SCANS} scanned pages")
            pages.append({"image": picture(page)})
        else:
            pictures = pictures or share > 0.02
            pages.append({"text": text})
    json.dump({"pages": pages, "pictures": pictures, "forms": doc.get_formtype() != pdfium_c.FORMTYPE_NONE}, sys.stdout)


if __name__ == "__main__":
    main()
