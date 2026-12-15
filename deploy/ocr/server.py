# SPDX-License-Identifier: AGPL-3.0-only
"""
Swaparang OCR sidecar: reads the text in an image (with where each line sits) and paints edits over it.
Private to the compose network; the gateway decides what is personal, this service only reads and draws.

OCR_ENGINE picks the reader: "mirage" (default: Cactus Mirage, 22 MB, about 0.7 s an image, to be
fine-tuned) or "rapid" (RapidOCR: PP-OCR models on ONNX Runtime; read more values exactly in our bench,
slower). Both give line text and a pixel box.

  POST /ocr     {"image": "<base64>"}                          -> {"width", "height", "lines": [{"text", "box": [x0, y0, x1, y1], "score"}]}
  POST /render  {"image": "<base64>", "edits": [{"box": [x0, y0, x1, y1], "text": "stand-in" | null}]}
                                                               -> {"image": "<base64 png>"}
  POST /crop    {"image": "<base64>", "boxes": [[x0, y0, x1, y1], ...]}  -> {"crops": ["<base64 png>", ...]}
  GET  /health

A line Mirage read twice with different text comes back once, with the other reading as "alt" (a
likely misread). /crop cuts lines out for Swaparang's review queue (OCR fine-tuning data); it keeps nothing.

An edit with text paints the box in the surrounding background colour and writes the stand-in in the
original ink colour, so the model reads a consistent stand-in Swaparang can restore in the reply; an edit
without text blacks the box out. Images and text are never logged or stored.
"""
import base64, io, json, os, statistics, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import Image, ImageDraw, ImageFont, ImageOps

MAX_BYTES = int(os.environ.get("OCR_MAX_BYTES", 20 * 1024 * 1024))
MAX_PIXELS = int(os.environ.get("OCR_MAX_PIXELS", 40_000_000))
FONT = os.environ.get("OCR_FONT", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf")
Image.MAX_IMAGE_PIXELS = MAX_PIXELS

ENGINE = os.environ.get("OCR_ENGINE", "mirage").strip().lower()
lock = threading.Lock()  # one OCR at a time: the engine uses every core it is given

if ENGINE == "rapid":
    from rapidocr import RapidOCR
    _rapid = RapidOCR()

    def read_lines(img):
        import numpy as np
        r = _rapid(np.asarray(img)[:, :, ::-1])  # RGB -> BGR
        out = []
        for quad, text, score in zip(r.boxes if r.boxes is not None else [], r.txts or [], r.scores or []):
            xs = [float(p[0]) for p in quad]
            ys = [float(p[1]) for p in quad]
            out.append({"text": text, "box": [min(xs), min(ys), max(xs), max(ys)], "score": round(float(score), 3)})
        return out
else:
    import cactus
    _mirage = cactus.Mirage()

    def read_lines(img):
        # Mirage reads a file; the copy lives only for this call. Its boxes are on a 0-1000 scale.
        with tempfile.NamedTemporaryFile(suffix=".png") as f:
            img.save(f, "PNG")
            f.flush()
            r = _mirage.describe(f.name)
        sx, sy = img.width / 1000, img.height / 1000
        lines = [{"text": t["string"], "box": [t["bbox"][0] * sx, t["bbox"][1] * sy, t["bbox"][2] * sx, t["bbox"][3] * sy], "score": t.get("score", 0)}
                 for t in (r.get("text") or []) if t.get("string", "").strip() and len(t.get("bbox") or []) == 4]
        return dedupe(lines)


def overlap(a, b):
    """Share of the smaller box covered by the other"""
    w = min(a[2], b[2]) - max(a[0], b[0])
    h = min(a[3], b[3]) - max(a[1], b[1])
    if w <= 0 or h <= 0:
        return 0.0
    small = min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]))
    return w * h / small if small > 0 else 0.0


def dedupe(lines):
    """Mirage can read one line twice ("Rohit Venkataramar", "Rohit Venkataraman"): keep the longer
    reading of boxes that mostly cover each other, so each place is painted once"""
    kept = []
    for l in sorted(lines, key=lambda l: (-len(l["text"]), -l["score"])):
        same = next((k for k in kept if overlap(l["box"], k["box"]) >= 0.6), None)
        if same is None:
            kept.append(l)
        elif l["text"].strip() != same["text"].strip() and "alt" not in same:
            same["alt"] = l["text"]
    return sorted(kept, key=lambda l: (l["box"][1], l["box"][0]))


def load(b64: str) -> Image.Image:
    raw = base64.b64decode(b64, validate=False)
    if len(raw) > MAX_BYTES:
        raise ValueError(f"image larger than {MAX_BYTES} bytes")
    img = Image.open(io.BytesIO(raw))
    img = ImageOps.exif_transpose(img)  # phone photos: read them the way they are shown
    return img.convert("RGB")


def ocr(img: Image.Image):
    with lock:
        lines = read_lines(img)
    return {"width": img.width, "height": img.height, "engine": ENGINE, "lines": lines}


def ring(img, x0, y0, x1, y1, pad=3):
    """Pixels just outside a box: the paper or screen the text sits on"""
    px = img.load()
    w, h = img.size
    out = []
    for x in range(max(0, x0 - pad), min(w, x1 + pad)):
        for y in (max(0, y0 - pad), min(h - 1, y1 + pad - 1)):
            out.append(px[x, y])
    for y in range(max(0, y0 - pad), min(h, y1 + pad)):
        for x in (max(0, x0 - pad), min(w - 1, x1 + pad - 1)):
            out.append(px[x, y])
    return out


def median_colour(pixels):
    return tuple(int(statistics.median(c[i] for c in pixels)) for i in range(3)) if pixels else (255, 255, 255)


def ink(img, box, bg):
    """The text colour inside a box: the pixels furthest from the background"""
    px = img.load()
    x0, y0, x1, y1 = box
    far = []
    for y in range(y0, y1, max(1, (y1 - y0) // 12)):
        for x in range(x0, x1, max(1, (x1 - x0) // 40)):
            c = px[x, y]
            far.append((sum(abs(c[i] - bg[i]) for i in range(3)), c))
    far.sort(reverse=True)
    top = [c for _, c in far[: max(1, len(far) // 10)]]
    return median_colour(top) if top else (0, 0, 0)


def fit(text, w, h):
    size = max(6, int(h * 0.8))
    while size > 6:
        f = ImageFont.truetype(FONT, size)
        l, t, r, b = f.getbbox(text)
        if r - l <= w and b - t <= h:
            return f
        size -= 1
    return ImageFont.truetype(FONT, 6)


def crop(img: Image.Image, boxes, pad=4):
    w, h = img.size
    out = []
    for b in boxes[:20]:
        x0, y0, x1, y1 = (int(round(v)) for v in b)
        x0, y0, x1, y1 = max(0, x0 - pad), max(0, y0 - pad), min(w, x1 + pad), min(h, y1 + pad)
        if x1 <= x0 or y1 <= y0:
            out.append("")
            continue
        buf = io.BytesIO()
        img.crop((x0, y0, x1, y1)).save(buf, "PNG", optimize=True)
        out.append(base64.b64encode(buf.getvalue()).decode())
    return out


def render(img: Image.Image, edits):
    d = ImageDraw.Draw(img)
    w, h = img.size
    for e in edits:
        x0, y0, x1, y1 = (int(round(v)) for v in e["box"])
        x0, y0, x1, y1 = max(0, x0), max(0, y0), min(w, x1), min(h, y1)
        if x1 <= x0 or y1 <= y0:
            continue
        text = e.get("text")
        if not text:
            d.rectangle([x0, y0, x1, y1], fill=(0, 0, 0))
            continue
        bg = median_colour(ring(img, x0, y0, x1, y1))
        fg = ink(img, (x0, y0, x1, y1), bg)
        d.rectangle([x0, y0, x1, y1], fill=bg)
        f = fit(text, x1 - x0, y1 - y0)
        l, t, r, b = f.getbbox(text)
        d.text((x0 - l, y0 + (y1 - y0 - (b - t)) / 2 - t), text, font=f, fill=fg)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return base64.b64encode(buf.getvalue()).decode()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # no request log: paths only, but keep the sidecar silent
        pass

    def reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.reply(200, {"ok": True}) if self.path == "/health" else self.reply(404, {"error": "not found"})

    def do_POST(self):
        try:
            n = int(self.headers.get("content-length", 0))
            if n > MAX_BYTES * 2:
                return self.reply(413, {"error": "request too large"})
            body = json.loads(self.rfile.read(n))
            img = load(body["image"])
            if self.path == "/ocr":
                return self.reply(200, ocr(img))
            if self.path == "/render":
                return self.reply(200, {"image": render(img, body.get("edits", []))})
            if self.path == "/crop":
                return self.reply(200, {"crops": crop(img, body.get("boxes", []))})
            self.reply(404, {"error": "not found"})
        except Exception as e:  # message only: never the image or its text
            self.reply(400, {"error": type(e).__name__ + ": " + str(e)[:200]})


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8090))
    read_lines(Image.new("RGB", (64, 32), "white"))  # load the model before the first request
    print(f"[ocr] {ENGINE} listening on {port}", file=sys.stderr, flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
