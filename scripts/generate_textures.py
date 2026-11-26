import math
import os
import random
from PIL import Image, ImageDraw, ImageFilter, ImageFont

OUT_DIR = "/Users/wschenk/The-Focus-AI/blender-video-test/textures"
os.makedirs(OUT_DIR, exist_ok=True)

FONT_HAND = "/System/Library/Fonts/Supplemental/Bradley Hand Bold.ttf"
FONT_IMPACT = "/System/Library/Fonts/Supplemental/Impact.ttf"
FONT_BOLD = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"


def make_tape_bump(path: str):
    w, h = 1024, 256
    rng = random.Random(42)
    img = Image.new("L", (w, h), 128)
    px = img.load()
    for y in range(h):
        # Fine horizontal/diagonal crepe texture
        band = int(12 * math.sin(y * 0.55) + 6 * math.sin(y * 1.45))
        for x in range(w):
            grain = rng.randint(-14, 14)
            v = max(0, min(255, 128 + band + grain))
            px[x, y] = v
    img = img.filter(ImageFilter.GaussianBlur(radius=0.6))
    img.save(path)


def make_tape_label(text: str, out_path: str, seed: int):
    w, h = 1024, 256
    rng = random.Random(seed)

    # Warm cream crepe masking tape base
    base = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    tape = Image.new("RGBA", (w, h), (234, 223, 194, 255))
    tpx = tape.load()
    for y in range(h):
        crepe = int(6 * math.sin(y * 0.55) + 3 * math.cos(y * 1.3))
        edge_darken = -10 if (y < 8 or y > h - 9) else 0
        for x in range(w):
            n = rng.randint(-6, 6) + crepe + edge_darken
            r = max(0, min(255, 236 + n))
            g = max(0, min(255, 224 + n))
            b = max(0, min(255, 193 + n - 2))
            tpx[x, y] = (r, g, b, 248)

    # Create serrated / torn left & right tape ends in alpha mask
    mask = Image.new("L", (w, h), 0)
    mdraw = ImageDraw.Draw(mask)
    left_pts = []
    right_pts = []
    for y in range(0, h + 1, 8):
        lx = 24 + rng.randint(-12, 16) + int(6 * math.sin(y * 0.08 + seed))
        rx = w - 24 + rng.randint(-16, 12) + int(6 * math.cos(y * 0.09 + seed))
        left_pts.append((lx, y))
        right_pts.append((rx, y))
    poly = left_pts + list(reversed(right_pts))
    mdraw.polygon(poly, fill=255)
    # Slight top/bottom micro-fray
    mask = mask.filter(ImageFilter.GaussianBlur(radius=0.5))

    # Draw Sharpie-style handwritten text on separate layer so we can tilt slightly
    txt_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    tdraw = ImageDraw.Draw(txt_layer)

    font_size = 132 if len(text) <= 6 else 112
    font = ImageFont.truetype(FONT_HAND, font_size)
    bbox = tdraw.textbbox((0, 0), text, font=font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    tx = (w - tw) // 2 - bbox[0]
    ty = (h - th) // 2 - bbox[1] - 4

    # Slight marker bleed halo + crisp dark charcoal ink
    tdraw.text((tx, ty), text, font=font, fill=(28, 28, 32, 85))
    txt_layer = txt_layer.filter(ImageFilter.GaussianBlur(radius=1.1))
    tdraw2 = ImageDraw.Draw(txt_layer)
    tdraw2.text((tx, ty), text, font=font, fill=(18, 19, 23, 245))

    angle = rng.uniform(-1.8, 1.8)
    txt_layer = txt_layer.rotate(angle, resample=Image.Resampling.BICUBIC, center=(w // 2, h // 2))

    combined = Image.alpha_composite(tape, txt_layer)
    combined.putalpha(mask)
    base = Image.alpha_composite(base, combined)
    base.save(out_path)


def make_danger_sticker(out_path: str):
    w, h = 1024, 512
    img = Image.new("RGB", (w, h), (242, 204, 24))
    draw = ImageDraw.Draw(img)

    # White outer sticker margin + thick black frame
    draw.rectangle([0, 0, w - 1, h - 1], fill=(242, 240, 234))
    draw.rounded_rectangle([16, 16, w - 17, h - 17], radius=22, fill=(244, 204, 22), outline=(18, 18, 18), width=14)

    # Top black/red ANSI DANGER header band
    draw.rectangle([30, 30, w - 31, 185], fill=(18, 18, 18))
    draw.rounded_rectangle([54, 42, w - 55, 173], radius=58, fill=(214, 24, 24), outline=(245, 245, 245), width=6)

    font_danger = ImageFont.truetype(FONT_IMPACT, 110)
    db = draw.textbbox((0, 0), "DANGER", font=font_danger)
    dx = (w - (db[2] - db[0])) // 2 - db[0]
    dy = 42 + (131 - (db[3] - db[1])) // 2 - db[1]
    draw.text((dx, dy), "DANGER", font=font_danger, fill=(250, 250, 250))

    # Left warning triangle with lightning bolt
    tri = [(165, 215), (65, 452), (265, 452)]
    draw.polygon(tri, fill=(244, 204, 22), outline=(18, 18, 18))
    draw.line(tri + [tri[0]], fill=(18, 18, 18), width=14, joint="curve")
    bolt = [
        (178, 265),
        (132, 355),
        (168, 355),
        (145, 430),
        (206, 336),
        (168, 336),
    ]
    draw.polygon(bolt, fill=(18, 18, 18))

    # Right bold text
    font_hv = ImageFont.truetype(FONT_IMPACT, 88)
    font_sub = ImageFont.truetype(FONT_BOLD, 38)
    draw.text((310, 226), "HIGH VOLTAGE", font=font_hv, fill=(18, 18, 18))
    draw.text((314, 336), "5,000 VOLTS AC / DC", font=font_sub, fill=(18, 18, 18))
    draw.text((314, 392), "SPECTRUM TUBE EXCITATION", font=font_sub, fill=(28, 28, 28))

    # Subtle paper grain
    rng = random.Random(99)
    px = img.load()
    for y in range(0, h, 2):
        for x in range(0, w, 2):
            g = rng.randint(-5, 5)
            r, gr, b = px[x, y]
            px[x, y] = (max(0, min(255, r + g)), max(0, min(255, gr + g)), max(0, min(255, b + g)))

    img.save(out_path)


def make_psu_faceplate(out_path: str):
    w, h = 1024, 512
    img = Image.new("RGB", (w, h), (32, 35, 40))
    draw = ImageDraw.Draw(img)

    # Brushed dark gunmetal background lines
    rng = random.Random(7)
    px = img.load()
    for y in range(h):
        shade = rng.randint(-3, 3)
        for x in range(w):
            n = shade + rng.randint(-2, 2)
            px[x, y] = (max(0, 32 + n), max(0, 35 + n), max(0, 41 + n))

    # Border & silk-screen divider lines
    draw.rectangle([20, 20, w - 21, h - 21], outline=(110, 118, 130), width=4)
    draw.line([(40, 82), (w - 40, 82)], fill=(150, 160, 172), width=3)

    font_title = ImageFont.truetype(FONT_BOLD, 34)
    font_lbl = ImageFont.truetype(FONT_BOLD, 28)
    font_sm = ImageFont.truetype(FONT_BOLD, 22)

    draw.text((48, 36), "HIGH VOLTAGE SPECTRUM POWER SUPPLY", font=font_title, fill=(228, 232, 238))
    draw.text((810, 40), "HV-5K DUAL", font=font_lbl, fill=(235, 180, 70))

    # Dial scale around knob center (340, 260)
    cx, cy, rad = 340, 255, 86
    for i in range(11):
        ang = math.radians(135 + i * 27.0)
        x1 = cx + math.cos(ang) * rad
        y1 = cy + math.sin(ang) * rad
        x2 = cx + math.cos(ang) * (rad + 14)
        y2 = cy + math.sin(ang) * (rad + 14)
        draw.line([(x1, y1), (x2, y2)], fill=(220, 225, 232), width=4)
    draw.text((285, 368), "OUTPUT kV", font=font_sm, fill=(205, 212, 220))

    # Terminal labels near bottom right
    draw.text((545, 385), "+5kV A", font=font_sm, fill=(240, 85, 75))
    draw.text((665, 385), "GND A", font=font_sm, fill=(210, 215, 222))
    draw.text((785, 385), "+5kV B", font=font_sm, fill=(240, 85, 75))
    draw.text((900, 385), "GND B", font=font_sm, fill=(210, 215, 222))
    draw.text((78, 385), "POWER", font=font_sm, fill=(220, 225, 230))

    img.save(out_path)


if __name__ == "__main__":
    make_tape_bump(os.path.join(OUT_DIR, "tape_bump.png"))
    labels = [
        ("Methane", "tape_methane.png", 101),
        ("Argon", "tape_argon.png", 102),
        ("Bunsen", "tape_bunsen.png", 103),
        ("Neon", "tape_neon.png", 104),
        ("Hydrogen", "tape_hydrogen.png", 105),
        ("Helium", "tape_helium.png", 106),
        ("Propane", "tape_propane.png", 107),
    ]
    for text, fname, seed in labels:
        make_tape_label(text, os.path.join(OUT_DIR, fname), seed)
    make_danger_sticker(os.path.join(OUT_DIR, "sticker_danger.png"))
    make_psu_faceplate(os.path.join(OUT_DIR, "psu_faceplate.png"))
    print("Generated textures:", sorted(os.listdir(OUT_DIR)))
