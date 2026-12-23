#!/usr/bin/env python3
"""Generate Lean Lab's X/Twitter brand assets as JPEG: a 400x400 avatar and a 1500x500 banner.
Matches the site mark (mint lambda) and palette. Run: python brand/make-brand.py"""
import os
from PIL import Image, ImageDraw, ImageFont, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
SS = 3  # supersample for crisp edges

# palette (from public/style.css + logo.svg)
MINT      = (184, 221, 188)   # #b8ddbc  brand mark fill
MINT_SOFT = (143, 209, 158)   # #8fd19e  accent
MINT_PALE = (181, 231, 193)   # #b5e7c1
DARK_INK  = (23, 35, 27)      # #17231b  lambda on mint
BG0       = (10, 15, 13)      # deep background
BG1       = (16, 24, 20)      # #101814-ish
WHITE     = (237, 244, 237)   # #edf4ed
MUTE      = (159, 174, 163)   # #9faea3
LINE      = (43, 55, 50)      # #2b3732

# lambda glyph from logo.svg, in a 40x40 box: two filled quads
LAMBDA = [
    [(10, 29), (19, 10), (23, 10), (14, 29)],   # main left diagonal
    [(22, 17), (30, 29), (25, 29), (20, 21)],   # right leg
]

def font(name, size):
    for p in (f"C:/Windows/Fonts/{name}", f"/usr/share/fonts/truetype/dejavu/{name}"):
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()

def draw_lambda(d, cx, cy, size, color):
    """Draw the brand lambda centered at (cx,cy), fitting a `size` box."""
    s = size / 40.0
    for quad in LAMBDA:
        pts = [(cx + (x - 20) * s, cy + (y - 19.5) * s) for (x, y) in quad]
        d.polygon(pts, fill=color)

def rounded(size, radius, fill):
    im = Image.new("RGBA", size, (0, 0, 0, 0))
    ImageDraw.Draw(im).rounded_rectangle([0, 0, size[0] - 1, size[1] - 1], radius=radius, fill=fill)
    return im

# ---------------------------------------------------------------- avatar 400x400
def avatar():
    W = 400 * SS
    im = Image.new("RGB", (W, W), BG0)
    d = ImageDraw.Draw(im)
    # full-bleed mint rounded square (reads as a disc under X's circle crop, a tile where shown square)
    pad = 10 * SS
    r = 96 * SS
    tile = rounded((W - 2 * pad, W - 2 * pad), r, MINT)
    im.paste(tile, (pad, pad), tile)
    # subtle inner ring for depth
    d.rounded_rectangle([pad + 6 * SS, pad + 6 * SS, W - pad - 6 * SS, W - pad - 6 * SS],
                        radius=r - 6 * SS, outline=(168, 205, 173), width=2 * SS)
    draw_lambda(d, W // 2, W // 2, 232 * SS, DARK_INK)
    im = im.resize((400, 400), Image.LANCZOS)
    p = os.path.join(HERE, "lean-lab-avatar.jpg")
    im.save(p, "JPEG", quality=94, optimize=True)
    return p

# ---------------------------------------------------------------- banner 1500x500
def banner():
    W, H = 1500 * SS, 500 * SS
    # vertical gradient background
    top, bot = BG1, BG0
    im = Image.new("RGB", (W, H))
    px = im.load()
    for y in range(H):
        t = y / H
        col = tuple(int(top[i] + (bot[i] - top[i]) * t) for i in range(3))
        for x in range(W):
            px[x, y] = col
    d = ImageDraw.Draw(im, "RGBA")
    # faint diff-grid motif (what Watchtower does: compare cell by cell)
    step = 60 * SS
    for x in range(0, W, step):
        d.line([(x, 0), (x, H)], fill=(255, 255, 255, 6), width=1)
    for y in range(0, H, step):
        d.line([(0, y), (W, y)], fill=(255, 255, 255, 6), width=1)
    # big lambda watermark on the right
    wm = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw_lambda(ImageDraw.Draw(wm), int(W * 0.80), int(H * 0.52), 540 * SS, (*MINT_SOFT, 36))
    im.paste(Image.alpha_composite(im.convert("RGBA"), wm).convert("RGB"), (0, 0))
    d = ImageDraw.Draw(im, "RGBA")
    # mark tile at left (kept above the avatar's bottom-left overlap zone)
    mx, my, m = 120 * SS, 150 * SS, 128 * SS
    tile = rounded((m, m), 30 * SS, MINT)
    im.paste(tile, (mx, my), tile)
    draw_lambda(d, mx + m // 2, my + m // 2, 86 * SS, DARK_INK)
    # wordmark + tagline
    tx = mx + m + 40 * SS
    f_word = font("segoeuib.ttf", 112 * SS)
    f_tag = font("segoeui.ttf", 40 * SS)
    f_line = font("seguisb.ttf", 34 * SS)
    d.text((tx, my + 4 * SS), "lean", font=f_word, fill=WHITE)
    w_lean = d.textlength("lean", font=f_word)
    d.text((tx + w_lean + 16 * SS, my + 4 * SS), "lab", font=f_word, fill=MINT_PALE)
    d.text((tx + 4 * SS, my + 128 * SS), "The conformance lab for Solana runtimes", font=f_tag, fill=MUTE)
    # one credential line near the bottom, right of the avatar overlap
    y2 = H - 96 * SS
    chips = ["Agave-exact", "every commit", "every runtime", "proved in Lean"]
    cx = tx + 4 * SS
    for i, c in enumerate(chips):
        if i:
            d.text((cx, y2), "·", font=f_line, fill=LINE); cx += d.textlength("·", font=f_line) + 20 * SS
        d.text((cx, y2), c, font=f_line, fill=MINT_SOFT)
        cx += d.textlength(c, font=f_line) + 20 * SS
    im = im.resize((1500, 500), Image.LANCZOS)
    p = os.path.join(HERE, "lean-lab-banner.jpg")
    im.save(p, "JPEG", quality=92, optimize=True)
    return p

if __name__ == "__main__":
    print(avatar())
    print(banner())
