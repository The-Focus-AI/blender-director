#!/usr/bin/env python3
"""
Blender Cycles Metal Storyboard Generator & Cinema Playground Builder.

Renders fast Metal-only Cycles preview stills, extracts per-frame camera
telemetry into manifest.json, composites annotated cinema contact sheets
via Pillow, and builds a standalone zero-CDN interactive HTML Storyboard
Playground (storyboard/index.html).
"""

from __future__ import annotations

import argparse
import datetime as dt
import html
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
from typing import Any


DEFAULT_BLENDER = "/Applications/Blender.app/Contents/MacOS/Blender"
DEFAULT_UV = "/Users/wschenk/.local/bin/uv"
FONT_BOLD = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"
FONT_REGULAR = "/System/Library/Fonts/Supplemental/Arial.ttf"


BLENDER_WORKER_SCRIPT = r'''
import json
import math
import os
import sys
import time
import bpy
from mathutils import Vector

argv = sys.argv
payload_path = argv[argv.index("--") + 1]
with open(payload_path, "r", encoding="utf-8") as fh:
    cfg = json.load(fh)

scene = bpy.context.scene

# Force Apple Silicon Metal-only GPU in Cycles
cp = bpy.context.preferences.addons["cycles"].preferences
cp.compute_device_type = "METAL"
cp.get_devices()
for dev in cp.devices:
    dev.use = (dev.type == "METAL")

scene.render.engine = "CYCLES"
scene.cycles.device = "GPU"
scene.cycles.samples = int(cfg["samples"])
scene.cycles.use_adaptive_sampling = True
scene.cycles.adaptive_threshold = 0.05
scene.cycles.use_denoising = True
scene.cycles.denoiser = "OPENIMAGEDENOISE"
if hasattr(scene.cycles, "denoising_input_passes"):
    scene.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
if hasattr(scene.cycles, "denoising_use_gpu"):
    scene.cycles.denoising_use_gpu = True
if hasattr(scene.render, "use_persistent_data"):
    scene.render.use_persistent_data = True

scene.render.resolution_x = int(cfg["width"])
scene.render.resolution_y = int(cfg["height"])
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "PNG"
if hasattr(scene.render.image_settings, "color_mode"):
    scene.render.image_settings.color_mode = "RGBA"

fps = float(scene.render.fps) / float(scene.render.fps_base or 1.0)
f_start = int(scene.frame_start)
f_end = int(scene.frame_end)

if cfg.get("frames"):
    frames = [int(f) for f in cfg["frames"]]
else:
    count = max(1, int(cfg.get("count", 6)))
    if count == 1 or f_start == f_end:
        frames = [f_start]
    else:
        frames = [
            int(round(f_start + (f_end - f_start) * i / (count - 1)))
            for i in range(count)
        ]

stills_dir = cfg["stills_dir"]
os.makedirs(stills_dir, exist_ok=True)


def active_camera_for_frame(frame_num: int):
    markers = [
        m for m in scene.timeline_markers
        if m.camera is not None and m.frame <= frame_num
    ]
    if markers:
        markers.sort(key=lambda m: m.frame)
        return markers[-1].camera
    return scene.camera


def resolve_target_loc(cam_obj):
    if cam_obj is None:
        return None
    for con in cam_obj.constraints:
        if getattr(con, "mute", False):
            continue
        tgt = getattr(con, "target", None)
        if tgt is not None:
            return [round(float(v), 4) for v in tgt.matrix_world.translation]
    dof = getattr(cam_obj.data, "dof", None)
    if dof is not None and dof.focus_object is not None:
        return [round(float(v), 4) for v in dof.focus_object.matrix_world.translation]
    dist = float(dof.focus_distance) if (dof and dof.focus_distance > 0.05) else 1.5
    world_pt = cam_obj.matrix_world @ Vector((0.0, 0.0, -dist))
    return [round(float(v), 4) for v in world_pt]


def format_timecode(frame_num: int, fps_val: float) -> str:
    fps_int = max(1, int(round(fps_val)))
    idx = max(0, int(frame_num) - 1)
    ff = idx % fps_int
    total_sec = idx // fps_int
    ss = total_sec % 60
    mm = (total_sec // 60) % 60
    hh = total_sec // 3600
    return f"{hh:02d}:{mm:02d}:{ss:02d}:{ff:02d}"


records = []
total_t0 = time.perf_counter()

for idx, frame_num in enumerate(frames, start=1):
    scene.frame_set(frame_num)
    cam = active_camera_for_frame(frame_num)
    if cam is not None:
        scene.camera = cam
    bpy.context.view_layer.update()

    cam_name = cam.name if cam else "None"
    lens_mm = round(float(cam.data.lens), 2) if cam else 0.0
    dof = cam.data.dof if cam else None
    fstop = round(float(dof.aperture_fstop), 2) if dof else None
    use_dof = bool(dof.use_dof) if dof else False
    cam_loc = (
        [round(float(v), 4) for v in cam.matrix_world.translation]
        if cam else [0.0, 0.0, 0.0]
    )
    target_loc = resolve_target_loc(cam)

    still_filename = f"frame_{frame_num:04d}.png"
    still_abs = os.path.join(stills_dir, still_filename)
    scene.render.filepath = still_abs

    t0 = time.perf_counter()
    bpy.ops.render.render(write_still=True)
    render_sec = round(time.perf_counter() - t0, 3)

    records.append({
        "index": idx,
        "shot_id": f"beat_{idx:02d}",
        "frame": int(frame_num),
        "timecode": format_timecode(frame_num, fps),
        "time_sec": round((frame_num - 1) / fps, 3),
        "camera_name": cam_name,
        "lens_mm": lens_mm,
        "fstop": fstop,
        "use_dof": use_dof,
        "cam_loc": cam_loc,
        "target_loc": target_loc,
        "still": f"stills/{still_filename}",
        "render_time_sec": render_sec,
    })

total_render_sec = round(time.perf_counter() - total_t0, 3)

out_meta = {
    "blend_fps": round(fps, 3),
    "frame_start": f_start,
    "frame_end": f_end,
    "samples": int(cfg["samples"]),
    "width": int(cfg["width"]),
    "height": int(cfg["height"]),
    "total_render_sec": total_render_sec,
    "frames": records,
}
with open(cfg["raw_manifest_path"], "w", encoding="utf-8") as fh:
    json.dump(out_meta, fh, indent=2)
'''


def format_timecode(frame_num: int, fps_val: float = 24.0) -> str:
    """Format 1-based frame number into SMPTE HH:MM:SS:FF timecode."""
    fps_int = max(1, int(round(fps_val)))
    idx = max(0, int(frame_num) - 1)
    ff = idx % fps_int
    total_sec = idx // fps_int
    ss = total_sec % 60
    mm = (total_sec // 60) % 60
    hh = total_sec // 3600
    return f"{hh:02d}:{mm:02d}:{ss:02d}:{ff:02d}"


def load_shots_json(shots_json_path: Path) -> list[dict[str, Any]]:
    """Load shot definitions from a shot_list.json file (list or {shots: [...]})."""
    data = json.loads(shots_json_path.read_text(encoding="utf-8"))
    if isinstance(data, dict):
        shots = data.get("shots", [])
    elif isinstance(data, list):
        shots = data
    else:
        shots = []
    return [s for s in shots if isinstance(s, dict)]


def build_default_note(rec: dict[str, Any], prev_rec: dict[str, Any] | None) -> str:
    """Generate a concise camera-movement / framing note from telemetry."""
    loc = rec.get("cam_loc") or [0.0, 0.0, 0.0]
    tgt = rec.get("target_loc")
    lens = rec.get("lens_mm", 35.0)
    if prev_rec is None:
        return (
            f"Opening frame at X={loc[0]:+.2f}m, Y={loc[1]:+.2f}m "
            f"({lens:.0f}mm, Z={loc[2]:.2f}m)."
        )
    ploc = prev_rec.get("cam_loc") or [0.0, 0.0, 0.0]
    dx = loc[0] - ploc[0]
    dy = loc[1] - ploc[1]
    dz = loc[2] - ploc[2]
    moves = []
    if abs(dx) >= 0.05:
        moves.append(f"truck {'right' if dx > 0 else 'left'} {abs(dx):.2f}m")
    if abs(dy) >= 0.05:
        moves.append(f"dolly {'out' if dy < 0 else 'in'} {abs(dy):.2f}m")
    if abs(dz) >= 0.03:
        moves.append(f"boom {'up' if dz > 0 else 'down'} {abs(dz):.2f}m")
    move_str = ", ".join(moves) if moves else "hold framing"
    tgt_str = (
        f" · aim ({tgt[0]:+.2f}, {tgt[1]:+.2f}, {tgt[2]:.2f})"
        if tgt else ""
    )
    return f"Move: {move_str}{tgt_str}."


def enrich_frames_with_shots(
    frames: list[dict[str, Any]],
    shots: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Attach optional shot titles/notes from --shots-json to frame telemetry."""
    enriched: list[dict[str, Any]] = []
    prev = None
    for idx, rec in enumerate(frames):
        item = dict(rec)
        fnum = int(item.get("frame", 1))
        matched_shot = None
        for s in shots:
            sf = s.get("frame")
            fs = s.get("frame_start") or s.get("start_frame") or s.get("start")
            fe = s.get("frame_end") or s.get("end_frame") or s.get("end")
            if sf is not None and int(sf) == fnum:
                matched_shot = s
                break
            if fs is not None and fe is not None and int(fs) <= fnum <= int(fe):
                matched_shot = s
                break
        if matched_shot is None and idx < len(shots) and len(shots) == len(frames):
            matched_shot = shots[idx]

        if matched_shot:
            item["title"] = (
                matched_shot.get("title")
                or matched_shot.get("name")
                or f"{item.get('camera_name', 'Cam')} — Frame {fnum}"
            )
            item["note"] = (
                matched_shot.get("note")
                or matched_shot.get("notes")
                or matched_shot.get("description")
                or build_default_note(item, prev)
            )
        else:
            item.setdefault(
                "title",
                f"{item.get('camera_name', 'Cam_Hero')} — Beat {item.get('index', idx + 1):02d} (F{fnum})",
            )
            item.setdefault("note", build_default_note(item, prev))

        enriched.append(item)
        prev = item
    return enriched


def normalize_multicam_entries(
    shots_json_path: Path,
    stills_dir: Path,
    out_dir: Path,
    fps: float = 24.0,
) -> list[dict[str, Any]]:
    """Build normalized multicam panel records from shot_list.json and rendered stills."""
    shots = load_shots_json(shots_json_path)
    entries: list[dict[str, Any]] = []
    for idx, s in enumerate(shots, start=1):
        f_start = int(s.get("frame_start") or s.get("start_frame") or s.get("start") or 1)
        f_end = int(s.get("frame_end") or s.get("end_frame") or s.get("end") or f_start)
        mid_frame = int(s.get("hero_frame") or s.get("still_frame") or round((f_start + f_end) / 2))

        still_rel_cfg = s.get("still") or s.get("still_path")
        if still_rel_cfg and Path(still_rel_cfg).exists():
            still_abs = Path(still_rel_cfg).resolve()
        else:
            candidates = [
                stills_dir / f"shot_{idx:02d}.png",
                stills_dir / f"shot_{idx}.png",
                stills_dir / f"frame_{mid_frame:04d}.png",
            ]
            still_abs = next((c for c in candidates if c.exists()), candidates[0])

        rel_from_out = os.path.relpath(still_abs, out_dir)
        cam_name = s.get("camera_name") or s.get("camera") or f"Cam_{idx:02d}"
        lens_mm = s.get("lens_mm") or s.get("lens") or 35.0
        fstop = s.get("fstop") or s.get("aperture_fstop") or 2.8
        cam_loc = s.get("cam_loc") or s.get("camera_location") or s.get("cam_start")
        target_loc = s.get("target_loc") or s.get("target_location") or s.get("target_start")
        title = s.get("title") or s.get("name") or f"Shot {idx:02d} — {cam_name}"
        note = s.get("note") or s.get("notes") or s.get("description") or f"Frames {f_start}-{f_end}"

        entries.append({
            "index": idx,
            "shot_id": s.get("shot_id") or s.get("id") or f"shot_{idx:02d}",
            "title": str(title),
            "note": str(note),
            "frame": mid_frame,
            "frame_start": f_start,
            "frame_end": f_end,
            "frame_range": f"{f_start}-{f_end}",
            "timecode": f"{format_timecode(f_start, fps)} - {format_timecode(f_end, fps)}",
            "time_sec": round((f_start - 1) / fps, 3),
            "duration_sec": round((f_end - f_start + 1) / fps, 3),
            "camera_name": str(cam_name),
            "lens_mm": round(float(lens_mm), 1) if isinstance(lens_mm, (int, float)) else lens_mm,
            "fstop": round(float(fstop), 1) if isinstance(fstop, (int, float)) else fstop,
            "cam_loc": cam_loc,
            "target_loc": target_loc,
            "still": rel_from_out,
            "still_abs": str(still_abs),
            "still_exists": still_abs.exists(),
        })
    return entries


def compose_contact_sheet(
    items: list[dict[str, Any]],
    base_dir: Path,
    out_png: Path,
    title: str,
    subtitle: str,
    badge_prefix: str = "SHOT",
    footer_right: str = "TheFocus.AI  •  Cycles Metal Storyboard",
) -> None:
    """Composite a dark-cinema annotated contact sheet PNG using Pillow."""
    from PIL import Image, ImageDraw, ImageFont

    def load_font(path: str, size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
        try:
            return ImageFont.truetype(path, size=size)
        except Exception:
            return ImageFont.load_default()

    f_title = load_font(FONT_BOLD, 34)
    f_sub = load_font(FONT_REGULAR, 19)
    f_badge = load_font(FONT_BOLD, 17)
    f_tc = load_font(FONT_BOLD, 16)
    f_card_title = load_font(FONT_BOLD, 20)
    f_meta = load_font(FONT_REGULAR, 16)
    f_note = load_font(FONT_REGULAR, 15)
    f_footer = load_font(FONT_REGULAR, 15)

    n = max(1, len(items))
    cols = 1 if n == 1 else (2 if n in (2, 4) else 3)
    rows = (n + cols - 1) // cols

    margin = 48
    gutter = 26
    canvas_w = 2400
    card_w = (canvas_w - 2 * margin - (cols - 1) * gutter) // cols
    img_h = int(round(card_w * 9 / 16))
    meta_h = 114
    card_h = img_h + meta_h
    header_h = 116
    footer_h = 56
    canvas_h = margin + header_h + rows * card_h + (rows - 1) * gutter + footer_h + margin // 2

    bg_color = (11, 13, 18)
    card_bg = (20, 24, 33)
    card_border = (42, 50, 68)
    amber = (245, 158, 11)
    cyan = (56, 189, 248)
    text_main = (244, 246, 250)
    text_muted = (148, 163, 184)
    text_dim = (100, 116, 139)

    canvas = Image.new("RGB", (canvas_w, canvas_h), bg_color)
    draw = ImageDraw.Draw(canvas, "RGBA")

    # Header accent bar & title
    draw.rectangle([margin, margin, margin + 6, margin + 74], fill=amber)
    draw.text((margin + 22, margin), title.upper(), font=f_title, fill=text_main)
    draw.text((margin + 22, margin + 46), subtitle, font=f_sub, fill=text_muted)

    # Header right pill
    pill_txt = f"{len(items)} PANELS"
    bbox = draw.textbbox((0, 0), pill_txt, font=f_badge)
    pw = (bbox[2] - bbox[0]) + 28
    ph = 34
    px = canvas_w - margin - pw
    py = margin + 8
    draw.rounded_rectangle([px, py, px + pw, py + ph], radius=8, fill=(28, 35, 49), outline=card_border, width=1)
    draw.text((px + 14, py + 7), pill_txt, font=f_badge, fill=cyan)

    # Subtle divider line
    draw.line([(margin, margin + header_h - 18), (canvas_w - margin, margin + header_h - 18)], fill=(30, 36, 50), width=2)

    def fit_text(text: str, font: ImageFont.ImageFont, max_w: int) -> str:
        if draw.textlength(text, font=font) <= max_w:
            return text
        t = text
        while len(t) > 4 and draw.textlength(t + "…", font=font) > max_w:
            t = t[:-1]
        return t + "…"

    for i, item in enumerate(items):
        r = i // cols
        c = i % cols
        x0 = margin + c * (card_w + gutter)
        y0 = margin + header_h + r * (card_h + gutter)

        draw.rounded_rectangle(
            [x0, y0, x0 + card_w, y0 + card_h],
            radius=12,
            fill=card_bg,
            outline=card_border,
            width=2,
        )

        # Load & fit 16:9 frame
        still_rel = item.get("still", "")
        still_path = Path(still_rel) if os.path.isabs(still_rel) else (base_dir / still_rel)
        if still_path.exists():
            with Image.open(still_path) as im:
                im_rgb = im.convert("RGB").resize((card_w - 4, img_h - 2), Image.Resampling.LANCZOS)
                canvas.paste(im_rgb, (x0 + 2, y0 + 2))
        else:
            draw.rectangle([x0 + 2, y0 + 2, x0 + card_w - 2, y0 + img_h], fill=(16, 18, 25))
            draw.text((x0 + 24, y0 + img_h // 2 - 12), f"Missing: {still_rel}", font=f_meta, fill=(239, 68, 68))

        # Top-left shot badge
        idx_num = item.get("index", i + 1)
        badge_txt = f"{badge_prefix} {idx_num:02d}"
        bb = draw.textbbox((0, 0), badge_txt, font=f_badge)
        bw = (bb[2] - bb[0]) + 22
        bh = 28
        draw.rounded_rectangle([x0 + 14, y0 + 14, x0 + 14 + bw, y0 + 14 + bh], radius=6, fill=amber)
        draw.text((x0 + 25, y0 + 18), badge_txt, font=f_badge, fill=(11, 13, 18))

        # Top-right timecode / frame pill
        fr_label = item.get("frame_range") or f"F{int(item.get('frame', 0)):04d}"
        tc_short = str(item.get("timecode", "00:00:00:00")).split(" ")[0]
        tc_txt = f"{tc_short}  •  {fr_label}"
        tb = draw.textbbox((0, 0), tc_txt, font=f_tc)
        tw = (tb[2] - tb[0]) + 22
        draw.rounded_rectangle(
            [x0 + card_w - 14 - tw, y0 + 14, x0 + card_w - 14, y0 + 14 + bh],
            radius=6,
            fill=(11, 13, 18, 215),
            outline=(71, 85, 105, 180),
            width=1,
        )
        draw.text((x0 + card_w - 14 - tw + 11, y0 + 19), tc_txt, font=f_tc, fill=text_main)

        # Metadata bar below frame
        my = y0 + img_h + 12
        pad_x = x0 + 18
        max_text_w = card_w - 36

        card_title = fit_text(str(item.get("title", f"Shot {idx_num:02d}")), f_card_title, max_text_w)
        draw.text((pad_x, my), card_title, font=f_card_title, fill=text_main)

        cam_name = item.get("camera_name", "Cam")
        lens_mm = item.get("lens_mm", 0)
        fstop = item.get("fstop")
        fstop_str = f"f/{fstop}" if fstop is not None else "DOF off"
        loc = item.get("cam_loc")
        loc_str = f"({loc[0]:+.2f}, {loc[1]:+.2f}, {loc[2]:.2f})" if isinstance(loc, list) and len(loc) == 3 else ""
        meta_line = f"{cam_name}  |  {lens_mm}mm  |  {fstop_str}"
        if loc_str:
            meta_line += f"  |  Cam {loc_str}"
        meta_line = fit_text(meta_line, f_meta, max_text_w)
        draw.text((pad_x, my + 28), meta_line, font=f_meta, fill=cyan)

        note_raw = str(item.get("note", "")).strip()
        if note_raw:
            wrapped = textwrap.wrap(note_raw, width=max(32, int(max_text_w / 8.2)))
            line1 = fit_text(wrapped[0], f_note, max_text_w)
            draw.text((pad_x, my + 54), line1, font=f_note, fill=text_muted)
            if len(wrapped) > 1:
                line2 = fit_text(wrapped[1], f_note, max_text_w)
                draw.text((pad_x, my + 74), line2, font=f_note, fill=text_muted)

    # Footer
    fy = canvas_h - margin // 2 - 22
    ts_str = dt.datetime.now().strftime("%Y-%m-%d %H:%M")
    draw.text((margin, fy), f"Generated {ts_str}  •  {out_png.name}", font=f_footer, fill=text_dim)
    r_w = draw.textlength(footer_right, font=f_footer)
    draw.text((canvas_w - margin - r_w, fy), footer_right, font=f_footer, fill=text_dim)

    out_png.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_png, format="PNG", optimize=True)


def run_pillow_compose(
    items: list[dict[str, Any]],
    base_dir: Path,
    out_png: Path,
    title: str,
    subtitle: str,
    badge_prefix: str = "SHOT",
    uv_bin: str = DEFAULT_UV,
) -> None:
    """Invoke Pillow compositing directly or via uv --with pillow if PIL isn't installed."""
    try:
        import PIL  # noqa: F401
        compose_contact_sheet(items, base_dir, out_png, title, subtitle, badge_prefix)
        return
    except ImportError:
        pass

    payload = {
        "items": items,
        "base_dir": str(base_dir.resolve()),
        "out_png": str(out_png.resolve()),
        "title": title,
        "subtitle": subtitle,
        "badge_prefix": badge_prefix,
    }
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as tf:
        json.dump(payload, tf)
        payload_path = tf.name

    uv_exe = uv_bin if Path(uv_bin).exists() else (shutil.which("uv") or "uv")
    script_self = str(Path(__file__).resolve())
    try:
        subprocess.run(
            [uv_exe, "run", "--with", "pillow", "python3", script_self, "--_compose-json", payload_path],
            check=True,
        )
    finally:
        if os.path.exists(payload_path):
            os.unlink(payload_path)


def build_html_playground(manifest: dict[str, Any], out_html: Path) -> None:
    """Generate standalone zero-CDN dark-cinema interactive HTML Storyboard Playground."""
    data_json = json.dumps(manifest, indent=2).replace("</", "<\\/")
    page_title = html.escape(str(manifest.get("title", "Storyboard Playground")))

    html_doc = f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{page_title}</title>
  <style>
    :root {{
      --bg: #090b10;
      --bg-elev: #11151f;
      --bg-card: #161b28;
      --bg-hover: #1d2436;
      --border: #262f45;
      --border-hi: #3b496b;
      --text: #f3f6fc;
      --text-muted: #94a3b8;
      --text-dim: #64748b;
      --amber: #f59e0b;
      --amber-soft: rgba(245, 158, 11, 0.16);
      --cyan: #38bdf8;
      --cyan-soft: rgba(56, 189, 248, 0.14);
      --emerald: #34d399;
      --emerald-soft: rgba(52, 211, 153, 0.14);
      --rose: #fb7185;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }}
    * {{ box-sizing: border-box; }}
    html, body {{
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }}
    button {{
      font: inherit;
      color: inherit;
      cursor: pointer;
      border: none;
      background: none;
    }}
    .app-shell {{
      max-width: 1460px;
      margin: 0 auto;
      padding: 20px 24px 64px;
    }}
    .topbar {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 20px;
    }}
    .brand {{
      display: flex;
      align-items: center;
      gap: 14px;
    }}
    .brand-bar {{
      width: 5px;
      height: 44px;
      border-radius: 3px;
      background: linear-gradient(180deg, var(--amber), #d97706);
    }}
    .brand h1 {{
      margin: 0;
      font-size: 20px;
      font-weight: 700;
      letter-spacing: 0.02em;
    }}
    .brand-meta {{
      font-size: 12px;
      color: var(--text-muted);
      font-family: var(--mono);
      margin-top: 2px;
    }}
    .controls-row {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }}
    .seg-group {{
      display: inline-flex;
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 4px;
      gap: 4px;
    }}
    .seg-btn {{
      padding: 7px 14px;
      border-radius: 7px;
      font-size: 13px;
      font-weight: 600;
      color: var(--text-muted);
      transition: all 0.15s ease;
    }}
    .seg-btn:hover {{ color: var(--text); background: rgba(255,255,255,0.04); }}
    .seg-btn.active {{
      background: var(--amber);
      color: #090b10;
    }}
    .pill-toggle {{
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 8px 13px;
      border-radius: 9px;
      border: 1px solid var(--border);
      background: var(--bg-elev);
      font-size: 13px;
      font-weight: 600;
      color: var(--text-muted);
    }}
    .pill-toggle.on {{
      border-color: var(--cyan);
      background: var(--cyan-soft);
      color: var(--cyan);
    }}
    .dot {{
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: currentColor;
    }}

    /* Animatic Scrubber Bar */
    .animatic-bar {{
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 18px;
      margin-bottom: 22px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 16px;
    }}
    .play-btn {{
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 8px 16px;
      border-radius: 8px;
      background: var(--amber);
      color: #090b10;
      font-weight: 700;
      font-size: 13px;
      min-width: 112px;
      justify-content: center;
    }}
    .play-btn.playing {{
      background: var(--cyan);
    }}
    .scrubber-track {{
      flex: 1;
      min-width: 240px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }}
    .scrubber-ticks {{
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(48px, 1fr));
      gap: 6px;
    }}
    .tick-btn {{
      padding: 6px 8px;
      border-radius: 7px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text-muted);
      text-align: center;
      transition: all 0.12s ease;
    }}
    .tick-btn:hover {{ border-color: var(--border-hi); color: var(--text); }}
    .tick-btn.active {{
      border-color: var(--amber);
      background: var(--amber-soft);
      color: var(--amber);
      font-weight: 700;
    }}
    .scrubber-readout {{
      font-family: var(--mono);
      font-size: 12px;
      color: var(--text-muted);
      display: flex;
      align-items: center;
      gap: 12px;
    }}
    .speed-btn {{
      padding: 4px 9px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg-card);
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text-muted);
    }}
    .speed-btn.active {{
      border-color: var(--cyan);
      color: var(--cyan);
    }}

    /* Featured Stage Preview when Scrubbing */
    .stage-strip {{
      display: grid;
      grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
      gap: 18px;
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
      margin-bottom: 22px;
    }}
    @media (max-width: 960px) {{
      .stage-strip {{ grid-template-columns: 1fr; }}
    }}
    .stage-viewport {{
      position: relative;
      aspect-ratio: 16 / 9;
      background: #05070b;
      border-radius: 10px;
      overflow: hidden;
      border: 1px solid var(--border);
      cursor: zoom-in;
    }}
    .stage-viewport img {{
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }}
    .stage-info {{
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 12px;
    }}
    .stage-info h2 {{
      margin: 0 0 6px;
      font-size: 18px;
    }}
    .stage-note {{
      color: var(--text-muted);
      font-size: 14px;
      margin: 0;
    }}
    .telemetry-grid {{
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }}
    .tel-box {{
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
    }}
    .tel-k {{
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--text-dim);
      font-family: var(--mono);
    }}
    .tel-v {{
      font-size: 13px;
      font-family: var(--mono);
      color: var(--cyan);
      margin-top: 2px;
      word-break: break-word;
    }}

    /* Storyboard Cards Grid */
    .cards-grid {{
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 18px;
    }}
    @media (max-width: 1100px) {{
      .cards-grid {{ grid-template-columns: repeat(2, minmax(0, 1fr)); }}
    }}
    @media (max-width: 680px) {{
      .cards-grid {{ grid-template-columns: 1fr; }}
    }}
    .shot-card {{
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      transition: transform 0.14s ease, border-color 0.14s ease;
    }}
    .shot-card:hover {{
      transform: translateY(-2px);
      border-color: var(--border-hi);
    }}
    .shot-card.is-active {{
      border-color: var(--amber);
      box-shadow: 0 0 0 1px var(--amber);
    }}
    .thumb-wrap {{
      position: relative;
      aspect-ratio: 16 / 9;
      background: #05070b;
      overflow: hidden;
      cursor: zoom-in;
    }}
    .thumb-wrap img {{
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }}
    .badge-tl {{
      position: absolute;
      top: 10px;
      left: 10px;
      background: var(--amber);
      color: #090b10;
      font-family: var(--mono);
      font-weight: 800;
      font-size: 11px;
      padding: 3px 8px;
      border-radius: 6px;
    }}
    .badge-tr {{
      position: absolute;
      top: 10px;
      right: 10px;
      background: rgba(9, 11, 16, 0.85);
      border: 1px solid rgba(148, 163, 184, 0.25);
      color: var(--text);
      font-family: var(--mono);
      font-size: 11px;
      padding: 3px 8px;
      border-radius: 6px;
    }}
    .hud-overlay {{
      position: absolute;
      inset: 0;
      pointer-events: none;
      display: none;
      flex-direction: column;
      justify-content: flex-end;
      padding: 10px;
      background: linear-gradient(180deg, rgba(0,0,0,0) 45%, rgba(6,9,15,0.88) 100%);
      font-family: var(--mono);
      font-size: 11px;
      color: var(--cyan);
    }}
    body.show-telemetry .hud-overlay {{ display: flex; }}
    .hud-reticle {{
      position: absolute;
      inset: 14px;
      border: 1px dashed rgba(56, 189, 248, 0.25);
      border-radius: 4px;
    }}
    .card-body {{
      padding: 12px 14px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      flex: 1;
    }}
    .card-title {{
      font-size: 15px;
      font-weight: 700;
      margin: 0;
    }}
    .card-meta {{
      font-family: var(--mono);
      font-size: 12px;
      color: var(--cyan);
    }}
    .card-note {{
      font-size: 13px;
      color: var(--text-muted);
      margin: 0;
      flex: 1;
    }}
    .card-actions {{
      display: flex;
      gap: 8px;
      padding-top: 6px;
    }}
    .mini-btn {{
      padding: 6px 10px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--bg-elev);
      font-size: 12px;
      font-weight: 600;
      color: var(--text-muted);
    }}
    .mini-btn:hover {{ color: var(--text); border-color: var(--border-hi); }}
    .mini-btn.copied {{ border-color: var(--emerald); color: var(--emerald); }}

    /* CLI Command Box */
    .cli-panel {{
      margin-top: 24px;
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px 18px;
    }}
    .cli-header {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 10px;
    }}
    .cli-code {{
      font-family: var(--mono);
      font-size: 12px;
      background: #06080d;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      color: #e2e8f0;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-all;
      margin: 0;
    }}

    /* Video Comparison Tab */
    .video-toolbar {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 18px;
      margin-bottom: 18px;
    }}
    .video-grid {{
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 18px;
    }}
    @media (max-width: 1120px) {{
      .video-grid {{ grid-template-columns: 1fr; }}
    }}
    .video-card {{
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }}
    .video-head {{
      padding: 12px 14px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }}
    .status-pill {{
      font-family: var(--mono);
      font-size: 11px;
      padding: 3px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      color: var(--text-muted);
    }}
    .status-pill.ready {{
      border-color: var(--emerald);
      background: var(--emerald-soft);
      color: var(--emerald);
    }}
    .status-pill.missing {{
      border-color: var(--amber);
      background: var(--amber-soft);
      color: var(--amber);
    }}
    .video-stage {{
      position: relative;
      aspect-ratio: 16 / 9;
      background: #05070b;
    }}
    .video-stage video {{
      width: 100%;
      height: 100%;
      display: block;
      object-fit: contain;
    }}
    .video-fallback {{
      position: absolute;
      inset: 0;
      display: none;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 18px;
      text-align: center;
      color: var(--text-muted);
      font-size: 13px;
      background: #070a10;
    }}
    .video-fallback.visible {{ display: flex; }}
    .video-foot {{
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }}

    /* Contact sheet gallery */
    .sheets-row {{
      margin-top: 22px;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
      gap: 18px;
    }}
    .sheet-box {{
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px;
    }}
    .sheet-box img {{
      width: 100%;
      height: auto;
      border-radius: 8px;
      display: block;
      border: 1px solid var(--border);
      cursor: zoom-in;
    }}

    /* Empty notice */
    .notice-box {{
      background: var(--bg-elev);
      border: 1px dashed var(--border-hi);
      border-radius: 12px;
      padding: 32px 24px;
      text-align: center;
      color: var(--text-muted);
    }}

    /* Lightbox Modal */
    .lightbox {{
      position: fixed;
      inset: 0;
      background: rgba(4, 6, 10, 0.92);
      z-index: 1000;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }}
    .lightbox.open {{ display: flex; }}
    .lb-dialog {{
      width: min(1200px, 100%);
      max-height: 94vh;
      background: var(--bg-elev);
      border: 1px solid var(--border-hi);
      border-radius: 14px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }}
    .lb-top {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 18px;
      border-bottom: 1px solid var(--border);
      gap: 12px;
    }}
    .lb-media {{
      position: relative;
      background: #04060a;
      display: flex;
      align-items: center;
      justify-content: center;
      max-height: 64vh;
      overflow: hidden;
    }}
    .lb-media img {{
      max-width: 100%;
      max-height: 64vh;
      object-fit: contain;
      display: block;
    }}
    .lb-bottom {{
      padding: 14px 18px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }}
    .hidden {{ display: none !important; }}
  </style>
</head>
<body class="show-telemetry">
  <div class="app-shell">
    <header class="topbar">
      <div class="brand">
        <div class="brand-bar"></div>
        <div>
          <h1 id="pageTitle">{page_title}</h1>
          <div class="brand-meta" id="sceneMeta"></div>
        </div>
      </div>
      <div class="controls-row">
        <div class="seg-group" role="tablist">
          <button class="seg-btn active" data-view="dolly">Single-Take Dolly</button>
          <button class="seg-btn" data-view="multicam">6-Shot Multicam</button>
          <button class="seg-btn" data-view="videos">Video Preview</button>
        </div>
        <button id="telemetryToggle" class="pill-toggle on" title="Shortcut: T">
          <span class="dot"></span>
          <span>Telemetry HUD</span>
        </button>
      </div>
    </header>

    <!-- Storyboard View (Dolly or Multicam) -->
    <section id="storyboardSection">
      <div class="animatic-bar">
        <button id="animPlayBtn" class="play-btn" title="Shortcut: Space">Play Animatic</button>
        <div class="scrubber-track">
          <div id="scrubberTicks" class="scrubber-ticks"></div>
          <div class="scrubber-readout">
            <span id="scrubberStatus">Beat 01</span>
            <span>Speed:</span>
            <button class="speed-btn" data-ms="1800">0.5x</button>
            <button class="speed-btn active" data-ms="1000">1x</button>
            <button class="speed-btn" data-ms="550">2x</button>
            <span style="margin-left:auto;color:var(--text-dim);">Keys: ← / → navigate · Space play · T HUD</span>
          </div>
        </div>
      </div>

      <div id="emptyMulticamNotice" class="notice-box hidden">
        <h3 style="margin-top:0;color:var(--text);">6-Shot Multicam Storyboard Not Integrated Yet</h3>
        <p>Run <code>scripts/storyboard.py</code> with <code>--shots-json shots/shot_list.json --multicam-stills-dir renders/multicam_stills --skip-render</code> once multicam stills are ready.</p>
      </div>

      <div id="stageContainer">
        <div class="stage-strip">
          <div id="stageViewport" class="stage-viewport" title="Click to open lightbox">
            <img id="stageImg" src="" alt="Selected Storyboard Frame" />
            <span id="stageBadgeTL" class="badge-tl"></span>
            <span id="stageBadgeTR" class="badge-tr"></span>
            <div class="hud-overlay">
              <div class="hud-reticle"></div>
              <div id="stageHudText"></div>
            </div>
          </div>
          <div class="stage-info">
            <div>
              <h2 id="stageTitle"></h2>
              <p id="stageNote" class="stage-note"></p>
            </div>
            <div id="stageTelemetry" class="telemetry-grid"></div>
            <div class="card-actions">
              <button id="stageInspectBtn" class="mini-btn">Inspect Lightbox</button>
              <button id="stageCopyCliBtn" class="mini-btn">Copy Shot Render CLI</button>
            </div>
          </div>
        </div>

        <div id="cardsGrid" class="cards-grid"></div>
      </div>

      <div class="cli-panel">
        <div class="cli-header">
          <strong>Reproducible Blender Render Commands</strong>
          <div class="card-actions" style="padding-top:0;">
            <button class="mini-btn" data-cli-preset="shot">Selected Shot</button>
            <button class="mini-btn" data-cli-preset="eevee">EEVEE Playblast</button>
            <button class="mini-btn" data-cli-preset="draft">Cycles Draft</button>
            <button class="mini-btn" data-cli-preset="final">Cycles Final (Resumable)</button>
            <button id="copyMainCliBtn" class="mini-btn">Copy Command</button>
          </div>
        </div>
        <pre id="cliCommandBox" class="cli-code"></pre>
      </div>

      <div id="sheetsRow" class="sheets-row"></div>
    </section>

    <!-- Video Preview Comparison Tab -->
    <section id="videosSection" class="hidden">
      <div class="video-toolbar">
        <div>
          <strong>Render Pipeline Video Comparison</strong>
          <div style="font-size:12px;color:var(--text-muted);">
            Side-by-side playback for EEVEE Playblast, Cycles Draft, and Multicam EEVEE
          </div>
        </div>
        <div class="card-actions" style="padding-top:0;">
          <button id="syncPlayBtn" class="play-btn" style="min-width:96px;">Play All</button>
          <button id="syncPauseBtn" class="mini-btn">Pause All</button>
          <button id="syncRestartBtn" class="mini-btn">Restart All</button>
        </div>
      </div>
      <div id="videoGrid" class="video-grid"></div>
    </section>
  </div>

  <!-- Lightbox Modal -->
  <div id="lightbox" class="lightbox" role="dialog" aria-modal="true">
    <div class="lb-dialog">
      <div class="lb-top">
        <strong id="lbTitle">Shot Preview</strong>
        <div class="card-actions" style="padding-top:0;">
          <button id="lbPrevBtn" class="mini-btn">← Prev</button>
          <button id="lbPlayBtn" class="mini-btn">Play</button>
          <button id="lbNextBtn" class="mini-btn">Next →</button>
          <button id="lbCloseBtn" class="mini-btn">Close (Esc)</button>
        </div>
      </div>
      <div class="lb-media">
        <img id="lbImg" src="" alt="Lightbox Preview" />
        <div class="hud-overlay">
          <div class="hud-reticle"></div>
          <div id="lbHudText"></div>
        </div>
      </div>
      <div class="lb-bottom">
        <div id="lbMetaLine" class="card-meta"></div>
        <div id="lbNote" class="card-note"></div>
        <pre id="lbCliBox" class="cli-code"></pre>
        <div class="card-actions" style="padding-top:0;">
          <button id="lbCopyBtn" class="mini-btn">Copy Shot CLI</button>
        </div>
      </div>
    </div>
  </div>

  <script>
    window.STORYBOARD_DATA = {data_json};

    (function() {{
      const DATA = window.STORYBOARD_DATA || {{}};
      const dollyItems = DATA.frames || [];
      const multicamItems = DATA.multicam || [];
      const videos = DATA.videos || [
        {{
          id: "eevee",
          title: "EEVEE Playblast",
          src: "../renders/eevee_playblast.mp4",
          spec: "BLENDER_EEVEE · 1280x720 · 24 fps",
          cli: "python3 scripts/render_pipeline.py --blend emission_spectra_lab.blend --mode eevee --out renders/eevee_playblast.mp4"
        }},
        {{
          id: "draft",
          title: "Cycles Draft",
          src: "../renders/cycles_draft.mp4",
          spec: "CYCLES Metal · 960x540 · 16 spp · step 2",
          cli: "python3 scripts/render_pipeline.py --blend emission_spectra_lab.blend --mode draft --out renders/cycles_draft.mp4"
        }},
        {{
          id: "multicam",
          title: "6-Shot Multicam EEVEE",
          src: "../renders/multicam_eevee.mp4",
          spec: "6 Cameras · 1280x720 · 24 fps",
          cli: "python3 scripts/render_pipeline.py --blend emission_spectra_multicam.blend --mode eevee --out renders/multicam_eevee.mp4"
        }}
      ];

      let currentView = "dolly";
      let activeIndex = 0;
      let animTimer = null;
      let animIntervalMs = 1000;
      let cliPreset = "shot";

      const sceneMetaEl = document.getElementById("sceneMeta");
      const rs = DATA.render_settings || {{}};
      sceneMetaEl.textContent = `${{DATA.blend_file || "emission_spectra_lab.blend"}} · ${{rs.width || 960}}x${{rs.height || 540}} · ${{rs.samples || 20}} spp Cycles Metal · ${{rs.fps || 24}} fps · F${{rs.frame_start || 1}}–${{rs.frame_end || 168}}`;

      function activeItems() {{
        return currentView === "multicam" ? multicamItems : dollyItems;
      }}

      function shotRenderCli(item) {{
        if (!item) return "";
        const blend = currentView === "multicam"
          ? (DATA.multicam_blend || "emission_spectra_multicam.blend")
          : (DATA.blend_file || "emission_spectra_lab.blend");
        if (currentView === "multicam" && item.frame_start && item.frame_end) {{
          return `python3 scripts/render_pipeline.py --blend ${{blend}} --mode lookdev --start ${{item.frame_start}} --end ${{item.frame_end}} --out renders/shot_${{String(item.index).padStart(2, "0")}}.mp4`;
        }}
        const f = item.frame || 1;
        return `/Applications/Blender.app/Contents/MacOS/Blender -b ${{blend}} -E CYCLES -- --cycles-device METAL -f ${{f}}`;
      }}

      function presetCli(preset, item) {{
        const blend = DATA.blend_file || "emission_spectra_lab.blend";
        if (preset === "eevee") return `python3 scripts/render_pipeline.py --blend ${{blend}} --mode eevee --out renders/eevee_playblast.mp4`;
        if (preset === "draft") return `python3 scripts/render_pipeline.py --blend ${{blend}} --mode draft --out renders/cycles_draft.mp4`;
        if (preset === "final") return `python3 scripts/render_pipeline.py --blend ${{blend}} --mode final --resume --out renders/cycles_final.mp4`;
        return shotRenderCli(item);
      }}

      function copyText(text, btn) {{
        const done = () => {{
          if (!btn) return;
          const orig = btn.textContent;
          btn.textContent = "Copied!";
          btn.classList.add("copied");
          setTimeout(() => {{
            btn.textContent = orig;
            btn.classList.remove("copied");
          }}, 1300);
        }};
        if (navigator.clipboard && navigator.clipboard.writeText) {{
          navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
        }} else {{
          fallbackCopy(text, done);
        }}
      }}

      function fallbackCopy(text, cb) {{
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        try {{ document.execCommand("copy"); }} catch (e) {{}}
        document.body.removeChild(ta);
        if (cb) cb();
      }}

      function formatVec(v) {{
        if (!Array.isArray(v) || v.length !== 3) return "—";
        return `(${{Number(v[0]).toFixed(2)}}, ${{Number(v[1]).toFixed(2)}}, ${{Number(v[2]).toFixed(2)}})`;
      }}

      function renderStoryboard() {{
        const items = activeItems();
        const emptyNotice = document.getElementById("emptyMulticamNotice");
        const stageContainer = document.getElementById("stageContainer");

        if (!items.length) {{
          emptyNotice.classList.remove("hidden");
          stageContainer.classList.add("hidden");
          document.getElementById("scrubberTicks").innerHTML = "";
          document.getElementById("scrubberStatus").textContent = "No items";
          return;
        }}
        emptyNotice.classList.add("hidden");
        stageContainer.classList.remove("hidden");

        if (activeIndex >= items.length) activeIndex = 0;

        // Ticks
        const ticksEl = document.getElementById("scrubberTicks");
        ticksEl.innerHTML = "";
        items.forEach((it, idx) => {{
          const btn = document.createElement("button");
          btn.className = "tick-btn" + (idx === activeIndex ? " active" : "");
          const lbl = currentView === "multicam"
            ? `S${{String(it.index || idx + 1).padStart(2, "0")}} · F${{it.frame_range || it.frame}}`
            : `B${{String(it.index || idx + 1).padStart(2, "0")}} · F${{it.frame}}`;
          btn.textContent = lbl;
          btn.onclick = () => {{ stopAnimatic(); selectIndex(idx); }};
          ticksEl.appendChild(btn);
        }});

        // Cards
        const grid = document.getElementById("cardsGrid");
        grid.innerHTML = "";
        items.forEach((it, idx) => {{
          const card = document.createElement("article");
          card.className = "shot-card" + (idx === activeIndex ? " is-active" : "");

          const prefix = currentView === "multicam" ? "SHOT" : "BEAT";
          const frLabel = it.frame_range ? `F${{it.frame_range}}` : `F${{it.frame}}`;
          const fstopTxt = it.fstop != null ? `f/${{it.fstop}}` : "DOF off";
          const hudTxt = `${{it.camera_name}} · ${{it.lens_mm}}mm · ${{fstopTxt}} · ${{it.timecode}}`;

          card.innerHTML = `
            <div class="thumb-wrap">
              <img src="${{it.still}}" alt="${{it.title}}" loading="lazy" />
              <span class="badge-tl">${{prefix}} ${{String(it.index || idx + 1).padStart(2, "0")}}</span>
              <span class="badge-tr">${{frLabel}}</span>
              <div class="hud-overlay">
                <div class="hud-reticle"></div>
                <div>${{hudTxt}}</div>
              </div>
            </div>
            <div class="card-body">
              <h3 class="card-title">${{it.title}}</h3>
              <div class="card-meta">${{it.camera_name}} · ${{it.lens_mm}}mm · ${{fstopTxt}} · ${{it.timecode}}</div>
              <p class="card-note">${{it.note || ""}}</p>
              <div class="card-actions">
                <button class="mini-btn inspect-btn">Inspect</button>
                <button class="mini-btn copy-btn">Copy Render CLI</button>
              </div>
            </div>
          `;
          card.querySelector(".thumb-wrap").onclick = () => openLightbox(idx);
          card.querySelector(".inspect-btn").onclick = () => openLightbox(idx);
          const copyBtn = card.querySelector(".copy-btn");
          copyBtn.onclick = () => copyText(shotRenderCli(it), copyBtn);
          grid.appendChild(card);
        }});

        updateStage();
        renderSheetsRow();
      }}

      function updateStage() {{
        const items = activeItems();
        const it = items[activeIndex];
        if (!it) return;

        const prefix = currentView === "multicam" ? "SHOT" : "BEAT";
        const frLabel = it.frame_range ? `F${{it.frame_range}}` : `F${{it.frame}}`;
        const fstopTxt = it.fstop != null ? `f/${{it.fstop}}` : "DOF off";

        document.getElementById("stageImg").src = it.still;
        document.getElementById("stageBadgeTL").textContent = `${{prefix}} ${{String(it.index || activeIndex + 1).padStart(2, "0")}}`;
        document.getElementById("stageBadgeTR").textContent = `${{it.timecode}} · ${{frLabel}}`;
        document.getElementById("stageHudText").textContent = `${{it.camera_name}} | ${{it.lens_mm}}mm | ${{fstopTxt}} | Cam ${{formatVec(it.cam_loc)}}`;
        document.getElementById("stageTitle").textContent = it.title;
        document.getElementById("stageNote").textContent = it.note || "";
        document.getElementById("scrubberStatus").textContent = `${{prefix}} ${{String(it.index || activeIndex + 1).padStart(2, "0")}} / ${{String(items.length).padStart(2, "0")}} · ${{it.timecode}}`;

        document.getElementById("stageTelemetry").innerHTML = `
          <div class="tel-box"><div class="tel-k">Camera</div><div class="tel-v">${{it.camera_name}}</div></div>
          <div class="tel-box"><div class="tel-k">Optics</div><div class="tel-v">${{it.lens_mm}} mm · ${{fstopTxt}}</div></div>
          <div class="tel-box"><div class="tel-k">Cam XYZ</div><div class="tel-v">${{formatVec(it.cam_loc)}}</div></div>
          <div class="tel-box"><div class="tel-k">Target XYZ</div><div class="tel-v">${{formatVec(it.target_loc)}}</div></div>
        `;

        document.querySelectorAll(".tick-btn").forEach((b, idx) => b.classList.toggle("active", idx === activeIndex));
        document.querySelectorAll(".shot-card").forEach((c, idx) => c.classList.toggle("is-active", idx === activeIndex));

        document.getElementById("cliCommandBox").textContent = presetCli(cliPreset, it);

        if (document.getElementById("lightbox").classList.contains("open")) {{
          syncLightbox(it);
        }}
      }}

      function selectIndex(idx) {{
        const items = activeItems();
        if (!items.length) return;
        activeIndex = (idx + items.length) % items.length;
        updateStage();
      }}

      function startAnimatic() {{
        stopAnimatic();
        const btn = document.getElementById("animPlayBtn");
        const lbBtn = document.getElementById("lbPlayBtn");
        btn.textContent = "Pause Animatic";
        btn.classList.add("playing");
        lbBtn.textContent = "Pause";
        animTimer = setInterval(() => selectIndex(activeIndex + 1), animIntervalMs);
      }}

      function stopAnimatic() {{
        if (animTimer) {{
          clearInterval(animTimer);
          animTimer = null;
        }}
        const btn = document.getElementById("animPlayBtn");
        const lbBtn = document.getElementById("lbPlayBtn");
        btn.textContent = "Play Animatic";
        btn.classList.remove("playing");
        lbBtn.textContent = "Play";
      }}

      function toggleAnimatic() {{
        if (animTimer) stopAnimatic();
        else startAnimatic();
      }}

      function syncLightbox(it) {{
        const fstopTxt = it.fstop != null ? `f/${{it.fstop}}` : "DOF off";
        document.getElementById("lbTitle").textContent = it.title;
        document.getElementById("lbImg").src = it.still;
        document.getElementById("lbHudText").textContent = `${{it.camera_name}} · ${{it.lens_mm}}mm · ${{fstopTxt}} · ${{it.timecode}} · Cam ${{formatVec(it.cam_loc)}} -> Tgt ${{formatVec(it.target_loc)}}`;
        document.getElementById("lbMetaLine").textContent = `${{it.camera_name}} · ${{it.lens_mm}}mm · ${{fstopTxt}} · ${{it.timecode}} · Frame ${{it.frame_range || it.frame}}`;
        document.getElementById("lbNote").textContent = it.note || "";
        document.getElementById("lbCliBox").textContent = shotRenderCli(it);
      }}

      function openLightbox(idx) {{
        selectIndex(idx);
        const it = activeItems()[activeIndex];
        if (!it) return;
        syncLightbox(it);
        document.getElementById("lightbox").classList.add("open");
      }}

      function closeLightbox() {{
        document.getElementById("lightbox").classList.remove("open");
      }}

      function renderSheetsRow() {{
        const row = document.getElementById("sheetsRow");
        const sheets = DATA.contact_sheets || [{{ title: "Dolly Storyboard Contact Sheet", path: "contact_sheet.png" }}];
        row.innerHTML = "";
        sheets.forEach((sh) => {{
          const box = document.createElement("div");
          box.className = "sheet-box";
          box.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
              <strong style="font-size:13px;">${{sh.title}}</strong>
              <a href="${{sh.path}}" target="_blank" style="color:var(--cyan);font-size:12px;font-family:var(--mono);">${{sh.path}}</a>
            </div>
            <img src="${{sh.path}}" alt="${{sh.title}}" onerror="this.closest('.sheet-box').style.display='none'" />
          `;
          box.querySelector("img").onclick = () => {{
            document.getElementById("lbTitle").textContent = sh.title;
            document.getElementById("lbImg").src = sh.path;
            document.getElementById("lbHudText").textContent = sh.path;
            document.getElementById("lbMetaLine").textContent = "Contact Sheet PNG";
            document.getElementById("lbNote").textContent = "";
            document.getElementById("lbCliBox").textContent = `open ${{sh.path}}`;
            document.getElementById("lightbox").classList.add("open");
          }};
          row.appendChild(box);
        }});
      }}

      function renderVideos() {{
        const grid = document.getElementById("videoGrid");
        grid.innerHTML = "";
        videos.forEach((v) => {{
          const card = document.createElement("article");
          card.className = "video-card";
          card.innerHTML = `
            <div class="video-head">
              <div>
                <strong style="font-size:14px;">${{v.title}}</strong>
                <div style="font-size:11px;color:var(--text-muted);font-family:var(--mono);">${{v.spec}}</div>
              </div>
              <span class="status-pill missing">Checking...</span>
            </div>
            <div class="video-stage">
              <video controls loop playsinline preload="metadata" src="${{v.src}}"></video>
              <div class="video-fallback">
                <strong style="color:var(--amber);margin-bottom:6px;">Render Not Present Yet</strong>
                <div style="font-family:var(--mono);font-size:11px;margin-bottom:8px;">${{v.src}}</div>
                <div>Generate with the command below once ready.</div>
              </div>
            </div>
            <div class="video-foot">
              <pre class="cli-code">${{v.cli}}</pre>
              <div class="card-actions" style="padding-top:0;">
                <button class="mini-btn copy-vcli">Copy Render Command</button>
              </div>
            </div>
          `;
          const vid = card.querySelector("video");
          const pill = card.querySelector(".status-pill");
          const fb = card.querySelector(".video-fallback");
          vid.addEventListener("loadedmetadata", () => {{
            pill.textContent = `Ready · ${{vid.videoWidth}}x${{vid.videoHeight}} · ${{vid.duration.toFixed(1)}}s`;
            pill.classList.remove("missing");
            pill.classList.add("ready");
            fb.classList.remove("visible");
          }});
          vid.addEventListener("error", () => {{
            pill.textContent = "Not Present";
            pill.classList.remove("ready");
            pill.classList.add("missing");
            fb.classList.add("visible");
          }});
          const cbtn = card.querySelector(".copy-vcli");
          cbtn.onclick = () => copyText(v.cli, cbtn);
          grid.appendChild(card);
        }});
      }}

      // View switcher
      document.querySelectorAll(".seg-btn").forEach((btn) => {{
        btn.onclick = () => {{
          document.querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
          btn.classList.add("active");
          const view = btn.dataset.view;
          if (view === "videos") {{
            stopAnimatic();
            document.getElementById("storyboardSection").classList.add("hidden");
            document.getElementById("videosSection").classList.remove("hidden");
          }} else {{
            currentView = view;
            activeIndex = 0;
            document.getElementById("videosSection").classList.add("hidden");
            document.getElementById("storyboardSection").classList.remove("hidden");
            renderStoryboard();
          }}
        }};
      }});

      // Telemetry HUD toggle
      const telBtn = document.getElementById("telemetryToggle");
      function toggleTelemetry() {{
        const on = document.body.classList.toggle("show-telemetry");
        telBtn.classList.toggle("on", on);
      }}
      telBtn.onclick = toggleTelemetry;

      // Animatic controls
      document.getElementById("animPlayBtn").onclick = toggleAnimatic;
      document.getElementById("lbPlayBtn").onclick = toggleAnimatic;
      document.querySelectorAll(".speed-btn").forEach((b) => {{
        b.onclick = () => {{
          document.querySelectorAll(".speed-btn").forEach((x) => x.classList.remove("active"));
          b.classList.add("active");
          animIntervalMs = Number(b.dataset.ms) || 1000;
          if (animTimer) startAnimatic();
        }};
      }});

      // Stage & Lightbox triggers
      document.getElementById("stageViewport").onclick = () => openLightbox(activeIndex);
      document.getElementById("stageInspectBtn").onclick = () => openLightbox(activeIndex);
      document.getElementById("stageCopyCliBtn").onclick = (e) => copyText(shotRenderCli(activeItems()[activeIndex]), e.currentTarget);
      document.getElementById("lbPrevBtn").onclick = () => {{ stopAnimatic(); selectIndex(activeIndex - 1); }};
      document.getElementById("lbNextBtn").onclick = () => {{ stopAnimatic(); selectIndex(activeIndex + 1); }};
      document.getElementById("lbCloseBtn").onclick = closeLightbox;
      document.getElementById("lightbox").onclick = (e) => {{ if (e.target.id === "lightbox") closeLightbox(); }};
      document.getElementById("lbCopyBtn").onclick = (e) => copyText(document.getElementById("lbCliBox").textContent, e.currentTarget);

      // CLI Presets
      document.querySelectorAll("[data-cli-preset]").forEach((btn) => {{
        btn.onclick = () => {{
          cliPreset = btn.dataset.cliPreset;
          document.getElementById("cliCommandBox").textContent = presetCli(cliPreset, activeItems()[activeIndex]);
        }};
      }});
      document.getElementById("copyMainCliBtn").onclick = (e) => copyText(document.getElementById("cliCommandBox").textContent, e.currentTarget);

      // Sync videos
      document.getElementById("syncPlayBtn").onclick = () => {{
        document.querySelectorAll("#videoGrid video").forEach((v) => {{ if (v.readyState >= 1) v.play().catch(() => {{}}); }});
      }};
      document.getElementById("syncPauseBtn").onclick = () => {{
        document.querySelectorAll("#videoGrid video").forEach((v) => v.pause());
      }};
      document.getElementById("syncRestartBtn").onclick = () => {{
        document.querySelectorAll("#videoGrid video").forEach((v) => {{
          v.currentTime = 0;
          if (v.readyState >= 1) v.play().catch(() => {{}});
        }});
      }};

      // Keyboard navigation
      document.addEventListener("keydown", (e) => {{
        if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
        if (e.key === "ArrowLeft") {{
          e.preventDefault();
          stopAnimatic();
          selectIndex(activeIndex - 1);
        }} else if (e.key === "ArrowRight") {{
          e.preventDefault();
          stopAnimatic();
          selectIndex(activeIndex + 1);
        }} else if (e.key === " ") {{
          if (!document.getElementById("storyboardSection").classList.contains("hidden")) {{
            e.preventDefault();
            toggleAnimatic();
          }}
        }} else if (e.key === "t" || e.key === "T") {{
          toggleTelemetry();
        }} else if (e.key === "Escape") {{
          closeLightbox();
        }}
      }});

      renderStoryboard();
      renderVideos();
    }})();
  </script>
</body>
</html>
"""
    out_html.parent.mkdir(parents=True, exist_ok=True)
    out_html.write_text(html_doc, encoding="utf-8")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Render fast Cycles Metal storyboard stills, telemetry manifest, cinema contact sheet PNG, and standalone interactive HTML playground."
    )
    parser.add_argument("--blend", default="emission_spectra_lab.blend", help="Path to input .blend file (opened read-only).")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--frames", help="Comma-separated frame numbers (e.g. 1,38,74,106,140,168).")
    group.add_argument("--count", type=int, default=6, help="Number of evenly-spaced frames to sample if --frames is omitted (default: 6).")
    parser.add_argument("--samples", type=int, default=20, help="Cycles samples per preview still (default: 20).")
    parser.add_argument("--width", type=int, default=960, help="Preview still width in pixels (default: 960).")
    parser.add_argument("--height", type=int, default=540, help="Preview still height in pixels (default: 540).")
    parser.add_argument("--out-dir", default="storyboard", help="Output directory for stills, manifest, contact sheets, and index.html (default: storyboard).")
    parser.add_argument("--title", default="Emission Spectra Lab — Storyboard", help="Storyboard title displayed in contact sheet and HTML UI.")
    parser.add_argument("--shots-json", help="Optional path to shots/shot_list.json for shot titles/notes and multicam integration.")
    parser.add_argument("--multicam-stills-dir", help="Optional directory containing multicam shot_01..06.png stills for contact_sheet_multicam.png and index.html.")
    parser.add_argument("--multicam-blend", default="emission_spectra_multicam.blend", help="Multicam .blend filename referenced in CLI presets.")
    parser.add_argument("--skip-render", action="store_true", help="Skip Blender rendering and reuse existing <out-dir>/manifest.json to rebuild contact sheets and index.html.")
    parser.add_argument("--blender", default=DEFAULT_BLENDER, help=f"Path to Blender executable (default: {DEFAULT_BLENDER}).")
    parser.add_argument("--_compose-json", help=argparse.SUPPRESS)
    return parser.parse_args()


def main() -> int:
    args = parse_args()

    if args._compose_json:
        cfg = json.loads(Path(args._compose_json).read_text(encoding="utf-8"))
        compose_contact_sheet(
            items=cfg["items"],
            base_dir=Path(cfg["base_dir"]),
            out_png=Path(cfg["out_png"]),
            title=cfg["title"],
            subtitle=cfg["subtitle"],
            badge_prefix=cfg.get("badge_prefix", "SHOT"),
        )
        return 0

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    stills_dir = out_dir / "stills"
    manifest_path = out_dir / "manifest.json"
    blend_path = Path(args.blend)

    t_start = time.perf_counter()

    if args.skip_render:
        if not manifest_path.exists():
            raise FileNotFoundError(f"--skip-render specified but {manifest_path} does not exist.")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    else:
        if not blend_path.exists():
            raise FileNotFoundError(f"Blend file not found: {blend_path}")

        frames_list: list[int] | None = None
        if args.frames:
            frames_list = [int(x.strip()) for x in args.frames.split(",") if x.strip()]

        with (
            tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf-8") as py_tf,
            tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as cfg_tf,
            tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as raw_tf,
        ):
            py_tf.write(BLENDER_WORKER_SCRIPT)
            worker_py = py_tf.name
            cfg_json = cfg_tf.name
            raw_manifest = raw_tf.name

        cfg_payload = {
            "frames": frames_list,
            "count": args.count,
            "samples": args.samples,
            "width": args.width,
            "height": args.height,
            "stills_dir": str(stills_dir),
            "raw_manifest_path": raw_manifest,
        }
        Path(cfg_json).write_text(json.dumps(cfg_payload), encoding="utf-8")

        try:
            cmd = [args.blender, "-b", str(blend_path), "--python", worker_py, "--", cfg_json]
            subprocess.run(cmd, check=True)
            raw_data = json.loads(Path(raw_manifest).read_text(encoding="utf-8"))
        finally:
            for p in (worker_py, cfg_json, raw_manifest):
                if os.path.exists(p):
                    os.unlink(p)

        frames_data = raw_data["frames"]
        if args.shots_json and not args.multicam_stills_dir:
            shots = load_shots_json(Path(args.shots_json))
            frames_data = enrich_frames_with_shots(frames_data, shots)
        else:
            frames_data = enrich_frames_with_shots(frames_data, [])

        manifest = {
            "title": args.title,
            "blend_file": blend_path.name,
            "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
            "render_settings": {
                "engine": "CYCLES",
                "device": "METAL",
                "denoiser": "OPENIMAGEDENOISE_GPU",
                "samples": raw_data["samples"],
                "width": raw_data["width"],
                "height": raw_data["height"],
                "fps": raw_data["blend_fps"],
                "frame_start": raw_data["frame_start"],
                "frame_end": raw_data["frame_end"],
            },
            "total_render_sec": raw_data["total_render_sec"],
            "frames": frames_data,
            "multicam_blend": args.multicam_blend,
            "multicam": [],
            "contact_sheets": [{"title": "Single-Take Dolly Contact Sheet", "path": "contact_sheet.png"}],
            "videos": [
                {
                    "id": "eevee",
                    "title": "EEVEE Playblast",
                    "src": "../renders/eevee_playblast.mp4",
                    "spec": "BLENDER_EEVEE · 1280x720 · 24 fps",
                    "cli": f"python3 scripts/render_pipeline.py --blend {blend_path.name} --mode eevee --out renders/eevee_playblast.mp4",
                },
                {
                    "id": "draft",
                    "title": "Cycles Draft",
                    "src": "../renders/cycles_draft.mp4",
                    "spec": "CYCLES Metal · 960x540 · 16 spp · step 2",
                    "cli": f"python3 scripts/render_pipeline.py --blend {blend_path.name} --mode draft --out renders/cycles_draft.mp4",
                },
                {
                    "id": "multicam",
                    "title": "6-Shot Multicam EEVEE",
                    "src": "../renders/multicam_eevee.mp4",
                    "spec": "6 Cameras · 1280x720 · 24 fps",
                    "cli": f"python3 scripts/render_pipeline.py --blend {args.multicam_blend} --mode eevee --out renders/multicam_eevee.mp4",
                },
            ],
        }

    # Multicam integration if --shots-json + --multicam-stills-dir (or auto-discovered stills) provided
    shots_path = Path(args.shots_json) if args.shots_json else None
    mc_stills_dir = Path(args.multicam_stills_dir) if args.multicam_stills_dir else None
    if shots_path and shots_path.exists() and mc_stills_dir and mc_stills_dir.exists():
        fps_val = float(manifest.get("render_settings", {}).get("fps", 24.0))
        mc_entries = normalize_multicam_entries(shots_path, mc_stills_dir, out_dir, fps=fps_val)
        manifest["multicam"] = mc_entries
        manifest["contact_sheets"] = [
            {"title": "Single-Take Dolly Contact Sheet", "path": "contact_sheet.png"},
            {"title": "6-Shot Multicam Contact Sheet", "path": "contact_sheet_multicam.png"},
        ]
        mc_sheet_path = out_dir / "contact_sheet_multicam.png"
        run_pillow_compose(
            items=mc_entries,
            base_dir=out_dir,
            out_png=mc_sheet_path,
            title=f"{args.title} — 6-Shot Multicam",
            subtitle=f"{args.multicam_blend}  •  6 Camera Setup  •  24 fps  •  TheFocus.AI",
            badge_prefix="SHOT",
        )
        print(f"Wrote multicam contact sheet: {mc_sheet_path}")

    # Compose primary dolly contact sheet
    rs = manifest["render_settings"]
    subtitle = (
        f"{manifest['blend_file']}  •  {rs['width']}x{rs['height']} @ {rs['samples']} spp "
        f"Cycles Metal + OIDN  •  {rs['fps']} fps  •  Total Render {manifest['total_render_sec']}s"
    )
    contact_png = out_dir / "contact_sheet.png"
    run_pillow_compose(
        items=manifest["frames"],
        base_dir=out_dir,
        out_png=contact_png,
        title=args.title,
        subtitle=subtitle,
        badge_prefix="BEAT",
    )

    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    index_html = out_dir / "index.html"
    build_html_playground(manifest, index_html)

    elapsed = round(time.perf_counter() - t_start, 2)
    print(f"Storyboard complete in {elapsed}s (Blender render: {manifest.get('total_render_sec')}s)")
    print(f"  Manifest:      {manifest_path}")
    print(f"  Contact sheet: {contact_png}")
    print(f"  HTML UI:       {index_html}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
