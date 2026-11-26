#!/usr/bin/env python3
"""Reusable Blender 5.3 headless render and H.264 MP4 encoding pipeline.

Supports four progressive iteration modes (eevee, draft, lookdev, final) with
Apple Silicon Metal-only Cycles configuration, resumable frame rendering,
automatic ffmpeg MP4 encoding, and wall-clock timing summaries.
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import time
from pathlib import Path

DEFAULT_BLENDER_BIN = "/Applications/Blender.app/Contents/MacOS/Blender"
DEFAULT_FFMPEG_BIN = "/opt/homebrew/bin/ffmpeg"

MODE_DEFAULTS = {
    "eevee": {
        "engine": "BLENDER_EEVEE",
        "width": 1280,
        "height": 720,
        "fps": 24,
        "step": 1,
        "samples": 32,
        "encode_mp4": True,
    },
    "draft": {
        "engine": "CYCLES",
        "width": 960,
        "height": 540,
        "fps": 12,
        "step": 2,
        "samples": 16,
        "adaptive_threshold": 0.05,
        "persistent_data": False,
        "encode_mp4": True,
    },
    "lookdev": {
        "engine": "CYCLES",
        "width": 1920,
        "height": 1080,
        "fps": 24,
        "step": 1,
        "samples": 96,
        "adaptive_threshold": 0.025,
        "persistent_data": True,
        "encode_mp4": False,
    },
    "final": {
        "engine": "CYCLES",
        "width": 1920,
        "height": 1080,
        "fps": 24,
        "step": 1,
        "samples": 96,
        "adaptive_threshold": 0.025,
        "persistent_data": True,
        "encode_mp4": True,
    },
}


def build_parser() -> argparse.ArgumentParser:
    """Build the CLI argument parser."""
    parser = argparse.ArgumentParser(
        description="Headless Blender 5.3 render pipeline with Metal Cycles, EEVEE playblast, lookdev, and ffmpeg MP4 output.",
    )
    parser.add_argument(
        "--blend",
        required=True,
        help="Path to input .blend file (never modified or overwritten).",
    )
    parser.add_argument(
        "--mode",
        required=True,
        choices=["eevee", "draft", "lookdev", "final"],
        help="Render profile: eevee (1280x720@24), draft (960x540 Cycles 16spp step=2 @12fps), lookdev (3 hero 1080p frames), final (1080p Cycles 96spp).",
    )
    parser.add_argument(
        "--start",
        type=int,
        default=None,
        help="Override start frame (default: scene.frame_start).",
    )
    parser.add_argument(
        "--end",
        type=int,
        default=None,
        help="Override end frame (default: scene.frame_end).",
    )
    parser.add_argument(
        "--step",
        type=int,
        default=None,
        help="Override frame step (default: 2 for draft, 1 for eevee/final).",
    )
    parser.add_argument(
        "--fps",
        type=int,
        default=None,
        help="Override output MP4 frame rate (default: 12 for draft, 24 for eevee/final).",
    )
    parser.add_argument(
        "--resume",
        action="store_true",
        help="Enable resumable rendering (sets use_overwrite=False, use_placeholder=True and keeps existing frames).",
    )
    parser.add_argument(
        "--out",
        required=True,
        help="Output .mp4 path (or directory for lookdev). Intermediate PNGs are written to the matching stem directory.",
    )
    parser.add_argument(
        "--frames-dir",
        default=None,
        help="Optional explicit directory for rendered PNG frames (defaults to --out without .mp4 suffix).",
    )
    parser.add_argument(
        "--blender-bin",
        default=DEFAULT_BLENDER_BIN,
        help=f"Path to Blender executable (default: {DEFAULT_BLENDER_BIN}).",
    )
    parser.add_argument(
        "--ffmpeg-bin",
        default=DEFAULT_FFMPEG_BIN,
        help=f"Path to ffmpeg executable (default: {DEFAULT_FFMPEG_BIN}).",
    )
    return parser


def resolve_paths(args: argparse.Namespace) -> tuple[Path, Path, Path | None]:
    """Resolve input blend path, PNG frame directory, and optional MP4 output path."""
    blend_path = Path(args.blend).expanduser().resolve()
    out_raw = Path(args.out).expanduser()
    if not out_raw.is_absolute():
        out_raw = Path.cwd() / out_raw
    out_path = out_raw.resolve()

    mode_cfg = MODE_DEFAULTS[args.mode]
    if args.frames_dir:
        frames_dir = Path(args.frames_dir).expanduser().resolve()
    elif out_path.suffix.lower() == ".mp4":
        frames_dir = out_path.with_suffix("")
    else:
        frames_dir = out_path

    mp4_path: Path | None = None
    if mode_cfg["encode_mp4"]:
        if out_path.suffix.lower() == ".mp4":
            mp4_path = out_path
        else:
            mp4_path = out_path / f"{args.mode}.mp4"

    return blend_path, frames_dir, mp4_path


def configure_cycles_metal(scene) -> list[str]:
    """Force Cycles to use Apple Metal GPU devices only (disabling CPU)."""
    import bpy

    prefs = bpy.context.preferences.addons["cycles"].preferences
    prefs.compute_device_type = "METAL"
    prefs.get_devices()
    enabled = []
    for dev in prefs.devices:
        use_dev = dev.type == "METAL"
        dev.use = use_dev
        if use_dev:
            enabled.append(f"{dev.name} ({dev.type})")
    scene.cycles.device = "GPU"
    return enabled


def configure_eevee_materials() -> None:
    """Tune glass and flame materials in memory for clean EEVEE rendering."""
    import bpy

    for mat in bpy.data.materials:
        lower = mat.name.lower()
        if "glass" in lower:
            mat.use_raytrace_refraction = True
        if "flame" in lower:
            mat.surface_render_method = "BLENDED"


def run_inside_blender(args: argparse.Namespace) -> int:
    """Execute the render inside Blender's Python interpreter."""
    import bpy

    _, frames_dir, _ = resolve_paths(args)
    frames_dir.mkdir(parents=True, exist_ok=True)

    scene = bpy.context.scene
    cfg = MODE_DEFAULTS[args.mode]

    start = args.start if args.start is not None else scene.frame_start
    end = args.end if args.end is not None else scene.frame_end
    step = args.step if args.step is not None else cfg["step"]

    scene.frame_start = start
    scene.frame_end = end
    scene.frame_step = step

    scene.render.resolution_x = cfg["width"]
    scene.render.resolution_y = cfg["height"]
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.image_settings.color_depth = "8"
    scene.render.use_compositing = True
    scene.render.use_file_extension = True

    if args.resume:
        scene.render.use_overwrite = False
        scene.render.use_placeholder = True
    else:
        scene.render.use_overwrite = True
        scene.render.use_placeholder = False

    if cfg["engine"] == "BLENDER_EEVEE":
        scene.render.engine = "BLENDER_EEVEE"
        scene.eevee.taa_render_samples = cfg["samples"]
        scene.eevee.use_raytracing = True
        if scene.eevee.ray_tracing_options:
            scene.eevee.ray_tracing_options.resolution_scale = "2"
        scene.eevee.use_shadows = True
        scene.eevee.clamp_surface_indirect = 10.0
        configure_eevee_materials()
        print(
            f"[pipeline] Configured BLENDER_EEVEE {cfg['width']}x{cfg['height']} "
            f"taa_samples={cfg['samples']} raytracing=True"
        )
    else:
        scene.render.engine = "CYCLES"
        enabled_devices = configure_cycles_metal(scene)
        scene.cycles.samples = cfg["samples"]
        scene.cycles.use_adaptive_sampling = True
        scene.cycles.adaptive_threshold = cfg["adaptive_threshold"]
        scene.cycles.use_denoising = True
        scene.cycles.denoiser = "OPENIMAGEDENOISE"
        scene.cycles.denoising_use_gpu = True
        scene.render.use_persistent_data = cfg["persistent_data"]
        print(
            f"[pipeline] Configured CYCLES Metal GPU devices={enabled_devices} "
            f"{cfg['width']}x{cfg['height']} samples={cfg['samples']} "
            f"adaptive_threshold={cfg['adaptive_threshold']} persistent_data={cfg['persistent_data']}"
        )

    render_t0 = time.monotonic()

    if args.mode == "lookdev":
        midpoint = (start + end) // 2
        hero_frames = []
        for f in (start, midpoint, end):
            if f not in hero_frames:
                hero_frames.append(f)
        print(f"[pipeline] Lookdev hero frames: {hero_frames}")
        for frame in hero_frames:
            out_file = frames_dir / f"frame_{frame:04d}.png"
            if args.resume and out_file.exists() and out_file.stat().st_size > 0:
                print(f"[pipeline] Skipping existing lookdev frame: {out_file}")
                continue
            scene.frame_set(frame)
            scene.render.filepath = str(out_file)
            bpy.ops.render.render(write_still=True)
    else:
        scene.render.filepath = str(frames_dir / "frame_")
        print(
            f"[pipeline] Rendering frames {start}..{end} step={step} -> {frames_dir}/frame_####.png "
            f"(resume={args.resume})"
        )
        bpy.ops.render.render(animation=True)

    render_elapsed = time.monotonic() - render_t0
    print(f"[pipeline] Blender render phase completed in {render_elapsed:.2f}s")
    return 0


def encode_mp4(
    ffmpeg_bin: str,
    frames_dir: Path,
    mp4_path: Path,
    fps: int,
) -> float:
    """Encode rendered frame_*.png files in frames_dir into an H.264 MP4."""
    frames = sorted(frames_dir.glob("frame_*.png"))
    if not frames:
        raise FileNotFoundError(f"No frame_*.png files found in {frames_dir}")

    mp4_path.parent.mkdir(parents=True, exist_ok=True)
    glob_pattern = str(frames_dir / "frame_*.png")
    cmd = [
        ffmpeg_bin,
        "-y",
        "-framerate",
        str(fps),
        "-pattern_type",
        "glob",
        "-i",
        glob_pattern,
        "-vf",
        "pad=ceil(iw/2)*2:ceil(ih/2)*2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "18",
        "-preset",
        "medium",
        "-movflags",
        "+faststart",
        str(mp4_path),
    ]
    print(f"[pipeline] Encoding {len(frames)} frames @ {fps} fps -> {mp4_path}")
    t0 = time.monotonic()
    subprocess.run(cmd, check=True)
    return time.monotonic() - t0


def run_outer(args: argparse.Namespace) -> int:
    """Orchestrate Blender background render and ffmpeg MP4 encoding."""
    blend_path, frames_dir, mp4_path = resolve_paths(args)
    if not blend_path.exists():
        print(f"Error: blend file not found: {blend_path}", file=sys.stderr)
        return 1

    if not Path(args.blender_bin).exists():
        print(f"Error: Blender binary not found: {args.blender_bin}", file=sys.stderr)
        return 1

    frames_dir.mkdir(parents=True, exist_ok=True)
    if not args.resume:
        for old_frame in frames_dir.glob("frame_*.png"):
            old_frame.unlink()

    cfg = MODE_DEFAULTS[args.mode]
    fps = args.fps if args.fps is not None else cfg["fps"]

    passthrough_args = [
        "--blend",
        str(blend_path),
        "--mode",
        args.mode,
        "--out",
        str(args.out),
        "--frames-dir",
        str(frames_dir),
    ]
    if args.start is not None:
        passthrough_args.extend(["--start", str(args.start)])
    if args.end is not None:
        passthrough_args.extend(["--end", str(args.end)])
    if args.step is not None:
        passthrough_args.extend(["--step", str(args.step)])
    if args.fps is not None:
        passthrough_args.extend(["--fps", str(args.fps)])
    if args.resume:
        passthrough_args.append("--resume")

    blender_cmd = [
        args.blender_bin,
        "--background",
        str(blend_path),
        "--python-exit-code",
        "1",
        "--python",
        str(Path(__file__).resolve()),
        "--",
        *passthrough_args,
    ]

    total_t0 = time.monotonic()
    render_t0 = time.monotonic()
    subprocess.run(blender_cmd, check=True)
    render_elapsed = time.monotonic() - render_t0

    encode_elapsed = 0.0
    if mp4_path is not None:
        if not Path(args.ffmpeg_bin).exists():
            print(f"Error: ffmpeg binary not found: {args.ffmpeg_bin}", file=sys.stderr)
            return 1
        encode_elapsed = encode_mp4(args.ffmpeg_bin, frames_dir, mp4_path, fps)

    total_elapsed = time.monotonic() - total_t0
    rendered_frames = sorted(frames_dir.glob("frame_*.png"))

    print("\n=== Render Pipeline Timing Summary ===")
    print(f"Mode          : {args.mode}")
    print(f"Blend         : {blend_path}")
    print(f"Frames Dir    : {frames_dir} ({len(rendered_frames)} PNGs)")
    if mp4_path is not None:
        print(f"MP4 Output    : {mp4_path} ({fps} fps)")
    print(f"Render Time   : {render_elapsed:.2f}s")
    if mp4_path is not None:
        print(f"Encode Time   : {encode_elapsed:.2f}s")
    print(f"Total Wall    : {total_elapsed:.2f}s")
    return 0


def main() -> int:
    """Entry point supporting both outer CLI and Blender --python execution."""
    if "--" in sys.argv:
        argv = sys.argv[sys.argv.index("--") + 1 :]
    else:
        argv = sys.argv[1:]

    args = build_parser().parse_args(argv)

    try:
        import bpy  # noqa: F401
        in_blender = True
    except ImportError:
        in_blender = False

    if in_blender:
        return run_inside_blender(args)
    return run_outer(args)


if __name__ == "__main__":
    raise SystemExit(main())
