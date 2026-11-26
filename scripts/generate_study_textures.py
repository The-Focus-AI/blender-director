#!/usr/bin/env python3
"""Generate 18th-century English study textures: deckle-edge calligraphy cards & Balmer spectral screen."""

import math
import os
import random
from PIL import Image, ImageDraw, ImageFilter, ImageFont

OUT_DIR = "/Users/wschenk/The-Focus-AI/blender-video-test/textures/study"
SNELL_PATH = "/System/Library/Fonts/Supplemental/SnellRoundhand.ttc"
BASKERVILLE_PATH = "/System/Library/Fonts/Supplemental/Baskerville.ttc"


def load_font(path: str, size: int, index: int = 0) -> ImageFont.FreeTypeFont:
    try:
        return ImageFont.truetype(path, size=size, index=index)
    except Exception:
        return ImageFont.load_default()


def make_parchment_base(w: int = 1024, h: int = 512, seed: int = 42):
    """Create aged rag-paper parchment color & grayscale height bump with dark sepia edge patina."""
    rng = random.Random(seed)
    base = Image.new("RGB", (w, h), (229, 214, 182))
    bump = Image.new("L", (w, h), 145)

    # Multi-scale mottling via low-res noise upscaled softly
    for scale, amp in [(16, 18), (6, 12), (2, 7)]:
        nw, nh = max(8, w // scale), max(8, h // scale)
        noise_rgb = Image.new("RGB", (nw, nh))
        noise_l = Image.new("L", (nw, nh))
        px_rgb = noise_rgb.load()
        px_l = noise_l.load()
        for y in range(nh):
            for x in range(nw):
                d = rng.randint(-amp, amp)
                px_rgb[x, y] = (
                    max(0, min(255, 229 + d)),
                    max(0, min(255, 213 + int(d * 0.92))),
                    max(0, min(255, 179 + int(d * 0.78))),
                )
                px_l[x, y] = max(0, min(255, 145 + d * 2))
        up_rgb = noise_rgb.resize((w, h), Image.Resampling.BICUBIC)
        up_l = noise_l.resize((w, h), Image.Resampling.BICUBIC)
        base = Image.blend(base, up_rgb, 0.45)
        bump = Image.blend(bump, up_l, 0.45)

    # Soft aged tea/watercolor foxing wash (blurred smoothly, never crisp spots)
    stain = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ds = ImageDraw.Draw(stain)
    for _ in range(28):
        cx = rng.randint(25, w - 25)
        cy = rng.randint(20, h - 20)
        rx = rng.randint(18, 65)
        ry = rng.randint(14, 48)
        col = (rng.randint(155, 185), rng.randint(120, 148), rng.randint(78, 102), rng.randint(14, 34))
        ds.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=col)
    stain = stain.filter(ImageFilter.GaussianBlur(radius=22.0))
    base = Image.alpha_composite(base.convert("RGBA"), stain).convert("RGB")
    base = base.filter(ImageFilter.GaussianBlur(radius=0.8))

    # Tea-stained vignette + simulated deckle border
    vig = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    dv = ImageDraw.Draw(vig)
    for i in range(42):
        alpha = int(((42 - i) / 42.0) ** 1.8 * 105)
        dv.rectangle((i, i, w - 1 - i, h - 1 - i), outline=(120, 88, 52, alpha))

    # Irregular deckle notch shadow along outer margin
    for x in range(0, w, 6):
        inset = rng.randint(2, 9)
        dv.line((x, 0, x, inset), fill=(68, 46, 26, 170), width=4)
        dv.line((x, h - inset, x, h), fill=(68, 46, 26, 170), width=4)
    for y in range(0, h, 6):
        inset = rng.randint(2, 9)
        dv.line((0, y, inset, y), fill=(68, 46, 26, 170), width=4)
        dv.line((w - inset, y, w, y), fill=(68, 46, 26, 170), width=4)

    out = Image.alpha_composite(base.convert("RGBA"), vig).convert("RGB")
    return out, bump


def draw_period_frame(draw: ImageDraw.ImageDraw, w: int, h: int, ink=(54, 34, 20)):
    """Draw thin double-ruled 18th-century plate border with corner florets."""
    m1, m2 = 28, 38
    draw.rectangle((m1, m1, w - m1, h - m1), outline=ink, width=3)
    draw.rectangle((m2, m2, w - m2, h - m2), outline=ink, width=1)
    for cx, cy in [(m2, m2), (w - m2, m2), (m2, h - m2), (w - m2, h - m2)]:
        r = 7
        draw.ellipse((cx - r, cy - r, cx + r, cy + r), outline=ink, width=2)


def draw_parchment_card(
    filename: str,
    title: str,
    subtitle: str,
    header: str = "NO. I · PHILOSOPHICAL APPARATUS",
    crossed_title: str | None = None,
    seed: int = 42,
):
    w, h = 1024, 512
    img, _ = make_parchment_base(w, h, seed=seed)
    draw = ImageDraw.Draw(img)
    ink = (36, 22, 13)
    sepia = (96, 62, 34)
    crimson_ink = (128, 32, 22)

    draw_period_frame(draw, w, h, ink=sepia)

    f_hdr = load_font(BASKERVILLE_PATH, 28, index=0)
    f_sub = load_font(BASKERVILLE_PATH, 38, index=2)  # Italic if present
    f_title = load_font(SNELL_PATH, 152, index=1)  # Bold/Black Snell Roundhand
    f_crossed = load_font(SNELL_PATH, 108, index=0)

    # Top plate label
    draw.text((w // 2, 66), header, fill=sepia, font=f_hdr, anchor="mm")
    draw.line((180, 94, w - 180, 94), fill=sepia, width=2)

    if crossed_title:
        # Handwritten original word struck through by sepia/iron-gall double stroke, new title below
        bbox = draw.textbbox((0, 0), crossed_title, font=f_crossed)
        tw = bbox[2] - bbox[0]
        cx, cy = w // 2, 168
        draw.text((cx, cy), crossed_title, fill=(102, 74, 48), font=f_crossed, anchor="mm")
        # Organic slightly tilted hand strikethrough
        sx0, sx1 = cx - tw // 2 - 28, cx + tw // 2 + 28
        draw.line((sx0, cy + 8, sx1, cy - 10), fill=crimson_ink, width=7)
        draw.line((sx0 + 10, cy + 20, sx1 - 6, cy + 2), fill=crimson_ink, width=4)

        draw.text((w // 2, 304), title, fill=ink, font=f_title, anchor="mm")
        draw.text((w // 2, 424), subtitle, fill=sepia, font=f_sub, anchor="mm")
    else:
        draw.text((w // 2, 242), title, fill=ink, font=f_title, anchor="mm")
        draw.line((250, 344, w - 250, 344), fill=sepia, width=2)
        draw.text((w // 2, 396), subtitle, fill=sepia, font=f_sub, anchor="mm")

    out_path = os.path.join(OUT_DIR, filename)
    img.save(out_path)
    return out_path


def make_balmer_screens():
    """Create antique parchment scale base + pure emissive Balmer line emission map (nm accurate)."""
    w, h = 1024, 512
    parchment, _ = make_parchment_base(w, h, seed=99)
    # Darken slightly to warm smoked vellum so bright spectral lines pop cleanly
    base = Image.blend(parchment, Image.new("RGB", (w, h), (34, 27, 22)), 0.72)
    draw = ImageDraw.Draw(base)
    brass = (182, 148, 86)
    f_hdr = load_font(BASKERVILLE_PATH, 26, index=0)
    f_tick = load_font(BASKERVILLE_PATH, 22, index=0)

    draw.rectangle((16, 16, w - 16, h - 16), outline=brass, width=3)
    draw.text((w // 2, 48), "HYDROGEN · BALMER DISCHARGE SPECTRUM", fill=(216, 188, 132), font=f_hdr, anchor="mm")

    # Wavelength mapping: 390 nm -> 690 nm across x = 90..934
    def nm_to_x(nm: float) -> int:
        return int(90 + (nm - 390.0) / (690.0 - 390.0) * (934 - 90))

    draw.line((80, 426, 944, 426), fill=brass, width=2)
    for nm in range(400, 700, 50):
        x = nm_to_x(nm)
        draw.line((x, 418, x, 434), fill=brass, width=2)
        draw.text((x, 458), f"{nm} nm", fill=(198, 174, 128), font=f_tick, anchor="mm")

    # Balmer visible lines: H-delta 410.2, H-gamma 434.0, H-beta 486.1, H-alpha 656.3
    lines = [
        (410.2, "Hδ", (128, 60, 255), 7, 0.55),
        (434.0, "Hγ", (68, 118, 255), 9, 0.72),
        (486.1, "Hβ", (38, 228, 255), 11, 0.90),
        (656.3, "Hα", (255, 42, 62), 14, 1.00),
    ]

    emit = Image.new("RGB", (w, h), (0, 0, 0))
    halo = Image.new("RGB", (w, h), (0, 0, 0))
    de = ImageDraw.Draw(emit)
    dh = ImageDraw.Draw(halo)

    for nm, label, rgb, width, strength in lines:
        x = nm_to_x(nm)
        c_dim = tuple(int(c * 0.45 * strength) for c in rgb)
        c_bright = tuple(min(255, int(c * strength + 40)) for c in rgb)
        dh.rectangle((x - width * 2, 92, x + width * 2, 412), fill=c_dim)
        de.rectangle((x - width // 2, 92, x + width // 2, 412), fill=c_bright)
        # Subtle label right above baseline in smoked vellum
        draw.text((x, 80), label, fill=rgb, font=f_tick, anchor="mm")

    halo = halo.filter(ImageFilter.GaussianBlur(radius=16))
    emit_final = Image.blend(halo, emit, 0.65)
    # Boost core brightness via screen-like max
    epx = emit.load()
    hpx = halo.load()
    fpx = emit_final.load()
    for y in range(h):
        for x in range(w):
            r0, g0, b0 = epx[x, y]
            r1, g1, b1 = hpx[x, y]
            fpx[x, y] = (min(255, r0 + r1), min(255, g0 + g1), min(255, b0 + b1))

    # Faint tick hints on base image too
    base_path = os.path.join(OUT_DIR, "balmer_screen.png")
    emit_path = os.path.join(OUT_DIR, "balmer_screen_emit.png")
    base.save(base_path)
    emit_final.save(emit_path)
    return base_path, emit_path


def make_book_spines_atlas():
    """1024x1024 atlas + bump map with 8 antique morocco/calfskin leather spines, raised ribs, and gold titles."""
    w, h = 1024, 1024
    cols = 8
    bw = w // cols
    atlas = Image.new("RGB", (w, h), (38, 22, 16))
    bump = Image.new("L", (w, h), 120)
    rng = random.Random(1765)

    specs = [
        ("OPTICKS", (78, 22, 20), (196, 158, 76)),
        ("PRINCIPIA", (32, 46, 28), (204, 166, 82)),
        ("TRANSACT.", (28, 34, 54), (192, 152, 72)),
        ("CHEMIA", (66, 40, 22), (206, 170, 88)),
        ("ELECTRA", (54, 24, 34), (198, 160, 78)),
        ("COSMOS", (42, 32, 24), (202, 164, 80)),
        ("NATURA", (96, 84, 62), (72, 48, 24)),  # aged vellum
        ("SPECTRA", (68, 28, 20), (208, 172, 92)),
    ]

    f_title = load_font(BASKERVILLE_PATH, 16, index=0)
    f_vol = load_font(BASKERVILLE_PATH, 14, index=0)

    for idx, (title, leather, gold) in enumerate(specs):
        x0 = idx * bw
        x1 = x0 + bw
        # Vertical strip base + curved cylinder shading across spine width
        strip = Image.new("RGB", (bw, h), leather)
        spx = strip.load()
        bpx = bump.load()
        for x in range(bw):
            nx = (x / max(1, bw - 1)) * 2.0 - 1.0  # -1..+1 across spine curve
            shade = 0.68 + 0.34 * math.sqrt(max(0.0, 1.0 - nx * nx))
            # Slightly worn edges (head/tail & hinge creases)
            edge_wear = 1.0 - 0.18 * (nx * nx)
            grain = rng.randint(-6, 6)
            col = tuple(max(8, min(235, int(c * shade * edge_wear + grain))) for c in leather)
            b_curve = int(118 + 26 * math.sqrt(max(0.0, 1.0 - nx * nx)))
            for y in range(h):
                spx[x, y] = col
                bpx[x0 + x, y] = max(20, min(250, b_curve + rng.randint(-5, 5)))
        atlas.paste(strip, (x0, 0))

        da = ImageDraw.Draw(atlas)
        db = ImageDraw.Draw(bump)

        # Horizontal gold-leaf rules and raised binding cords (ribs)
        rib_ys = [90, 235, 385, 560, 735, 895]
        for ry in rib_ys:
            # Dark shadow under raised cord, highlight above
            da.rectangle((x0 + 4, ry - 8, x1 - 4, ry + 8), fill=tuple(max(5, int(c * 0.72)) for c in leather))
            da.rectangle((x0 + 4, ry - 4, x1 - 4, ry + 4), fill=tuple(min(220, int(c * 1.15)) for c in leather))
            da.line((x0 + 8, ry - 11, x1 - 8, ry - 11), fill=gold, width=2)
            da.line((x0 + 8, ry + 11, x1 - 8, ry + 11), fill=gold, width=2)
            db.rectangle((x0 + 2, ry - 8, x1 - 2, ry + 8), fill=235)
            db.rectangle((x0 + 2, ry + 8, x1 - 2, ry + 13), fill=75)

        # Contrasting morocco leather title label patch on second panel
        patch_col = (112, 22, 18) if leather != (78, 22, 20) else (24, 24, 30)
        da.rectangle((x0 + 12, 260, x1 - 12, 360), fill=patch_col, outline=gold, width=2)
        da.text((x0 + bw // 2, 300), title[:8], fill=gold, font=f_title, anchor="mm")
        da.text((x0 + bw // 2, 336), f"TOM. {'I II III IV V VI VII VIII'.split()[idx]}", fill=gold, font=f_vol, anchor="mm")

        # Vertical edge hinges darkening
        da.rectangle((x0, 0, x0 + 5, h), fill=(18, 12, 9))
        da.rectangle((x1 - 5, 0, x1, h), fill=(18, 12, 9))

    atlas_p = os.path.join(OUT_DIR, "book_spines_atlas.png")
    bump_p = os.path.join(OUT_DIR, "book_spines_bump.png")
    atlas.save(atlas_p)
    bump.save(bump_p)
    return atlas_p, bump_p


def make_copperplate_plate():
    """1024x1024 framed Newtonian prism + armillary copperplate engraving on aged rag paper."""
    w, h = 1024, 1024
    base, _ = make_parchment_base(w, h, seed=1704)
    draw = ImageDraw.Draw(base)
    ink = (42, 28, 18)
    faint = (108, 82, 58)
    f_hdr = load_font(BASKERVILLE_PATH, 34, index=0)
    f_sub = load_font(BASKERVILLE_PATH, 26, index=2)

    draw.rectangle((46, 46, w - 46, h - 46), outline=ink, width=4)
    draw.rectangle((62, 62, w - 62, h - 62), outline=faint, width=2)
    draw.text((w // 2, 118), "TABULA IV · DE LUMINE ET PRISMATE", fill=ink, font=f_hdr, anchor="mm")

    # Concentric celestial / armillary engraving circles
    cx, cy = w // 2, 500
    for r in (290, 275, 220, 150):
        draw.ellipse((cx - r, cy - r, cx + r, cy + r), outline=faint, width=2)
    draw.line((180, cy, w - 180, cy), fill=faint, width=1)
    draw.line((cx, 190, cx, 810), fill=faint, width=1)

    # Central Newtonian equilateral prism & engraved incident/refracted rays
    tri = [(cx, 355), (cx - 115, 575), (cx + 115, 575)]
    draw.polygon(tri, outline=ink, width=4)
    draw.line((170, 520, cx - 58, 465), fill=ink, width=3)  # incident beam
    for dy, lbl in [(-46, "R"), (-15, "Fl"), (16, "C"), (48, "V")]:
        draw.line((cx + 56, 465, 830, 520 + dy), fill=ink, width=2)
        draw.text((852, 520 + dy), lbl, fill=ink, font=f_sub, anchor="mm")

    # Hatching arcs
    for a_deg in range(0, 360, 15):
        ar = math.radians(a_deg)
        x0, y0 = cx + int(275 * math.cos(ar)), cy + int(275 * math.sin(ar))
        x1, y1 = cx + int(290 * math.cos(ar)), cy + int(290 * math.sin(ar))
        draw.line((x0, y0, x1, y1), fill=ink, width=2)

    draw.text((w // 2, 875), "Fig. 2. Refractio Solaris per Vitrum Triangulare · Londini", fill=faint, font=f_sub, anchor="mm")
    p = os.path.join(OUT_DIR, "copperplate_plate.png")
    base.save(p)
    return p


def make_london_night_sky():
    """1600x1000 deep Prussian-indigo night sky with detailed gibbous moon upper-left, silver-rimmed clouds & stars."""
    w, h = 1600, 1000
    sky = Image.new("RGB", (w, h), (8, 13, 28))
    spx = sky.load()
    # Smooth vertical atmospheric horizon gradient + warm city horizon haze far below
    for y in range(h):
        t = y / (h - 1)
        r = int(6 + 18 * (t ** 2.2))
        g = int(11 + 22 * (t ** 2.0))
        b = int(26 + 34 * (t ** 1.3))
        for x in range(w):
            spx[x, y] = (r, g, b)

    # Subtle drifting silver-blue nocturnal clouds
    clouds = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    dc = ImageDraw.Draw(clouds)
    rng = random.Random(1802)
    for _ in range(42):
        cx = rng.randint(0, w)
        cy = rng.randint(80, 760)
        rw = rng.randint(140, 380)
        rh = rng.randint(24, 68)
        dc.ellipse((cx - rw, cy - rh, cx + rw, cy + rh), fill=(36, 52, 88, rng.randint(24, 58)))
    clouds = clouds.filter(ImageFilter.GaussianBlur(radius=34))
    sky = Image.alpha_composite(sky.convert("RGBA"), clouds).convert("RGB")

    # Fine stars avoiding bright moon glow region
    mx, my, mr = 500, 320, 76
    ds = ImageDraw.Draw(sky)
    for _ in range(180):
        sx = rng.randint(10, w - 10)
        sy = rng.randint(10, int(h * 0.78))
        if math.hypot(sx - mx, sy - my) < 220:
            continue
        br = rng.randint(110, 235)
        ds.point((sx, sy), fill=(br - 15, br - 5, br))
        if rng.random() < 0.14:
            ds.ellipse((sx - 1, sy - 1, sx + 1, sy + 1), fill=(br, br, 255))

    # Volumetric Atmospheric Moon Corona
    halo = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    dh = ImageDraw.Draw(halo)
    for rad, alpha in [(290, 26), (190, 48), (125, 82), (92, 130)]:
        dh.ellipse((mx - rad, my - rad, mx + rad, my + rad), fill=(168, 198, 255, alpha))
    halo = halo.filter(ImageFilter.GaussianBlur(radius=38))
    sky = Image.alpha_composite(sky.convert("RGBA"), halo)

    # Crisp Gibbous Moon Disc with Mare Crater Shading
    moon_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    dm = ImageDraw.Draw(moon_layer)
    dm.ellipse((mx - mr, my - mr, mx + mr, my + mr), fill=(244, 246, 255, 255))
    # Subtle lunar maria patches clipped inside radius
    mpx = moon_layer.load()
    for y in range(my - mr - 2, my + mr + 3):
        for x in range(mx - mr - 2, mx + mr + 3):
            dx, dy = (x - mx) / mr, (y - my) / mr
            r2 = dx * dx + dy * dy
            if r2 <= 1.0:
                limb = 0.86 + 0.14 * math.sqrt(max(0.0, 1.0 - r2))
                maria = 0.08 * math.sin(dx * 5.2 + 0.4) * math.cos(dy * 4.4 - 0.3)
                # Soft smooth gibbous terminator shadow on lower-right edge
                t_edge = 0.72 - (dx * 0.85 + dy * 0.35)
                term = max(0.35, min(1.0, 0.35 + 0.65 * max(0.0, min(1.0, t_edge * 3.8))))
                val = max(0.35, min(1.0, (limb - maria) * term))
                mpx[x, y] = (int(238 * val), int(243 * val), int(255 * val), 255)
    moon_layer = moon_layer.filter(ImageFilter.GaussianBlur(radius=0.8))
    sky = Image.alpha_composite(sky, moon_layer).convert("RGB")

    p = os.path.join(OUT_DIR, "london_night_sky.png")
    sky.save(p)
    return p


def make_window_frost_rough():
    """512x512 roughness map for antique hand-blown crown window panes (clear centers, hazy dusty corners)."""
    w, h = 512, 512
    img = Image.new("L", (w, h), 28)
    rng = random.Random(1790)
    px = img.load()
    for y in range(h):
        for x in range(w):
            ux = abs((x / (w - 1)) * 2.0 - 1.0)
            uy = abs((y / (h - 1)) * 2.0 - 1.0)
            corner = max(ux, uy) ** 3.2
            ripple = 10.0 * math.sin(y * 0.09 + 2.0 * math.sin(x * 0.04))
            px[x, y] = max(14, min(170, int(22 + 95 * corner + ripple + rng.randint(-6, 6))))
    img = img.filter(ImageFilter.GaussianBlur(radius=3.5))
    p = os.path.join(OUT_DIR, "window_frost_rough.png")
    img.save(p)
    return p


def draw_station1_wipe_stages():
    """Generate 3 pixel-aligned parchment textures so left-to-right UV wipes never jump vertically."""
    w, h = 1024, 512
    bg, _ = make_parchment_base(w, h, seed=17)
    ink = (36, 22, 13)
    muted_ink = (92, 66, 42)
    sepia = (96, 62, 34)
    crimson_ink = (142, 26, 18)

    f_hdr = load_font(BASKERVILLE_PATH, 28, index=0)
    f_sub = load_font(BASKERVILLE_PATH, 34, index=2)
    f_argon = load_font(SNELL_PATH, 118, index=1)
    f_carbon = load_font(SNELL_PATH, 148, index=1)

    # Shared base: Header + crisp "Argon" at cy=168
    stage1 = bg.copy()
    d1 = ImageDraw.Draw(stage1)
    draw_period_frame(d1, w, h, ink=sepia)
    d1.text((w // 2, 66), "APPARATUS I · VOLTAIC BENCH", fill=sepia, font=f_hdr, anchor="mm")
    d1.line((180, 94, w - 180, 94), fill=sepia, width=2)
    cx, cy = w // 2, 168
    bbox = d1.textbbox((0, 0), "Argon", font=f_argon)
    tw = bbox[2] - bbox[0]
    d1.text((cx, cy), "Argon", fill=ink, font=f_argon, anchor="mm")
    d1.text((w // 2, 268), "Ar · XVIII · Plücker Discharge", fill=muted_ink, font=f_sub, anchor="mm")

    # Stage 2: Exact same pixels + crimson double-slash strikeout over Argon & faded Ar line
    stage2 = bg.copy()
    d2 = ImageDraw.Draw(stage2)
    draw_period_frame(d2, w, h, ink=sepia)
    d2.text((w // 2, 66), "APPARATUS I · VOLTAIC BENCH", fill=sepia, font=f_hdr, anchor="mm")
    d2.line((180, 94, w - 180, 94), fill=sepia, width=2)
    d2.text((cx, cy), "Argon", fill=muted_ink, font=f_argon, anchor="mm")
    sx0, sx1 = cx - tw // 2 - 32, cx + tw // 2 + 32
    d2.line((sx0, cy + 10, sx1, cy - 12), fill=crimson_ink, width=8)
    d2.line((sx0 + 12, cy + 24, sx1 - 8, cy + 2), fill=crimson_ink, width=5)

    # Stage 3: Exact Stage 2 + bold "Carbon" written cleanly below
    stage3 = stage2.copy()
    d3 = ImageDraw.Draw(stage3)
    d3.text((w // 2, 316), "Carbon", fill=ink, font=f_carbon, anchor="mm")
    d3.text((w // 2, 428), "C · VI · Voltaic Arc", fill=sepia, font=f_sub, anchor="mm")

    p1 = os.path.join(OUT_DIR, "parchment_argon.png")
    p2 = os.path.join(OUT_DIR, "parchment_argon_struck.png")
    p3 = os.path.join(OUT_DIR, "parchment_argon_to_carbon.png")
    stage1.save(p1)
    stage2.save(p2)
    stage3.save(p3)
    return [p1, p2, p3]


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    _, bump = make_parchment_base(1024, 512, seed=11)
    bump_path = os.path.join(OUT_DIR, "parchment_bump.png")
    bump.save(bump_path)

    paths = [
        bump_path,
        *draw_station1_wipe_stages(),
        draw_parchment_card(
            "parchment_hydrogen.png",
            "Hydrogen",
            "H · I · Balmer Series",
            header="APPARATUS II · FLINT PRISM",
            seed=31,
        ),
        draw_parchment_card(
            "parchment_neon.png",
            "Neon",
            "Ne · X · Striated Column",
            header="APPARATUS III · GEISSLER TUBE",
            seed=47,
        ),
        *make_balmer_screens(),
        *make_book_spines_atlas(),
        make_copperplate_plate(),
        make_london_night_sky(),
        make_window_frost_rough(),
    ]
    for p in paths:
        print("WROTE", p, os.path.getsize(p))


if __name__ == "__main__":
    main()
