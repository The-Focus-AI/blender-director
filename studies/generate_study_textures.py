#!/usr/bin/env python3
"""Generate crisp macro paper/tape textures for Blender 5.3 physics studies."""

from pathlib import Path
import random
from PIL import Image, ImageDraw, ImageFilter, ImageFont

OUT_DIR = Path(__file__).resolve().parent / "textures"


def load_marker_font(size: int):
    candidates = [
        "/System/Library/Fonts/MarkerFelt.ttc",
        "/System/Library/Fonts/Noteworthy.ttc",
        "/System/Library/Fonts/Supplemental/Bradley Hand Bold.ttf",
        "/System/Library/Fonts/Supplemental/Chalkboard.ttc",
        "/System/Library/Fonts/Helvetica.ttc",
    ]
    for path in candidates:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, size=size)
            except Exception:
                continue
    return ImageFont.load_default()


def make_masking_tape(label: str, filename: str, seed: int = 42) -> Path:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    w, h = 1024, 320
    rng = random.Random(seed)

    # Off-white crepe masking tape base with subtle warm paper variation
    img = Image.new("RGBA", (w, h), (229, 224, 210, 255))
    px = img.load()
    bump = Image.new("L", (w, h), 128)
    bpx = bump.load()

    # Crepe paper fine vertical ridges + warm cellulose speckles
    for x in range(w):
        crepe = int(6 * (0.5 + 0.5 * ((x * 7) % 13) / 12.0) - 3)
        streak = rng.randint(-3, 3)
        for y in range(h):
            grain = rng.randint(-5, 5)
            r = max(0, min(255, 228 + crepe + streak + grain))
            g = max(0, min(255, 222 + crepe + streak + grain))
            b = max(0, min(255, 206 + crepe + streak + grain))
            px[x, y] = (r, g, b, 255)
            b_val = max(0, min(255, 128 + crepe * 5 + grain * 3))
            bpx[x, y] = b_val

    img = img.filter(ImageFilter.GaussianBlur(radius=0.55))
    bump = bump.filter(ImageFilter.GaussianBlur(radius=0.7))

    # Draw dark hand-lettered marker text slightly irregular like sharpie on tape
    txt_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    tdraw = ImageDraw.Draw(txt_layer)
    font = load_marker_font(150)
    bbox = tdraw.textbbox((0, 0), label, font=font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    tx = (w - tw) // 2 - bbox[0]
    ty = (h - th) // 2 - bbox[1] - 4

    # Slight ink bleed + saturated charcoal ink
    tdraw.text((tx, ty), label, font=font, fill=(24, 24, 26, 238))
    ink_bleed = txt_layer.filter(ImageFilter.GaussianBlur(radius=1.1))
    img = Image.alpha_composite(img, ink_bleed)
    img = Image.alpha_composite(img, txt_layer)

    out_path = OUT_DIR / filename
    bump_path = OUT_DIR / f"{Path(filename).stem}_bump.png"
    img.convert("RGB").save(out_path)
    bump.save(bump_path)
    print(f"Wrote {out_path} and {bump_path}")
    return out_path


if __name__ == "__main__":
    make_masking_tape("Argon", "tape_argon.png", seed=101)
    make_masking_tape("Carbon", "tape_carbon.png", seed=202)
