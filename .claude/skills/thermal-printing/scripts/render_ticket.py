"""Render an Arabic test ticket to a row-packed 1-bit bitmap (the app's BitmapData).

usage: render_ticket.py <items> <out.bin>     (needs Pillow with raqm for Arabic shaping)
File layout: widthBytes(u16le) height(u16le) then widthBytes*height bytes, MSB = leftmost dot.
"""
import sys
from PIL import Image, ImageDraw, ImageFont

W = 576  # 80 mm printer; use 384 for 58 mm
N = int(sys.argv[1]); OUT = sys.argv[2]
FONT = "/System/Library/Fonts/Supplemental/Arial Unicode.ttf"  # covers Arabic + Latin
f = lambda s: ImageFont.truetype(FONT, s)

lines = [("متجر تيجارو", 44, "c"), (f"وصل تسليم - {N} منتوج", 30, "c")]
for i in range(1, N + 1):
    lines += [(f"{i:02d} - زيت الزيتون البكر الممتاز {i} لتر", 26, "r"), (f"{i} x 80,00 = {i*80},00 MAD", 24, "l")]
lines += [(f"المجموع: {sum(range(1, N+1))*80},00 درهم", 36, "r"), ("*** END / النهاية ***", 28, "c")]

H = sum(s + 16 for _, s, _ in lines) + 40
img = Image.new("L", (W, H), 255)
d = ImageDraw.Draw(img)
d.rectangle([0, 0, W - 1, H - 1], outline=0, width=3)  # border shows clipping / stripe gaps
y = 20
for text, size, align in lines:
    font = f(size); w = d.textlength(text, font=font)
    x = (W - w) / 2 if align == "c" else (W - w - 14 if align == "r" else 14)
    d.text((x, y), text, font=font, fill=0); y += size + 16

px = img.point(lambda p: 0 if p < 200 else 255).convert("1").load()
wb = W // 8; data = bytearray(wb * H)
for yy in range(H):
    for xx in range(W):
        if px[xx, yy] == 0:
            data[yy * wb + (xx >> 3)] |= 0x80 >> (xx & 7)
open(OUT, "wb").write(bytes([wb & 255, wb >> 8, H & 255, H >> 8]) + data)
img.save(OUT + ".png")
print("rows", H, "->", OUT)
