#!/usr/bin/env python3
"""
Generates the PLACEHOLDER Veltplan logo set (original, geometric, no third-party artwork, no font files).
Dev-time only; the outputs are committed. Needs Pillow:  python3 scripts/gen-brand.py

The mark is a calendar tile (title bar plus day-grid) whose cells form a "V" (cells 1+5, 2+4 and 3 of a 5x3 grid), the bottom cell of the V
being "today". The wordmark is monoline stroked paths drawn here (letters V e l t p l a n), so it needs no font and no licence.
Nothing in this file is a final brand decision: the owner must approve the logo and clear the name before public use.
"""
import os
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
PUB = os.path.join(HERE, "..", "public", "assets")
BRAND = os.path.join(HERE, "..", "brand")
os.makedirs(PUB, exist_ok=True); os.makedirs(BRAND, exist_ok=True)

BG, DEEP, FAINT, TODAY, WHITE = "#2f7f86", "#216068", "#54969c", "#ffd166", "#ffffff"
COLS = [30, 47, 64, 81, 98]            # cell centres, 128-unit space
ROWS = [58, 76, 94]
V_CELLS = {(0, 0), (4, 0), (1, 1), (3, 1), (2, 2)}
CELL, RADIUS = 14, 3.5
HEADER = (23, 22, 82, 10)               # calendar title bar: x, y, w, h

def mark_shapes():
    """Yields (kind, x, y, w, h, r, colour) in 128-unit space, back to front."""
    hx, hy, hw, hh = HEADER
    yield ("rect", hx, hy, hw, hh, 5, WHITE)
    for ri, cy in enumerate(ROWS):
        for ci, cx in enumerate(COLS):
            on = (ci, ri) in V_CELLS
            col = TODAY if (ci, ri) == (2, 2) else (WHITE if on else FAINT)
            yield ("rect", cx - CELL / 2, cy - CELL / 2, CELL, CELL, RADIUS, col)

def svg_mark(rounded=True):
    r = 28 if rounded else 0
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" role="img" aria-label="Veltplan"><rect width="128" height="128" rx="{r}" fill="{BG}"/>']
    for _, x, y, w, h, rr, col in mark_shapes():
        out.append(f'<rect x="{x:g}" y="{y:g}" width="{w:g}" height="{h:g}" rx="{rr:g}" fill="{col}"/>')
    out.append("</svg>")
    return "".join(out)

# ---- monoline wordmark: stroke paths, 6-unit stroke, baseline y=60, x-height top y=24, ascender y=4, descender y=76
def wordmark_paths():
    x = 3.0; paths = []; gap = 14
    def add(d): paths.append(d)
    # V
    add(f"M{x:g} 4 L{x+16:g} 60 L{x+32:g} 4"); x += 32 + gap
    # e
    cx = x + 18; add(f"M{x:g} 42 H{x+36:g} A18 18 0 1 0 {cx+14:g} 53.3"); x += 36 + gap
    # l
    add(f"M{x:g} 4 V60"); x += gap
    # t
    add(f"M{x+8:g} 10 V50 Q{x+8:g} 60 {x+18:g} 60 M{x:g} 26 H{x+20:g}"); x += 20 + gap
    # p: stem + bowl
    add(f"M{x:g} 24 V78 M{x:g} 42 A18 18 0 1 1 {x:g} 42.01"); x += 36 + gap
    # l
    add(f"M{x:g} 4 V60"); x += gap
    # a: bowl + stem
    add(f"M{x:g} 42 A18 18 0 1 1 {x:g} 42.01 M{x+36:g} 24 V60"); x += 36 + gap
    # n
    add(f"M{x:g} 24 V60 M{x:g} 42 A18 18 0 0 1 {x+36:g} 42 V60"); x += 36
    return paths, x + 3

def svg_wordmark(color=DEEP):
    paths, w = wordmark_paths()
    d = " ".join(paths)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -2 {w:g} 84" role="img" aria-label="Veltplan">'
            f'<path d="{d}" fill="none" stroke="{color}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/></svg>')

def svg_lockup():
    paths, w = wordmark_paths()
    d = " ".join(paths)
    s = 0.8  # wordmark scale beside a 64-unit mark
    inner = "".join(f'<rect x="{x:g}" y="{y:g}" width="{ww:g}" height="{h:g}" rx="{rr:g}" fill="{c}"/>' for _, x, y, ww, h, rr, c in mark_shapes())
    total = 76 + w * s
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total:g} 64" role="img" aria-label="Veltplan — Day Planner">'
            f'<g transform="scale(0.5)"><rect width="128" height="128" rx="28" fill="{BG}"/>{inner}</g>'
            f'<g transform="translate(76 8) scale({s})"><path d="{d}" fill="none" stroke="{DEEP}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/></g></svg>')

def png(size, rounded=True, alpha=True, safe=1.0):
    """Supersampled raster of the mark. safe<1 shrinks the artwork toward the centre (maskable / iOS)."""
    ss = 4; S = size * ss
    mode = "RGBA" if alpha else "RGB"
    img = Image.new(mode, (S, S), (0, 0, 0, 0) if alpha else BG)
    d = ImageDraw.Draw(img)
    k = S / 128
    bg_r = 28 * k if rounded else 0
    if rounded or alpha:
        d.rounded_rectangle([0, 0, S - 1, S - 1], radius=bg_r, fill=BG)
    else:
        d.rectangle([0, 0, S, S], fill=BG)
    for _, x, y, w, h, rr, col in mark_shapes():
        # scale about the tile centre (64,64)
        x0 = 64 + (x - 64) * safe; y0 = 64 + (y - 64) * safe
        x1 = 64 + (x + w - 64) * safe; y1 = 64 + (y + h - 64) * safe
        d.rounded_rectangle([x0 * k, y0 * k, x1 * k, y1 * k], radius=rr * safe * k, fill=col)
    img = img.resize((size, size), Image.LANCZOS)
    return img

def write(path, text):
    with open(path, "w", encoding="utf-8") as f: f.write(text + "\n")

# SVGs
write(os.path.join(PUB, "icon.svg"), svg_mark(True))                 # favicon + manifest "any"
write(os.path.join(BRAND, "veltplan-mark.svg"), svg_mark(True))
write(os.path.join(BRAND, "veltplan-mark-fullbleed.svg"), svg_mark(False))
write(os.path.join(BRAND, "veltplan-wordmark.svg"), svg_wordmark())
write(os.path.join(BRAND, "veltplan-lockup.svg"), svg_lockup())
write(os.path.join(PUB, "veltplan-lockup.svg"), svg_lockup())
# PNGs for the web app / PWA
png(1024, True, True).save(os.path.join(BRAND, "icon-1024-master.png"))
for n, name in [(512, "icon-512.png"), (192, "icon-192.png")]:
    png(n, True, True).save(os.path.join(PUB, name))
png(180, False, False, 0.88).save(os.path.join(PUB, "apple-touch-icon.png"))   # iOS applies its own mask; no alpha
png(512, False, False, 0.78).save(os.path.join(PUB, "icon-maskable-512.png"))    # full bleed, artwork inside the safe zone
png(32, True, True).save(os.path.join(PUB, "favicon-32.png"))
png(16, True, True).save(os.path.join(PUB, "favicon-16.png"))
# future App Store listing: 1024x1024, square corners, NO alpha channel
png(1024, False, False, 0.86).convert("RGB").save(os.path.join(BRAND, "app-store-icon-1024.png"))
print("brand assets written")
