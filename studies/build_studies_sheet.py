#!/usr/bin/env python3
"""Assemble all 4 Blender 5.3 physics & optics studies into an annotated contact sheet."""

from pathlib import Path
import textwrap
from PIL import Image, ImageDraw, ImageFont

STUDIES_DIR = Path(__file__).resolve().parent


def get_font(size: int, bold: bool = False):
    candidates = [
        "/System/Library/Fonts/HelveticaNeue.ttc",
        "/System/Library/Fonts/Helvetica.ttc",
        "/System/Library/Fonts/SFNS.ttf",
    ]
    for p in candidates:
        if Path(p).exists():
            try:
                return ImageFont.truetype(p, size=size, index=1 if bold else 0)
            except Exception:
                try:
                    return ImageFont.truetype(p, size=size)
                except Exception:
                    continue
    return ImageFont.load_default()


def main() -> None:
    panels = [
        {
            "file": STUDIES_DIR / "study_01_ab_still.png",
            "title": "STUDY 1 · True 3D Volumetric Plasma + Solidified Double-Wall Glass + 45° Knurled Brass",
            "subtitle": (
                "Left: Old surface emission clips solid white with zero interior depth.  "
                "Center (Argon) & Right (Neon): Gaussian radial volume + Faraday dark space + axial striations "
                "inside hollow borosilicate glass (IOR 1.47) & bmesh diamond knurling — internal dark cathode cup remains clearly visible."
            ),
            "labels": [("BASELINE (Surface Emit)", 24), ("VOLUMETRIC ARGON (Ar)", 465), ("VOLUMETRIC NEON (Ne)", 900)],
        },
        {
            "file": STUDIES_DIR / "study_02_flames_still.png",
            "title": "STUDY 2 · Real Mantaflow OpenVDB Fluid / Combustion Simulation",
            "subtitle": (
                "Left (Carbon Bunsen): 96-voxel OpenVDB inflow (6-12 adaptive timesteps) with premixed cyan-blue cone at nozzle "
                "transitioning to buoyant blackbody orange soot (1150-1850 K).  Right (Hydrogen Jet): Slender zero-soot "
                "translucent indigo/cobalt plume rising from a 12-tooth milled slotted Meker burner."
            ),
            "labels": [("MANTAFLOW CARBON BUNSEN (Blue Cone + Soot)", 24), ("MANTAFLOW HYDROGEN JET (Zero-Soot Indigo)", 664)],
        },
        {
            "file": STUDIES_DIR / "study_03_ab_still.png",
            "title": "STUDY 3 · Macro Optics (95mm f/2.0), Micro-Geometry & Chiaroscuro Contact Grounding",
            "subtitle": (
                "Left (Before): Flat ambient fill (World=0.30), smooth primitives, crisp plane label, deep 40mm f/8 DOF.  "
                "Right (After): Chiaroscuro negative fill (World=0), bmesh torn crepe masking tape with lifted curl contact shadow, "
                "rough-specular slate reflection (0.17-0.37), knurled brass + GAS valve bokeh."
            ),
            "labels": [("BEFORE (Flat Fill + Smooth Primitives)", 24), ("AFTER (Chiaroscuro + Torn Tape + 95mm f/2.0)", 664)],
        },
        {
            "file": STUDIES_DIR / "study_04_ab_still.png",
            "title": "STUDY 4 · Applying All 3 Physics Upgrades Back to Our 18th-Century Royal Study (Neon Station)",
            "subtitle": (
                "Left (Current Promo f514): Opaque striated surface rod + uniform fill + flat oak roughness (0.44).  "
                "Right (Physics Upgrade): Volumetric striated Neon inside thick borosilicate glass + dark cathode + knurled socket + "
                "varnished oak roughness variation (0.15-0.36) + chiaroscuro ratio (72mm f/2.2)."
            ),
            "labels": [("BEFORE (gemini_study_promo.blend f514)", 24), ("AFTER (Volumetric + Chiaroscuro + Varnish Specular)", 664)],
        },
    ]

    pw, ph = 1280, 720
    header_h = 114
    banner_h = 98
    pad = 28
    footer_h = 44

    total_w = pw + pad * 2
    total_h = header_h + len(panels) * (banner_h + ph + pad) + footer_h

    sheet = Image.new("RGB", (total_w, total_h), (14, 16, 22))
    draw = ImageDraw.Draw(sheet)

    f_hero = get_font(26, bold=True)
    f_sub = get_font(16, bold=False)
    f_title = get_font(21, bold=True)
    f_body = get_font(14, bold=False)
    f_tag = get_font(15, bold=True)

    draw.text(
        (pad, 24),
        "TheFocus.AI · Blender 5.3 Physics & Optics Studies (Sundar Pichai Blender MCP vs. Royal Study)",
        fill=(242, 232, 206),
        font=f_hero,
    )
    draw.text(
        (pad, 64),
        "4 controlled Cycles Metal studies isolating volumetric plasma, Mantaflow OpenVDB combustion, macro chiaroscuro optics, and Royal Study transferability.",
        fill=(168, 178, 196),
        font=f_sub,
    )
    draw.line([(pad, header_h - 10), (total_w - pad, header_h - 10)], fill=(70, 76, 92), width=2)

    y = header_h
    for p in panels:
        draw.rectangle([(pad, y), (pad + pw, y + banner_h)], fill=(22, 26, 35))
        draw.text((pad + 18, y + 10), p["title"], fill=(235, 210, 152), font=f_title)
        wrapped = textwrap.wrap(p["subtitle"], width=152)
        for li, line in enumerate(wrapped[:2]):
            draw.text((pad + 18, y + 42 + li * 20), line, fill=(195, 202, 216), font=f_body)

        img = Image.open(p["file"]).convert("RGB").resize((pw, ph), Image.Resampling.LANCZOS)
        sheet.paste(img, (pad, y + banner_h))
        draw.rectangle([(pad, y + banner_h), (pad + pw, y + banner_h + ph)], outline=(62, 68, 84), width=2)

        for label_txt, lx in p["labels"]:
            tb = draw.textbbox((0, 0), label_txt, font=f_tag)
            tw, th = tb[2] - tb[0], tb[3] - tb[1]
            bx0, by0 = pad + lx, y + banner_h + 14
            draw.rounded_rectangle(
                [(bx0 - 8, by0 - 5), (bx0 + tw + 10, by0 + th + 9)],
                radius=6,
                fill=(12, 14, 20),
                outline=(210, 180, 110),
                width=1,
            )
            draw.text((bx0, by0), label_txt, fill=(242, 236, 222), font=f_tag)

        y += banner_h + ph + pad

    draw.text(
        (pad, total_h - 32),
        "Rendered in Blender 5.3.0 (Cycles Apple M4 Max Metal GPU · AgX) · Studies isolated in studies/ (existing promo renders preserved untouched)",
        fill=(128, 136, 154),
        font=f_body,
    )

    out_path = STUDIES_DIR / "physics_studies_sheet.png"
    sheet.save(out_path)
    print(f"Saved master sheet: {out_path} ({total_w}x{total_h})")


if __name__ == "__main__":
    main()
