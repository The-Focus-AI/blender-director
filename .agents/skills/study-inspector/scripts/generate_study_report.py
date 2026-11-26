#!/usr/bin/env python3
"""
TheFocus.AI — Physics & Component Study Inspector Report Generator.

Pure Python 3 stdlib (zero external pip dependencies). Auto-discovers Blender
physics, optics, and component studies (supporting both flat and nested directory
layouts), extracts docstrings, functions, parameters, and path references via AST,
summarizes OpenVDB/Mantaflow caches without duplicating binaries, stages local
media & scripts into <output>/assets/, and emits a zero-CDN standalone
<output>/index.html + <output>/manifest.json that work cleanly on file:// and HTTP.
"""

from __future__ import annotations

import argparse
import ast
from collections import Counter
import datetime as dt
import fnmatch
import html
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
from typing import Any


IGNORED_DIRS = {
    "__pycache__",
    ".git",
    ".hg",
    ".svn",
    ".DS_Store",
    "node_modules",
    ".venv",
    "venv",
    ".pytest_cache",
    ".mypy_cache",
}
IGNORED_EXTS = {".pyc", ".pyo", ".blend1", ".blend2", ".tmp", ".bak", ".swp"}
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
VIDEO_EXTS = {".mp4", ".webm", ".mov", ".m4v"}
MARKER_FILENAME = ".study_report_marker"

CURATED_PARAM_KEYS = {
    "samples",
    "width",
    "height",
    "volume_step_rate",
    "lens_mm",
    "lens",
    "fstop",
    "aperture_fstop",
    "aperture_blades",
    "res_max",
    "resolution_max",
    "vorticity",
    "burning_rate",
    "beta_buoyancy",
    "dissolve_speed",
    "fuel_amount",
    "vel_z",
    "velocity_z",
    "sway_amp",
    "sway_freq",
    "peak_strength",
    "striation_freq",
    "threshold",
    "strength",
    "size",
    "wall_thickness",
    "outer_radius",
    "inner_radius",
    "ior",
    "frame_start",
    "frame_end",
    "fps",
    "temperature",
    "emitter_r",
    "emitter_z",
    "domain_w",
    "domain_h",
    "z_base",
    "z_bottom",
    "z_top",
    "cfl_condition",
    "timesteps_min",
    "timesteps_max",
    "radius",
    "z_half",
    "density",
    "anisotropy",
    "roughness",
    "segments",
    "rings",
    "knurl_depth",
    "x_pos",
}

STUDY_FILE_RE = re.compile(r"^(?:study[_-]?(\d+))(?:[_-](.+))?\.py$", re.IGNORECASE)
STUDY_DIR_RE = re.compile(r"^(?:study[_-]?)?(\d+)(?:[_-](.+))?$", re.IGNORECASE)
FRAMES_DIR_RE = re.compile(r"^frames?(?:[_-](.+))?$", re.IGNORECASE)
CACHE_DIR_RE = re.compile(r"^cache(?:[_-](.+))?$|.*cache.*", re.IGNORECASE)
SHEET_NAME_RE = re.compile(r"(?:sheet|contact|overview|montage)", re.IGNORECASE)
FRAME_NUM_RE = re.compile(r"(\d+)(?=\.[a-zA-Z0-9]+$)")


def human_bytes(n: int) -> str:
    if n < 1024:
        return f"{n} B"
    val = float(n)
    for unit in ("KB", "MB", "GB", "TB"):
        val /= 1024.0
        if val < 1024.0 or unit == "TB":
            return f"{val:.2f} {unit}" if val < 10 else f"{val:.1f} {unit}"
    return f"{n} B"


def title_from_slug(slug: str) -> str:
    cleaned = re.sub(r"[_-]+", " ", slug).strip()
    return " ".join(w.capitalize() if not w.isupper() else w for w in cleaned.split()) or "Untitled"


def _sanitize_slug(raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "_", raw.strip().lower())
    cleaned = re.sub(r"_+", "_", cleaned).strip("_-")
    return cleaned or "study"


def unique_dst_path(dst_dir: Path, filename: str, seen: set[str]) -> Path:
    """Return a non-colliding destination Path inside dst_dir, case-insensitively tracked in seen."""
    candidate = filename
    if candidate.lower() in seen:
        p = Path(filename)
        stem = p.stem
        suf = p.suffix
        idx = 2
        while True:
            candidate = f"{stem}_{idx}{suf}"
            if candidate.lower() not in seen:
                break
            idx += 1
    seen.add(candidate.lower())
    return dst_dir / candidate


def read_image_dimensions(path: Path) -> tuple[int | None, int | None]:
    """Pure Python stdlib dimension reader for PNG, JPEG, GIF, and WEBP."""
    try:
        with path.open("rb") as fh:
            head = fh.read(32)
            if len(head) >= 24 and head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:16] == b"IHDR":
                w, h = struct.unpack(">II", head[16:24])
                return int(w), int(h)
            if len(head) >= 10 and head[:6] in (b"GIF87a", b"GIF89a"):
                w, h = struct.unpack("<HH", head[6:10])
                return int(w), int(h)
            if len(head) >= 30 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
                chunk = head[12:16]
                if chunk == b"VP8X":
                    w = 1 + int.from_bytes(head[24:27], "little")
                    h = 1 + int.from_bytes(head[27:30], "little")
                    return w, h
                if chunk == b"VP8L":
                    bits = int.from_bytes(head[21:25], "little")
                    return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
                if chunk == b"VP8 ":
                    w, h = struct.unpack("<HH", head[26:30])
                    return w & 0x3FFF, h & 0x3FFF
            if head[:2] == b"\xff\xd8":
                fh.seek(2)
                while True:
                    marker_start = fh.read(1)
                    if not marker_start:
                        break
                    if marker_start != b"\xff":
                        continue
                    marker = fh.read(1)
                    while marker == b"\xff":
                        marker = fh.read(1)
                    if not marker:
                        break
                    code = marker[0]
                    if code in (0xD8, 0xD9, 0x01) or (0xD0 <= code <= 0xD7):
                        continue
                    seg_len_bytes = fh.read(2)
                    if len(seg_len_bytes) < 2:
                        break
                    seg_len = struct.unpack(">H", seg_len_bytes)[0]
                    if code in {
                        0xC0, 0xC1, 0xC2, 0xC3,
                        0xC5, 0xC6, 0xC7,
                        0xC9, 0xCA, 0xCB,
                        0xCD, 0xCE, 0xCF,
                    }:
                        data = fh.read(5)
                        if len(data) == 5:
                            h, w = struct.unpack(">HH", data[1:5])
                            return int(w), int(h)
                        break
                    fh.seek(max(0, seg_len - 2), os.SEEK_CUR)
    except OSError:
        return None, None
    return None, None


def probe_video_ffprobe(path: Path, ffprobe_bin: str | None) -> dict[str, Any]:
    """Optionally enrich video metadata with ffprobe; cleanly fall back if absent."""
    info: dict[str, Any] = {
        "probed": False,
        "width": None,
        "height": None,
        "codec": None,
        "pix_fmt": None,
        "fps": None,
        "duration_s": None,
        "nb_frames": None,
        "bit_rate": None,
    }
    if not ffprobe_bin:
        return info
    cmd = [
        ffprobe_bin,
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,codec_name,pix_fmt,avg_frame_rate,r_frame_rate,duration,nb_frames,bit_rate",
        "-show_entries",
        "format=duration,bit_rate",
        "-of",
        "json",
        str(path),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=10, check=False)
        if proc.returncode != 0 or not proc.stdout.strip():
            return info
        payload = json.loads(proc.stdout)
        streams = payload.get("streams") or []
        fmt = payload.get("format") or {}
        if streams:
            st = streams[0]
            info["probed"] = True
            info["width"] = int(st["width"]) if st.get("width") else None
            info["height"] = int(st["height"]) if st.get("height") else None
            info["codec"] = st.get("codec_name")
            info["pix_fmt"] = st.get("pix_fmt")
            fps_str = st.get("avg_frame_rate") or st.get("r_frame_rate") or ""
            if "/" in fps_str:
                num_s, den_s = fps_str.split("/", 1)
                num, den = float(num_s), float(den_s)
                if den > 0:
                    info["fps"] = round(num / den, 3)
            elif fps_str:
                info["fps"] = round(float(fps_str), 3)
            if st.get("nb_frames") and str(st["nb_frames"]).isdigit():
                info["nb_frames"] = int(st["nb_frames"])
            dur = st.get("duration") or fmt.get("duration")
            if dur:
                info["duration_s"] = round(float(dur), 3)
            br = st.get("bit_rate") or fmt.get("bit_rate")
            if br and str(br).isdigit():
                info["bit_rate"] = int(br)
    except Exception:
        return info
    return info


def _eval_simple_ast(node: ast.AST) -> Any:
    """Safely evaluate simple literal or constant expressions from AST."""
    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        inner = _eval_simple_ast(node.operand)
        if isinstance(inner, (int, float)):
            return -inner
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.UAdd):
        inner = _eval_simple_ast(node.operand)
        if isinstance(inner, (int, float)):
            return +inner
    if isinstance(node, (ast.Tuple, ast.List)):
        vals = [_eval_simple_ast(e) for e in node.elts]
        if all(v is not _UNRESOLVED for v in vals):
            return vals
    if isinstance(node, ast.Dict):
        out: dict[Any, Any] = {}
        for k_node, v_node in zip(node.keys, node.values):
            if k_node is None:
                return _UNRESOLVED
            k = _eval_simple_ast(k_node)
            v = _eval_simple_ast(v_node)
            if k is _UNRESOLVED or v is _UNRESOLVED:
                return _UNRESOLVED
            out[k] = v
        return out
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        right = _eval_simple_ast(node.right)
        if isinstance(right, str):
            left = _eval_simple_ast(node.left)
            if isinstance(left, str):
                return f"{left}/{right}"
            return right
    return _UNRESOLVED


_UNRESOLVED = object()


def _format_arg_list(args: ast.arguments) -> str:
    parts: list[str] = []
    pos_all = list(args.posonlyargs) + list(args.args)
    defaults = [None] * (len(pos_all) - len(args.defaults)) + list(args.defaults)
    for idx, (arg, default) in enumerate(zip(pos_all, defaults)):
        item = arg.arg
        if arg.annotation is not None:
            item += f": {ast.unparse(arg.annotation)}"
        if default is not None:
            item += f" = {ast.unparse(default)}"
        parts.append(item)
        if args.posonlyargs and idx == len(args.posonlyargs) - 1:
            parts.append("/")
    if args.vararg is not None:
        va = f"*{args.vararg.arg}"
        if args.vararg.annotation is not None:
            va += f": {ast.unparse(args.vararg.annotation)}"
        parts.append(va)
    elif args.kwonlyargs:
        parts.append("*")
    for arg, default in zip(args.kwonlyargs, args.kw_defaults):
        item = arg.arg
        if arg.annotation is not None:
            item += f": {ast.unparse(arg.annotation)}"
        if default is not None:
            item += f" = {ast.unparse(default)}"
        parts.append(item)
    if args.kwarg is not None:
        ka = f"**{args.kwarg.arg}"
        if args.kwarg.annotation is not None:
            ka += f": {ast.unparse(args.kwarg.annotation)}"
        parts.append(ka)
    return ", ".join(parts)


def _extract_path_string(node: ast.AST) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        right = _extract_path_string(node.right)
        left = _extract_path_string(node.left)
        if left and right:
            if left.endswith("DIR"):
                return right
            return f"{left}/{right}"
        if right:
            return right
    if isinstance(node, ast.Name) and node.id.endswith("DIR"):
        return node.id
    if isinstance(node, ast.Call):
        func_name = ast.unparse(node.func)
        if func_name in ("str", "Path") and node.args:
            return _extract_path_string(node.args[0])
    return None


def extract_py_metadata(py_path: Path) -> dict[str, Any]:
    """Parse a Python script via AST for docstrings, constants, functions, parameters, flags, and path refs."""
    source = py_path.read_text(encoding="utf-8", errors="replace")
    meta: dict[str, Any] = {
        "filename": py_path.name,
        "line_count": len(source.splitlines()),
        "size_bytes": py_path.stat().st_size,
        "headline": "",
        "summary": "",
        "docstring": "",
        "constants": [],
        "imports": [],
        "functions": [],
        "parameters": [],
        "cli_flags": [],
        "path_refs": [],
        "sheet_panels": [],
        "source": source,
    }
    try:
        tree = ast.parse(source, filename=str(py_path))
    except SyntaxError as exc:
        meta["summary"] = f"AST parse warning: {exc}"
        return meta

    doc = ast.get_docstring(tree) or ""
    meta["docstring"] = doc
    if doc:
        lines = [ln.rstrip() for ln in doc.strip().splitlines()]
        meta["headline"] = lines[0].strip()
        rest = "\n".join(lines[1:]).strip()
        meta["summary"] = rest

    for node in tree.body:
        if isinstance(node, ast.Import):
            for alias in node.names:
                meta["imports"].append(alias.name)
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            names = ", ".join(a.name for a in node.names)
            meta["imports"].append(f"{mod} ({names})" if mod else names)
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            val_node = node.value
            if val_node is not None:
                for tgt in targets:
                    if isinstance(tgt, ast.Name) and tgt.id.isupper():
                        meta["constants"].append(
                            {
                                "name": tgt.id,
                                "value": ast.unparse(val_node),
                                "lineno": node.lineno,
                            }
                        )
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            sig = _format_arg_list(node.args)
            ret = f" -> {ast.unparse(node.returns)}" if node.returns is not None else ""
            fn_doc = ast.get_docstring(node) or ""
            meta["functions"].append(
                {
                    "name": node.name,
                    "signature": f"def {node.name}({sig}){ret}",
                    "lineno": node.lineno,
                    "end_lineno": getattr(node, "end_lineno", node.lineno),
                    "docstring": fn_doc,
                }
            )

    # Extract CLI flags referenced via sys.argv or argparse add_argument()
    flags_found: set[str] = set()
    for sub in ast.walk(tree):
        if isinstance(sub, ast.Compare):
            comp_str = ast.unparse(sub)
            if "argv" in comp_str:
                for m in re.finditer(r"""["'](--[a-zA-Z0-9][a-zA-Z0-9_-]*)["']""", comp_str):
                    flags_found.add(m.group(1))
        elif isinstance(sub, ast.Call):
            fn_unparsed = ast.unparse(sub.func)
            if fn_unparsed.endswith("add_argument"):
                for arg in sub.args:
                    if isinstance(arg, ast.Constant) and isinstance(arg.value, str) and arg.value.startswith("--"):
                        flags_found.add(arg.value)
    meta["cli_flags"] = sorted(flags_found)

    # Extract path references & curated call-site parameters per function
    path_refs_seen: set[str] = set()
    param_entries: list[dict[str, Any]] = []

    def inspect_node_tree(sub_root: ast.AST, scope_name: str, skip_defs: bool = False) -> None:
        stack: list[ast.AST] = [sub_root]
        while stack:
            sub = stack.pop()
            if skip_defs and sub is not sub_root and isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for child in ast.iter_child_nodes(sub):
                stack.append(child)

            if isinstance(sub, ast.BinOp) and isinstance(sub.op, ast.Div):
                p_str = _extract_path_string(sub)
                if p_str and ("." in p_str or "/" in p_str or p_str.startswith(("cache_", "frames_", "textures"))):
                    path_refs_seen.add(p_str)
            elif isinstance(sub, ast.Constant) and isinstance(sub.value, str):
                sv = sub.value.strip()
                if (
                    len(sv) < 120
                    and "/" in sv
                    and not sv.startswith(("http", "/System", "/opt", "/Applications", "/usr"))
                    and any(sv.endswith(ext) for ext in (".png", ".jpg", ".mp4", ".blend", ".json"))
                ):
                    path_refs_seen.add(sv)
            elif isinstance(sub, ast.Call):
                call_name = ast.unparse(sub.func).split(".")[-1]
                extracted: dict[str, Any] = {}
                for kw in sub.keywords:
                    if kw.arg and kw.arg in CURATED_PARAM_KEYS:
                        val = _eval_simple_ast(kw.value)
                        if val is _UNRESOLVED:
                            val_s = ast.unparse(kw.value)
                            if len(val_s) <= 48:
                                extracted[kw.arg] = val_s
                        else:
                            extracted[kw.arg] = val
                # Skip trivial single-key Blender mesh primitive calls
                if call_name.startswith("primitive_") and len(extracted) < 2:
                    continue
                if extracted:
                    label_hint = None
                    for kw in sub.keywords:
                        if kw.arg in ("name", "cam_name", "prefix"):
                            lv = _eval_simple_ast(kw.value)
                            if isinstance(lv, str):
                                label_hint = lv
                                break
                    if label_hint is None and sub.args:
                        a0 = _eval_simple_ast(sub.args[0])
                        if isinstance(a0, str) and len(a0) <= 36 and "/" not in a0:
                            label_hint = a0
                    ctx = f"{scope_name} -> {call_name}"
                    if label_hint:
                        ctx = f"{scope_name} -> {call_name} [{label_hint}]"
                    score = len(extracted) * 10
                    if any(k in extracted for k in ("samples", "lens_mm", "fstop", "res_max", "vorticity", "burning_rate", "beta_buoyancy", "peak_strength", "striation_freq", "wall_thickness", "outer_radius")):
                        score += 25
                    if scope_name in ("build_and_render", "render_before", "render_after", "render_anim_and_mp4"):
                        score += 20
                    param_entries.append(
                        {
                            "context": ctx,
                            "lineno": sub.lineno,
                            "values": extracted,
                            "_score": score,
                        }
                    )

            # Look for `panels = [...]` in sheet builder scripts
            if isinstance(sub, ast.Assign):
                for tgt in sub.targets:
                    if isinstance(tgt, ast.Name) and tgt.id == "panels" and isinstance(sub.value, ast.List):
                        parsed_panels = []
                        for elt in sub.value.elts:
                            p_val = _eval_simple_ast(elt)
                            if isinstance(p_val, dict) and "title" in p_val:
                                parsed_panels.append(p_val)
                        if parsed_panels:
                            meta["sheet_panels"] = parsed_panels

    inspect_node_tree(tree, "<module>", skip_defs=True)
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            pos_all = list(node.args.posonlyargs) + list(node.args.args)
            defaults = [None] * (len(pos_all) - len(node.args.defaults)) + list(node.args.defaults)
            fn_defaults: dict[str, Any] = {}
            for arg, d_node in zip(pos_all, defaults):
                if d_node is not None and arg.arg in CURATED_PARAM_KEYS:
                    v = _eval_simple_ast(d_node)
                    if v is not _UNRESOLVED:
                        fn_defaults[arg.arg] = v
            if fn_defaults:
                param_entries.append(
                    {
                        "context": f"{node.name} (defaults)",
                        "lineno": node.lineno,
                        "values": fn_defaults,
                        "_score": len(fn_defaults) * 8,
                    }
                )
            inspect_node_tree(node, node.name, skip_defs=False)

    meta["path_refs"] = sorted(path_refs_seen)
    # Sort high-signal parameter cards first, deduplicating identical snapshots
    param_entries.sort(key=lambda item: (-item["_score"], item["lineno"]))
    deduped_params: list[dict[str, Any]] = []
    seen_sig: set[tuple[str, str]] = set()
    for item in param_entries:
        key = (item["context"], json.dumps(item["values"], sort_keys=True))
        if key not in seen_sig:
            seen_sig.add(key)
            deduped_params.append(
                {
                    "context": item["context"],
                    "lineno": item["lineno"],
                    "values": item["values"],
                }
            )
    meta["parameters"] = deduped_params
    return meta


def inspect_cache_dir(cache_dir: Path, input_root: Path) -> dict[str, Any]:
    """Summarize an OpenVDB / Mantaflow cache directory without copying binary voxel data."""
    subdirs_info: list[dict[str, Any]] = []
    vdb_sizes: list[int] = []
    uni_count = 0
    frames_found: list[int] = []
    total_bytes = 0
    vdb_magic_ok = False
    uni_magic_ok = False

    children = sorted(p for p in cache_dir.iterdir() if p.is_dir() and p.name not in IGNORED_DIRS)
    scan_dirs = children if children else [cache_dir]

    for sd in scan_dirs:
        sd_files = sorted(p for p in sd.rglob("*") if p.is_file() and p.name not in IGNORED_DIRS)
        sd_bytes = sum(p.stat().st_size for p in sd_files)
        total_bytes += sd_bytes
        sd_vdb = 0
        sd_uni = 0
        for p in sd_files:
            suf = p.suffix.lower()
            m = FRAME_NUM_RE.search(p.name)
            if m:
                frames_found.append(int(m.group(1)))
            if suf == ".vdb":
                sd_vdb += 1
                vdb_sizes.append(p.stat().st_size)
                if not vdb_magic_ok:
                    try:
                        with p.open("rb") as fh:
                            hdr = fh.read(16)
                            if b"BDV" in hdr:
                                vdb_magic_ok = True
                    except OSError:
                        pass
            elif suf == ".uni":
                sd_uni += 1
                uni_count += 1
                if not uni_magic_ok:
                    try:
                        with p.open("rb") as fh:
                            if fh.read(2) == b"\x1f\x8b":
                                uni_magic_ok = True
                    except OSError:
                        pass
        subdirs_info.append(
            {
                "name": sd.name if sd != cache_dir else ".",
                "file_count": len(sd_files),
                "vdb_count": sd_vdb,
                "uni_count": sd_uni,
                "total_bytes": sd_bytes,
            }
        )

    vdb_count = len(vdb_sizes)
    rel_src = str(cache_dir.relative_to(input_root)).replace("\\", "/")
    return {
        "name": cache_dir.name,
        "source_rel_path": rel_src,
        "format": "OPENVDB" if vdb_count > 0 else ("MANTAFLOW_UNI" if uni_count > 0 else "PHYSICS_CACHE"),
        "vdb_magic_verified": vdb_magic_ok,
        "uni_gzip_verified": uni_magic_ok,
        "vdb_count": vdb_count,
        "uni_count": uni_count,
        "total_files": sum(s["file_count"] for s in subdirs_info),
        "total_bytes": total_bytes,
        "total_human": human_bytes(total_bytes),
        "frame_min": min(frames_found) if frames_found else None,
        "frame_max": max(frames_found) if frames_found else None,
        "min_vdb_bytes": min(vdb_sizes) if vdb_sizes else None,
        "max_vdb_bytes": max(vdb_sizes) if vdb_sizes else None,
        "avg_vdb_bytes": int(sum(vdb_sizes) / vdb_count) if vdb_count else None,
        "subdirs": subdirs_info,
    }


def is_ignored_path(path: Path, output_resolved: Path, exclude_globs: list[str]) -> bool:
    try:
        rp = path.resolve()
        if rp == output_resolved or rp.is_relative_to(output_resolved):
            return True
    except OSError:
        return True

    name = path.name
    if name in IGNORED_DIRS or path.suffix.lower() in IGNORED_EXTS:
        return True
    if path.is_dir() and (path / MARKER_FILENAME).exists():
        return True
    for pat in exclude_globs:
        if fnmatch.fnmatch(name, pat) or fnmatch.fnmatch(str(path), pat):
            return True
    return False


def stage_file(src: Path, dst: Path, use_symlink: bool) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    if use_symlink:
        os.symlink(src.resolve(), dst)
    else:
        shutil.copy2(src, dst)


def select_frames(files: list[Path], mode: str, max_frames: int) -> list[Path]:
    if mode == "none" or not files:
        return []
    if mode == "all":
        return files
    # keyframes mode: evenly sample up to max_frames including first & last
    cap = max(2, max_frames)
    if len(files) <= cap:
        return files
    indices = sorted({round(i * (len(files) - 1) / (cap - 1)) for i in range(cap)})
    return [files[i] for i in indices]


def sort_frame_files(files: list[Path]) -> list[Path]:
    def key_fn(p: Path) -> tuple[int, str]:
        m = FRAME_NUM_RE.search(p.name)
        return (int(m.group(1)) if m else 0, p.name)

    return sorted(files, key=key_fn)


def load_optional_config(input_dir: Path, config_path_arg: str | None) -> dict[str, Any]:
    candidates: list[Path] = []
    if config_path_arg:
        p = Path(config_path_arg)
        if not p.is_file():
            raise FileNotFoundError(f"Config file not found: {config_path_arg}")
        candidates.append(p)
    else:
        for name in ("studies.json", "report_config.json"):
            p = input_dir / name
            if p.is_file():
                candidates.append(p)
                break
    if not candidates:
        return {}
    with candidates[0].open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError(f"Config JSON must be an object: {candidates[0]}")
    return data


def _extract_study_num(name: str) -> tuple[int | None, str]:
    m = STUDY_FILE_RE.match(name)
    if m:
        return int(m.group(1)), (m.group(2) or "")
    m2 = re.search(r"study[_-]?0*(\d+)(?:[_-]([a-zA-Z0-9_-]+))?", name, re.IGNORECASE)
    if m2:
        return int(m2.group(1)), (m2.group(2) or "")
    return None, ""


def _infer_tags(py_meta: dict[str, Any], study: dict[str, Any]) -> list[str]:
    tags: list[str] = []
    blob = (
        py_meta.get("docstring", "")
        + " "
        + " ".join(py_meta.get("imports", []))
        + " "
        + " ".join(f["name"] for f in py_meta.get("functions", []))
    ).lower()
    if "volume" in blob or "plasma" in blob:
        tags.append("Volumetric Shader")
    if "mantaflow" in blob or "fluid" in blob or study.get("caches"):
        tags.append("Mantaflow OpenVDB")
    if "borosilicate" in blob or "ior" in blob or "glass" in blob:
        tags.append("Borosilicate Optics")
    if "chiaroscuro" in blob or "glare" in blob or "bokeh" in blob or "fstop" in blob:
        tags.append("Macro Optics & DOF")
    if "bmesh" in blob or "knurl" in blob:
        tags.append("Procedural bmesh")
    if study.get("videos"):
        tags.append("MP4 Video")
    if study.get("frame_sequences"):
        tags.append("Frame Sequence")
    if study.get("comparison", {}).get("mode") == "before_after":
        tags.append("Before / After")
    if not tags:
        tags.append("Study Component")
    return tags[:6]


def discover_and_stage(
    input_dir: Path,
    output_dir: Path,
    title_override: str | None,
    config: dict[str, Any],
    use_symlink: bool,
    frames_mode: str,
    max_frames: int,
    include_blends: bool,
) -> dict[str, Any]:
    input_resolved = input_dir.resolve()
    output_resolved = output_dir.resolve()
    exclude_globs = [str(x) for x in (config.get("exclude") or [])]
    cache_policy = str(config.get("cache_policy") or "metadata_only")
    ffprobe_bin = shutil.which("ffprobe")

    # Prepare output directory safely
    assets_root = output_resolved / "assets"
    if assets_root.exists():
        shutil.rmtree(assets_root)
    assets_root.mkdir(parents=True, exist_ok=True)
    output_resolved.mkdir(parents=True, exist_ok=True)

    # Collect immediate entries
    top_entries = sorted(
        (p for p in input_resolved.iterdir() if not is_ignored_path(p, output_resolved, exclude_globs)),
        key=lambda p: p.name.lower(),
    )

    # Detect nested study directories vs flat layout
    nested_study_dirs: list[tuple[int, str, Path]] = []
    for p in top_entries:
        if not p.is_dir():
            continue
        lname = p.name.lower()
        if lname in {"textures", "tex", "maps", "helpers", "shared", "assets"}:
            continue
        if FRAMES_DIR_RE.match(p.name) or CACHE_DIR_RE.match(p.name):
            continue
        m = STUDY_DIR_RE.match(p.name)
        has_study_py = any(STUDY_FILE_RE.match(c.name) for c in p.iterdir() if c.is_file())
        if m:
            nested_study_dirs.append((int(m.group(1)), m.group(2) or p.name, p))
        elif (p / "study.json").is_file() or has_study_py:
            nested_study_dirs.append((len(nested_study_dirs) + 1, p.name, p))

    layout_mode = "nested" if nested_study_dirs else "flat"

    study_buckets: dict[str, dict[str, Any]] = {}
    helper_py_files: list[Path] = []
    shared_texture_files: list[Path] = []
    overview_sheet_files: list[Path] = []
    unassigned_caches: list[Path] = []
    unassigned_files: list[Path] = []

    def ensure_bucket(study_id: str, num: int, slug: str, study_dir: Path | None = None) -> dict[str, Any]:
        if study_id not in study_buckets:
            study_buckets[study_id] = {
                "id": study_id,
                "number": num,
                "slug": slug,
                "study_dir": study_dir,
                "py_files": [],
                "image_files": [],
                "video_files": [],
                "frame_dirs": [],
                "blend_files": [],
                "cache_dirs": [],
            }
        else:
            if slug and not study_buckets[study_id]["slug"]:
                study_buckets[study_id]["slug"] = slug
            if study_dir is not None and study_buckets[study_id]["study_dir"] is None:
                study_buckets[study_id]["study_dir"] = study_dir
        return study_buckets[study_id]

    if layout_mode == "nested":
        num_counts = Counter(num for num, _, _ in nested_study_dirs)
        used_sids: set[str] = set()
        for num, slug, sdir in sorted(nested_study_dirs, key=lambda t: (t[0], t[1], t[2].name)):
            if num_counts[num] > 1:
                slug_clean = _sanitize_slug(slug or sdir.name)
                base_sid = f"study_{num:02d}_{slug_clean}"
            else:
                base_sid = f"study_{num:02d}"
            sid = base_sid
            suffix = 2
            while sid in used_sids:
                sid = f"{base_sid}_{suffix}"
                suffix += 1
            used_sids.add(sid)
            b = ensure_bucket(sid, num, slug, study_dir=sdir)
            for item in sorted(sdir.rglob("*"), key=lambda x: str(x)):
                if is_ignored_path(item, output_resolved, exclude_globs):
                    continue
                if item.is_dir():
                    if CACHE_DIR_RE.match(item.name) and any(
                        sub.name in ("data", "config") or sub.suffix.lower() in (".vdb", ".uni")
                        for sub in item.iterdir()
                    ):
                        b["cache_dirs"].append(item)
                    elif FRAMES_DIR_RE.match(item.name) and any(
                        c.is_file() and c.suffix.lower() in IMAGE_EXTS for c in item.iterdir()
                    ):
                        b["frame_dirs"].append(item)
                    continue
                # Skip files already inside frame_dirs or cache_dirs
                if any(parent in b["frame_dirs"] or parent in b["cache_dirs"] for parent in item.parents):
                    continue
                suf = item.suffix.lower()
                if suf == ".py":
                    b["py_files"].append(item)
                elif suf in IMAGE_EXTS:
                    b["image_files"].append(item)
                elif suf in VIDEO_EXTS:
                    b["video_files"].append(item)
                elif suf == ".blend":
                    b["blend_files"].append(item)

        # Also inspect top-level shared items outside nested study dirs
        nested_paths = {d for _, _, d in nested_study_dirs}
        for p in top_entries:
            if p in nested_paths:
                continue
            if p.is_dir():
                if p.name.lower() in {"textures", "tex", "maps"}:
                    for img in sorted(p.rglob("*")):
                        if img.is_file() and img.suffix.lower() in IMAGE_EXTS and not is_ignored_path(img, output_resolved, exclude_globs):
                            shared_texture_files.append(img)
                elif CACHE_DIR_RE.match(p.name):
                    unassigned_caches.append(p)
            else:
                suf = p.suffix.lower()
                if suf == ".py":
                    helper_py_files.append(p)
                elif suf in IMAGE_EXTS and SHEET_NAME_RE.search(p.stem):
                    overview_sheet_files.append(p)
    else:
        # Flat layout discovery
        for p in top_entries:
            if p.is_dir():
                lname = p.name.lower()
                if lname in {"textures", "tex", "maps"}:
                    for img in sorted(p.rglob("*")):
                        if img.is_file() and img.suffix.lower() in IMAGE_EXTS and not is_ignored_path(img, output_resolved, exclude_globs):
                            shared_texture_files.append(img)
                elif FRAMES_DIR_RE.match(p.name):
                    num, slug = _extract_study_num(p.name)
                    if num is not None:
                        sid = f"study_{num:02d}"
                        ensure_bucket(sid, num, slug)["frame_dirs"].append(p)
                    else:
                        unassigned_files.append(p)
                elif CACHE_DIR_RE.match(p.name):
                    num, slug = _extract_study_num(p.name)
                    if num is not None:
                        sid = f"study_{num:02d}"
                        ensure_bucket(sid, num, slug)["cache_dirs"].append(p)
                    else:
                        unassigned_caches.append(p)
                continue

            suf = p.suffix.lower()
            if suf == ".py":
                m = STUDY_FILE_RE.match(p.name)
                if m:
                    num = int(m.group(1))
                    slug = m.group(2) or ""
                    ensure_bucket(f"study_{num:02d}", num, slug)["py_files"].append(p)
                else:
                    helper_py_files.append(p)
                continue

            num, slug = _extract_study_num(p.stem)
            if num is not None:
                sid = f"study_{num:02d}"
                b = ensure_bucket(sid, num, slug)
                if suf in IMAGE_EXTS:
                    b["image_files"].append(p)
                elif suf in VIDEO_EXTS:
                    b["video_files"].append(p)
                elif suf == ".blend":
                    b["blend_files"].append(p)
            else:
                if suf in IMAGE_EXTS and SHEET_NAME_RE.search(p.stem):
                    overview_sheet_files.append(p)
                elif suf in IMAGE_EXTS or suf in VIDEO_EXTS or suf == ".blend":
                    unassigned_files.append(p)

        # Fallback if directory has non-numbered study scripts + media
        if not study_buckets and (helper_py_files or unassigned_files):
            py_candidates = [p for p in helper_py_files if not any(k in p.stem.lower() for k in ("util", "helper", "sheet", "texture"))]
            if py_candidates:
                helper_py_files = [p for p in helper_py_files if p not in py_candidates]
                for idx, pyf in enumerate(py_candidates, start=1):
                    sid = f"study_{idx:02d}"
                    b = ensure_bucket(sid, idx, pyf.stem)
                    b["py_files"].append(pyf)
                if len(study_buckets) == 1:
                    only_b = next(iter(study_buckets.values()))
                    for f in unassigned_files:
                        if f.is_file():
                            if f.suffix.lower() in IMAGE_EXTS:
                                only_b["image_files"].append(f)
                            elif f.suffix.lower() in VIDEO_EXTS:
                                only_b["video_files"].append(f)
                            elif f.suffix.lower() == ".blend":
                                only_b["blend_files"].append(f)
                        elif f.is_dir() and FRAMES_DIR_RE.match(f.name):
                            only_b["frame_dirs"].append(f)
                    unassigned_files = []

    # Parse helper scripts via AST (and extract optional sheet panel annotations!)
    helpers_data: list[dict[str, Any]] = []
    sheet_panel_by_filename: dict[str, dict[str, Any]] = {}
    sheet_hero_title = ""
    sheet_hero_subtitle = ""

    seen_helpers_dst: set[str] = set()
    for hp in helper_py_files:
        meta = extract_py_metadata(hp)
        dst = unique_dst_path(assets_root / "helpers", hp.name, seen_helpers_dst)
        stage_file(hp, dst, use_symlink)
        rel_path = f"assets/helpers/{dst.name}"
        meta["rel_path"] = rel_path
        helpers_data.append(meta)
        for panel in meta.get("sheet_panels", []):
            f_ref = str(panel.get("file", "")).strip()
            fname = Path(f_ref).name if f_ref else ""
            if fname:
                sheet_panel_by_filename[fname] = panel
        if "sheet" in hp.stem.lower() and not sheet_hero_title:
            # Check string literals in sheet builder for hero heading/sub
            src_lines = meta["source"]
            m_hero = re.search(r'"(TheFocus\.AI[^"\n]+)"', src_lines)
            if m_hero:
                sheet_hero_title = m_hero.group(1)

    # Stage overview sheets
    overview_sheets: list[dict[str, Any]] = []
    seen_sheets_dst: set[str] = set()
    for sp in overview_sheet_files:
        dst = unique_dst_path(assets_root / "sheets", sp.name, seen_sheets_dst)
        stage_file(sp, dst, use_symlink)
        w, h = read_image_dimensions(sp)
        overview_sheets.append(
            {
                "name": dst.name,
                "rel_path": f"assets/sheets/{dst.name}",
                "width": w,
                "height": h,
                "size_bytes": sp.stat().st_size,
                "size_human": human_bytes(sp.stat().st_size),
            }
        )

    # Stage shared textures and pair albedo + bump/normal maps
    staged_textures_by_name: dict[str, dict[str, Any]] = {}
    shared_textures: list[dict[str, Any]] = []
    seen_textures_dst: set[str] = set()
    for tp in shared_texture_files:
        dst = unique_dst_path(assets_root / "textures", tp.name, seen_textures_dst)
        stage_file(tp, dst, use_symlink)
        w, h = read_image_dimensions(tp)
        stem = tp.stem
        role = "bump" if stem.endswith(("_bump", "_normal", "_roughness", "_height")) else "albedo"
        group_key = re.sub(r"_(?:bump|normal|roughness|height)$", "", stem)
        tex_entry = {
            "name": dst.name,
            "rel_path": f"assets/textures/{dst.name}",
            "role": role,
            "group": group_key,
            "width": w,
            "height": h,
            "size_bytes": tp.stat().st_size,
            "size_human": human_bytes(tp.stat().st_size),
        }
        shared_textures.append(tex_entry)
        staged_textures_by_name.setdefault(tp.name, tex_entry)
        staged_textures_by_name[dst.name] = tex_entry

    # Build studies list & resolve AST path references to caches/textures/blends/frames
    config_studies = config.get("studies") or {}
    studies_out: list[dict[str, Any]] = []
    assigned_caches: set[Path] = set()

    for sid, b in sorted(study_buckets.items(), key=lambda kv: (kv[1]["number"], kv[0])):
        s_assets_dir = assets_root / sid
        s_cfg = config_studies.get(sid) or {}

        scripts_meta: list[dict[str, Any]] = []
        all_path_refs: list[str] = []
        all_imports: list[str] = []
        all_params: list[dict[str, Any]] = []
        all_cli_flags: list[str] = []
        external_refs: list[str] = []
        referenced_textures: list[dict[str, Any]] = []

        seen_scripts_dst: set[str] = set()
        seen_study_root_dst: set[str] = set()
        seen_frame_dirs: set[str] = set()

        for pyf in b["py_files"]:
            meta = extract_py_metadata(pyf)
            dst = unique_dst_path(s_assets_dir / "scripts", pyf.name, seen_scripts_dst)
            stage_file(pyf, dst, use_symlink)
            meta["rel_path"] = f"assets/{sid}/scripts/{dst.name}"
            scripts_meta.append(meta)
            all_path_refs.extend(meta.get("path_refs", []))
            all_imports.extend(meta.get("imports", []))
            all_params.extend(meta.get("parameters", []))
            all_cli_flags.extend(meta.get("cli_flags", []))

        # Match unassigned caches & external refs via AST path references
        for ref in sorted(set(all_path_refs)):
            ref_name = Path(ref).name
            # Match OpenVDB/Mantaflow cache directory
            for cdir in list(unassigned_caches):
                if cdir.name == ref or cdir.name == ref_name:
                    if cdir not in b["cache_dirs"]:
                        b["cache_dirs"].append(cdir)
                    assigned_caches.add(cdir)
            # Match shared textures
            if ref_name in staged_textures_by_name:
                tex_obj = staged_textures_by_name[ref_name]
                if tex_obj not in referenced_textures:
                    referenced_textures.append(tex_obj)
            # Detect parent/external blend inputs (e.g., gemini_study_promo.blend)
            if ref.endswith(".blend"):
                local_matches = [bf.name for bf in b["blend_files"]]
                if ref_name not in local_matches:
                    external_refs.append(ref)

        # Stage images and classify before / after / composite / stills
        before_obj = None
        after_obj = None
        composite_obj = None
        stills_list: list[dict[str, Any]] = []
        matched_panel_info: dict[str, Any] | None = None

        for img_path in b["image_files"]:
            dst = unique_dst_path(s_assets_dir, img_path.name, seen_study_root_dst)
            stage_file(img_path, dst, use_symlink)
            w, h = read_image_dimensions(img_path)
            item = {
                "name": dst.name,
                "rel_path": f"assets/{sid}/{dst.name}",
                "width": w,
                "height": h,
                "size_bytes": img_path.stat().st_size,
                "size_human": human_bytes(img_path.stat().st_size),
            }
            if img_path.name in sheet_panel_by_filename:
                matched_panel_info = sheet_panel_by_filename[img_path.name]
            stem_l = img_path.stem.lower()
            if stem_l.endswith("_before") or "_before_" in stem_l:
                if before_obj is None:
                    before_obj = item
                else:
                    stills_list.append(item)
            elif stem_l.endswith("_after") or "_after_" in stem_l:
                if after_obj is None:
                    after_obj = item
                else:
                    stills_list.append(item)
            elif stem_l.endswith(("_ab_still", "_flames_still")) or "compare" in stem_l:
                if composite_obj is None:
                    composite_obj = item
                stills_list.append(item)
            else:
                stills_list.append(item)

        if composite_obj is None and stills_list:
            composite_obj = stills_list[0]

        if before_obj and after_obj:
            comp_mode = "before_after"
        elif composite_obj:
            comp_mode = "multi_panel" if (matched_panel_info and matched_panel_info.get("labels")) else "still_only"
        else:
            comp_mode = "none"

        panel_labels: list[dict[str, Any]] = []
        if s_cfg.get("panel_labels"):
            panel_labels = s_cfg["panel_labels"]
        elif matched_panel_info and matched_panel_info.get("labels"):
            for lbl_item in matched_panel_info["labels"]:
                if isinstance(lbl_item, (list, tuple)) and len(lbl_item) >= 2:
                    panel_labels.append({"label": str(lbl_item[0]), "x": int(lbl_item[1])})
                elif isinstance(lbl_item, dict):
                    panel_labels.append(lbl_item)

        # Stage videos
        videos_list: list[dict[str, Any]] = []
        for vid_path in b["video_files"]:
            dst = unique_dst_path(s_assets_dir, vid_path.name, seen_study_root_dst)
            stage_file(vid_path, dst, use_symlink)
            vinfo = probe_video_ffprobe(vid_path, ffprobe_bin)
            videos_list.append(
                {
                    "name": dst.name,
                    "rel_path": f"assets/{sid}/{dst.name}",
                    "size_bytes": vid_path.stat().st_size,
                    "size_human": human_bytes(vid_path.stat().st_size),
                    **vinfo,
                }
            )

        # Stage frame sequences
        frame_sequences: list[dict[str, Any]] = []
        for fdir in b["frame_dirs"]:
            raw_frames = sort_frame_files(
                [p for p in fdir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTS]
            )
            if not raw_frames:
                continue
            seq_dst_dir = unique_dst_path(s_assets_dir / "frames", fdir.name, seen_frame_dirs)
            seen_frame_files: set[str] = set()
            selected = select_frames(raw_frames, frames_mode, max_frames)
            staged_frames: list[dict[str, Any]] = []
            seq_w, seq_h = read_image_dimensions(raw_frames[0])
            seq_bytes = 0
            for idx, fp in enumerate(selected):
                dst = unique_dst_path(seq_dst_dir, fp.name, seen_frame_files)
                stage_file(fp, dst, use_symlink)
                f_size = fp.stat().st_size
                seq_bytes += f_size
                m = FRAME_NUM_RE.search(fp.name)
                f_num = int(m.group(1)) if m else idx + 1
                staged_frames.append(
                    {
                        "name": dst.name,
                        "frame_number": f_num,
                        "rel_path": f"assets/{sid}/frames/{seq_dst_dir.name}/{dst.name}",
                        "size_bytes": f_size,
                    }
                )
            seq_display_name = fdir.name
            if b.get("study_dir") is not None and fdir.parent != b["study_dir"]:
                try:
                    seq_display_name = str(fdir.relative_to(b["study_dir"])).replace("\\", "/")
                except ValueError:
                    seq_display_name = seq_dst_dir.name
            frame_sequences.append(
                {
                    "name": seq_display_name,
                    "source_frame_count": len(raw_frames),
                    "staged_frame_count": len(staged_frames),
                    "mode": frames_mode,
                    "first_name": raw_frames[0].name,
                    "last_name": raw_frames[-1].name,
                    "width": seq_w,
                    "height": seq_h,
                    "staged_bytes": seq_bytes,
                    "staged_human": human_bytes(seq_bytes),
                    "frames": staged_frames,
                }
            )

        # Record (and optionally stage) .blend files
        blends_list: list[dict[str, Any]] = []
        for bf in b["blend_files"]:
            rel_b: str | None = None
            blend_name = bf.name
            if include_blends:
                dst = unique_dst_path(s_assets_dir, bf.name, seen_study_root_dst)
                stage_file(bf, dst, use_symlink)
                blend_name = dst.name
                rel_b = f"assets/{sid}/{dst.name}"
            blends_list.append(
                {
                    "name": blend_name,
                    "size_bytes": bf.stat().st_size,
                    "size_human": human_bytes(bf.stat().st_size),
                    "staged": include_blends,
                    "rel_path": rel_b,
                }
            )

        # Stage configured extra_assets (relative to study_dir or --input; must stay inside input_resolved)
        extra_assets_list: list[dict[str, Any]] = []
        raw_extras = s_cfg.get("extra_assets") or []
        if isinstance(raw_extras, list):
            seen_extra_dst: set[str] = set()
            for idx, raw_extra in enumerate(raw_extras):
                raw_str = str(raw_extra).strip()
                if not raw_str:
                    continue
                p_raw = Path(raw_str)
                if p_raw.is_absolute():
                    print(
                        f"WARN: Rejected absolute extra_assets path for {sid}: {raw_str}",
                        file=sys.stderr,
                    )
                    continue
                candidates: list[Path] = []
                if b.get("study_dir") is not None:
                    candidates.append(b["study_dir"] / p_raw)
                candidates.append(input_resolved / p_raw)
                src_extra: Path | None = None
                escaped = False
                for cand in candidates:
                    try:
                        cand_lexical = Path(os.path.abspath(cand))
                        cand_resolved = cand.resolve(strict=False)
                        if not (
                            cand_lexical.is_relative_to(input_resolved)
                            and cand_resolved.is_relative_to(input_resolved)
                        ):
                            escaped = True
                            continue
                        if cand.is_file() and not is_ignored_path(cand, output_resolved, exclude_globs):
                            src_extra = cand
                            break
                    except (OSError, ValueError):
                        continue
                if src_extra is None:
                    if escaped:
                        print(
                            f"WARN: Rejected extra_assets path outside --input for {sid}: {raw_str}",
                            file=sys.stderr,
                        )
                    else:
                        print(
                            f"WARN: Configured extra_assets file not found for {sid}: {raw_str}",
                            file=sys.stderr,
                        )
                    continue
                dst_extra = unique_dst_path(s_assets_dir / "extra", src_extra.name, seen_extra_dst)
                dst_name = dst_extra.name
                stage_file(src_extra, dst_extra, use_symlink)
                suf_e = src_extra.suffix.lower()
                if suf_e in IMAGE_EXTS:
                    kind = "image"
                elif suf_e in VIDEO_EXTS:
                    kind = "video"
                else:
                    kind = "file"
                sz_e = src_extra.stat().st_size
                extra_item: dict[str, Any] = {
                    "name": dst_name,
                    "source_ref": raw_str,
                    "rel_path": f"assets/{sid}/extra/{dst_name}",
                    "kind": kind,
                    "size_bytes": sz_e,
                    "size_human": human_bytes(sz_e),
                }
                if kind == "image":
                    ew, eh = read_image_dimensions(src_extra)
                    extra_item["width"] = ew
                    extra_item["height"] = eh
                extra_assets_list.append(extra_item)

        # Summarize linked OpenVDB / Mantaflow caches (never copy binaries)
        caches_list: list[dict[str, Any]] = []
        if cache_policy != "ignore":
            for cdir in sorted(set(b["cache_dirs"]), key=lambda p: p.name):
                caches_list.append(inspect_cache_dir(cdir, input_resolved))

        # Resolve title & summary (config override -> sheet annotation -> AST docstring -> slug)
        primary_py = scripts_meta[0] if scripts_meta else {}
        default_title = (
            s_cfg.get("title")
            or (matched_panel_info.get("title") if matched_panel_info else None)
            or primary_py.get("headline")
            or f"Study {b['number']:02d}: {title_from_slug(b['slug'] or sid)}"
        )
        default_summary = (
            s_cfg.get("summary")
            or (matched_panel_info.get("subtitle") if matched_panel_info else None)
            or primary_py.get("summary")
            or primary_py.get("docstring")
            or ""
        )

        study_record = {
            "id": sid,
            "number": b["number"],
            "order": int(s_cfg.get("order", b["number"])),
            "slug": b["slug"],
            "title": default_title,
            "summary": default_summary,
            "before_label": s_cfg.get("before_label", "Before"),
            "after_label": s_cfg.get("after_label", "After"),
            "comparison": {
                "mode": comp_mode,
                "before": before_obj,
                "after": after_obj,
                "composite": composite_obj,
                "panel_labels": panel_labels,
            },
            "stills": stills_list,
            "videos": videos_list,
            "frame_sequences": frame_sequences,
            "blends": blends_list,
            "extra_assets": extra_assets_list,
            "caches": caches_list,
            "scripts": scripts_meta,
            "imports": sorted(set(all_imports)),
            "cli_flags": sorted(set(all_cli_flags)),
            "parameters": all_params,
            "referenced_textures": referenced_textures,
            "external_refs": sorted(set(external_refs)),
        }
        study_record["tags"] = s_cfg.get("tags") or _infer_tags(primary_py, study_record)
        studies_out.append(study_record)

    # Any leftover unassigned caches go to top-level orphan_caches (still summarized)
    orphan_caches: list[dict[str, Any]] = []
    if cache_policy != "ignore":
        for cdir in unassigned_caches:
            if cdir not in assigned_caches:
                orphan_caches.append(inspect_cache_dir(cdir, input_resolved))

    studies_out.sort(key=lambda s: (s["order"], s["number"], s["id"]))

    # Compute KPI statistics
    total_stills = sum(
        len(s["stills"])
        + (1 if s["comparison"]["before"] else 0)
        + (1 if s["comparison"]["after"] else 0)
        for s in studies_out
    )
    total_videos = sum(len(s["videos"]) for s in studies_out)
    total_frames = sum(sum(fs["staged_frame_count"] for fs in s["frame_sequences"]) for s in studies_out)
    all_caches = [c for s in studies_out for c in s["caches"]] + orphan_caches
    total_cache_bytes = sum(c["total_bytes"] for c in all_caches)
    total_vdb_count = sum(c["vdb_count"] for c in all_caches)
    staged_bytes = sum(p.stat().st_size for p in assets_root.rglob("*") if p.is_file())

    report_title = title_override or config.get("title") or "TheFocus.AI — Physics & Component Study Inspector"
    report_subtitle = (
        config.get("subtitle")
        or sheet_hero_title
        or f"Self-contained HTML inspection portal auto-discovered from `{input_dir}` ({layout_mode} layout)"
    )
    report_footer = (
        config.get("footer")
        or "Generated with TheFocus.AI study-inspector · Zero external CDN dependencies · file:// & HTTP ready"
    )

    manifest = {
        "schema_version": 1,
        "generator": "study-inspector/1.0",
        "generated_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "title": report_title,
        "subtitle": report_subtitle,
        "footer": report_footer,
        "input_dir_name": input_resolved.name,
        "layout_mode": layout_mode,
        "frames_mode": frames_mode,
        "include_blends": include_blends,
        "symlink_mode": bool(use_symlink),
        "staging_mode": "symlink" if use_symlink else "copy",
        "stats": {
            "study_count": len(studies_out),
            "helper_count": len(helpers_data),
            "visual_asset_count": total_stills + total_videos + total_frames + len(shared_textures) + len(overview_sheets),
            "still_count": total_stills,
            "video_count": total_videos,
            "frame_count": total_frames,
            "texture_count": len(shared_textures),
            "sheet_count": len(overview_sheets),
            "cache_count": len(all_caches),
            "cache_total_bytes": total_cache_bytes,
            "cache_total_human": human_bytes(total_cache_bytes),
            "cache_vdb_count": total_vdb_count,
            "staged_bytes": staged_bytes,
            "staged_human": human_bytes(staged_bytes),
        },
        "overview_sheets": overview_sheets,
        "studies": studies_out,
        "helpers": helpers_data,
        "shared_textures": shared_textures,
        "orphan_caches": orphan_caches,
    }
    return manifest


HTML_TEMPLATE = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>__PAGE_TITLE__</title>
<style>
  :root {
    --bg: #090b10;
    --bg-elev: #11151f;
    --bg-card: #161b28;
    --bg-code: #0c1018;
    --bg-hover: #1d2436;
    --border: #262f45;
    --border-hi: #3b496b;
    --text: #f3f6fc;
    --text-muted: #94a3b8;
    --text-dim: #64748b;
    --amber: #f59e0b;
    --amber-soft: rgba(245, 158, 11, 0.14);
    --cyan: #38bdf8;
    --cyan-soft: rgba(56, 189, 248, 0.14);
    --emerald: #34d399;
    --emerald-soft: rgba(52, 211, 153, 0.14);
    --rose: #fb7185;
    --rose-soft: rgba(251, 113, 133, 0.14);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    --radius: 10px;
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    font-size: 14px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  a { color: var(--cyan); text-decoration: none; }
  a:hover { text-decoration: underline; }
  code, pre { font-family: var(--mono); }

  .brand-bar {
    height: 4px;
    background: linear-gradient(90deg, var(--amber), #fb923c 45%, var(--cyan));
  }
  .topbar {
    background: var(--bg-elev);
    border-bottom: 1px solid var(--border);
    padding: 18px 24px 16px;
  }
  .container {
    max-width: 1440px;
    margin: 0 auto;
  }
  .hero-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
  }
  .hero-row > div {
    min-width: 0;
    max-width: 100%;
  }
  .brand-tag {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--amber);
    background: var(--amber-soft);
    border: 1px solid rgba(245, 158, 11, 0.35);
    padding: 3px 10px;
    border-radius: 999px;
    margin-bottom: 8px;
  }
  h1 {
    margin: 0 0 4px;
    font-size: 22px;
    font-weight: 700;
    letter-spacing: -0.015em;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .subtitle {
    margin: 0;
    color: var(--text-muted);
    font-size: 13px;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .meta-right {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-muted);
  }
  .status-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 600;
    color: var(--emerald);
    background: var(--emerald-soft);
    border: 1px solid rgba(52, 211, 153, 0.35);
  }
  .kpi-strip {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr));
    gap: 10px;
    margin-top: 16px;
  }
  .kpi-card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 10px 14px;
  }
  .kpi-label {
    font-family: var(--mono);
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: var(--text-dim);
  }
  .kpi-val {
    font-family: var(--mono);
    font-size: 18px;
    font-weight: 700;
    color: var(--text);
    margin-top: 2px;
  }
  .kpi-sub {
    font-size: 11px;
    color: var(--text-muted);
    margin-top: 1px;
  }

  .sticky-nav {
    position: sticky;
    top: 0;
    z-index: 40;
    background: rgba(17, 21, 31, 0.94);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--border);
    padding: 10px 24px;
  }
  .nav-inner {
    max-width: 1440px;
    margin: 0 auto;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .nav-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .nav-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 11px;
    border-radius: 7px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    color: var(--text-muted);
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
    transition: border-color 0.15s, color 0.15s, background 0.15s;
  }
  .nav-pill:hover {
    border-color: var(--amber);
    color: var(--text);
    background: var(--bg-hover);
    text-decoration: none;
  }
  .search-wrap {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    max-width: 100%;
  }
  .search-input {
    width: 260px;
    max-width: 100%;
    padding: 6px 11px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--bg-code);
    color: var(--text);
    font-family: var(--mono);
    font-size: 12px;
  }
  .search-input:focus {
    outline: none;
    border-color: var(--cyan);
  }
  .search-count {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-dim);
  }

  main {
    max-width: 1440px;
    margin: 0 auto;
    padding: 22px 24px 64px;
    display: flex;
    flex-direction: column;
    gap: 28px;
  }
  .section-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 12px;
  }
  .section-title {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
    letter-spacing: 0.01em;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .section-sub {
    color: var(--text-muted);
    font-size: 12px;
    font-family: var(--mono);
  }

  .panel {
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px;
    min-width: 0;
  }

  /* Overview matrix + sheet */
  .overview-grid {
    display: grid;
    grid-template-columns: minmax(min(100%, 280px), 440px) minmax(0, 1fr);
    gap: 18px;
    align-items: start;
  }
  @media (max-width: 980px) {
    .overview-grid { grid-template-columns: 1fr; }
  }
  .sheet-frame {
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
    min-width: 0;
  }
  .sheet-frame img {
    width: 100%;
    max-height: 540px;
    object-fit: contain;
    display: block;
    cursor: zoom-in;
    background: #07090e;
  }
  .sheet-cap {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 8px 12px;
    border-top: 1px solid var(--border);
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-muted);
  }
  .matrix-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));
    gap: 12px;
    min-width: 0;
  }
  .matrix-card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 10px;
    min-width: 0;
    padding: 13px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    transition: border-color 0.15s;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .matrix-card:hover { border-color: var(--border-hi); }
  .matrix-thumb {
    width: 100%;
    aspect-ratio: 16 / 9;
    object-fit: cover;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg-code);
    cursor: zoom-in;
  }
  .pill-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-family: var(--mono);
    font-size: 10px;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--bg-code);
    color: var(--text-muted);
  }
  .badge-amber { color: var(--amber); border-color: rgba(245, 158, 11, 0.35); background: var(--amber-soft); }
  .badge-cyan { color: var(--cyan); border-color: rgba(56, 189, 248, 0.35); background: var(--cyan-soft); }
  .badge-emerald { color: var(--emerald); border-color: rgba(52, 211, 153, 0.35); background: var(--emerald-soft); }
  .badge-rose { color: var(--rose); border-color: rgba(251, 113, 133, 0.35); background: var(--rose-soft); }

  /* Study Card */
  .study-card {
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 14px;
    overflow: hidden;
  }
  .study-card.hidden { display: none; }
  .study-header {
    padding: 18px 20px;
    background: var(--bg-card);
    border-bottom: 1px solid var(--border);
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 14px;
    align-items: flex-start;
  }
  .study-header > div {
    min-width: 0;
    max-width: 100%;
  }
  .study-title-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .study-num {
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 700;
    padding: 3px 9px;
    border-radius: 6px;
    background: var(--amber-soft);
    color: var(--amber);
    border: 1px solid rgba(245, 158, 11, 0.4);
  }
  .study-title {
    margin: 0;
    font-size: 17px;
    font-weight: 700;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .study-summary {
    margin: 8px 0 0;
    color: var(--text-muted);
    font-size: 13px;
    white-space: pre-line;
    max-width: 960px;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .helper-summary {
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .study-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 11px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--bg-elev);
    color: var(--text);
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
  }
  .btn:hover { border-color: var(--cyan); background: var(--bg-hover); text-decoration: none; }
  .btn.active {
    border-color: var(--amber);
    color: var(--amber);
    background: var(--amber-soft);
  }

  .study-body {
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  /* Visual stage */
  .stage-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr));
    gap: 16px;
    align-items: start;
  }
  @media (max-width: 640px) {
    .stage-grid { grid-template-columns: 1fr; }
  }
  .media-box {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
    min-width: 0;
  }
  .media-toolbar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    padding: 9px 12px;
    border-bottom: 1px solid var(--border);
    background: rgba(12, 16, 24, 0.65);
  }
  .media-title {
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 700;
    color: var(--text);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .seg-group {
    display: inline-flex;
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
    background: var(--bg-code);
  }
  .seg-btn {
    border: 0;
    background: transparent;
    color: var(--text-muted);
    font-family: var(--mono);
    font-size: 11px;
    padding: 4px 9px;
    cursor: pointer;
  }
  .seg-btn.active {
    background: var(--amber-soft);
    color: var(--amber);
  }

  /* Before / After Slider */
  .ba-stage {
    background: #06080d;
    display: flex;
    justify-content: center;
    align-items: center;
  }
  .ba-wrap {
    position: relative;
    width: fit-content;
    max-width: 100%;
    margin: 0 auto;
    background: #06080d;
    user-select: none;
    overflow: hidden;
    touch-action: none;
  }
  .ba-wrap img {
    display: block;
    width: auto;
    max-width: 100%;
    height: auto;
    max-height: 520px;
    pointer-events: none;
  }
  .ba-after-layer {
    position: absolute;
    inset: 0;
    clip-path: inset(0 0 0 var(--split, 50%));
  }
  .ba-after-layer img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .ba-divider {
    position: absolute;
    top: 0;
    bottom: 0;
    left: var(--split, 50%);
    width: 2px;
    background: var(--amber);
    box-shadow: 0 0 12px rgba(245, 158, 11, 0.8);
    transform: translateX(-1px);
    pointer-events: none;
  }
  .ba-handle {
    position: absolute;
    top: 50%;
    left: var(--split, 50%);
    transform: translate(-50%, -50%);
    width: 30px;
    height: 30px;
    border-radius: 50%;
    background: var(--bg-elev);
    border: 2px solid var(--amber);
    color: var(--amber);
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.65);
  }
  .ba-label {
    position: absolute;
    top: 10px;
    padding: 3px 8px;
    border-radius: 5px;
    background: rgba(9, 11, 16, 0.82);
    border: 1px solid var(--border-hi);
    font-family: var(--mono);
    font-size: 10px;
    font-weight: 700;
    color: var(--text);
    pointer-events: none;
  }
  .ba-label-left { left: 10px; }
  .ba-label-right { right: 10px; border-color: rgba(245, 158, 11, 0.55); color: var(--amber); }
  .ba-range-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    border-top: 1px solid var(--border);
    background: var(--bg-code);
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-muted);
  }
  .ba-range-bar input[type="range"] {
    flex: 1;
    accent-color: var(--amber);
  }
  .side-by-side {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
    padding: 8px;
    background: #06080d;
  }
  .side-card {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .side-card img {
    width: 100%;
    height: auto;
    border-radius: 6px;
    border: 1px solid var(--border);
    cursor: zoom-in;
  }
  .side-card span {
    font-family: var(--mono);
    font-size: 10px;
    color: var(--text-muted);
    text-align: center;
  }

  .still-stage img {
    width: 100%;
    max-height: 480px;
    object-fit: contain;
    display: block;
    background: #06080d;
    cursor: zoom-in;
  }
  .callout-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 8px 12px;
    border-top: 1px solid var(--border);
    background: var(--bg-code);
  }

  /* Video player */
  .video-stage video {
    width: 100%;
    max-height: 440px;
    display: block;
    background: #05070b;
  }
  .media-foot {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border-top: 1px solid var(--border);
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-muted);
    background: var(--bg-code);
  }

  /* Frame sequence scrubber */
  .scrubber-img-wrap {
    background: #05070b;
    display: flex;
    justify-content: center;
    align-items: center;
  }
  .scrubber-img-wrap img {
    width: 100%;
    max-height: 400px;
    object-fit: contain;
    display: block;
    cursor: zoom-in;
  }
  .scrubber-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 9px 12px;
    border-top: 1px solid var(--border);
    background: var(--bg-code);
    font-family: var(--mono);
    font-size: 11px;
  }
  .scrubber-controls input[type="range"] {
    flex: 1;
    min-width: 140px;
    accent-color: var(--cyan);
  }
  .filmstrip {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding: 8px 12px;
    border-top: 1px solid var(--border);
    background: #090c12;
  }
  .film-thumb {
    width: 78px;
    height: 44px;
    object-fit: cover;
    border-radius: 4px;
    border: 2px solid transparent;
    opacity: 0.72;
    cursor: pointer;
    flex: 0 0 auto;
  }
  .film-thumb.active {
    border-color: var(--cyan);
    opacity: 1;
  }

  /* Telemetry & Caches */
  .telemetry-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 270px), 1fr));
    gap: 12px;
  }
  .tele-card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
    min-width: 0;
  }
  .tele-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 700;
    color: var(--cyan);
    overflow-wrap: anywhere;
  }
  .kv-list {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 120px), 1fr));
    gap: 6px 12px;
  }
  .kv-item {
    display: flex;
    flex-direction: column;
    font-family: var(--mono);
    font-size: 11px;
  }
  .kv-k { color: var(--text-dim); font-size: 10px; }
  .kv-v { color: var(--text); font-weight: 600; word-break: break-word; }

  .cache-bar-track {
    height: 7px;
    border-radius: 999px;
    background: var(--bg-code);
    border: 1px solid var(--border);
    overflow: hidden;
    margin: 8px 0;
  }
  .cache-bar-fill {
    height: 100%;
    background: linear-gradient(90deg, var(--cyan), var(--amber));
  }

  /* AST & Source Inspector */
  details.ast-drawer {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
    min-width: 0;
  }
  details.ast-drawer summary {
    padding: 10px 14px;
    cursor: pointer;
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 700;
    color: var(--text);
    background: rgba(12, 16, 24, 0.55);
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    list-style: none;
    overflow-wrap: anywhere;
  }
  details.ast-drawer summary::-webkit-details-marker { display: none; }
  .ast-body {
    padding: 14px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }
  .fn-list {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
    gap: 8px;
  }
  .fn-item {
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 9px 11px;
    min-width: 0;
  }
  .fn-sig {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--amber);
    word-break: break-word;
  }
  .fn-line {
    font-family: var(--mono);
    font-size: 10px;
    color: var(--text-dim);
    margin-top: 3px;
  }
  .fn-doc {
    margin: 5px 0 0;
    font-size: 12px;
    color: var(--text-muted);
  }
  .code-box {
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    min-width: 0;
    max-width: 100%;
  }
  .code-box-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    padding: 7px 12px;
    border-bottom: 1px solid var(--border);
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-muted);
  }
  .code-pre {
    margin: 0;
    padding: 12px;
    max-height: 420px;
    overflow: auto;
    font-size: 11.5px;
    line-height: 1.48;
    color: #dbe4f3;
    white-space: pre;
  }

  /* Extra Assets Strip */
  .extra-assets-box {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
    min-width: 0;
  }
  .extra-assets-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: stretch;
  }
  .extra-asset-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg-code);
    max-width: 100%;
    min-width: 0;
  }
  .extra-asset-thumb {
    width: 54px;
    height: 40px;
    object-fit: cover;
    border-radius: 5px;
    border: 1px solid var(--border);
    cursor: zoom-in;
    flex: 0 0 auto;
  }
  .extra-asset-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  /* Helpers & Textures */
  .helper-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr));
    gap: 14px;
  }
  .texture-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr));
    gap: 14px;
  }
  @media (max-width: 480px) {
    .topbar, .sticky-nav { padding-left: 14px; padding-right: 14px; }
    main { padding: 16px 14px 48px; }
    footer { padding: 16px 14px 30px; }
    .meta-right { align-items: flex-start; }
    .study-header, .study-body { padding-left: 14px; padding-right: 14px; }
    .study-header > div { min-width: 0; max-width: 100%; }
    .study-title { overflow-wrap: anywhere; }
  }
  .tex-card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
  }
  .tex-card img {
    width: 100%;
    height: 120px;
    object-fit: cover;
    display: block;
    background: #06080d;
    cursor: zoom-in;
  }
  .tex-meta {
    padding: 9px 12px;
    font-family: var(--mono);
    font-size: 11px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }

  /* Lightbox */
  .lightbox {
    position: fixed;
    inset: 0;
    z-index: 100;
    background: rgba(5, 7, 11, 0.92);
    display: none;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    padding: 24px;
  }
  .lightbox.open { display: flex; }
  .lightbox-img {
    max-width: 94vw;
    max-height: 82vh;
    object-fit: contain;
    border-radius: 8px;
    border: 1px solid var(--border-hi);
    background: #000;
  }
  .lightbox-bar {
    margin-top: 12px;
    max-width: 94vw;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-items: center;
    gap: 12px;
    font-family: var(--mono);
    font-size: 12px;
    color: var(--text-muted);
  }
  #lightbox-caption {
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
    word-break: break-word;
    text-align: center;
  }
  footer {
    max-width: 1440px;
    margin: 0 auto;
    padding: 18px 24px 36px;
    border-top: 1px solid var(--border);
    color: var(--text-dim);
    font-family: var(--mono);
    font-size: 11px;
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }
</style>
</head>
<body>
<div class="brand-bar"></div>
<header class="topbar">
  <div class="container">
    <div class="hero-row">
      <div>
        <div class="brand-tag">TheFocus.AI · Study Inspector</div>
        <h1 id="report-title">Physics &amp; Component Study Inspector</h1>
        <p class="subtitle" id="report-subtitle"></p>
      </div>
      <div class="meta-right">
        <span class="status-badge" id="self-contained-badge">0 External CDNs · Self-Contained Local Assets</span>
        <span id="meta-generated"></span>
      </div>
    </div>
    <div class="kpi-strip" id="kpi-strip"></div>
  </div>
</header>

<nav class="sticky-nav" aria-label="Study Navigation">
  <div class="nav-inner">
    <div class="nav-pills" id="nav-pills"></div>
    <div class="search-wrap">
      <input class="search-input" id="search-input" type="search" placeholder="Filter studies, functions, params..." aria-label="Filter studies" />
      <span class="search-count" id="search-count"></span>
    </div>
  </div>
</nav>

<main id="app-main"></main>

<footer>
  <span id="footer-text"></span>
  <span id="footer-stats"></span>
</footer>

<div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="Image Lightbox">
  <div class="lightbox-bar" id="lightbox-bar">
    <button class="btn" id="lb-prev" type="button">← Prev</button>
    <span id="lightbox-caption"></span>
    <button class="btn" id="lb-next" type="button">Next →</button>
    <button class="btn" id="lb-close" type="button">Close (Esc)</button>
  </div>
</div>

<script id="study-report-data" type="application/json">__EMBEDDED_JSON__</script>
<script>
(function () {
  "use strict";

  const rawDataEl = document.getElementById("study-report-data");
  const REPORT = JSON.parse(rawDataEl ? rawDataEl.textContent : "{}");

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined) continue;
        if (k === "className") node.className = v;
        else if (k === "textContent") node.textContent = v;
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, String(v));
      }
    }
    if (children !== undefined && children !== null) {
      const list = Array.isArray(children) ? children : [children];
      for (const c of list) {
        if (c === null || c === undefined) continue;
        node.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
      }
    }
    return node;
  }

  function copyTextSafe(text, btn) {
    const done = () => {
      if (!btn) return;
      const orig = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => { btn.textContent = orig; }, 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, done) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (_) {}
    document.body.removeChild(ta);
    done();
  }

  // Lightbox gallery
  const galleryItems = [];
  let lbIndex = 0;
  const lb = document.getElementById("lightbox");
  const lbBar = document.getElementById("lightbox-bar");
  const lbCap = document.getElementById("lightbox-caption");
  let lbImg = null;

  function registerGallery(src, caption) {
    const idx = galleryItems.findIndex((g) => g.src === src);
    if (idx >= 0) return idx;
    galleryItems.push({ src, caption });
    return galleryItems.length - 1;
  }

  function openLightbox(src, caption) {
    let idx = galleryItems.findIndex((g) => g.src === src);
    if (idx < 0) idx = registerGallery(src, caption);
    lbIndex = idx;
    renderLightbox();
    lb.classList.add("open");
  }

  function renderLightbox() {
    const item = galleryItems[lbIndex];
    if (!item) return;
    if (!lbImg) {
      lbImg = el("img", {
        className: "lightbox-img",
        id: "lightbox-img",
        alt: "Expanded study asset",
      });
      lb.insertBefore(lbImg, lbBar);
    }
    lbImg.src = item.src;
    lbImg.alt = item.caption || "Expanded study asset";
    lbCap.textContent = `${item.caption} (${lbIndex + 1}/${galleryItems.length})`;
  }

  function closeLightbox() {
    lb.classList.remove("open");
    if (lbImg) {
      lbImg.remove();
      lbImg = null;
    }
  }

  document.getElementById("lb-close").addEventListener("click", closeLightbox);
  document.getElementById("lb-prev").addEventListener("click", () => {
    if (!galleryItems.length) return;
    lbIndex = (lbIndex - 1 + galleryItems.length) % galleryItems.length;
    renderLightbox();
  });
  document.getElementById("lb-next").addEventListener("click", () => {
    if (!galleryItems.length) return;
    lbIndex = (lbIndex + 1) % galleryItems.length;
    renderLightbox();
  });
  lb.addEventListener("click", (ev) => { if (ev.target === lb) closeLightbox(); });
  document.addEventListener("keydown", (ev) => {
    if (!lb.classList.contains("open")) return;
    if (ev.key === "Escape") closeLightbox();
    if (ev.key === "ArrowLeft") document.getElementById("lb-prev").click();
    if (ev.key === "ArrowRight") document.getElementById("lb-next").click();
  });

  // Header & KPIs
  document.title = REPORT.title || "Study Inspector";
  document.getElementById("report-title").textContent = REPORT.title || "Physics & Component Study Inspector";
  document.getElementById("report-subtitle").textContent = REPORT.subtitle || "";
  document.getElementById("meta-generated").textContent = `Generated ${REPORT.generated_at || ""} · Layout: ${REPORT.layout_mode || "auto"}`;
  document.getElementById("footer-text").textContent = REPORT.footer || "";

  const stats = REPORT.stats || {};
  document.getElementById("footer-stats").textContent = `Staged assets: ${stats.staged_human || "0 B"} · Source OpenVDB caches: ${stats.cache_total_human || "0 B"} (summarized in-place)`;

  const kpis = [
    { label: "Studies", val: String(stats.study_count || 0), sub: `${stats.helper_count || 0} helper modules` },
    { label: "Visual Assets", val: String(stats.visual_asset_count || 0), sub: `${stats.still_count || 0} stills · ${stats.video_count || 0} mp4 · ${stats.frame_count || 0} frames` },
    { label: "Textures & Sheets", val: String((stats.texture_count || 0) + (stats.sheet_count || 0)), sub: `${stats.texture_count || 0} textures · ${stats.sheet_count || 0} contact sheets` },
    { label: "OpenVDB Caches", val: stats.cache_total_human || "0 B", sub: `${stats.cache_vdb_count || 0} .vdb frames across ${stats.cache_count || 0} domains` },
    { label: "Artifact Size", val: stats.staged_human || "0 B", sub: "Self-contained local directory" },
  ];
  const kpiStrip = document.getElementById("kpi-strip");
  for (const k of kpis) {
    kpiStrip.appendChild(
      el("div", { className: "kpi-card" }, [
        el("div", { className: "kpi-label", textContent: k.label }),
        el("div", { className: "kpi-val", textContent: k.val }),
        el("div", { className: "kpi-sub", textContent: k.sub }),
      ])
    );
  }

  // Nav pills
  const navPills = document.getElementById("nav-pills");
  navPills.appendChild(el("a", { className: "nav-pill", href: "#overview-section", textContent: "Overview" }));
  const studyNumCounts = {};
  for (const s of REPORT.studies || []) {
    studyNumCounts[s.number] = (studyNumCounts[s.number] || 0) + 1;
  }
  for (const s of REPORT.studies || []) {
    const label = studyNumCounts[s.number] > 1 && s.slug
      ? `Study ${String(s.number).padStart(2, "0")} · ${s.slug}`
      : `Study ${String(s.number).padStart(2, "0")}`;
    navPills.appendChild(el("a", { className: "nav-pill", href: `#${s.id}`, textContent: label }));
  }
  if ((REPORT.helpers || []).length || (REPORT.shared_textures || []).length) {
    navPills.appendChild(el("a", { className: "nav-pill", href: "#helpers-textures", textContent: "Helpers & Textures" }));
  }

  const main = document.getElementById("app-main");

  // 1. Overview Section
  const overviewSec = el("section", { id: "overview-section" });
  overviewSec.appendChild(
    el("div", { className: "section-head" }, [
      el("h2", { className: "section-title", textContent: "Master Overview & Study Matrix" }),
      el("span", { className: "section-sub", textContent: `${(REPORT.studies || []).length} studies discovered` }),
    ])
  );
  const overviewPanel = el("div", { className: "panel" });
  const hasSheets = (REPORT.overview_sheets || []).length > 0;
  const overviewWrap = el("div", { className: hasSheets ? "overview-grid" : "" });

  if (hasSheets) {
    const sheetsCol = el("div", { style: "display:flex;flex-direction:column;gap:12px;" });
    for (const sh of REPORT.overview_sheets) {
      const dims = sh.width && sh.height ? `${sh.width}×${sh.height}` : "image";
      registerGallery(sh.rel_path, `${sh.name} (${dims})`);
      const img = el("img", {
        src: sh.rel_path,
        alt: sh.name,
        onClick: () => openLightbox(sh.rel_path, `${sh.name} (${dims})`),
      });
      sheetsCol.appendChild(
        el("div", { className: "sheet-frame" }, [
          img,
          el("div", { className: "sheet-cap" }, [
            el("span", { textContent: sh.name }),
            el("span", { textContent: `${dims} · ${sh.size_human}` }),
          ]),
        ])
      );
    }
    overviewWrap.appendChild(sheetsCol);
  }

  const matrix = el("div", { className: "matrix-grid" });
  if (!(REPORT.studies || []).length) {
    matrix.appendChild(
      el("div", { className: "tele-card", style: "grid-column:1 / -1;text-align:center;padding:24px;" }, [
        el("div", { style: "font-weight:700;font-size:14px;color:var(--text);", textContent: "No studies discovered in input directory" }),
        el("div", { className: "kpi-sub", style: "margin-top:6px;", textContent: "Add study_NN_<slug>.py scripts or NN_<slug>/ subdirectories and re-run generate_study_report.py." }),
      ])
    );
  }
  for (const s of REPORT.studies || []) {
    const thumbAsset = s.comparison?.composite || s.comparison?.after || s.stills?.[0] || null;
    const cardChildren = [];
    if (thumbAsset) {
      const cap = `${s.title} — ${thumbAsset.name}`;
      registerGallery(thumbAsset.rel_path, cap);
      cardChildren.push(
        el("img", {
          className: "matrix-thumb",
          src: thumbAsset.rel_path,
          alt: cap,
          onClick: () => openLightbox(thumbAsset.rel_path, cap),
        })
      );
    }
    cardChildren.push(
      el("div", { className: "pill-row" }, [
        el("span", { className: "badge badge-amber", textContent: `STUDY ${String(s.number).padStart(2, "0")}` }),
        ...(s.tags || []).slice(0, 3).map((t) => el("span", { className: "badge", textContent: t })),
      ]),
      el("a", {
        href: `#${s.id}`,
        style: "font-weight:700;color:var(--text);font-size:13.5px;",
        textContent: s.title,
      })
    );
    const metaParts = [];
    if (s.stills?.length) metaParts.push(`${s.stills.length} still`);
    if (s.videos?.length) metaParts.push(`${s.videos.length} mp4`);
    if (s.frame_sequences?.length) {
      const totalF = s.frame_sequences.reduce((acc, x) => acc + x.staged_frame_count, 0);
      metaParts.push(`${totalF} frames`);
    }
    if (s.caches?.length) {
      const totalV = s.caches.reduce((acc, x) => acc + x.vdb_count, 0);
      metaParts.push(`${totalV} .vdb`);
    }
    cardChildren.push(el("div", { className: "kpi-sub", textContent: metaParts.join(" · ") || "Script & telemetry" }));
    matrix.appendChild(el("div", { className: "matrix-card" }, cardChildren));
  }
  overviewWrap.appendChild(matrix);
  overviewPanel.appendChild(overviewWrap);
  overviewSec.appendChild(overviewPanel);
  main.appendChild(overviewSec);

  // 2. Per-Study Deep-Dive Builders
  function buildBeforeAfterWidget(s) {
    const comp = s.comparison;
    const before = comp.before;
    const after = comp.after;
    const composite = comp.composite;
    registerGallery(before.rel_path, `${s.title} — ${s.before_label}`);
    registerGallery(after.rel_path, `${s.title} — ${s.after_label}`);
    if (composite) registerGallery(composite.rel_path, `${s.title} — Composite (${composite.name})`);

    const box = el("div", { className: "media-box" });
    const modeBtns = [];
    const contentHost = el("div");

    function setMode(mode) {
      modeBtns.forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
      contentHost.textContent = "";
      if (mode === "slider") {
        let splitPct = 50;
        const wrap = el("div", { className: "ba-wrap", style: `--split: ${splitPct}%` });
        const imgBefore = el("img", { src: before.rel_path, alt: `${s.before_label} render` });
        const afterLayer = el("div", { className: "ba-after-layer" }, [
          el("img", { src: after.rel_path, alt: `${s.after_label} render` }),
        ]);
        const divider = el("div", { className: "ba-divider" });
        const handle = el("div", { className: "ba-handle", textContent: "↔" });
        const lblL = el("span", { className: "ba-label ba-label-left", textContent: s.before_label || "Before" });
        const lblR = el("span", { className: "ba-label ba-label-right", textContent: s.after_label || "After" });
        wrap.append(imgBefore, afterLayer, divider, handle, lblL, lblR);

        const range = el("input", { type: "range", min: "0", max: "100", value: String(splitPct), "aria-label": "Before/After split percentage" });
        const pctLabel = el("span", { textContent: `${splitPct}%` });
        const updateSplit = (pct) => {
          splitPct = Math.max(0, Math.min(100, pct));
          wrap.style.setProperty("--split", `${splitPct}%`);
          range.value = String(Math.round(splitPct));
          pctLabel.textContent = `${Math.round(splitPct)}%`;
        };
        range.addEventListener("input", () => updateSplit(Number(range.value)));

        let dragging = false;
        const moveFromPointer = (ev) => {
          const rect = wrap.getBoundingClientRect();
          if (rect.width <= 0) return;
          updateSplit(((ev.clientX - rect.left) / rect.width) * 100);
        };
        wrap.addEventListener("pointerdown", (ev) => {
          dragging = true;
          wrap.setPointerCapture?.(ev.pointerId);
          moveFromPointer(ev);
        });
        wrap.addEventListener("pointermove", (ev) => { if (dragging) moveFromPointer(ev); });
        wrap.addEventListener("pointerup", () => { dragging = false; });
        wrap.addEventListener("pointercancel", () => { dragging = false; });

        const bar = el("div", { className: "ba-range-bar" }, [
          el("span", { textContent: "Wipe Split:" }),
          range,
          pctLabel,
        ]);
        const stage = el("div", { className: "ba-stage" }, [wrap]);
        contentHost.append(stage, bar);
      } else if (mode === "side") {
        const grid = el("div", { className: "side-by-side" }, [
          el("div", { className: "side-card" }, [
            el("img", { src: before.rel_path, alt: s.before_label, onClick: () => openLightbox(before.rel_path, `${s.title} — ${s.before_label}`) }),
            el("span", { textContent: `${s.before_label} (${before.width || "?"}×${before.height || "?"})` }),
          ]),
          el("div", { className: "side-card" }, [
            el("img", { src: after.rel_path, alt: s.after_label, onClick: () => openLightbox(after.rel_path, `${s.title} — ${s.after_label}`) }),
            el("span", { textContent: `${s.after_label} (${after.width || "?"}×${after.height || "?"})` }),
          ]),
        ]);
        contentHost.appendChild(grid);
      } else if (mode === "composite" && composite) {
        contentHost.appendChild(
          el("div", { className: "still-stage" }, [
            el("img", {
              src: composite.rel_path,
              alt: composite.name,
              onClick: () => openLightbox(composite.rel_path, `${s.title} — ${composite.name}`),
            }),
          ])
        );
      }
    }

    const modes = [
      { id: "slider", label: "Drag Slider" },
      { id: "side", label: "Side-by-Side" },
    ];
    if (composite) modes.push({ id: "composite", label: "Composite A/B" });

    const segGroup = el("div", { className: "seg-group" });
    for (const m of modes) {
      const b = el("button", { type: "button", className: "seg-btn", "data-mode": m.id, textContent: m.label, onClick: () => setMode(m.id) });
      modeBtns.push(b);
      segGroup.appendChild(b);
    }

    box.appendChild(
      el("div", { className: "media-toolbar" }, [
        el("span", { className: "media-title", textContent: "Interactive Before / After Comparison" }),
        el("div", { className: "pill-row" }, [
          segGroup,
          el("button", {
            type: "button",
            className: "btn",
            textContent: "Lightbox",
            onClick: () => openLightbox(after.rel_path, `${s.title} — ${s.after_label}`),
          }),
        ]),
      ])
    );
    box.appendChild(contentHost);

    if (comp.panel_labels && comp.panel_labels.length) {
      box.appendChild(
        el("div", { className: "callout-bar" }, comp.panel_labels.map((pl) => el("span", { className: "badge badge-cyan", textContent: pl.label })))
      );
    }

    setMode("slider");
    return box;
  }

  function buildStillWidget(s) {
    const still = s.comparison?.composite || s.stills?.[0];
    if (!still) return null;
    const dims = still.width && still.height ? `${still.width}×${still.height}` : "";
    registerGallery(still.rel_path, `${s.title} — ${still.name}`);
    const box = el("div", { className: "media-box" }, [
      el("div", { className: "media-toolbar" }, [
        el("span", { className: "media-title", textContent: `Comparison Still · ${still.name}` }),
        el("div", { className: "pill-row" }, [
          el("span", { className: "badge", textContent: `${dims} · ${still.size_human}` }),
          el("button", {
            type: "button",
            className: "btn",
            textContent: "Zoom",
            onClick: () => openLightbox(still.rel_path, `${s.title} — ${still.name}`),
          }),
        ]),
      ]),
      el("div", { className: "still-stage" }, [
        el("img", {
          src: still.rel_path,
          alt: still.name,
          onClick: () => openLightbox(still.rel_path, `${s.title} — ${still.name}`),
        }),
      ]),
    ]);
    if (s.comparison?.panel_labels?.length) {
      box.appendChild(
        el("div", { className: "callout-bar" }, s.comparison.panel_labels.map((pl) => el("span", { className: "badge badge-cyan", textContent: pl.label })))
      );
    }
    return box;
  }

  function buildVideoWidget(s, vid) {
    const vidEl = el("video", {
      controls: "controls",
      loop: "loop",
      playsinline: "playsinline",
      preload: "metadata",
      src: vid.rel_path,
    });
    const speedBtns = [];
    const setSpeed = (rate) => {
      vidEl.playbackRate = rate;
      speedBtns.forEach((b) => b.classList.toggle("active", Number(b.dataset.rate) === rate));
    };
    const speedGroup = el("div", { className: "seg-group" });
    for (const r of [0.5, 1, 2]) {
      const sb = el("button", {
        type: "button",
        className: `seg-btn${r === 1 ? " active" : ""}`,
        "data-rate": String(r),
        textContent: `${r}x`,
        onClick: () => setSpeed(r),
      });
      speedBtns.push(sb);
      speedGroup.appendChild(sb);
    }

    const metaParts = [vid.size_human];
    if (vid.width && vid.height) metaParts.unshift(`${vid.width}×${vid.height}`);
    if (vid.fps) metaParts.push(`${vid.fps} fps`);
    if (vid.duration_s) metaParts.push(`${vid.duration_s}s`);
    if (vid.codec) metaParts.push(vid.codec);

    const statusBadge = el("span", { className: "badge", textContent: "Loading metadata..." });
    vidEl.addEventListener("loadedmetadata", () => {
      statusBadge.className = "badge badge-emerald";
      statusBadge.textContent = `Ready · ${vidEl.videoWidth}×${vidEl.videoHeight}`;
    });
    vidEl.addEventListener("error", () => {
      statusBadge.className = "badge badge-rose";
      statusBadge.textContent = "Video load error";
    });

    return el("div", { className: "media-box video-stage" }, [
      el("div", { className: "media-toolbar" }, [
        el("span", { className: "media-title", textContent: `Motion Video · ${vid.name}` }),
        el("div", { className: "pill-row" }, [statusBadge, speedGroup]),
      ]),
      vidEl,
      el("div", { className: "media-foot" }, [
        el("span", { textContent: metaParts.join(" · ") }),
        el("a", { href: vid.rel_path, download: vid.name, textContent: "Download MP4" }),
      ]),
    ]);
  }

  function buildFrameScrubberWidget(s, seq) {
    if (!seq.frames || !seq.frames.length) return null;
    let curIdx = 0;
    let fps = 24;
    let timer = null;

    const imgEl = el("img", {
      src: seq.frames[0].rel_path,
      alt: `${seq.name} ${seq.frames[0].name}`,
      onClick: () => {
        const f = seq.frames[curIdx];
        openLightbox(f.rel_path, `${s.title} — ${seq.name}/${f.name}`);
      },
    });
    const range = el("input", { type: "range", min: "0", max: String(seq.frames.length - 1), value: "0", "aria-label": `${seq.name} frame scrubber` });
    const readout = el("span", { textContent: "" });
    const playBtn = el("button", { type: "button", className: "btn", textContent: "Play" });
    const prevBtn = el("button", { type: "button", className: "btn", textContent: "−1" });
    const nextBtn = el("button", { type: "button", className: "btn", textContent: "+1" });
    const fpsBtn = el("button", { type: "button", className: "btn", textContent: `${fps} fps` });

    const thumbs = seq.frames.map((f, idx) => {
      registerGallery(f.rel_path, `${s.title} — ${seq.name}/${f.name}`);
      return el("img", {
        className: `film-thumb${idx === 0 ? " active" : ""}`,
        src: f.rel_path,
        alt: f.name,
        onClick: () => showFrame(idx),
      });
    });

    function showFrame(idx) {
      curIdx = (idx + seq.frames.length) % seq.frames.length;
      const f = seq.frames[curIdx];
      imgEl.src = f.rel_path;
      imgEl.alt = `${seq.name} ${f.name}`;
      range.value = String(curIdx);
      readout.textContent = `Frame ${curIdx + 1}/${seq.frames.length} (${f.name})`;
      thumbs.forEach((t, ti) => t.classList.toggle("active", ti === curIdx));
    }

    function stopPlay() {
      if (timer) { clearInterval(timer); timer = null; }
      playBtn.textContent = "Play";
      playBtn.classList.remove("active");
    }

    function startPlay() {
      stopPlay();
      timer = setInterval(() => showFrame(curIdx + 1), Math.max(20, Math.round(1000 / fps)));
      playBtn.textContent = "Pause";
      playBtn.classList.add("active");
    }

    playBtn.addEventListener("click", () => (timer ? stopPlay() : startPlay()));
    prevBtn.addEventListener("click", () => { stopPlay(); showFrame(curIdx - 1); });
    nextBtn.addEventListener("click", () => { stopPlay(); showFrame(curIdx + 1); });
    range.addEventListener("input", () => { stopPlay(); showFrame(Number(range.value)); });
    fpsBtn.addEventListener("click", () => {
      fps = fps === 24 ? 12 : 24;
      fpsBtn.textContent = `${fps} fps`;
      if (timer) startPlay();
    });

    showFrame(0);
    return el("div", { className: "media-box" }, [
      el("div", { className: "media-toolbar" }, [
        el("span", { className: "media-title", textContent: `Sequence Scrubber · ${seq.name}` }),
        el("span", { className: "badge badge-cyan", textContent: `${seq.staged_frame_count}/${seq.source_frame_count} frames · ${seq.width || "?"}×${seq.height || "?"} · ${seq.staged_human}` }),
      ]),
      el("div", { className: "scrubber-img-wrap" }, [imgEl]),
      el("div", { className: "scrubber-controls" }, [playBtn, prevBtn, nextBtn, range, readout, fpsBtn]),
      el("div", { className: "filmstrip" }, thumbs),
    ]);
  }

  function buildAstInspector(scripts, defaultOpen) {
    const container = el("div", { style: "display:flex;flex-direction:column;gap:10px;" });
    for (const sc of scripts) {
      const details = el("details", { className: "ast-drawer" });
      if (defaultOpen) details.open = true;
      const summary = el("summary", null, [
        el("span", { textContent: `AST & Source Inspector · ${sc.filename} (${sc.functions.length} functions · ${sc.line_count} lines)` }),
        el("span", { className: "badge", textContent: "Toggle" }),
      ]);
      const body = el("div", { className: "ast-body" });

      if (sc.cli_flags && sc.cli_flags.length) {
        body.appendChild(
          el("div", { className: "pill-row" }, [
            el("span", { className: "kpi-label", textContent: "CLI Flags:" }),
            ...sc.cli_flags.map((fl) => el("span", { className: "badge badge-amber", textContent: fl })),
          ])
        );
      }

      if (sc.functions && sc.functions.length) {
        const fnGrid = el("div", { className: "fn-list" });
        for (const fn of sc.functions) {
          fnGrid.appendChild(
            el("div", { className: "fn-item" }, [
              el("div", { className: "fn-sig", textContent: fn.signature }),
              el("div", { className: "fn-line", textContent: `Lines ${fn.lineno}–${fn.end_lineno}` }),
              fn.docstring ? el("p", { className: "fn-doc", textContent: fn.docstring }) : null,
            ])
          );
        }
        body.appendChild(fnGrid);
      }

      const copyBtn = el("button", { type: "button", className: "btn", textContent: "Copy Source" });
      copyBtn.addEventListener("click", () => copyTextSafe(sc.source || "", copyBtn));
      const codeBox = el("div", { className: "code-box" }, [
        el("div", { className: "code-box-head" }, [
          el("span", { textContent: `${sc.filename} (${sc.line_count} lines)` }),
          el("div", { className: "pill-row" }, [
            el("a", { className: "btn", href: sc.rel_path, target: "_blank", textContent: "Open Raw .py" }),
            copyBtn,
          ]),
        ]),
        el("pre", { className: "code-pre", textContent: sc.source || "" }),
      ]);
      body.appendChild(codeBox);
      details.append(summary, body);
      container.appendChild(details);
    }
    return container;
  }

  // Render each study card
  const studyCards = [];
  for (const s of REPORT.studies || []) {
    const searchBlob = [
      s.id,
      s.title,
      s.summary,
      ...(s.tags || []),
      ...(s.extra_assets || []).map((ea) => ea.name),
      ...(s.scripts || []).flatMap((sc) => [sc.filename, ...sc.functions.map((f) => f.name)]),
      ...(s.parameters || []).flatMap((p) => [p.context, ...Object.keys(p.values || {}), ...Object.values(p.values || {})]),
    ]
      .join(" ")
      .toLowerCase();

    const card = el("article", { className: "study-card", id: s.id, "data-search": searchBlob });

    // Header
    const actionPills = [];
    for (const bf of s.blends || []) {
      if (bf.staged && bf.rel_path) {
        actionPills.push(el("a", { className: "btn", href: bf.rel_path, textContent: `Scene: ${bf.name} (${bf.size_human})` }));
      } else {
        actionPills.push(el("span", { className: "badge", textContent: `Scene: ${bf.name} (${bf.size_human})` }));
      }
    }
    for (const er of s.external_refs || []) {
      actionPills.push(el("span", { className: "badge badge-amber", textContent: `Reads: ${er}` }));
    }
    for (const sc of s.scripts || []) {
      actionPills.push(el("a", { className: "btn", href: sc.rel_path, textContent: sc.filename }));
    }

    const header = el("div", { className: "study-header" }, [
      el("div", null, [
        el("div", { className: "study-title-row" }, [
          el("span", { className: "study-num", textContent: `STUDY ${String(s.number).padStart(2, "0")}` }),
          el("h3", { className: "study-title", textContent: s.title }),
        ]),
        el("div", { className: "pill-row", style: "margin-top:8px;" }, (s.tags || []).map((t) => el("span", { className: "badge badge-cyan", textContent: t }))),
        s.summary ? el("p", { className: "study-summary", textContent: s.summary }) : null,
      ]),
      el("div", { className: "study-actions" }, actionPills),
    ]);
    card.appendChild(header);

    const body = el("div", { className: "study-body" });

    // Visual stage row
    const stageWidgets = [];
    if (s.comparison?.mode === "before_after" && s.comparison.before && s.comparison.after) {
      stageWidgets.push(buildBeforeAfterWidget(s));
    } else {
      const stillW = buildStillWidget(s);
      if (stillW) stageWidgets.push(stillW);
    }
    for (const vid of s.videos || []) {
      stageWidgets.push(buildVideoWidget(s, vid));
    }
    if (stageWidgets.length) {
      body.appendChild(el("div", { className: "stage-grid" }, stageWidgets));
    }

    // Extra stills (if study had additional stills beyond composite/before/after)
    const primaryStillPath = s.comparison?.composite?.rel_path;
    const extraStills = (s.stills || []).filter((st) => st.rel_path !== primaryStillPath);
    if (extraStills.length) {
      const extraGrid = el("div", { className: "stage-grid" });
      for (const st of extraStills) {
        registerGallery(st.rel_path, `${s.title} — ${st.name}`);
        extraGrid.appendChild(
          el("div", { className: "media-box still-stage" }, [
            el("div", { className: "media-toolbar" }, [
              el("span", { className: "media-title", textContent: st.name }),
              el("span", { className: "badge", textContent: `${st.width || "?"}×${st.height || "?"} · ${st.size_human}` }),
            ]),
            el("img", { src: st.rel_path, alt: st.name, onClick: () => openLightbox(st.rel_path, `${s.title} — ${st.name}`) }),
          ])
        );
      }
      body.appendChild(extraGrid);
    }

    // Frame sequence scrubbers
    for (const seq of s.frame_sequences || []) {
      const scWidget = buildFrameScrubberWidget(s, seq);
      if (scWidget) body.appendChild(scWidget);
    }

    // Physics / Optics Parameter Telemetry + OpenVDB Cache Cards + Linked Textures
    const teleCards = [];
    for (const c of s.caches || []) {
      const subSummary = (c.subdirs || [])
        .filter((sd) => sd.file_count > 0)
        .map((sd) => `${sd.name}: ${sd.file_count} (${sd.vdb_count ? sd.vdb_count + " .vdb" : sd.uni_count + " .uni"})`)
        .join(" · ");
      const pctOfAll = stats.cache_total_bytes ? Math.round((c.total_bytes / stats.cache_total_bytes) * 100) : 100;
      teleCards.push(
        el("div", { className: "tele-card" }, [
          el("div", { className: "tele-head" }, [
            el("span", { textContent: `OpenVDB Cache · ${c.name}` }),
            el("span", { className: "badge badge-emerald", textContent: c.vdb_magic_verified ? "BDV Verified" : c.format }),
          ]),
          el("div", { className: "cache-bar-track" }, [el("div", { className: "cache-bar-fill", style: `width:${pctOfAll}%` })]),
          el("div", { className: "kv-list" }, [
            el("div", { className: "kv-item" }, [el("span", { className: "kv-k", textContent: "Total Size" }), el("span", { className: "kv-v", textContent: c.total_human })]),
            el("div", { className: "kv-item" }, [el("span", { className: "kv-k", textContent: ".vdb / .uni" }), el("span", { className: "kv-v", textContent: `${c.vdb_count} / ${c.uni_count}` })]),
            el("div", { className: "kv-item" }, [el("span", { className: "kv-k", textContent: "Frame Range" }), el("span", { className: "kv-v", textContent: c.frame_min !== null ? `${c.frame_min}..${c.frame_max}` : "—" })]),
            el("div", { className: "kv-item" }, [el("span", { className: "kv-k", textContent: "Avg .vdb Frame" }), el("span", { className: "kv-v", textContent: c.avg_vdb_bytes ? `${(c.avg_vdb_bytes / 1048576).toFixed(2)} MB` : "—" })]),
          ]),
          el("div", { className: "kpi-sub", style: "margin-top:8px;", textContent: `${subSummary} · Binary .vdb voxels kept in source ${c.source_rel_path}/` }),
        ])
      );
    }

    for (const p of (s.parameters || []).slice(0, 8)) {
      const kvItems = Object.entries(p.values || {}).map(([k, v]) =>
        el("div", { className: "kv-item" }, [
          el("span", { className: "kv-k", textContent: k }),
          el("span", { className: "kv-v", textContent: Array.isArray(v) ? v.join(", ") : String(v) }),
        ])
      );
      teleCards.push(
        el("div", { className: "tele-card" }, [
          el("div", { className: "tele-head" }, [
            el("span", { textContent: p.context }),
            el("span", { className: "badge", textContent: `L${p.lineno}` }),
          ]),
          el("div", { className: "kv-list" }, kvItems),
        ])
      );
    }

    if (s.referenced_textures && s.referenced_textures.length) {
      teleCards.push(
        el("div", { className: "tele-card" }, [
          el("div", { className: "tele-head" }, [
            el("span", { textContent: "Referenced Textures" }),
            el("span", { className: "badge badge-amber", textContent: `${s.referenced_textures.length} maps` }),
          ]),
          el("div", { style: "display:flex;flex-wrap:wrap;gap:8px;" }, s.referenced_textures.map((tx) => {
            registerGallery(tx.rel_path, `Texture: ${tx.name}`);
            return el("a", {
              className: "btn",
              href: "#helpers-textures",
              onClick: (ev) => { ev.preventDefault(); openLightbox(tx.rel_path, `Texture: ${tx.name} (${tx.width}×${tx.height})`); },
              textContent: `${tx.name} (${tx.width}×${tx.height})`,
            });
          })),
        ])
      );
    }

    if (teleCards.length) {
      body.appendChild(el("div", { className: "telemetry-grid" }, teleCards));
    }

    if (s.extra_assets && s.extra_assets.length) {
      const strip = el("div", { className: "extra-assets-strip" });
      for (const ea of s.extra_assets) {
        const cap = `${s.title} — Extra Asset: ${ea.name}`;
        const dimsText = ea.width && ea.height ? `${ea.width}×${ea.height} · ` : "";
        const itemChildren = [];
        if (ea.kind === "image") {
          registerGallery(ea.rel_path, cap);
          itemChildren.push(
            el("img", {
              className: "extra-asset-thumb",
              src: ea.rel_path,
              alt: ea.name,
              onClick: () => openLightbox(ea.rel_path, cap),
            })
          );
        }
        itemChildren.push(
          el("div", { className: "extra-asset-meta" }, [
            el("a", { href: ea.rel_path, target: "_blank", style: "font-family:var(--mono);font-size:11.5px;font-weight:700;word-break:break-word;", textContent: ea.name }),
            el("span", { className: "kpi-sub", textContent: `${ea.kind} · ${dimsText}${ea.size_human}` }),
          ])
        );
        strip.appendChild(el("div", { className: "extra-asset-item" }, itemChildren));
      }
      body.appendChild(
        el("div", { className: "extra-assets-box" }, [
          el("div", { className: "tele-head" }, [
            el("span", { textContent: "Extra Assets" }),
            el("span", { className: "badge badge-cyan", textContent: `${s.extra_assets.length} staged` }),
          ]),
          strip,
        ])
      );
    }

    if (s.scripts && s.scripts.length) {
      body.appendChild(buildAstInspector(s.scripts, false));
    }

    card.appendChild(body);
    studyCards.push(card);
    main.appendChild(card);
  }

  // 3. Helper Modules & Texture Lab Section
  if ((REPORT.helpers || []).length || (REPORT.shared_textures || []).length || (REPORT.orphan_caches || []).length) {
    const htSec = el("section", { id: "helpers-textures" });
    htSec.appendChild(
      el("div", { className: "section-head" }, [
        el("h2", { className: "section-title", textContent: "Helper Modules & Texture Lab" }),
        el("span", { className: "section-sub", textContent: `${(REPORT.helpers || []).length} helpers · ${(REPORT.shared_textures || []).length} textures` }),
      ])
    );

    const htPanel = el("div", { className: "panel", style: "display:flex;flex-direction:column;gap:18px;" });

    if ((REPORT.shared_textures || []).length) {
      const texGrid = el("div", { className: "texture-grid" });
      for (const tx of REPORT.shared_textures) {
        const cap = `Texture: ${tx.name} (${tx.width || "?"}×${tx.height || "?"})`;
        registerGallery(tx.rel_path, cap);
        texGrid.appendChild(
          el("div", { className: "tex-card" }, [
            el("img", { src: tx.rel_path, alt: tx.name, onClick: () => openLightbox(tx.rel_path, cap) }),
            el("div", { className: "tex-meta" }, [
              el("span", { textContent: tx.name }),
              el("span", { className: `badge ${tx.role === "bump" ? "badge-cyan" : "badge-amber"}`, textContent: `${tx.role} · ${tx.width || "?"}×${tx.height || "?"}` }),
            ]),
          ])
        );
      }
      htPanel.appendChild(texGrid);
    }

    if ((REPORT.helpers || []).length) {
      const helperGrid = el("div", { className: "helper-grid" });
      for (const h of REPORT.helpers) {
        const card = el("div", { className: "tele-card", style: "display:flex;flex-direction:column;gap:10px;" }, [
          el("div", { className: "tele-head" }, [
            el("span", { textContent: h.filename }),
            el("a", { className: "btn", href: h.rel_path, textContent: "Open .py" }),
          ]),
          el("div", { className: "kpi-sub helper-summary", textContent: h.headline || h.docstring || "Shared module" }),
          buildAstInspector([h], false),
        ]);
        helperGrid.appendChild(card);
      }
      htPanel.appendChild(helperGrid);
    }

    htSec.appendChild(htPanel);
    main.appendChild(htSec);
  }

  // Search/Filter behavior
  const searchInput = document.getElementById("search-input");
  const searchCount = document.getElementById("search-count");
  function applyFilter() {
    const q = searchInput.value.trim().toLowerCase();
    let visible = 0;
    for (const card of studyCards) {
      const match = !q || (card.dataset.search || "").includes(q);
      card.classList.toggle("hidden", !match);
      if (match) visible++;
    }
    searchCount.textContent = q ? `${visible}/${studyCards.length} shown` : `${studyCards.length} studies`;
  }
  searchInput.addEventListener("input", applyFilter);
  applyFilter();
})();
</script>
</body>
</html>
"""


def write_outputs(manifest: dict[str, Any], output_dir: Path) -> None:
    manifest_json = json.dumps(manifest, indent=2)
    embedded_json = (
        manifest_json
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
    )

    html_doc = (
        HTML_TEMPLATE
        .replace("__PAGE_TITLE__", html.escape(manifest["title"]))
        .replace("__EMBEDDED_JSON__", embedded_json)
    )

    (output_dir / "manifest.json").write_text(manifest_json + "\n", encoding="utf-8")
    (output_dir / "index.html").write_text(html_doc, encoding="utf-8")
    (output_dir / MARKER_FILENAME).write_text(
        f"study-inspector generated_at={manifest['generated_at']}\n",
        encoding="utf-8",
    )


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate a standalone, zero-CDN HTML study inspection directory."
    )
    parser.add_argument("--input", required=True, help="Source studies directory")
    parser.add_argument("--output", required=True, help="Output report directory")
    parser.add_argument("--title", default=None, help="Override report title")
    parser.add_argument("--config", default=None, help="Optional JSON override config path")
    parser.add_argument(
        "--symlink",
        action="store_true",
        help="Symlink staged assets instead of copying files into <output>/assets/",
    )
    parser.add_argument(
        "--frames-mode",
        choices=["all", "keyframes", "none"],
        default="all",
        help="Frame sequence staging strategy (default: all)",
    )
    parser.add_argument(
        "--max-frames",
        type=int,
        default=12,
        help="Maximum frames staged per sequence when --frames-mode keyframes (default: 12)",
    )
    parser.add_argument(
        "--include-blends",
        action="store_true",
        help="Also stage .blend scene binaries into assets/ (default: metadata only)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    input_dir = Path(args.input)
    if not input_dir.is_dir():
        print(f"ERROR: --input directory does not exist: {input_dir}", file=sys.stderr)
        return 1
    output_dir = Path(args.output)
    config = load_optional_config(input_dir, args.config)

    manifest = discover_and_stage(
        input_dir=input_dir,
        output_dir=output_dir,
        title_override=args.title,
        config=config,
        use_symlink=args.symlink,
        frames_mode=args.frames_mode,
        max_frames=args.max_frames,
        include_blends=args.include_blends,
    )
    write_outputs(manifest, output_dir)

    st = manifest["stats"]
    print(
        f"Generated study report at {output_dir} "
        f"({st['study_count']} studies, {st['helper_count']} helpers, "
        f"{st['visual_asset_count']} visual assets, {st['staged_human']} staged, "
        f"{st['cache_total_human']} source OpenVDB caches summarized)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
