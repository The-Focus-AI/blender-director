#!/usr/bin/env python3
"""Build a multi-camera Blender scene from a shot list, bind timeline markers,
and optionally render Cycles preview stills and an EEVEE animatic playblast.

Works both as a standalone CLI (`python3 scripts/multicam_builder.py ...`) that
launches Blender and ffmpeg, and directly inside Blender (`blender --background
<blend> --python scripts/multicam_builder.py -- ...`).
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

DEFAULT_BLENDER_BIN = "/Applications/Blender.app/Contents/MacOS/Blender"
DEFAULT_FFMPEG_BIN = "/opt/homebrew/bin/ffmpeg"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Build multi-camera rig + timeline markers from shots/shot_list.json and optionally render stills & EEVEE playblast."
    )
    parser.add_argument(
        "--blend",
        default="emission_spectra_lab.blend",
        help="Input base .blend file (read-only; never overwritten).",
    )
    parser.add_argument(
        "--shots",
        default="shots/shot_list.json",
        help="Path to JSON shot list defining cameras, frames, drift, and DOF.",
    )
    parser.add_argument(
        "--out-blend",
        default="emission_spectra_multicam.blend",
        help="Output .blend path for the multi-camera scene (must differ from --blend).",
    )
    parser.add_argument(
        "--render-eevee",
        default=None,
        help="Optional MP4 path (or frame directory) for 1280x720 EEVEE playblast.",
    )
    parser.add_argument(
        "--render-stills",
        default=None,
        help="Optional output directory for Cycles Metal-only preview stills (shot_01.png..).",
    )
    parser.add_argument("--eevee-width", type=int, default=1280, help="EEVEE playblast width (default: 1280).")
    parser.add_argument("--eevee-height", type=int, default=720, help="EEVEE playblast height (default: 720).")
    parser.add_argument("--eevee-samples", type=int, default=24, help="EEVEE TAA render samples (default: 24).")
    parser.add_argument("--stills-width", type=int, default=960, help="Preview still width (default: 960).")
    parser.add_argument("--stills-height", type=int, default=540, help="Preview still height (default: 540).")
    parser.add_argument("--stills-samples", type=int, default=20, help="Cycles samples per still (default: 20).")
    parser.add_argument("--fps", type=int, default=None, help="Override FPS from shot_list.json.")
    parser.add_argument("--blender-bin", default=DEFAULT_BLENDER_BIN, help="Path to Blender executable.")
    parser.add_argument("--ffmpeg-bin", default=DEFAULT_FFMPEG_BIN, help="Path to ffmpeg executable.")
    return parser


def resolve_eevee_paths(render_eevee: str) -> tuple[Path, Path | None]:
    """Return (frames_dir, mp4_path_or_none) for --render-eevee."""
    p = Path(render_eevee)
    if p.suffix.lower() == ".mp4":
        return p.parent / p.stem, p
    return p, p.with_suffix(".mp4")


def run_outer_cli(args: argparse.Namespace) -> int:
    blend_path = Path(args.blend).resolve()
    out_blend_path = Path(args.out_blend).resolve()
    shots_path = Path(args.shots).resolve()

    if not blend_path.exists():
        print(f"ERROR: Base .blend not found: {blend_path}", file=sys.stderr)
        return 2
    if not shots_path.exists():
        print(f"ERROR: Shot list not found: {shots_path}", file=sys.stderr)
        return 2
    if out_blend_path == blend_path:
        print(f"ERROR: --out-blend ({out_blend_path}) must not overwrite --blend ({blend_path}).", file=sys.stderr)
        return 2

    forwarded = [
        "--blend", str(blend_path),
        "--shots", str(shots_path),
        "--out-blend", str(out_blend_path),
        "--eevee-width", str(args.eevee_width),
        "--eevee-height", str(args.eevee_height),
        "--eevee-samples", str(args.eevee_samples),
        "--stills-width", str(args.stills_width),
        "--stills-height", str(args.stills_height),
        "--stills-samples", str(args.stills_samples),
    ]
    if args.fps is not None:
        forwarded += ["--fps", str(args.fps)]

    eevee_frames_dir: Path | None = None
    eevee_mp4_path: Path | None = None
    if args.render_eevee:
        eevee_frames_dir, eevee_mp4_path = resolve_eevee_paths(args.render_eevee)
        eevee_frames_dir.mkdir(parents=True, exist_ok=True)
        forwarded += ["--render-eevee", str(eevee_frames_dir.resolve())]

    if args.render_stills:
        stills_dir = Path(args.render_stills).resolve()
        stills_dir.mkdir(parents=True, exist_ok=True)
        forwarded += ["--render-stills", str(stills_dir)]

    cmd = [
        args.blender_bin,
        "--background",
        str(blend_path),
        "--python",
        str(Path(__file__).resolve()),
        "--",
        *forwarded,
    ]
    t0 = time.perf_counter()
    print(f"[multicam_builder] Launching Blender: {' '.join(cmd)}", flush=True)
    proc = subprocess.run(cmd, check=False)
    if proc.returncode != 0:
        print(f"ERROR: Blender exited with code {proc.returncode}", file=sys.stderr)
        return proc.returncode
    blender_elapsed = time.perf_counter() - t0

    if eevee_frames_dir is not None and eevee_mp4_path is not None:
        with shots_path.open("r", encoding="utf-8") as fh:
            shot_data = json.load(fh)
        fps = int(args.fps or shot_data.get("fps", 24))
        frame_start = int(shot_data.get("frame_start", 1))
        pattern = str(eevee_frames_dir / "frame_%04d.png")
        eevee_mp4_path.parent.mkdir(parents=True, exist_ok=True)
        ff_cmd = [
            args.ffmpeg_bin,
            "-y",
            "-framerate", str(fps),
            "-start_number", str(frame_start),
            "-i", pattern,
            "-c:v", "libx264",
            "-pix_fmt", "yuv420p",
            "-crf", "18",
            "-movflags", "+faststart",
            str(eevee_mp4_path),
        ]
        t_ff = time.perf_counter()
        print(f"[multicam_builder] Encoding MP4: {' '.join(ff_cmd)}", flush=True)
        ff_proc = subprocess.run(ff_cmd, check=False)
        if ff_proc.returncode != 0:
            print(f"ERROR: ffmpeg exited with code {ff_proc.returncode}", file=sys.stderr)
            return ff_proc.returncode
        ff_elapsed = time.perf_counter() - t_ff
        print(f"[multicam_builder] MP4 encoded in {ff_elapsed:.2f}s -> {eevee_mp4_path}", flush=True)

    total_elapsed = time.perf_counter() - t0
    print(f"[multicam_builder] Total wall-clock: {total_elapsed:.2f}s (Blender phase: {blender_elapsed:.2f}s)", flush=True)
    return 0


def run_inside_blender(argv: list[str]) -> int:
    import bpy  # type: ignore

    parser = build_parser()
    args = parser.parse_args(argv)

    blend_path = Path(args.blend).resolve()
    out_blend_path = Path(args.out_blend).resolve()
    shots_path = Path(args.shots).resolve()

    if out_blend_path == blend_path:
        raise ValueError(f"--out-blend ({out_blend_path}) cannot equal --blend ({blend_path})")

    with shots_path.open("r", encoding="utf-8") as fh:
        shot_data = json.load(fh)

    scene = bpy.context.scene
    fps = int(args.fps or shot_data.get("fps", 24))
    scene.render.fps = fps
    scene.frame_start = int(shot_data.get("frame_start", 1))
    scene.frame_end = int(shot_data.get("frame_end", 168))

    rig_col_name = "Multicam_Rig"
    rig_col = bpy.data.collections.get(rig_col_name)
    if rig_col is None:
        rig_col = bpy.data.collections.new(rig_col_name)
        scene.collection.children.link(rig_col)

    def ensure_object_in_rig(obj: bpy.types.Object) -> None:
        if obj.name not in rig_col.objects:
            rig_col.objects.link(obj)
        for col in list(obj.users_collection):
            if col != rig_col:
                col.objects.unlink(obj)

    def remove_existing_object(name: str) -> None:
        existing = bpy.data.objects.get(name)
        if existing is not None:
            bpy.data.objects.remove(existing, do_unlink=True)

    def set_interpolation(obj_or_data: bpy.types.ID, mode: str) -> None:
        anim = getattr(obj_or_data, "animation_data", None)
        if not anim or not anim.action:
            return
        action = anim.action
        fcurves = getattr(action, "fcurves", None)
        if fcurves is None and hasattr(action, "layers"):
            # Blender 4.4+/5.x layered action channelbags
            for layer in action.layers:
                for strip in layer.strips:
                    for cbag in getattr(strip, "channelbags", []):
                        for fc in cbag.fcurves:
                            for kp in fc.keyframe_points:
                                kp.interpolation = mode
            return
        if fcurves is not None:
            for fc in fcurves:
                for kp in fc.keyframe_points:
                    kp.interpolation = mode

    scene.timeline_markers.clear()
    created_cameras: list[tuple[dict, bpy.types.Object]] = []

    for shot in shot_data["shots"]:
        cam_name = shot["camera_name"]
        target_name = f"{cam_name}_Target"
        focus_name = f"{cam_name}_Focus"
        f_start = int(shot["frame_start"])
        f_end = int(shot["frame_end"])
        interp = shot.get("interpolation", "BEZIER")

        for old_name in (cam_name, target_name, focus_name):
            remove_existing_object(old_name)

        # Target empty
        target_obj = bpy.data.objects.new(target_name, None)
        target_obj.empty_display_type = "PLAIN_AXES"
        target_obj.empty_display_size = 0.05
        ensure_object_in_rig(target_obj)
        target_obj.location = tuple(shot["target_start"])
        target_obj.keyframe_insert(data_path="location", frame=f_start)
        target_obj.location = tuple(shot["target_end"])
        target_obj.keyframe_insert(data_path="location", frame=f_end)
        set_interpolation(target_obj, interp)

        # Optional dedicated rack-focus empty
        if "focus_start" in shot:
            focus_obj = bpy.data.objects.new(focus_name, None)
            focus_obj.empty_display_type = "SPHERE"
            focus_obj.empty_display_size = 0.03
            ensure_object_in_rig(focus_obj)
            focus_obj.location = tuple(shot["focus_start"])
            focus_obj.keyframe_insert(data_path="location", frame=f_start)
            focus_obj.location = tuple(shot.get("focus_end", shot["focus_start"]))
            focus_obj.keyframe_insert(data_path="location", frame=f_end)
            set_interpolation(focus_obj, interp)
        else:
            focus_obj = target_obj

        # Camera datablock + object
        cam_data = bpy.data.cameras.new(cam_name)
        cam_data.sensor_width = 36.0
        cam_data.clip_start = 0.02
        cam_data.clip_end = 100.0
        cam_data.lens = float(shot["lens_mm"])
        if "lens_end_mm" in shot:
            cam_data.keyframe_insert(data_path="lens", frame=f_start)
            cam_data.lens = float(shot["lens_end_mm"])
            cam_data.keyframe_insert(data_path="lens", frame=f_end)
            set_interpolation(cam_data, interp)

        cam_data.dof.use_dof = True
        cam_data.dof.focus_object = focus_obj
        cam_data.dof.aperture_fstop = float(shot.get("fstop", 3.2))

        cam_obj = bpy.data.objects.new(cam_name, cam_data)
        ensure_object_in_rig(cam_obj)
        cam_obj.location = tuple(shot["cam_start"])
        cam_obj.keyframe_insert(data_path="location", frame=f_start)
        cam_obj.location = tuple(shot["cam_end"])
        cam_obj.keyframe_insert(data_path="location", frame=f_end)
        set_interpolation(cam_obj, interp)

        track = cam_obj.constraints.new(type="TRACK_TO")
        track.target = target_obj
        track.track_axis = "TRACK_NEGATIVE_Z"
        track.up_axis = "UP_Y"

        marker = scene.timeline_markers.new(name=cam_name, frame=f_start)
        marker.camera = cam_obj
        created_cameras.append((shot, cam_obj))

    if created_cameras:
        scene.camera = created_cameras[0][1]

    out_blend_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(out_blend_path))
    print(f"[multicam_builder] Saved multi-camera blend: {out_blend_path} ({len(created_cameras)} cameras)", flush=True)

    # Render Cycles Metal-only preview stills
    if args.render_stills:
        stills_dir = Path(args.render_stills).resolve()
        stills_dir.mkdir(parents=True, exist_ok=True)

        cp = bpy.context.preferences.addons["cycles"].preferences
        cp.compute_device_type = "METAL"
        cp.get_devices()
        [setattr(d, "use", d.type == "METAL") for d in cp.devices]

        scene.render.engine = "CYCLES"
        scene.cycles.device = "GPU"
        scene.cycles.samples = args.stills_samples
        scene.cycles.use_adaptive_sampling = True
        scene.cycles.adaptive_threshold = 0.05
        scene.cycles.use_denoising = True
        scene.cycles.denoiser = "OPENIMAGEDENOISE"
        scene.cycles.denoising_use_gpu = True
        scene.render.resolution_x = args.stills_width
        scene.render.resolution_y = args.stills_height
        scene.render.resolution_percentage = 100
        scene.render.image_settings.file_format = "PNG"
        scene.render.use_compositing = True

        t_stills = time.perf_counter()
        for shot, cam_obj in created_cameras:
            still_frame = int(shot.get("still_frame", (int(shot["frame_start"]) + int(shot["frame_end"])) // 2))
            out_png = stills_dir / f"{shot['id']}.png"
            scene.frame_set(still_frame)
            scene.camera = cam_obj
            scene.render.filepath = str(out_png)
            t_one = time.perf_counter()
            bpy.ops.render.render(write_still=True)
            print(
                f"[multicam_builder] Still {shot['id']} ({shot['camera_name']} @ frame {still_frame}) -> {out_png} ({time.perf_counter() - t_one:.2f}s)",
                flush=True,
            )
        print(f"[multicam_builder] All {len(created_cameras)} Cycles stills rendered in {time.perf_counter() - t_stills:.2f}s", flush=True)

    # Render EEVEE multi-camera animatic PNG sequence
    if args.render_eevee:
        frames_dir = Path(args.render_eevee).resolve()
        frames_dir.mkdir(parents=True, exist_ok=True)

        scene.render.engine = "BLENDER_EEVEE"
        scene.render.resolution_x = args.eevee_width
        scene.render.resolution_y = args.eevee_height
        scene.render.resolution_percentage = 100
        scene.render.image_settings.file_format = "PNG"
        scene.render.use_compositing = True
        scene.eevee.taa_render_samples = args.eevee_samples
        scene.eevee.use_raytracing = True
        scene.render.filepath = str(frames_dir / "frame_")

        t_eevee = time.perf_counter()
        bpy.ops.render.render(animation=True)
        print(
            f"[multicam_builder] EEVEE 168-frame sequence rendered in {time.perf_counter() - t_eevee:.2f}s -> {frames_dir}",
            flush=True,
        )

    return 0


def main() -> int:
    if "--" in sys.argv:
        idx = sys.argv.index("--")
        script_argv = sys.argv[idx + 1 :]
    else:
        script_argv = sys.argv[1:]

    try:
        import bpy  # type: ignore  # noqa: F401
        in_blender = True
    except ImportError:
        in_blender = False

    if in_blender:
        return run_inside_blender(script_argv)

    parser = build_parser()
    args = parser.parse_args(script_argv)
    return run_outer_cli(args)


if __name__ == "__main__":
    raise SystemExit(main())
