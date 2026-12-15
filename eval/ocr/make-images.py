# Synthetic OCR test images with known text. Every name, number and address is made up.
# Writes <out>/<id>.png and <out>/truth.json: {id: {"lines": [...], "values": [...]}} where "values"
# are the personal values Swaparang would have to find (the OCR must read each one exactly).
import json, os, random, sys
from PIL import Image, ImageDraw, ImageFilter, ImageFont

out = sys.argv[1] if len(sys.argv) > 1 else "ocr-images"
os.makedirs(out, exist_ok=True)
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
MONO = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
f = lambda size, path=FONT: ImageFont.truetype(path, size)
truth = {}


def card(id_, w, h, bg, rows, values, post=None):
    img = Image.new("RGB", (w, h), bg)
    d = ImageDraw.Draw(img)
    lines = []
    for x, y, text, font, color in rows:
        d.text((x, y), text, font=font, fill=color)
        lines.append(text)
    if post:
        img = post(img)
    img.save(f"{out}/{id_}.png")
    truth[id_] = {"lines": lines, "values": values}


# 1. ID card, clean
card("id-card", 860, 540, (236, 242, 250), [
    (40, 30, "GOVERNMENT OF NOWHERE  -  IDENTITY CARD", f(26, BOLD), (20, 40, 90)),
    (40, 110, "Name: Ananya Krishnan", f(30), (0, 0, 0)),
    (40, 165, "Date of Birth: 14/08/1991", f(28), (0, 0, 0)),
    (40, 215, "Gender: Female", f(28), (0, 0, 0)),
    (40, 280, "PAN: BQRPK4821M", f(32, BOLD), (0, 0, 0)),
    (40, 345, "Aadhaar: 4821 7730 9156", f(32, BOLD), (0, 0, 0)),
    (40, 420, "Address: 42 Lotus Residency, Baner Road, Pune 411045", f(24), (0, 0, 0)),
], ["Ananya Krishnan", "14/08/1991", "BQRPK4821M", "4821 7730 9156", "42 Lotus Residency, Baner Road, Pune 411045"])

# 2. Invoice
card("invoice", 1000, 760, (255, 255, 255), [
    (50, 40, "TAX INVOICE", f(40, BOLD), (0, 0, 0)),
    (50, 110, "Bill to: Rohit Venkataraman", f(26), (0, 0, 0)),
    (50, 150, "Email: rohit.venkat@fastmail.example", f(26), (0, 0, 0)),
    (50, 190, "Phone: +91 98450 21763", f(26), (0, 0, 0)),
    (50, 230, "GSTIN: 29ABCDE1234F1Z5", f(26), (0, 0, 0)),
    (50, 300, "Item                         Qty      Amount", f(24, MONO), (60, 60, 60)),
    (50, 340, "Consulting (March)           1        48,000.00", f(24, MONO), (0, 0, 0)),
    (50, 380, "Cloud hosting                3        12,600.00", f(24, MONO), (0, 0, 0)),
    (50, 450, "Bank: HDFC0001234   A/c 50100234567812", f(26), (0, 0, 0)),
    (50, 520, "Total due: INR 60,600.00", f(30, BOLD), (0, 0, 0)),
], ["Rohit Venkataraman", "rohit.venkat@fastmail.example", "+91 98450 21763", "29ABCDE1234F1Z5", "HDFC0001234", "50100234567812"])

# 3. Chat screenshot (light text on dark, small font)
card("chat", 720, 520, (24, 26, 32), [
    (30, 30, "Meera Iyer  10:42", f(18, BOLD), (160, 200, 255)),
    (30, 60, "hey can you send the deck to sanjay.pillai@example.com", f(20), (230, 230, 230)),
    (30, 120, "Sanjay Pillai  10:44", f(18, BOLD), (160, 255, 190)),
    (30, 150, "sure, call me on 98203 44117 if it bounces", f(20), (230, 230, 230)),
    (30, 210, "Meera Iyer  10:45", f(18, BOLD), (160, 200, 255)),
    (30, 240, "card ending 4417 is blocked btw, use UPI meera.iyer@okhdfc", f(20), (230, 230, 230)),
], ["Meera Iyer", "sanjay.pillai@example.com", "Sanjay Pillai", "98203 44117", "meera.iyer@okhdfc"])

# 4. Phone photo of a form: rotated, blurred, noisy
def photo(img):
    img = img.rotate(4, expand=True, fillcolor=(120, 110, 100)).filter(ImageFilter.GaussianBlur(1.1))
    px = img.load()
    rnd = random.Random(7)
    for _ in range(img.width * img.height // 12):
        x, y = rnd.randrange(img.width), rnd.randrange(img.height)
        r, g, b = px[x, y]
        n = rnd.randint(-40, 40)
        px[x, y] = (max(0, min(255, r + n)), max(0, min(255, g + n)), max(0, min(255, b + n)))
    return img

card("photo-form", 900, 560, (245, 240, 228), [
    (40, 40, "PATIENT REGISTRATION", f(30, BOLD), (30, 30, 30)),
    (40, 120, "Patient: Farhan Qureshi", f(28), (30, 30, 30)),
    (40, 175, "Mobile: 99871 30452", f(28), (30, 30, 30)),
    (40, 230, "Policy No: STAR-HL-7730215", f(28), (30, 30, 30)),
    (40, 285, "Doctor: Dr. Kavita Deshmukh", f(28), (30, 30, 30)),
    (40, 360, "Diagnosis: Type 2 diabetes", f(28), (30, 30, 30)),
], ["Farhan Qureshi", "99871 30452", "STAR-HL-7730215", "Kavita Deshmukh"], post=photo)

# 5. Low-resolution screenshot (downscaled then upscaled)
def lowres(img):
    w, h = img.size
    return img.resize((w // 2, h // 2), Image.BILINEAR).resize((w, h), Image.BILINEAR)

card("lowres", 800, 360, (255, 255, 255), [
    (30, 30, "Shipping label", f(26, BOLD), (0, 0, 0)),
    (30, 90, "To: Gurpreet Kaur Sandhu", f(24), (0, 0, 0)),
    (30, 135, "House 17, Sector 22-B, Chandigarh 160022", f(24), (0, 0, 0)),
    (30, 180, "Ph: 70098 16623", f(24), (0, 0, 0)),
    (30, 240, "Order: AMZ-402-7781903-55", f(24), (0, 0, 0)),
], ["Gurpreet Kaur Sandhu", "House 17, Sector 22-B, Chandigarh 160022", "70098 16623", "AMZ-402-7781903-55"], post=lowres)

json.dump(truth, open(f"{out}/truth.json", "w"), indent=1)
print(f"{len(truth)} images in {out}")
