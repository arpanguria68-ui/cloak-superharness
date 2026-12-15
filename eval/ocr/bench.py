# OCR bench for Swaparang: can an engine read the personal values in an image exactly?
#   python bench.py <engine> <image-dir>      engine: paddle-mobile | paddle-server | rapid | mirage | mirage-probe
# Scores per image: values read exactly (what Swaparang needs to cloak them), values read ignoring spaces
# and punctuation, word recall over all lines, seconds per image (warm), plus model load time.
import json, os, re, sys, time, resource

engine, d = sys.argv[1], sys.argv[2]
truth = json.load(open(os.path.join(d, "truth.json")))
norm = lambda s: re.sub(r"\s+", " ", s.lower()).strip()
loose = lambda s: re.sub(r"[^a-z0-9@]", "", s.lower())


def strings(x, seen=None):
    """Every string inside a result of unknown shape (dicts, lists, objects)."""
    seen = seen if seen is not None else set()
    if id(x) in seen:
        return []
    seen.add(id(x))
    if isinstance(x, str):
        return [x]
    if isinstance(x, dict):
        return [s for v in x.values() for s in strings(v, seen)]
    if isinstance(x, (list, tuple)):
        return [s for v in x for s in strings(v, seen)]
    for attr in ("to_dict", "model_dump", "dict"):
        if hasattr(x, attr):
            try:
                return strings(getattr(x, attr)(), seen)
            except Exception:
                pass
    if hasattr(x, "__dict__"):
        return strings(vars(x), seen)
    return []


t0 = time.time()
if engine.startswith("paddle"):
    from paddleocr import PaddleOCR
    size = engine.split("-")[1]
    ocr = PaddleOCR(text_detection_model_name=f"PP-OCRv5_{size}_det", text_recognition_model_name=f"PP-OCRv5_{size}_rec",
                    use_doc_orientation_classify=False, use_doc_unwarping=False, use_textline_orientation=False,
                    enable_mkldnn=False)  # oneDNN segfaults on ARM
    def read(p):
        r = ocr.predict(p)[0]
        return list(r["rec_texts"])
elif engine == "rapid":
    # the PP-OCR models on ONNX Runtime (no PaddlePaddle)
    from rapidocr import RapidOCR
    ocr = RapidOCR()
    def read(p):
        r = ocr(p)
        return list(r.txts or [])
else:
    import cactus
    m = cactus.Mirage()
    def read(p):
        r = m.describe(p)
        if engine == "mirage-probe":
            print(type(r), repr(r)[:3000])
        return [t["string"] for t in r.get("text", [])] if isinstance(r, dict) and "text" in r else strings(r)
load = time.time() - t0

tot_exact = tot_loose = tot_vals = 0
words_hit = words_all = 0
times = []
for i, (id_, t) in enumerate(truth.items()):
    p = os.path.join(d, f"{id_}.png")
    if i == 0:
        read(p)  # warm-up, not timed
    s = time.time()
    lines = read(p)
    times.append(time.time() - s)
    text = " ".join(lines)
    exact = [v for v in t["values"] if norm(v) in norm(text)]
    lse = [v for v in t["values"] if loose(v) in loose(text)]
    tw = [w for l in t["lines"] for w in re.findall(r"[a-z0-9@.]+", l.lower())]
    ow = set(re.findall(r"[a-z0-9@.]+", text.lower()))
    words_hit += sum(w in ow for w in tw)
    words_all += len(tw)
    tot_exact += len(exact); tot_loose += len(lse); tot_vals += len(t["values"])
    missed = [v for v in t["values"] if v not in exact]
    print(f"{id_:11} {times[-1]:6.2f}s  exact {len(exact)}/{len(t['values'])}  loose {len(lse)}/{len(t['values'])}  missed: {missed}")
    if os.environ.get("SHOW"):
        print("   read:", text[:400])
    if engine == "mirage-probe":
        break

rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024
times.sort()
print(f"\n{engine}: values exact {tot_exact}/{tot_vals}, loose {tot_loose}/{tot_vals}, word recall {words_hit}/{words_all} "
      f"({100 * words_hit / max(1, words_all):.0f}%), median {times[len(times) // 2]:.2f}s/image, load {load:.1f}s, peak RAM {rss:.0f} MB")
