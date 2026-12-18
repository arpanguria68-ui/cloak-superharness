# SPDX-License-Identifier: AGPL-3.0-only
"""
Swaparang OCR sidecar: reads the text in an image (with where each line sits) and paints edits over it.
Private to the compose network; the gateway decides what is personal, this service only reads and draws.

A text detector (RapidOCR: PP-OCR models on ONNX Runtime) runs first. The slant of the lines it finds
says how far the picture is turned, so a card photographed sideways, upside down or at an angle is
turned upright before it is read. OCR_ENGINE picks the readers: "mirage" (default: Cactus Mirage, to be
fine-tuned, with the detector's own reading beside it, so a line one of them misses is still found) or
"rapid" (the detector's reading only). Every line is also read by a Hindi (Devanagari) reader, which the
main ones leave out, and a face finder (YuNet) looks for people.

  POST /ocr     {"image": "<base64>"}  -> {"width", "height", "turn", "lines": [{"text", "box": [x0, y0, x1, y1], "score"}],
                                            "faces": [[x0, y0, x1, y1], ...]}
  POST /render  {"image": "<base64>", "turn": 0, "blank": false, "edits": [{"box": [x0, y0, x1, y1], "text": "stand-in" | null, "slack": [left, right]}
                                                                                            | {"box": [...], "face": true}]}
                                       -> {"image": "<base64 png>"}
  POST /crop    {"image": "<base64>", "turn": 0, "boxes": [[x0, y0, x1, y1], ...]}  -> {"crops": ["<base64 png>", ...]}
  POST /pdf     {"pdf": "<base64>"}  -> {"pages": [{"text"} | {"image"}, ...], "pictures", "forms"} (pdf_pages.py),
                                        or 422 {"reason", "error"} for a file that can't be read
  GET  /health

"turn" is how many degrees counter-clockwise bring the picture upright; width, height and every box are
those of the upright picture. Send it back with /render and /crop: edits are painted on the upright
picture and laid back at the original angle, and the rest of the image is untouched.

A line read twice with different text comes back once, with the other reading as "alt" (a likely
misread). /crop cuts lines out for Swaparang's review queue (OCR fine-tuning data); it keeps nothing.

"slack" says how much of a box is there because the gateway only estimates where a value starts and ends
in its line; that side then moves to the gap between words found in the picture, so the label beside the
value keeps all its letters.

"blank" keeps nothing of the picture: only the edits are drawn, on a plain card of its colour. For identity
cards, where a face, a signature or a QR code says who it is and no text reading can find them all.

An edit with text paints the box in the surrounding background colours and writes the stand-in in the
original ink colour, so the model reads a consistent stand-in Swaparang can restore in the reply; an edit
without text blacks the box out, and one with "face" becomes a plain grey figure. Images and text are never logged or stored.
"""
import base64, ctypes, io, json, math, os, re, subprocess, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps
from rapidocr import RapidOCR
from rapidocr.utils.process_img import get_rotate_crop_image
from rapidocr.utils.typings import LangRec, ModelType, OCRVersion

MAX_BYTES = int(os.environ.get("OCR_MAX_BYTES", 20 * 1024 * 1024))
MAX_PIXELS = int(os.environ.get("OCR_MAX_PIXELS", 40_000_000))
FONT = os.environ.get("OCR_FONT", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf")
BOLD = os.environ.get("OCR_FONT_BOLD", FONT.replace("DejaVuSans.ttf", "DejaVuSans-Bold.ttf"))
# Devanagari letters join and reorder: they need their own font, and libfribidi for Pillow to shape them
FONT_HINDI = os.environ.get("OCR_FONT_HINDI", "/usr/share/fonts/truetype/lohit-devanagari/Lohit-Devanagari.ttf")
HINDI_MODEL = os.environ.get("OCR_HINDI_MODEL", "/models/hindi.onnx")
FACE_MODEL = os.environ.get("OCR_FACE_MODEL", "/models/face.onnx")
Image.MAX_IMAGE_PIXELS = MAX_PIXELS

ENGINE = os.environ.get("OCR_ENGINE", "mirage").strip().lower()
PDF_PYTHON = os.environ.get("OCR_PDF_PYTHON", "/opt/pdf/bin/python")  # its own packages: the OCR's stay as they are
PDF_SECONDS = int(os.environ.get("OCR_PDF_SECONDS", 40))
pdf_lock = threading.Lock()  # one PDF at a time: each may use its whole memory limit
lock = threading.Lock()  # one OCR at a time: the engine uses every core it is given

# as many threads as the container has processors: more of them only wait for each other
THREADS = int(os.environ.get("OCR_THREADS", 2))
_engine = {"EngineConfig.onnxruntime.intra_op_num_threads": THREADS, "EngineConfig.onnxruntime.inter_op_num_threads": 1}
_rapid = RapidOCR(params=_engine)
_hindi = RapidOCR(params={**_engine, "Rec.model_path": HINDI_MODEL, "Rec.lang_type": LangRec.DEVANAGARI,
                          "Rec.ocr_version": OCRVersion.PPOCRV5, "Rec.model_type": ModelType.MOBILE})
cv2.setNumThreads(THREADS)
_faces = cv2.FaceDetectorYN.create(FACE_MODEL, "", (640, 640), 0.6, 0.3, 200)
DEVANAGARI = re.compile(r"[\u0900-\u097f]")


def bgr(img):
    return np.asarray(img)[:, :, ::-1]


def read_by(reader, piece):
    # every switch on every call: RapidOCR keeps the ones the last call used
    r = reader(piece, use_det=False, use_cls=False, use_rec=True, text_score=0.0)
    return ((r.txts or [""])[0] or "").strip(), float((r.scores or [0])[0] or 0)


def read_line(piece):
    """One line cut out of the picture, by both readers: text, score and the other reading. The main
    reader leaves Hindi out of what it returns, often without a sign, so every line goes to both."""
    text, score = read_by(_rapid, piece)
    hindi, sure = read_by(_hindi, piece)
    if len(DEVANAGARI.findall(hindi)) >= 2 and (sure >= 0.75 or sure > score):
        return hindi, sure, text if score >= 0.8 else ""
    return text, score, ""


def detect(img):
    """Where the lines are: their boxes, and the four corners (which carry the slant)"""
    r = _rapid(bgr(img).copy(), use_det=True, use_cls=False, use_rec=False)
    quads = [np.asarray(q, dtype=float) for q in (r.boxes if r.boxes is not None else [])]
    return [{"box": [*q.min(0).tolist(), *q.max(0).tolist()], "quad": q} for q in quads]


def read_lines(img, found):
    """The detector's lines with their text and score; a line nothing could be read in is left out"""
    a = bgr(img).copy()
    out = []
    for l in found:
        piece = get_rotate_crop_image(a, l["quad"].astype(np.float32))
        text, score, alt = read_line(piece)
        if score < 0.8:  # perhaps standing on its head: two cards in one picture, each its own way up
            flipped = read_line(cv2.rotate(piece, cv2.ROTATE_180))
            if flipped[1] > score:
                text, score, alt = flipped
        if text and score >= 0.5:
            out.append({"text": text, "score": round(score, 3), **l, **({"alt": alt} if alt else {})})
    return out


def find_faces(img):
    """Boxes around the heads in an upright picture. A photo without writing can lie on its side, so the
    picture is looked at all four ways up; once small for large faces, once large for small ones."""
    found = []
    w, h = img.size
    for quarter in range(4):
        a = np.ascontiguousarray(np.rot90(bgr(img), quarter))  # counter-clockwise
        for side in (640, 1600) if quarter == 0 and max(w, h) > 640 else (640,):
            k = min(1.0, side / max(a.shape[:2]))
            small = cv2.resize(a, None, fx=k, fy=k, interpolation=cv2.INTER_AREA) if k < 1 else a
            if min(small.shape[:2]) < 16:
                continue
            _faces.setInputSize((small.shape[1], small.shape[0]))
            _, hits = _faces.detect(small)
            for f in [] if hits is None else hits:
                if f[14] < (0.6 if quarter == 0 else 0.8):
                    continue
                x0, y0, fw, fh = (float(v) / k for v in f[:4])
                x1, y1 = x0 + fw, y0 + fh
                # hair, ears and chin as well
                x0, x1, y0, y1 = x0 - 0.3 * fw, x1 + 0.3 * fw, y0 - 0.4 * fh, y1 + 0.2 * fh
                for left in range(quarter, 0, -1):  # back a quarter at a time
                    side_w = w if left % 2 else h
                    x0, y0, x1, y1 = side_w - y1, x0, side_w - y0, x1
                found.append((float(f[14]), [max(0.0, x0), max(0.0, y0), min(float(w), x1), min(float(h), y1)]))
    kept = []
    for score, box in sorted(found, key=lambda f: -f[0]):
        if box[2] > box[0] and box[3] > box[1] and all(overlap(box, k) < 0.5 for k in kept):
            kept.append(box)
    return kept


if ENGINE == "rapid":
    read_mirage = None
else:
    import cactus
    _mirage = cactus.Mirage()

    def read_mirage(img):
        # Mirage reads a file; the copy lives only for this call. Its boxes are on a 0-1000 scale.
        with tempfile.NamedTemporaryFile(suffix=".png") as f:
            img.save(f, "PNG")
            f.flush()
            r = _mirage.describe(f.name)
        sx, sy = img.width / 1000, img.height / 1000
        lines = [{"text": t["string"], "box": [t["bbox"][0] * sx, t["bbox"][1] * sy, t["bbox"][2] * sx, t["bbox"][3] * sy], "score": t.get("score", 0)}
                 for t in (r.get("text") or []) if t.get("string", "").strip() and len(t.get("bbox") or []) == 4]
        return dedupe(lines)


def slant(found):
    """How far the lines lean, in degrees (-90 to 90, clockwise on screen), and the share of them that agree"""
    angles, weights = [], []
    for l in found:
        q = l["quad"]
        a, b = q[1] - q[0], q[2] - q[1]
        la, lb = np.hypot(*a), np.hypot(*b)
        side, short = (a, lb) if la >= lb else (b, la)
        if max(la, lb) < 1.8 * max(1, short):  # nearly square: no direction to read
            continue
        angles.append(math.degrees(math.atan2(side[1], side[0])))
        weights.append(max(la, lb))
    if not angles:
        return 0.0
    angles, weights = np.array(angles), np.array(weights)
    # the direction most of the text shares: an angle and its opposite are the same line
    gap = lambda x: np.abs((angles - x + 90) % 180 - 90)
    best = max(angles, key=lambda x: weights[gap(x) <= 6].sum())
    near = gap(best) <= 6
    off = (angles[near] - best + 90) % 180 - 90
    order = np.argsort(off)
    middle = off[order][np.searchsorted(np.cumsum(weights[near][order]), weights[near].sum() / 2)]
    return float((best + middle + 90) % 180 - 90)


def turned(img, turn, fill=None):
    """The picture turned counter-clockwise; quarter turns are exact"""
    quarter = {90: Image.Transpose.ROTATE_90, 180: Image.Transpose.ROTATE_180, 270: Image.Transpose.ROTATE_270}
    if turn == 0:
        return img
    if turn in quarter:
        return img.transpose(quarter[turn])
    return img.rotate(turn, expand=True, resample=Image.Resampling.BICUBIC, fillcolor=fill)


def upside_down(img, found):
    """Read the longest lines both ways up: text standing on its head scores lower"""
    up = down = 0.0
    wide = [l for l in found if l["box"][2] - l["box"][0] > 1.8 * (l["box"][3] - l["box"][1])]
    for n, l in enumerate(sorted(wide, key=lambda l: l["box"][0] - l["box"][2])[:8]):
        if n >= 3 and max(up, down) > 1.5 * min(up, down):  # clear already
            break
        piece = img.crop([int(v) for v in (max(0, l["box"][0] - 3), max(0, l["box"][1] - 3), l["box"][2] + 4, l["box"][3] + 4)])
        for flip in (False, True):
            text, sure, _ = read_line(bgr(piece.transpose(Image.Transpose.ROTATE_180) if flip else piece).copy())
            score = sure * min(1, len(text) / 4)
            if flip:
                down += score
            else:
                up += score
    return down > up * 1.1


def upright(img):
    """The degrees that bring the picture upright, the upright picture, and where its lines are"""
    found = detect(img)
    if not found:
        return 0, img, found
    lean = slant(found)
    turn = round(lean % 360, 1)
    nearest = round(turn / 90) * 90
    if abs(turn - nearest) < 1:  # a quarter turn, or straight enough to read as it is
        turn = nearest % 360
    out = turned(img, turn, median_colour(edge_pixels(img)))
    lines = detect(out) if turn else found
    if upside_down(out, lines):
        turn = round((turn + 180) % 360, 1)
        out = turned(img, turn, median_colour(edge_pixels(img)))
        lines = detect(out)
    return turn, out, lines


def plain(text):
    return re.sub(r"[^\w]", "", text).lower()


def combine(found, mirage):
    """Both readers' lines, each place once. The detector's boxes are tighter and it reads more values
    exactly, so its line stands and Mirage's different reading is kept as "alt"; a line only Mirage saw,
    or that the detector was unsure of, is Mirage's."""
    sure = [l for l in found if l["score"] >= 0.6]
    out = [{k: v for k, v in l.items() if k != "quad"} for l in sure]
    for m in mirage:
        x0, y0, x1, y1 = m["box"]
        area = max(1.0, (x1 - x0) * (y1 - y0))
        under = [l for l in out if min(l["box"][2], x1) > max(l["box"][0], x0) and min(l["box"][3], y1) > max(l["box"][1], y0)]
        covered = sum((min(l["box"][2], x1) - max(l["box"][0], x0)) * (min(l["box"][3], y1) - max(l["box"][1], y0)) for l in under)
        same = max(under, key=lambda l: overlap(l["box"], m["box"]), default=None)
        if covered < 0.4 * area and (same is None or overlap(same["box"], m["box"]) < 0.6):
            out.append(m)
        elif plain(m["text"]) and plain(m["text"]) not in plain(" ".join(l["text"] for l in sorted(under, key=lambda l: l["box"][0]))) and "alt" not in same:
            same["alt"] = m["text"]
    for l in found:
        if l["score"] < 0.6 and all(overlap(l["box"], k["box"]) < 0.4 for k in out):
            out.append({k: v for k, v in l.items() if k != "quad"})
    return sorted(out, key=lambda l: (l["box"][1], l["box"][0]))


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
        turn, up, found = upright(img)
        found = read_lines(up, found)
        lines = combine(found, read_mirage(up) if read_mirage else [])
        faces = find_faces(up)
    return {"width": up.width, "height": up.height, "turn": turn, "engine": ENGINE, "lines": lines, "faces": faces}


def edge_pixels(img):
    a = np.asarray(img)
    return np.concatenate([a[0], a[-1], a[:, 0], a[:, -1]])


def median_colour(pixels):
    return tuple(int(v) for v in np.median(pixels, axis=0)) if len(pixels) else (255, 255, 255)


def smooth(strip, reach):
    """Colours along one edge of a box, with letters and specks of neighbouring lines taken out"""
    n = len(strip)
    at = np.linspace(0, n - 1, max(2, min(24, n // max(1, reach) + 1)))
    knots = np.array([np.median(strip[max(0, int(c) - reach):int(c) + reach + 1], axis=0) for c in at])
    return np.stack([np.interp(np.arange(n), at, knots[:, i]) for i in range(3)], axis=1)


def background(a, x0, y0, x1, y1):
    """What the paper under a box looks like: the colours just above and below it, blended, so a tinted
    or shaded card keeps its shading"""
    h, w = a.shape[:2]
    reach = max(6, y1 - y0)
    top = smooth(np.median(a[max(0, y0 - 3):max(1, y0), x0:x1], axis=0), reach)
    low = smooth(np.median(a[min(h - 1, y1):min(h, y1 + 3) if y1 < h else h, x0:x1], axis=0), reach)
    # a heading's band or the picture's edge on one side only: take the side closest to what is between
    # the letters, instead of a blend of both
    inside = np.median(a[y0:y1, x0:x1].reshape(-1, 3), axis=0)
    dt, dl = np.abs(np.median(top, axis=0) - inside).sum(), np.abs(np.median(low, axis=0) - inside).sum()
    if min(dt, dl) > 60:  # the box reaches past a panel of another colour (a signature strip)
        top = low = np.broadcast_to(inside, top.shape)
    elif abs(dt - dl) > 60:
        top = low = top if dt < dl else low
    t = np.linspace(0, 1, y1 - y0)[:, None, None]
    return top[None] * (1 - t) + low[None] * t


def snap(a, box, slack, paper):
    """Move the estimated sides of a box to the gap between words beside the value. Where there are two
    the one furthest out is taken (cover more, not less); without a clear gap the side stays"""
    x0, y0, x1, y1 = box
    far = np.abs(a[y0:y1, x0:x1].astype(float) - paper).sum(2)
    blank = ~(far > np.quantile(far, 0.94) * 0.4).any(0)
    n, least = x1 - x0, max(2, 0.15 * (y1 - y0))
    edges = np.flatnonzero(np.diff(np.concatenate([[0], blank.astype(int), [0]])))
    gaps = [(s, e) for s, e in zip(edges[::2], edges[1::2]) if e - s >= least]
    left = [(s, e) for s, e in gaps if slack[0] > 0 and s <= 2 * slack[0] and e < n]
    right = [(s, e) for s, e in gaps if slack[1] > 0 and e >= n - 2 * slack[1] and s > 0]
    nx0 = x0 + int(left[0][1]) - 2 if left else x0
    nx1 = x0 + int(right[-1][0]) + 2 if right else x1
    return (max(x0, nx0), min(x1, nx1)) if nx1 - nx0 > 0.4 * n else (x0, x1)


def ink(a, box, paper):
    """The text colour inside a box (the pixels furthest from the paper) and how thick its strokes are,
    as a share of the box's height"""
    x0, y0, x1, y1 = box
    far = np.abs(a[y0:y1, x0:x1].astype(float) - paper).sum(2)
    cut = np.quantile(far, 0.94)
    colour = median_colour(a[y0:y1, x0:x1][far >= cut])
    on = far > cut * 0.5
    strokes = (np.diff(np.pad(on.astype(int), ((0, 0), (1, 0))), axis=1) == 1).sum()
    return colour, float(on.sum() / max(1, strokes) / (y1 - y0))


BOLD_STROKE = 0.12  # of the box height: regular faces measure under it, bold ones over


def runs(text):
    """The text in pieces of one script each: no font here has both"""
    return re.findall(r"[\u0900-\u097f\u200c\u200d]+(?:\s+[\u0900-\u097f\u200c\u200d]+)*|[^\u0900-\u097f\u200c\u200d]+", text)


def lettering(text, w, h, colour, bold):
    """The stand-in as a picture that fits w x h: as tall as the writing it replaces, narrowed up to a
    third before it is made smaller"""
    latin = BOLD if bold and os.path.exists(BOLD) else FONT
    pieces = runs(text)
    size = max(7, int(h * 0.68))
    while True:
        fonts = [ImageFont.truetype(FONT_HINDI if DEVANAGARI.search(p) else latin, size) for p in pieces]
        x, spots, boxes = 0.0, [], []
        for p, f in zip(pieces, fonts):
            l, t, r, b = f.getbbox(p, anchor="ls")
            spots.append(x)
            boxes.append((x + l, t, x + r, b))
            x += f.getlength(p)
        l, t, r, b = min(v[0] for v in boxes), min(v[1] for v in boxes), max(v[2] for v in boxes), max(v[3] for v in boxes)
        if size <= 7 or ((r - l) * 0.67 <= w and b - t <= h):
            break
        size -= 1
    up, down = max(f.getmetrics()[0] for f in fonts), max(f.getmetrics()[1] for f in fonts)
    base, tall = max(up, math.ceil(-t)), max(up, math.ceil(-t)) + max(down, math.ceil(b))
    pic = Image.new("L", (max(1, math.ceil(r - l) + 2), tall), 0)
    draw = ImageDraw.Draw(pic)
    for p, f, at in zip(pieces, fonts, spots):
        heavy = 1 if bold and DEVANAGARI.search(p) and size >= 16 else 0  # the Hindi font has no bold
        draw.text((at + 1 - l, base), p, font=f, fill=255, anchor="ls", stroke_width=heavy)
    if pic.width > w:
        pic = pic.resize((max(1, w), tall), Image.Resampling.LANCZOS)
    return pic, base + (t + b) / 2


def hide_face(img, box):
    """A plain grey head and shoulders in place of a face: nothing of it is left to sharpen or undo"""
    x0, y0, x1, y1 = box
    w, h = x1 - x0, y1 - y0
    patch = Image.new("RGB", (w, h), (205, 208, 212))
    draw = ImageDraw.Draw(patch)
    draw.ellipse((w * 0.28, h * 0.14, w * 0.72, h * 0.62), fill=(150, 155, 162))
    draw.ellipse((w * 0.08, h * 0.68, w * 0.92, h * 1.5), fill=(150, 155, 162))
    img.paste(patch, (x0, y0))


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


def paint(img: Image.Image, edits):
    """The edits on an upright picture, and a mask of what was painted"""
    mask = Image.new("L", img.size, 0)
    w, h = img.size
    before = np.asarray(img).copy()  # colours come from the picture as it was, not from earlier edits
    for e in sorted(edits, key=lambda e: e.get("face") is True):  # faces last: no other edit draws over them
        x0, y0, x1, y1 = (int(round(v)) for v in e["box"])
        x0, y0, x1, y1 = max(0, x0), max(0, y0), min(w, x1), min(h, y1)
        if x1 <= x0 or y1 <= y0:
            continue
        text = e.get("text")
        if e.get("face") is True:
            mask.paste(255, (x0, y0, x1, y1))
            hide_face(img, (x0, y0, x1, y1))
            continue
        if not text:
            mask.paste(255, (x0, y0, x1, y1))
            img.paste((0, 0, 0), (x0, y0, x1, y1))
            continue
        paper = background(before, x0, y0, x1, y1)
        slack = e.get("slack") or (0, 0)
        if max(slack) > 0:
            nx0, nx1 = snap(before, (x0, y0, x1, y1), slack, paper)
            paper, x0, x1 = paper[:, nx0 - x0:nx1 - x0], nx0, nx1
        colour, share = ink(before, (x0, y0, x1, y1), paper)
        mask.paste(255, (x0, y0, x1, y1))
        patch = Image.fromarray(np.clip(paper, 0, 255).astype(np.uint8))
        bw, bh = x1 - x0, y1 - y0
        side = bh > 1.8 * bw and len(text) > 2  # a line that runs down the picture
        pic, middle = lettering(text, bh if side else bw, bw if side else bh, colour, share > BOLD_STROKE)
        if side:
            pic = pic.transpose(Image.Transpose.ROTATE_270)
            patch.paste(colour, (int(bw / 2 - (pic.width - middle)), 0), pic)
        else:
            patch.paste(colour, (0, int(bh / 2 - middle)), pic)
        img.paste(patch, (x0, y0))
    return img, mask


def redraw(img: Image.Image, edits):
    """Only the edits, on a plain card: not one pixel of the picture is carried over"""
    a = np.asarray(img)
    w, h = img.size
    boxes = [(max(0, int(e["box"][0])), max(0, int(e["box"][1])), min(w, int(e["box"][2])), min(h, int(e["box"][3]))) for e in edits]
    boxes = [b if b[2] > b[0] and b[3] > b[1] else None for b in boxes]
    papers = [np.median(a[b[1]:b[3], b[0]:b[2]].reshape(-1, 3), axis=0) for b in boxes if b]
    card = tuple(int(v) for v in np.median(papers, axis=0)) if papers else (230, 230, 230)
    out = Image.new("RGB", img.size, card)
    for e, b in zip(edits, boxes):
        if not b or not e.get("text"):
            continue
        x0, y0, x1, y1 = b
        colour, stroke = ink(a, b, background(a, *b))
        if sum(abs(colour[i] - card[i]) for i in range(3)) < 200:
            colour = (20, 20, 20) if sum(card) > 380 else (240, 240, 240)
        pic, middle = lettering(e["text"], x1 - x0, y1 - y0, colour, stroke > BOLD_STROKE)
        out.paste(colour, (x0, int((y0 + y1) / 2 - middle)), pic)
    return out, card


def render(img: Image.Image, edits, turn=0, blank=False):
    if blank:
        up, card = redraw(turned(img, turn, median_colour(edge_pixels(img))), edits)
        up = turned(up, (360 - turn) % 360, card)
        left, top = (up.width - img.width) // 2, (up.height - img.height) // 2
        img = up.crop((left, top, left + img.width, top + img.height))
    elif turn:
        up, mask = paint(turned(img, turn, median_colour(edge_pixels(img))).copy(), edits)
        # back to the angle it was sent at; only the painted places change
        back = (360 - turn) % 360
        up, mask = turned(up, back), turned(mask, back)
        left, top = (up.width - img.width) // 2, (up.height - img.height) // 2
        at = (left, top, left + img.width, top + img.height)
        img = Image.composite(up.crop(at), img, mask.crop(at))
    else:
        img, _ = paint(img, edits)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return base64.b64encode(buf.getvalue()).decode()


def pdf_pages(raw):
    """The PDF's pages, read by pdf_pages.py in a process that is stopped when it takes too long"""
    if len(raw) > MAX_BYTES:
        return {"reason": "large", "error": f"it is larger than {MAX_BYTES // (1024 * 1024)} MB"}
    with pdf_lock:
        try:
            script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pdf_pages.py")
            r = subprocess.run([PDF_PYTHON, "-I", script], input=raw, capture_output=True, timeout=PDF_SECONDS)
        except subprocess.TimeoutExpired:
            return {"reason": "slow", "error": "reading it took too long"}
    try:
        return json.loads(r.stdout) if r.returncode == 0 else {"reason": "damaged", "error": "its pages can't be read"}
    except ValueError:
        return {"reason": "damaged", "error": "its pages can't be read"}


def give_back():
    """Return freed memory to the system. Every picture is another size, and the holes they leave in the
    heap added up to the container's whole limit after a few hundred"""
    try:
        ctypes.CDLL(None).malloc_trim(0)
    except (AttributeError, OSError, TypeError):  # not glibc
        pass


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
            self.work()
        finally:
            give_back()

    def work(self):
        try:
            n = int(self.headers.get("content-length", 0))
            if n > MAX_BYTES * 2:
                return self.reply(413, {"error": "request too large"})
            body = json.loads(self.rfile.read(n))
            if self.path == "/pdf":
                got = pdf_pages(base64.b64decode(body["pdf"], validate=False))
                return self.reply(422 if "reason" in got else 200, got)
            img = load(body["image"])
            turn = float(body.get("turn") or 0) % 360
            if self.path == "/ocr":
                return self.reply(200, ocr(img))
            if self.path == "/render":
                return self.reply(200, {"image": render(img, body.get("edits", []), turn, body.get("blank") is True), "blank": body.get("blank") is True})
            if self.path == "/crop":
                return self.reply(200, {"crops": crop(turned(img, turn), body.get("boxes", []))})
            self.reply(404, {"error": "not found"})
        except Exception as e:  # message only: never the image or its text
            self.reply(400, {"error": type(e).__name__ + ": " + str(e)[:200]})


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8090))
    ocr(Image.new("RGB", (64, 32), "white"))  # load the models before the first request
    print(f"[ocr] {ENGINE} listening on {port}", file=sys.stderr, flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
