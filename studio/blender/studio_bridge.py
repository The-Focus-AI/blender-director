"""
Blender 5.3 Studio Bridge (`studio/blender/studio_bridge.py`)

Headless CLI runtime for the Rethought Blender Studio.
Supports:
  - inspect_scene
  - apply_modules (all 13 catalog module types)
  - bake_modules (Mantaflow OpenVDB + Rigid Body pointcache)
  - sync_beats (Blender 5.3 slotted layered actions, TRACK_TO + focus_object, cues)
  - render_preview (viewport, beat_still, eevee, cycles_final)

Invocation:
  /Applications/Blender.app/Contents/MacOS/Blender --background [optional_blend] \
    --python studio/blender/studio_bridge.py -- --action <action> [options]
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import traceback
from pathlib import Path
from typing import Any

import bmesh
import bpy
from bpy_extras import anim_utils
from mathutils import Vector

REPO_ROOT = Path(__file__).resolve().parents[2]

PRESERVED_EXACT_REL = {
    "gemini_study_base.blend",
    "gemini_study_promo.blend",
    "shots/gemini_promo_sequence.json",
    "scripts/build_gemini_study.py",
    "scripts/gemini_study_animator.py",
    "renders/gemini_preview.mp4",
    "renders/gemini_final.mp4",
    "storyboard/contact_sheet_gemini.png",
    "studies/study_utils.py",
    "studies/physics_studies_sheet.png",
}

PRESERVED_DIR_PREFIXES_REL = (
    "renders/gemini_stills",
    "renders/cache_v2_argon_smoke",
    "studies/frames_study_",
)

PRESERVED_FILE_GLOBS_STUDIES = (
    "study_01",
    "study_02",
    "study_03",
    "study_04",
)


class BridgeError(Exception):
    def __init__(self, message: str, code: str = "BRIDGE_ERROR", details: Any = None):
        super().__init__(message)
        self.code = code
        self.details = details


def emit_progress(current: int, total: int, unit: str, stage: str) -> None:
    payload = {
        "current": int(current),
        "total": int(total),
        "unit": str(unit),
        "stage": str(stage),
    }
    print(f"__STUDIO_PROGRESS__ {json.dumps(payload, separators=(',', ':'))}", flush=True)


def emit_result(payload: dict[str, Any], output_path: str | None = None) -> None:
    if output_path:
        out_p = resolve_path(output_path)
        assert out_p is not None
        assert_not_preserved(out_p, "output")
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print("__STUDIO_JSON_BEGIN__", flush=True)
    print(json.dumps(payload, separators=(",", ":")), flush=True)
    print("__STUDIO_JSON_END__", flush=True)


def resolve_path(raw: str | None) -> Path | None:
    if not raw:
        return None
    p = Path(raw)
    if not p.is_absolute():
        p = REPO_ROOT / p
    return p.resolve()


def is_preserved_path(path: Path | None) -> bool:
    if path is None:
        return False
    try:
        rel = path.resolve().relative_to(REPO_ROOT.resolve()).as_posix()
    except ValueError:
        return False

    if rel in PRESERVED_EXACT_REL:
        return True

    for prefix in PRESERVED_DIR_PREFIXES_REL:
        if rel == prefix or rel.startswith(prefix + "/") or rel.startswith(prefix):
            return True

    if rel.startswith("studies/") and not rel.startswith("studies/report"):
        name = Path(rel).name
        if any(name.startswith(p) for p in PRESERVED_FILE_GLOBS_STUDIES):
            return True
        if "/" not in rel[len("studies/") :] and Path(rel).suffix in {".mp4", ".png", ".blend"}:
            return True

    return False


def assert_not_preserved(path: Path | None, label: str) -> None:
    if is_preserved_path(path):
        raise BridgeError(
            f"Refusing to write to preserved asset path ({label}): {path}",
            code="PRESERVED_ASSET_WRITE_BLOCKED",
            details={"label": label, "path": str(path)},
        )


def sanitize_id(value: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_]+", "_", str(value or "item")).strip("_")
    return cleaned or "item"


class StudioArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise BridgeError(
            message,
            code="INVALID_CLI_ARGS",
            details={"argv": extract_cli_argv()},
        )


def extract_cli_argv() -> list[str]:
    argv = sys.argv
    if "--" in argv:
        return argv[argv.index("--") + 1 :]
    return []


def extract_output_path_early(cli_argv: list[str]) -> str | None:
    for idx, tok in enumerate(cli_argv):
        if tok == "--output" and idx + 1 < len(cli_argv):
            return cli_argv[idx + 1]
        if tok.startswith("--output="):
            return tok.split("=", 1)[1]
    return None


def parse_cli_args(cli_argv: list[str] | None = None) -> argparse.Namespace:
    if cli_argv is None:
        cli_argv = extract_cli_argv()

    parser = StudioArgumentParser(description="Blender 5.3 Studio Bridge")
    parser.add_argument(
        "--action",
        required=True,
        choices=[
            "inspect_scene",
            "apply_modules",
            "bake_modules",
            "sync_beats",
            "render_preview",
            "batch_stills",
            "render_beats_batch",
        ],
    )
    parser.add_argument("--input", dest="input_path")
    parser.add_argument("--output", dest="output_path")
    parser.add_argument("--work-blend", dest="work_blend")
    parser.add_argument("--base-blend", dest="base_blend")
    parser.add_argument("--mode", dest="mode")
    parser.add_argument("--quality", dest="quality", choices=["viewport", "draft", "lookdev", "final"])
    parser.add_argument("--engine", dest="engine", choices=["auto", "workbench", "eevee", "cycles"])
    parser.add_argument("--beat-id", dest="beat_id")
    parser.add_argument("--frame", dest="frame", type=int)
    parser.add_argument("--frame-start", dest="frame_start", type=int)
    parser.add_argument("--frame-end", dest="frame_end", type=int)
    parser.add_argument("--camera", dest="camera")
    parser.add_argument("--width", dest="width", type=int)
    parser.add_argument("--height", dest="height", type=int)
    parser.add_argument("--samples", dest="samples", type=int)
    parser.add_argument("--out-path", dest="out_path")
    return parser.parse_args(cli_argv)


def load_input_json(input_path: str | None) -> dict[str, Any]:
    if not input_path:
        return {}
    p = resolve_path(input_path)
    if p is None or not p.exists():
        raise BridgeError(
            f"Input JSON file not found: {input_path}",
            code="INPUT_NOT_FOUND",
            details={"input": str(input_path)},
        )
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise BridgeError(
            f"Invalid JSON in --input ({input_path}): {exc}",
            code="INVALID_INPUT_JSON",
        ) from exc
    if not isinstance(data, dict):
        raise BridgeError("Input JSON root must be an object", code="INVALID_INPUT_JSON")
    return data


def ensure_and_open_work_blend(
    work_blend_raw: str | None,
    base_blend_raw: str | None,
    require_blend: bool = True,
) -> Path | None:
    work_p = resolve_path(work_blend_raw)
    base_p = resolve_path(base_blend_raw)

    assert_not_preserved(work_p, "work_blend")

    if work_p is not None:
        if work_p.exists():
            bpy.ops.wm.open_mainfile(filepath=str(work_p))
            return work_p
        if base_p is not None and base_p.exists():
            work_p.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(str(base_p), str(work_p))
            bpy.ops.wm.open_mainfile(filepath=str(work_p))
            return work_p
        raise BridgeError(
            f"Working blend not found and no valid base blend provided: {work_p}",
            code="BLEND_NOT_FOUND",
            details={"work_blend": str(work_p), "base_blend": str(base_p) if base_p else None},
        )

    if base_p is not None:
        if not base_p.exists():
            raise BridgeError(
                f"Base blend not found: {base_p}",
                code="BLEND_NOT_FOUND",
                details={"base_blend": str(base_p)},
            )
        if require_blend:
            raise BridgeError(
                "Mutating action requires --work-blend when --base-blend is specified",
                code="WORK_BLEND_REQUIRED",
            )
        bpy.ops.wm.open_mainfile(filepath=str(base_p))
        return None

    if require_blend and not bpy.data.filepath:
        raise BridgeError(
            "No --work-blend specified and no .blend file is currently loaded",
            code="BLEND_NOT_FOUND",
        )
    return Path(bpy.data.filepath) if bpy.data.filepath else None


# ---------------------------------------------------------------------------
# Blender 5.3 Slotted Layered Action Helpers
# ---------------------------------------------------------------------------

def iter_fcurves_for_id(id_data: Any):
    ad = getattr(id_data, "animation_data", None)
    if ad is None or ad.action is None:
        return []
    act = ad.action
    cb = None
    try:
        cb = anim_utils.animdata_get_channelbag_for_assigned_slot(ad)
    except Exception:
        cb = None
    if cb is not None:
        return list(cb.fcurves)

    # Legacy fallback (<4.4)
    legacy_fc = getattr(act, "fcurves", None)
    if legacy_fc is not None:
        return list(legacy_fc)

    # Layered fallback filtered by slot handle if assigned
    slot_handle = ad.action_slot.handle if getattr(ad, "action_slot", None) else None
    result = []
    for layer in getattr(act, "layers", []):
        for strip in getattr(layer, "strips", []):
            for bag in getattr(strip, "channelbags", []):
                if slot_handle is not None and getattr(bag, "slot_handle", None) != slot_handle:
                    continue
                result.extend(list(bag.fcurves))
    return result


def get_or_create_channelbag(id_data: Any, action_name: str | None = None):
    ad = id_data.animation_data or id_data.animation_data_create()
    if ad.action is None:
        ad.action = bpy.data.actions.new(action_name or f"{id_data.name}Action")
    act = ad.action
    if ad.action_slot is None:
        slot = anim_utils.action_get_first_suitable_slot(act, id_data)
        if slot is None:
            slot = act.slots.new(id_type=id_data.id_type, name=id_data.name)
        ad.action_slot = slot
    return anim_utils.action_ensure_channelbag_for_slot(act, ad.action_slot)


def clear_fcurves_for_id(id_data: Any, data_path_prefix: str | None = None) -> None:
    ad = getattr(id_data, "animation_data", None)
    if ad is None or ad.action is None:
        return
    act = ad.action
    cb = None
    try:
        cb = anim_utils.animdata_get_channelbag_for_assigned_slot(ad)
    except Exception:
        cb = None
    if cb is not None:
        for fc in list(cb.fcurves):
            if data_path_prefix is None or fc.data_path.startswith(data_path_prefix) or fc.data_path == data_path_prefix:
                cb.fcurves.remove(fc)
        return

    legacy_fc = getattr(act, "fcurves", None)
    if legacy_fc is not None:
        for fc in list(legacy_fc):
            if data_path_prefix is None or fc.data_path.startswith(data_path_prefix) or fc.data_path == data_path_prefix:
                legacy_fc.remove(fc)


def set_interpolation_for_id(
    id_data: Any,
    interp_mode: str = "BEZIER",
    frame_range: tuple[float, float] | None = None,
    data_path_filter: str | None = None,
) -> None:
    valid_interps = {
        "CONSTANT",
        "LINEAR",
        "BEZIER",
        "SINE",
        "QUAD",
        "CUBIC",
        "QUART",
        "QUINT",
        "EXPO",
        "CIRC",
        "BACK",
        "BOUNCE",
        "ELASTIC",
    }
    mode = str(interp_mode or "BEZIER").upper()
    if mode == "AUTO_CLAMPED":
        mode = "BEZIER"
    if mode not in valid_interps:
        mode = "BEZIER"

    for fc in iter_fcurves_for_id(id_data):
        if data_path_filter is not None and fc.data_path != data_path_filter:
            continue
        for kp in fc.keyframe_points:
            if frame_range is not None:
                if kp.co.x < frame_range[0] - 1e-4 or kp.co.x > frame_range[1] + 1e-4:
                    continue
            kp.interpolation = mode
            if mode == "BEZIER":
                kp.handle_left_type = "AUTO_CLAMPED"
                kp.handle_right_type = "AUTO_CLAMPED"


# ---------------------------------------------------------------------------
# Driver Helpers (Selective, Non-Destructive)
# ---------------------------------------------------------------------------

def clear_matching_driver(struct: Any, data_path: str, array_index: int = -1) -> None:
    ad = getattr(struct, "animation_data", None)
    if ad is None or not ad.drivers:
        return
    for d in list(ad.drivers):
        if d.data_path == data_path and (array_index == -1 or d.array_index == array_index):
            try:
                if array_index == -1:
                    struct.driver_remove(data_path)
                else:
                    struct.driver_remove(data_path, array_index)
                break
            except Exception:
                ad.drivers.remove(d)


def add_scripted_driver(
    struct: Any,
    data_path: str,
    expr: str,
    var_specs: list[tuple[str, Any, str]],
    array_index: int = -1,
) -> None:
    clear_matching_driver(struct, data_path, array_index)
    fcu = struct.driver_add(data_path) if array_index < 0 else struct.driver_add(data_path, array_index)
    drv = fcu.driver
    drv.type = "SCRIPTED"
    drv.expression = expr
    for vname, target_id, prop_path in var_specs:
        var = drv.variables.new()
        var.name = vname
        var.type = "SINGLE_PROP"
        tgt = var.targets[0]
        tgt.id_type = getattr(target_id, "id_type", "OBJECT")
        tgt.id = target_id
        tgt.data_path = prop_path


# ---------------------------------------------------------------------------
# Collection & Rig Helpers
# ---------------------------------------------------------------------------

def ensure_collection(name: str, scene: bpy.types.Scene) -> bpy.types.Collection:
    col = bpy.data.collections.get(name)
    if col is None:
        col = bpy.data.collections.new(name)
        scene.collection.children.link(col)
    elif col.name not in scene.collection.children and not any(
        col in c.children[:] for c in bpy.data.collections
    ):
        try:
            scene.collection.children.link(col)
        except RuntimeError:
            pass
    return col


def link_object_to_collection(obj: bpy.types.Object, col: bpy.types.Collection) -> None:
    if obj.name not in col.objects:
        col.objects.link(obj)


def ensure_cue_rig(scene: bpy.types.Scene) -> bpy.types.Object:
    rig = bpy.data.objects.get("Studio_Cue_Rig")
    if rig is None:
        rig = bpy.data.objects.new("Studio_Cue_Rig", None)
        rig.empty_display_type = "PLAIN_AXES"
        rig.empty_display_size = 0.25
        col = ensure_collection("Studio_Rig", scene)
        link_object_to_collection(rig, col)
    return rig


def select_only_object(obj: bpy.types.Object) -> None:
    for o in bpy.context.view_layer.objects:
        try:
            o.select_set(o == obj)
        except Exception:
            pass
    bpy.context.view_layer.objects.active = obj


def create_cube_object(name: str, size: float = 2.0, location=(0.0, 0.0, 1.0)) -> bpy.types.Object:
    mesh = bpy.data.meshes.new(f"{name}_Mesh")
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=size)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    return obj


def create_uv_sphere_object(name: str, radius: float = 0.12, location=(0.0, 0.0, 0.4)) -> bpy.types.Object:
    mesh = bpy.data.meshes.new(f"{name}_Mesh")
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=16, v_segments=12, radius=radius)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    return obj


def create_cylinder_object(name: str, radius: float = 0.03, depth: float = 0.45, location=(0.0, 0.0, 0.5)) -> bpy.types.Object:
    mesh = bpy.data.meshes.new(f"{name}_Mesh")
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=32, radius1=radius, radius2=radius, depth=depth)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    return obj


def parse_color(val: Any, default=(0.55, 0.72, 1.0, 1.0)) -> tuple[float, float, float, float]:
    if isinstance(val, (list, tuple)):
        if len(val) >= 4:
            return (float(val[0]), float(val[1]), float(val[2]), float(val[3]))
        if len(val) == 3:
            return (float(val[0]), float(val[1]), float(val[2]), 1.0)
    if isinstance(val, str):
        s = val.strip().lstrip("#")
        if len(s) == 6:
            try:
                r = int(s[0:2], 16) / 255.0
                g = int(s[2:4], 16) / 255.0
                b = int(s[4:6], 16) / 255.0
                return (r, g, b, 1.0)
            except ValueError:
                pass
    return default


# ---------------------------------------------------------------------------
# Action 1: inspect_scene
# ---------------------------------------------------------------------------

def serialize_drivers_on_struct(struct: Any, owner_label: str) -> list[dict[str, Any]]:
    ad = getattr(struct, "animation_data", None)
    if ad is None or not ad.drivers:
        return []
    out = []
    for fcu in ad.drivers:
        out.append(
            {
                "owner": owner_label,
                "data_path": fcu.data_path,
                "array_index": int(fcu.array_index),
                "expression": fcu.driver.expression if fcu.driver else "",
            }
        )
    return out


def action_inspect_scene(params: dict[str, Any]) -> dict[str, Any]:
    ensure_and_open_work_blend(
        params.get("work_blend"),
        params.get("base_blend"),
        require_blend=False,
    )
    scene = bpy.context.scene

    objects_out = []
    cameras_out = []
    lights_out = []

    for obj in bpy.data.objects:
        mods_out = []
        for mod in obj.modifiers:
            m_info: dict[str, Any] = {
                "name": mod.name,
                "type": mod.type,
                "show_viewport": bool(mod.show_viewport),
                "show_render": bool(mod.show_render),
            }
            if mod.type == "FLUID":
                m_info["fluid_type"] = mod.fluid_type
                if mod.fluid_type == "DOMAIN" and mod.domain_settings:
                    ds = mod.domain_settings
                    m_info["domain_settings"] = {
                        "domain_type": ds.domain_type,
                        "cache_directory": ds.cache_directory,
                        "cache_type": ds.cache_type,
                        "cache_data_format": ds.cache_data_format,
                        "resolution_max": int(ds.resolution_max),
                        "vorticity": float(ds.vorticity),
                        "burning_rate": float(ds.burning_rate),
                        "use_dissolve_smoke": bool(ds.use_dissolve_smoke),
                        "dissolve_speed": int(ds.dissolve_speed),
                        "beta": float(ds.beta),
                        "cache_frame_start": int(ds.cache_frame_start),
                        "cache_frame_end": int(ds.cache_frame_end),
                        "has_cache_baked_data": bool(ds.has_cache_baked_data),
                        "has_cache_baked_any": bool(ds.has_cache_baked_any),
                        "fluid_group": ds.fluid_group.name if ds.fluid_group else None,
                    }
                elif mod.fluid_type == "FLOW" and mod.flow_settings:
                    fs = mod.flow_settings
                    m_info["flow_settings"] = {
                        "flow_type": fs.flow_type,
                        "flow_behavior": fs.flow_behavior,
                        "fuel_amount": float(fs.fuel_amount),
                        "temperature": float(fs.temperature),
                        "density": float(fs.density),
                        "velocity_coord": [round(float(v), 6) for v in fs.velocity_coord],
                        "use_initial_velocity": bool(fs.use_initial_velocity),
                    }
            elif mod.type == "SOLIDIFY":
                m_info["thickness"] = float(mod.thickness)
                m_info["offset"] = float(mod.offset)
            mods_out.append(m_info)

        rb_info = None
        if obj.rigid_body:
            rb = obj.rigid_body
            rb_info = {
                "type": rb.type,
                "mass": float(rb.mass),
                "friction": float(rb.friction),
                "restitution": float(rb.restitution),
                "collision_shape": rb.collision_shape,
                "enabled": bool(rb.enabled),
                "kinematic": bool(rb.kinematic),
            }

        field_info = None
        if obj.field and obj.field.type != "NONE":
            fld = obj.field
            field_info = {
                "type": fld.type,
                "strength": float(fld.strength),
                "flow": float(fld.flow),
                "noise": float(fld.noise),
            }

        mats_out = []
        seen_mat_trees = set()
        drivers_out = []
        drivers_out.extend(serialize_drivers_on_struct(obj, "object"))
        if obj.data is not None and hasattr(obj.data, "animation_data"):
            drivers_out.extend(serialize_drivers_on_struct(obj.data, f"data:{obj.data.name}"))

        for slot in obj.material_slots:
            mat = slot.material
            if mat is None:
                continue
            nt = mat.node_tree
            value_nodes = []
            if nt is not None:
                for node in nt.nodes:
                    if node.bl_idname == "ShaderNodeValue" or node.type == "VALUE":
                        value_nodes.append(
                            {
                                "node_name": node.name,
                                "label": node.label,
                                "value": round(float(node.outputs[0].default_value), 6),
                            }
                        )
                mat_key = nt.as_pointer()
                if mat_key not in seen_mat_trees:
                    seen_mat_trees.add(mat_key)
                    drivers_out.extend(serialize_drivers_on_struct(nt, f"material:{mat.name}"))
            mats_out.append({"name": mat.name, "value_nodes": value_nodes})

        objects_out.append(
            {
                "name": obj.name,
                "type": obj.type,
                "collections": [c.name for c in obj.users_collection],
                "parent": obj.parent.name if obj.parent else None,
                "location": [round(float(v), 6) for v in obj.location],
                "rotation_euler": [round(float(v), 6) for v in obj.rotation_euler],
                "scale": [round(float(v), 6) for v in obj.scale],
                "hide_render": bool(obj.hide_render),
                "hide_viewport": bool(obj.hide_viewport),
                "modifiers": mods_out,
                "rigid_body": rb_info,
                "field": field_info,
                "materials": mats_out,
                "drivers": drivers_out,
            }
        )

        if obj.type == "CAMERA":
            cdata = obj.data
            track_target = None
            for con in obj.constraints:
                if con.type == "TRACK_TO" and con.target is not None:
                    track_target = con.target.name
                    break
            cameras_out.append(
                {
                    "name": obj.name,
                    "location": [round(float(v), 6) for v in obj.location],
                    "rotation_euler": [round(float(v), 6) for v in obj.rotation_euler],
                    "lens_mm": round(float(cdata.lens), 4),
                    "fstop": round(float(cdata.dof.aperture_fstop), 4),
                    "use_dof": bool(cdata.dof.use_dof),
                    "focus_distance": round(float(cdata.dof.focus_distance), 4),
                    "focus_object": cdata.dof.focus_object.name if cdata.dof.focus_object else None,
                    "track_target": track_target,
                }
            )
        elif obj.type == "LIGHT":
            lights_out.append(
                {
                    "name": obj.name,
                    "light_type": obj.data.type,
                    "energy": round(float(obj.data.energy), 4),
                    "color": [round(float(c), 4) for c in obj.data.color],
                    "location": [round(float(v), 6) for v in obj.location],
                }
            )

    markers_out = [
        {
            "name": m.name,
            "frame": int(m.frame),
            "camera": m.camera.name if m.camera else None,
        }
        for m in sorted(scene.timeline_markers, key=lambda m: m.frame)
    ]

    return {
        "ok": True,
        "filepath": bpy.data.filepath or "",
        "active_scene": scene.name,
        "active_camera": scene.camera.name if scene.camera else None,
        "current_frame": int(scene.frame_current),
        "fps": int(scene.render.fps),
        "frame_start": int(scene.frame_start),
        "frame_end": int(scene.frame_end),
        "dirty": bool(bpy.data.is_dirty),
        "collections": [c.name for c in bpy.data.collections],
        "objects": objects_out,
        "cameras": cameras_out,
        "lights": lights_out,
        "timeline_markers": markers_out,
    }


# ---------------------------------------------------------------------------
# Action 2: apply_modules (All 13 Catalog Types)
# ---------------------------------------------------------------------------

def ensure_default_smoke_volume_material(mat_name: str) -> bpy.types.Material:
    mat = bpy.data.materials.get(mat_name)
    if mat is None:
        mat = bpy.data.materials.new(mat_name)
    nt = mat.node_tree
    if nt is None:
        mat.use_nodes = True
        nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    vol = nt.nodes.new("ShaderNodeVolumePrincipled")
    info = nt.nodes.new("ShaderNodeVolumeInfo")
    mul_d = nt.nodes.new("ShaderNodeMath")
    mul_d.operation = "MULTIPLY"
    mul_d.inputs[1].default_value = 4.0
    mul_f = nt.nodes.new("ShaderNodeMath")
    mul_f.operation = "MULTIPLY"
    mul_f.inputs[1].default_value = 8.0

    vol.inputs["Color"].default_value = (0.78, 0.80, 0.85, 1.0)
    vol.inputs["Emission Color"].default_value = (1.0, 0.45, 0.12, 1.0)
    vol.inputs["Anisotropy"].default_value = 0.25

    nt.links.new(info.outputs["Density"], mul_d.inputs[0])
    nt.links.new(mul_d.outputs["Value"], vol.inputs["Density"])
    nt.links.new(info.outputs["Flame"], mul_f.inputs[0])
    nt.links.new(mul_f.outputs["Value"], vol.inputs["Emission Strength"])
    nt.links.new(vol.outputs["Volume"], out.inputs["Volume"])
    return mat


def apply_mantaflow_domain(
    mod_cfg: dict[str, Any],
    scene: bpy.types.Scene,
    cache_root: Path,
    warnings: list[str],
) -> dict[str, Any]:
    mod_id = str(mod_cfg["id"])
    params = mod_cfg.get("params") or {}
    enabled = bool(mod_cfg.get("enabled", True))
    target_name = mod_cfg.get("target_name") or f"Studio_Domain_{sanitize_id(mod_id)}"

    col = ensure_collection("Studio_Physics", scene)
    obj = bpy.data.objects.get(target_name)
    if obj is None:
        size = float(params.get("size", 1.6))
        loc = tuple(params.get("location", (0.0, 0.0, size * 0.5)))
        obj = create_cube_object(target_name, size=size, location=loc)
        link_object_to_collection(obj, col)
    elif obj.type != "MESH":
        raise BridgeError(
            f"mantaflow_domain target '{target_name}' is not a MESH (got {obj.type})",
            code="INVALID_MODULE_TARGET",
        )

    obj["_studio_module_id"] = mod_id

    fluid_mod = next((m for m in obj.modifiers if m.type == "FLUID"), None)
    if fluid_mod is None:
        fluid_mod = obj.modifiers.new(name="Fluid", type="FLUID")

    fluid_mod.fluid_type = "DOMAIN"
    ds = fluid_mod.domain_settings
    ds.domain_type = "GAS"
    ds.resolution_max = max(16, int(params.get("resolution_max", 48)))
    ds.vorticity = float(params.get("vorticity", 0.15))
    ds.burning_rate = float(params.get("burning_rate", 0.75))

    dissolve_speed = int(params.get("dissolve_speed", 10))
    ds.use_dissolve_smoke = dissolve_speed > 0
    if dissolve_speed > 0:
        ds.dissolve_speed = dissolve_speed

    ds.beta = float(params.get("beta_buoyancy", params.get("beta", 1.2)))
    ds.cache_type = "ALL"
    ds.cache_data_format = "OPENVDB"
    ds.cache_frame_start = int(params.get("frame_start", scene.frame_start))
    ds.cache_frame_end = int(params.get("frame_end", scene.frame_end))

    raw_cache_dir = params.get("cache_dir")
    if raw_cache_dir:
        raw_p = Path(str(raw_cache_dir))
        if raw_p.is_absolute():
            cdir = raw_p.resolve()
        else:
            cdir = (cache_root / raw_p).resolve()
    else:
        cdir = (cache_root / f"cache_{sanitize_id(mod_id)}").resolve()
    assert_not_preserved(cdir, f"cache_dir:{mod_id}")
    cdir.mkdir(parents=True, exist_ok=True)
    ds.cache_directory = str(cdir)

    if ds.fluid_group is None:
        flow_col = ensure_collection(f"FlowCol_{sanitize_id(mod_id)}", scene)
        ds.fluid_group = flow_col

    if obj.data and len(obj.data.materials) == 0:
        mat = ensure_default_smoke_volume_material(f"Mat_StudioSmokeFire_{sanitize_id(mod_id)}")
        obj.data.materials.append(mat)

    fluid_mod.show_viewport = enabled
    fluid_mod.show_render = enabled
    obj.hide_render = not enabled

    return {"id": mod_id, "type": "mantaflow_domain", "target": obj.name, "cache_dir": str(cdir), "enabled": enabled}


def apply_mantaflow_emitter(
    mod_cfg: dict[str, Any],
    scene: bpy.types.Scene,
    warnings: list[str],
) -> dict[str, Any]:
    mod_id = str(mod_cfg["id"])
    params = mod_cfg.get("params") or {}
    enabled = bool(mod_cfg.get("enabled", True))
    target_name = mod_cfg.get("target_name") or f"Studio_Emitter_{sanitize_id(mod_id)}"

    obj = bpy.data.objects.get(target_name)
    if obj is None:
        loc = tuple(params.get("location", (0.0, 0.0, 0.25)))
        obj = create_uv_sphere_object(target_name, radius=float(params.get("radius", 0.12)), location=loc)
        obj.hide_render = True
        flow_col_name = params.get("fluid_group")
        if flow_col_name and bpy.data.collections.get(flow_col_name):
            link_object_to_collection(obj, bpy.data.collections[flow_col_name])
        else:
            # Link to existing domain's fluid_group if any studio domain exists
            linked = False
            for o in bpy.data.objects:
                for m in o.modifiers:
                    if m.type == "FLUID" and m.fluid_type == "DOMAIN" and m.domain_settings and m.domain_settings.fluid_group:
                        if o.get("_studio_module_id") and (
                            not params.get("domain_id") or o.get("_studio_module_id") == params.get("domain_id")
                        ):
                            link_object_to_collection(obj, m.domain_settings.fluid_group)
                            linked = True
                            break
                if linked:
                    break
            if not linked:
                link_object_to_collection(obj, ensure_collection("Studio_Physics", scene))
    elif obj.type != "MESH":
        raise BridgeError(
            f"mantaflow_emitter target '{target_name}' is not a MESH (got {obj.type})",
            code="INVALID_MODULE_TARGET",
        )

    obj["_studio_module_id"] = mod_id

    fluid_mod = next((m for m in obj.modifiers if m.type == "FLUID"), None)
    if fluid_mod is None:
        fluid_mod = obj.modifiers.new(name="Fluid", type="FLUID")

    fluid_mod.fluid_type = "FLOW"
    fs = fluid_mod.flow_settings
    fs.flow_type = str(params.get("flow_type", "FIRE")).upper()
    fs.flow_behavior = str(params.get("flow_behavior", "INFLOW")).upper()
    fs.fuel_amount = float(params.get("fuel_amount", 1.2))
    fs.temperature = float(params.get("temperature", 1.8))
    fs.density = float(params.get("density", 1.0))
    fs.surface_distance = float(params.get("surface_distance", 1.15))
    fs.use_initial_velocity = True
    vz = float(params.get("velocity_z", 0.4))
    fs.velocity_coord = (0.0, 0.0, vz)

    if hasattr(fs, "use_inflow"):
        fs.use_inflow = enabled
    fluid_mod.show_viewport = enabled
    fluid_mod.show_render = enabled

    # Optional velocity sway keyframes
    sway_amp = float(params.get("sway_amp", 0.0))
    sway_freq = float(params.get("sway_freq", 0.0))
    vel_path = f'modifiers["{fluid_mod.name}"].flow_settings.velocity_coord'
    clear_fcurves_for_id(obj, data_path_prefix=vel_path)
    if enabled and sway_amp > 0.0 and sway_freq > 0.0:
        f_start = int(params.get("frame_start", scene.frame_start))
        f_end = int(params.get("frame_end", scene.frame_end))
        step = max(1, (f_end - f_start) // 20)
        for f in range(f_start, f_end + 1, step):
            vx = sway_amp * math.sin((f - f_start) * sway_freq)
            fs.velocity_coord = (vx, 0.0, vz)
            obj.keyframe_insert(data_path=vel_path, frame=f)
        set_interpolation_for_id(obj, "BEZIER", data_path_filter=vel_path)

    return {"id": mod_id, "type": "mantaflow_emitter", "target": obj.name, "enabled": enabled}


def build_or_update_volumetric_plasma_material(
    mat: bpy.types.Material,
    params: dict[str, Any],
    enabled: bool,
) -> None:
    nt = mat.node_tree
    if nt is None:
        mat.use_nodes = True
        nt = mat.node_tree

    existing_vol = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeVolumePrincipled"), None)
    existing_power = nt.nodes.get("EmissionPower") or nt.nodes.get("Ignition")
    existing_phase = nt.nodes.get("StriationPhase") or nt.nodes.get("Phase")

    emission_power = float(params.get("emission_power", 12.0))
    core_col = parse_color(params.get("core_color"), (0.55, 0.72, 1.0, 1.0))
    outer_col = parse_color(params.get("outer_color"), (0.25, 0.15, 0.9, 1.0))
    falloff = float(params.get("falloff", 0.65))
    striation_freq = float(params.get("striation_freq", 18.0))
    density = float(params.get("density", 0.12))

    if existing_vol is not None and existing_power is not None:
        # In-place non-destructive update of existing compatible plasma shader
        existing_vol.inputs["Density"].default_value = density if enabled else 0.0
        existing_vol.inputs["Color"].default_value = outer_col
        existing_vol.inputs["Emission Color"].default_value = core_col
        if "Weight" in existing_vol.inputs:
            existing_vol.inputs["Weight"].default_value = 1.0 if enabled else 0.0
        # Only update EmissionPower default_value if not driven
        ad = nt.animation_data
        power_path = f'nodes["{existing_power.name}"].outputs[0].default_value'
        is_driven = bool(ad and any(d.data_path == power_path for d in ad.drivers))
        if not is_driven:
            if "StudioPeakStrength" in nt.nodes:
                existing_power.outputs[0].default_value = 1.0 if enabled else 0.0
            else:
                existing_power.outputs[0].default_value = emission_power if enabled else 0.0
        if "StudioPeakStrength" in nt.nodes:
            nt.nodes["StudioPeakStrength"].inputs[1].default_value = emission_power
        if "StudioStriationFreq" in nt.nodes:
            nt.nodes["StudioStriationFreq"].inputs[1].default_value = striation_freq
        if "StudioEdgeFade" in nt.nodes:
            nt.nodes["StudioEdgeFade"].inputs[1].default_value = max(0.05, min(0.95, falloff))
        out = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeOutputMaterial"), None)
        if out is not None and "Volume" in out.inputs:
            if enabled:
                if not out.inputs["Volume"].is_linked:
                    nt.links.new(existing_vol.outputs["Volume"], out.inputs["Volume"])
            else:
                for lk in list(out.inputs["Volume"].links):
                    nt.links.remove(lk)
        return

    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    vol = nt.nodes.new("ShaderNodeVolumePrincipled")
    vol.inputs["Density"].default_value = density if enabled else 0.0
    vol.inputs["Anisotropy"].default_value = 0.28
    vol.inputs["Color"].default_value = outer_col
    vol.inputs["Emission Color"].default_value = core_col
    if "Weight" in vol.inputs:
        vol.inputs["Weight"].default_value = 1.0 if enabled else 0.0

    tex = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tex.outputs["Object"], sep.inputs["Vector"])

    # Radial squared r2 = x^2 + y^2
    mx = nt.nodes.new("ShaderNodeMath")
    mx.operation = "POWER"
    mx.inputs[1].default_value = 2.0
    my = nt.nodes.new("ShaderNodeMath")
    my.operation = "POWER"
    my.inputs[1].default_value = 2.0
    r2 = nt.nodes.new("ShaderNodeMath")
    r2.operation = "ADD"
    nt.links.new(sep.outputs["X"], mx.inputs[0])
    nt.links.new(sep.outputs["Y"], my.inputs[0])
    nt.links.new(mx.outputs["Value"], r2.inputs[0])
    nt.links.new(my.outputs["Value"], r2.inputs[1])

    edge_fade = nt.nodes.new("ShaderNodeMapRange")
    edge_fade.name = "StudioEdgeFade"
    edge_fade.clamp = True
    edge_fade.inputs["From Min"].default_value = max(0.05, min(0.95, falloff))
    edge_fade.inputs["From Max"].default_value = 1.0
    edge_fade.inputs["To Min"].default_value = 1.0
    edge_fade.inputs["To Max"].default_value = 0.0
    nt.links.new(r2.outputs["Value"], edge_fade.inputs["Value"])

    # Striation wave along Z
    mul_z = nt.nodes.new("ShaderNodeMath")
    mul_z.name = "StudioStriationFreq"
    mul_z.operation = "MULTIPLY"
    mul_z.inputs[1].default_value = striation_freq
    nt.links.new(sep.outputs["Z"], mul_z.inputs[0])

    phase_node = nt.nodes.new("ShaderNodeValue")
    phase_node.name = "StriationPhase"
    phase_node.label = "StriationPhase"
    phase_node.outputs[0].default_value = 0.0

    sub_phase = nt.nodes.new("ShaderNodeMath")
    sub_phase.operation = "SUBTRACT"
    nt.links.new(mul_z.outputs["Value"], sub_phase.inputs[0])
    nt.links.new(phase_node.outputs[0], sub_phase.inputs[1])

    sine = nt.nodes.new("ShaderNodeMath")
    sine.operation = "SINE"
    nt.links.new(sub_phase.outputs["Value"], sine.inputs[0])

    striation_map = nt.nodes.new("ShaderNodeMapRange")
    striation_map.clamp = True
    striation_map.inputs["From Min"].default_value = -1.0
    striation_map.inputs["From Max"].default_value = 1.0
    striation_map.inputs["To Min"].default_value = 0.35
    striation_map.inputs["To Max"].default_value = 1.0
    nt.links.new(sine.outputs["Value"], striation_map.inputs["Value"])

    mul_profile = nt.nodes.new("ShaderNodeMath")
    mul_profile.operation = "MULTIPLY"
    nt.links.new(edge_fade.outputs["Result"], mul_profile.inputs[0])
    nt.links.new(striation_map.outputs["Result"], mul_profile.inputs[1])

    power_node = nt.nodes.new("ShaderNodeValue")
    power_node.name = "EmissionPower"
    power_node.label = "EmissionPower"
    power_node.outputs[0].default_value = 1.0 if enabled else 0.0

    peak = nt.nodes.new("ShaderNodeMath")
    peak.name = "StudioPeakStrength"
    peak.operation = "MULTIPLY"
    peak.inputs[1].default_value = emission_power
    nt.links.new(power_node.outputs[0], peak.inputs[0])

    final_mul = nt.nodes.new("ShaderNodeMath")
    final_mul.operation = "MULTIPLY"
    nt.links.new(mul_profile.outputs["Value"], final_mul.inputs[0])
    nt.links.new(peak.outputs["Value"], final_mul.inputs[1])

    nt.links.new(final_mul.outputs["Value"], vol.inputs["Emission Strength"])
    if enabled:
        nt.links.new(vol.outputs["Volume"], out.inputs["Volume"])


def apply_volumetric_plasma(
    mod_cfg: dict[str, Any],
    scene: bpy.types.Scene,
    warnings: list[str],
) -> dict[str, Any]:
    mod_id = str(mod_cfg["id"])
    params = mod_cfg.get("params") or {}
    enabled = bool(mod_cfg.get("enabled", True))
    target_type = str(mod_cfg.get("target_type") or "material")
    target_name = mod_cfg.get("target_name") or f"Mat_StudioVolPlasma_{sanitize_id(mod_id)}"

    mat = None
    target_desc = target_name

    if target_type == "material" or (bpy.data.materials.get(target_name) is not None and target_type != "object"):
        mat = bpy.data.materials.get(target_name) or bpy.data.materials.new(target_name)
        mat.use_fake_user = True
        target_desc = mat.name
    else:
        obj = bpy.data.objects.get(target_name)
        if obj is None:
            obj = create_cylinder_object(target_name)
            link_object_to_collection(obj, ensure_collection("Studio_Physics", scene))
        elif obj.type != "MESH" or obj.data is None or not hasattr(obj.data, "materials"):
            raise BridgeError(
                f"volumetric_plasma object target '{obj.name}' must be a MESH with materials (got {obj.type})",
                code="INVALID_TARGET_TYPE",
                details={"module_id": mod_id, "target_name": obj.name, "object_type": obj.type},
            )
        obj.visible_shadow = False
        if obj.data and len(obj.data.materials) > 0 and obj.data.materials[0] is not None:
            mat = obj.data.materials[0]
        else:
            mat_name = f"Mat_StudioVolPlasma_{sanitize_id(mod_id)}"
            mat = bpy.data.materials.get(mat_name) or bpy.data.materials.new(mat_name)
            if obj.data:
                obj.data.materials.append(mat)
        target_desc = obj.name

    mat["_studio_module_id"] = mod_id
    build_or_update_volumetric_plasma_material(mat, params, enabled)
    return {"id": mod_id, "type": "volumetric_plasma", "target": target_desc, "material": mat.name, "enabled": enabled}


def apply_rigid_body(
    mod_cfg: dict[str, Any],
    scene: bpy.types.Scene,
    warnings: list[str],
) -> dict[str, Any]:
    mod_id = str(mod_cfg["id"])
    params = mod_cfg.get("params") or {}
    enabled = bool(mod_cfg.get("enabled", True))
    target_name = mod_cfg.get("target_name") or f"Studio_RigidBody_{sanitize_id(mod_id)}"

    obj = bpy.data.objects.get(target_name)
    if obj is None:
        loc = tuple(params.get("location", (0.0, 0.0, 2.0)))
        obj = create_cube_object(target_name, size=float(params.get("size", 0.35)), location=loc)
        link_object_to_collection(obj, ensure_collection("Studio_Physics", scene))
    elif obj.type != "MESH":
        raise BridgeError(
            f"rigid_body target '{target_name}' must be a MESH (got {obj.type})",
            code="INVALID_MODULE_TARGET",
        )

    if scene.rigidbody_world is None:
        bpy.ops.rigidbody.world_add()

    body_type = str(params.get("body_type", "ACTIVE")).upper()
    if body_type not in {"ACTIVE", "PASSIVE"}:
        body_type = "ACTIVE"

    if obj.rigid_body is None:
        select_only_object(obj)
        with bpy.context.temp_override(object=obj, active_object=obj, selected_objects=[obj]):
            bpy.ops.rigidbody.object_add(type=body_type)

    rb = obj.rigid_body
    rb.type = body_type
    rb.mass = max(0.001, float(params.get("mass", 1.0)))
    rb.friction = float(params.get("friction", 0.5))
    rb.restitution = float(params.get("restitution", 0.2))
    if params.get("collision_shape"):
        rb.collision_shape = str(params["collision_shape"]).upper()
    rb.enabled = enabled
    obj["_studio_module_id"] = mod_id

    return {"id": mod_id, "type": "rigid_body", "target": obj.name, "body_type": rb.type, "enabled": enabled}


def apply_force_field(
    mod_cfg: dict[str, Any],
    scene: bpy.types.Scene,
    warnings: list[str],
) -> dict[str, Any]:
    mod_id = str(mod_cfg["id"])
    params = mod_cfg.get("params") or {}
    enabled = bool(mod_cfg.get("enabled", True))
    target_name = mod_cfg.get("target_name") or f"Studio_ForceField_{sanitize_id(mod_id)}"

    obj = bpy.data.objects.get(target_name)
    if obj is None:
        obj = bpy.data.objects.new(target_name, None)
        obj.empty_display_type = "SPHERE"
        obj.empty_display_size = 0.3
        obj.location = tuple(params.get("location", (0.0, 0.0, 1.0)))
        link_object_to_collection(obj, ensure_collection("Studio_Physics", scene))

    field_type = str(params.get("field_type", "TURBULENCE")).upper()
    if obj.field is None or obj.field.type == "NONE":
        select_only_object(obj)
        with bpy.context.temp_override(object=obj, active_object=obj, selected_objects=[obj]):
            bpy.ops.object.forcefield_toggle()

    obj["_studio_module_id"] = mod_id
    obj["_studio_field_type"] = field_type
    if enabled:
        obj.field.type = field_type
        obj.field.strength = float(params.get("strength", 5.0))
        obj.field.flow = float(params.get("flow", 0.5))
        obj.field.noise = float(params.get("noise_amount", params.get("noise", 1.0)))
    else:
        obj.field.type = "NONE"
        obj.field.strength = 0.0

    return {"id": mod_id, "type": "force_field", "target": obj.name, "field_type": obj.field.type, "enabled": enabled}


def resolve_behavior_target(
    mod_cfg: dict[str, Any],
    scene: bpy.types.Scene,
    warnings: list[str],
) -> tuple[Any, str, int, float, str]:
    params = mod_cfg.get("params") or {}
    mod_type = str(mod_cfg["type"])
    target_type = str(mod_cfg.get("target_type") or "").lower()
    target_name = str(
        params.get("target_material")
        or params.get("target_object")
        or mod_cfg.get("target_name")
        or ""
    )
    prop_raw = str(params.get("target_property") or "").strip()

    # Check material target first when explicitly material or material-named
    is_material_target = target_type == "material" or (
        bool(params.get("target_material")) and not params.get("target_object")
    )
    mat = None
    if is_material_target:
        mat = bpy.data.materials.get(target_name) if target_name else None
        if mat is None:
            raise BridgeError(
                f"Target material '{target_name}' not found for behavior module '{mod_cfg.get('id')}'",
                code="TARGET_MATERIAL_NOT_FOUND",
                details={"module_id": mod_cfg.get("id"), "target_name": target_name},
            )
    elif target_type != "object" and bpy.data.materials.get(target_name) and not bpy.data.objects.get(target_name):
        mat = bpy.data.materials.get(target_name)

    if mat is not None:
        nt = mat.node_tree
        if nt is None:
            mat.use_nodes = True
            nt = mat.node_tree
        default_node_name = "StriationPhase" if mod_type == "behavior_plume_scroll" else "EmissionPower"
        node_name = prop_raw or default_node_name
        val_node = nt.nodes.get(node_name)
        if val_node is None and mod_type == "behavior_plume_scroll":
            val_node = nt.nodes.get("PlumePhase") or nt.nodes.get("StriationPhase") or nt.nodes.get("Phase")
        if val_node is None and prop_raw == "":
            val_node = nt.nodes.get("EmissionPower") or nt.nodes.get("Ignition")

        if val_node is not None:
            if len(val_node.outputs) == 0 or not hasattr(val_node.outputs[0], "default_value"):
                raise BridgeError(
                    f"Target node '{val_node.name}' on material '{mat.name}' does not expose a drivable value socket",
                    code="INVALID_TARGET_PROPERTY",
                    details={"material": mat.name, "node": val_node.name, "property": prop_raw},
                )
            sock = val_node.outputs[0]
            try:
                cur = float(sock.default_value)
            except (TypeError, ValueError) as exc:
                raise BridgeError(
                    f"Target node '{val_node.name}' output socket on material '{mat.name}' is not scalar numeric",
                    code="INVALID_TARGET_PROPERTY",
                    details={"material": mat.name, "node": val_node.name, "property": prop_raw},
                ) from exc
            return (nt, f'nodes["{val_node.name}"].outputs[0].default_value', -1, cur, f"material:{mat.name}.{val_node.name}")

        # Fallback to Principled BSDF / Volume Principled Emission Strength
        bsdf = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeBsdfPrincipled"), None)
        if bsdf is not None and "Emission Strength" in bsdf.inputs and hasattr(bsdf.inputs["Emission Strength"], "default_value"):
            cur = float(bsdf.inputs["Emission Strength"].default_value)
            return (nt, f'nodes["{bsdf.name}"].inputs["Emission Strength"].default_value', -1, cur, f"material:{mat.name}.EmissionStrength")
        vol = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeVolumePrincipled"), None)
        if vol is not None and "Emission Strength" in vol.inputs and hasattr(vol.inputs["Emission Strength"], "default_value"):
            cur = float(vol.inputs["Emission Strength"].default_value)
            return (nt, f'nodes["{vol.name}"].inputs["Emission Strength"].default_value', -1, cur, f"material:{mat.name}.EmissionStrength")

        # Create named ShaderNodeValue cleanly if none matched
        vnode = nt.nodes.new("ShaderNodeValue")
        vnode.name = node_name
        vnode.label = node_name
        vnode.outputs[0].default_value = 1.0
        return (nt, f'nodes["{vnode.name}"].outputs[0].default_value', -1, 1.0, f"material:{mat.name}.{vnode.name}")

    # Object / Light target
    obj = bpy.data.objects.get(target_name) if target_name else None
    if obj is None:
        fallback_name = target_name or f"Studio_BehaviorTarget_{sanitize_id(mod_cfg['id'])}"
        obj = bpy.data.objects.new(fallback_name, None)
        obj.empty_display_type = "PLAIN_AXES"
        link_object_to_collection(obj, ensure_collection("Studio_Rig", scene))
        warnings.append(f"Created fallback Empty '{fallback_name}' for behavior module '{mod_cfg['id']}'")

    if obj.type == "LIGHT" and prop_raw in {"", "energy", "data.energy"}:
        return (obj.data, "energy", -1, float(obj.data.energy), f"light:{obj.name}.energy")

    # Parse transform or custom prop
    axis_map = {"x": 0, "y": 1, "z": 2, "0": 0, "1": 1, "2": 2}
    if prop_raw == "" and mod_type == "behavior_pivot":
        prop_raw = "rotation_euler.z"
    elif prop_raw == "":
        prop_raw = "location.z" if mod_type == "behavior_oscillate" else '["studio_value"]'

    m = re.match(r"^(location|rotation_euler|scale)(?:\.([xyz])|\[([012])\])?$", prop_raw)
    if m:
        dpath = m.group(1)
        ax_tok = m.group(2) or m.group(3)
        idx = axis_map.get(ax_tok, 2 if dpath == "rotation_euler" else 0)
        cur = float(getattr(obj, dpath)[idx])
        return (obj, dpath, idx, cur, f"object:{obj.name}.{dpath}[{idx}]")

    if prop_raw == "hide_render":
        return (obj, "hide_render", -1, float(obj.hide_render), f"object:{obj.name}.hide_render")

    # Custom property on object
    cname = prop_raw.strip()
    if cname.startswith('["') and cname.endswith('"]'):
        cname = cname[2:-2]
    if cname not in obj:
        obj[cname] = 1.0
    return (obj, f'["{cname}"]', -1, float(obj[cname]), f'object:{obj.name}["{cname}"]')


def describe_driver_struct(struct: Any) -> tuple[str, str]:
    if isinstance(struct, bpy.types.Object):
        return ("object", struct.name)
    if isinstance(struct, bpy.types.Light):
        return ("light_data", struct.name)
    for mat in bpy.data.materials:
        if mat.node_tree == struct:
            return ("material", mat.name)
    return ("unknown", getattr(struct, "name", ""))


def resolve_driver_reg_struct(entry: dict[str, Any]) -> Any | None:
    kind = str(entry.get("struct_kind") or "")
    sname = str(entry.get("struct_name") or "")
    if kind == "object" and sname:
        return bpy.data.objects.get(sname)
    if kind == "light_data" and sname:
        return bpy.data.lights.get(sname)
    if kind == "material" and sname:
        mat = bpy.data.materials.get(sname)
        return mat.node_tree if mat else None

    target = str(entry.get("target") or "")
    if target.startswith("material:"):
        rest = target[len("material:") :]
        for mat in sorted(bpy.data.materials, key=lambda m: len(m.name), reverse=True):
            if rest.startswith(mat.name + "."):
                return mat.node_tree
    elif target.startswith("light:"):
        rest = target[len("light:") :]
        for obj in sorted(bpy.data.objects, key=lambda o: len(o.name), reverse=True):
            if rest.startswith(obj.name + "."):
                return obj.data
    elif target.startswith("object:"):
        rest = target[len("object:") :]
        for obj in sorted(bpy.data.objects, key=lambda o: len(o.name), reverse=True):
            if rest == obj.name or rest.startswith(obj.name + ".") or rest.startswith(obj.name + "["):
                return obj
    return None


def apply_behavior_module(
    mod_cfg: dict[str, Any],
    scene: bpy.types.Scene,
    warnings: list[str],
) -> dict[str, Any]:
    mod_id = str(mod_cfg["id"])
    mod_type = str(mod_cfg["type"])
    params = mod_cfg.get("params") or {}
    enabled = bool(mod_cfg.get("enabled", True))

    rig = ensure_cue_rig(scene)
    cue_prop = str(params.get("cue_name") or f"cue_{sanitize_id(mod_id)}")

    # Preserve existing animated value if Studio_Cue_Rig already has an fcurve for this cue_prop
    cue_data_path = f'["{cue_prop}"]'
    has_cue_fcurve = any(fc.data_path == cue_data_path for fc in iter_fcurves_for_id(rig))
    if cue_prop not in rig:
        rig[cue_prop] = 1.0 if enabled else 0.0
    elif not enabled:
        rig[cue_prop] = 0.0
    elif not has_cue_fcurve:
        rig[cue_prop] = 1.0

    struct, data_path, idx, current_val, target_desc = resolve_behavior_target(mod_cfg, scene, warnings)

    # Clean up previous driver registered for this module_id if disabled or target moved
    driver_reg_raw = rig.get("_studio_drivers", "{}")
    try:
        driver_reg = json.loads(driver_reg_raw) if isinstance(driver_reg_raw, str) else {}
    except json.JSONDecodeError:
        driver_reg = {}

    prev_entry = driver_reg.get(mod_id) if isinstance(driver_reg.get(mod_id), dict) else None

    if not enabled:
        if prev_entry is not None:
            prev_struct = resolve_driver_reg_struct(prev_entry)
            if prev_struct is not None:
                clear_matching_driver(
                    prev_struct,
                    str(prev_entry.get("data_path") or ""),
                    int(prev_entry.get("array_index", -1)),
                )
        clear_matching_driver(struct, data_path, idx)
        rig[cue_prop] = 0.0
        driver_reg.pop(mod_id, None)
        rig["_studio_drivers"] = json.dumps(driver_reg)
        return {
            "id": mod_id,
            "type": mod_type,
            "target": target_desc,
            "cue_prop": cue_prop,
            "enabled": False,
        }

    same_target = (
        prev_entry is not None
        and prev_entry.get("target") == target_desc
        and prev_entry.get("data_path") == data_path
        and int(prev_entry.get("array_index", -1)) == int(idx)
    )
    if prev_entry is not None and not same_target:
        prev_struct = resolve_driver_reg_struct(prev_entry)
        if prev_struct is not None:
            clear_matching_driver(
                prev_struct,
                str(prev_entry.get("data_path") or ""),
                int(prev_entry.get("array_index", -1)),
            )

    fs = float(params.get("frame_start", scene.frame_start))
    fe = float(params.get("frame_end", scene.frame_end))
    dur = max(1.0, fe - fs)
    amp = float(params.get("amplitude", 1.0))
    freq = float(params.get("frequency", 0.5))
    seed = float(params.get("seed", 0.0))
    easing = str(params.get("easing", "BEZIER")).upper()

    # Keep stable base value across idempotent re-applies on the same target
    if "base_value" in params and params["base_value"] is not None:
        base = float(params["base_value"])
    elif same_target and "base" in prev_entry:
        base = float(prev_entry["base"])
    else:
        base = float(current_val)

    if mod_type == "behavior_flicker":
        expr = f"{base} + {amp} * k * (0.65 * sin(frame * {freq} + {seed}) + 0.35 * cos(frame * {freq} * 1.73 + {seed}))"
    elif mod_type == "behavior_oscillate":
        expr = f"{base} + {amp} * k * sin((frame - {fs}) * {freq} + {seed})"
    elif mod_type == "behavior_spark_burst":
        expr = f"{amp} * k * abs(sin(frame * {freq} + {seed})) * (1.0 if (frame >= {fs} and frame <= {fe}) else 0.0)"
    elif mod_type == "behavior_plume_scroll":
        expr = f"{base} + {amp} * k * ((frame - {fs}) * {freq})"
    elif mod_type in {"behavior_pivot", "behavior_power_ramp"}:
        t_expr = f"max(0.0, min(1.0, (frame - {fs}) / {dur}))"
        if easing in {"BEZIER", "SMOOTHSTEP", "AUTO_CLAMPED"}:
            s_expr = f"(({t_expr})*({t_expr})*(3.0 - 2.0*({t_expr})))"
        else:
            s_expr = t_expr
        expr = f"{base} + {amp} * k * {s_expr}"
    else:
        raise BridgeError(f"Unsupported behavior type: {mod_type}", code="UNKNOWN_MODULE_TYPE")

    add_scripted_driver(
        struct,
        data_path,
        expr,
        [("k", rig, f'["{cue_prop}"]')],
        array_index=idx,
    )

    struct_kind, struct_name = describe_driver_struct(struct)
    driver_reg[mod_id] = {
        "target": target_desc,
        "struct_kind": struct_kind,
        "struct_name": struct_name,
        "data_path": data_path,
        "array_index": idx,
        "base": base,
        "cue_prop": cue_prop,
    }
    rig["_studio_drivers"] = json.dumps(driver_reg)

    return {
        "id": mod_id,
        "type": mod_type,
        "target": target_desc,
        "cue_prop": cue_prop,
        "expression": expr,
        "enabled": True,
    }


def apply_optics_borosilicate(
    mod_cfg: dict[str, Any],
    scene: bpy.types.Scene,
    warnings: list[str],
) -> dict[str, Any]:
    mod_id = str(mod_cfg["id"])
    params = mod_cfg.get("params") or {}
    enabled = bool(mod_cfg.get("enabled", True))
    target_type = str(mod_cfg.get("target_type") or "material").lower()
    target_name = mod_cfg.get("target_name") or "Mat_Studio_Borosilicate"

    ior = float(params.get("ior", 1.47))
    wall_thickness = float(params.get("wall_thickness", 0.0025))
    roughness = float(params.get("roughness", 0.025))
    coat_weight = float(params.get("coat_weight", 0.35))

    obj = bpy.data.objects.get(target_name) if target_type == "object" else None
    if target_type == "object" and obj is None:
        outer_r = float(params.get("outer_radius", 0.024))
        obj = create_cylinder_object(target_name, radius=outer_r, depth=float(params.get("length", 0.45)))
        link_object_to_collection(obj, ensure_collection("Studio_Optics", scene))

    if obj is not None:
        if obj.type != "MESH" or obj.data is None or not hasattr(obj.data, "materials"):
            raise BridgeError(
                f"optics_borosilicate object target '{obj.name}' must be a MESH with materials (got {obj.type})",
                code="INVALID_TARGET_TYPE",
                details={"module_id": mod_id, "target_name": obj.name, "object_type": obj.type},
            )
        mat_name = f"Mat_Studio_Borosilicate_{sanitize_id(mod_id)}"
        if obj.data and len(obj.data.materials) > 0 and obj.data.materials[0] is not None:
            mat = obj.data.materials[0]
        else:
            mat = bpy.data.materials.get(mat_name) or bpy.data.materials.new(mat_name)
            if obj.data:
                obj.data.materials.append(mat)
    else:
        mat = bpy.data.materials.get(target_name) or bpy.data.materials.new(target_name)
        mat.use_fake_user = True

    nt = mat.node_tree
    if nt is None:
        mat.use_nodes = True
        nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")

    bsdf.inputs["Base Color"].default_value = (0.97, 0.985, 1.0, 1.0)
    bsdf.inputs["IOR"].default_value = ior
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Transmission Weight"].default_value = 1.0 if enabled else 0.0
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
    if "Coat IOR" in bsdf.inputs:
        bsdf.inputs["Coat IOR"].default_value = 1.50
    if "Coat Roughness" in bsdf.inputs:
        bsdf.inputs["Coat Roughness"].default_value = 0.02

    if enabled:
        mix = nt.nodes.new("ShaderNodeMixShader")
        transp = nt.nodes.new("ShaderNodeBsdfTransparent")
        lp = nt.nodes.new("ShaderNodeLightPath")
        mul = nt.nodes.new("ShaderNodeMath")
        mul.operation = "MULTIPLY"
        mul.inputs[1].default_value = 0.88

        nt.links.new(lp.outputs["Is Shadow Ray"], mul.inputs[0])
        nt.links.new(mul.outputs["Value"], mix.inputs["Fac"])
        nt.links.new(bsdf.outputs["BSDF"], mix.inputs[1])
        nt.links.new(transp.outputs["BSDF"], mix.inputs[2])
        nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    else:
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    mat["_studio_module_id"] = mod_id

    if obj is not None and wall_thickness > 0.0:
        sol = next((m for m in obj.modifiers if m.type == "SOLIDIFY"), None)
        if sol is None:
            sol = obj.modifiers.new(name="Studio_Solidify", type="SOLIDIFY")
        sol.thickness = wall_thickness
        sol.offset = 1.0
        sol.show_viewport = enabled
        sol.show_render = enabled

    return {
        "id": mod_id,
        "type": "optics_borosilicate",
        "target": obj.name if obj else mat.name,
        "material": mat.name,
        "ior": ior,
        "enabled": enabled,
    }


def apply_optics_glare(
    mod_cfg: dict[str, Any],
    scene: bpy.types.Scene,
    warnings: list[str],
) -> dict[str, Any]:
    mod_id = str(mod_cfg["id"])
    params = mod_cfg.get("params") or {}
    enabled = bool(mod_cfg.get("enabled", True))

    threshold = float(params.get("threshold", 1.05))
    strength = float(params.get("strength", params.get("mix", 0.48)))
    raw_size = float(params.get("size", 0.62))
    norm_size = min(1.0, max(0.0, raw_size / 9.0)) if raw_size > 1.0 else min(1.0, max(0.0, raw_size))
    quality = str(params.get("quality", "High"))
    glare_type = str(params.get("glare_type", "Fog Glow"))

    # Use Blender 5.3 scene.compositor_effects
    eff = next((e for e in scene.compositor_effects if e.name == "Studio_Glare"), None)
    if eff is None:
        eff = scene.compositor_effects.new("Studio_Glare")

    nt = bpy.data.node_groups.get("StudioComp_Glare")
    if nt is None:
        nt = bpy.data.node_groups.new("StudioComp_Glare", "CompositorNodeTree")
    nt.nodes.clear()
    # Ensure Image output socket exists on nt.interface
    has_out_sock = any(
        item.item_type == "SOCKET" and item.in_out == "OUTPUT" and item.name == "Image"
        for item in nt.interface.items_tree
    )
    if not has_out_sock:
        nt.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")

    rl = nt.nodes.new("CompositorNodeRLayers")
    glare = nt.nodes.new("CompositorNodeGlare")
    out = nt.nodes.new("NodeGroupOutput")

    glare.inputs["Type"].default_value = glare_type
    glare.inputs["Quality"].default_value = quality
    glare.inputs["Threshold"].default_value = threshold
    glare.inputs["Strength"].default_value = strength
    glare.inputs["Size"].default_value = norm_size

    nt.links.new(rl.outputs["Image"], glare.inputs["Image"])
    nt.links.new(glare.outputs["Image"], out.inputs["Image"])

    eff.node_group = nt
    eff.enable_for_render = enabled
    eff.enable_for_preview = enabled
    eff.is_active = enabled
    scene.render.use_compositing = True

    return {
        "id": mod_id,
        "type": "optics_glare",
        "effect": eff.name,
        "threshold": threshold,
        "strength": strength,
        "size": norm_size,
        "enabled": enabled,
    }


def action_apply_modules(params: dict[str, Any]) -> dict[str, Any]:
    work_p = ensure_and_open_work_blend(
        params.get("work_blend"),
        params.get("base_blend"),
        require_blend=True,
    )
    assert work_p is not None
    scene = bpy.context.scene

    raw_cache_root = params.get("cache_root")
    cache_root = resolve_path(raw_cache_root) if raw_cache_root else work_p.parent
    assert cache_root is not None
    assert_not_preserved(cache_root, "cache_root")

    modules = params.get("modules") or []
    if not isinstance(modules, list):
        raise BridgeError("modules must be a list", code="INVALID_MODULES")

    warnings: list[str] = []
    applied: list[dict[str, Any]] = []

    for mod_cfg in modules:
        mtype = str(mod_cfg.get("type") or "")
        if mtype == "mantaflow_domain":
            applied.append(apply_mantaflow_domain(mod_cfg, scene, cache_root, warnings))
        elif mtype == "mantaflow_emitter":
            applied.append(apply_mantaflow_emitter(mod_cfg, scene, warnings))
        elif mtype == "volumetric_plasma":
            applied.append(apply_volumetric_plasma(mod_cfg, scene, warnings))
        elif mtype == "rigid_body":
            applied.append(apply_rigid_body(mod_cfg, scene, warnings))
        elif mtype == "force_field":
            applied.append(apply_force_field(mod_cfg, scene, warnings))
        elif mtype in {
            "behavior_flicker",
            "behavior_oscillate",
            "behavior_spark_burst",
            "behavior_plume_scroll",
            "behavior_pivot",
            "behavior_power_ramp",
        }:
            applied.append(apply_behavior_module(mod_cfg, scene, warnings))
        elif mtype == "optics_borosilicate":
            applied.append(apply_optics_borosilicate(mod_cfg, scene, warnings))
        elif mtype == "optics_glare":
            applied.append(apply_optics_glare(mod_cfg, scene, warnings))
        else:
            raise BridgeError(f"Unsupported module type: '{mtype}'", code="UNKNOWN_MODULE_TYPE")

    work_p.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(work_p))

    return {
        "ok": True,
        "work_blend": str(work_p),
        "applied_modules": applied,
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# Action 3: bake_modules
# ---------------------------------------------------------------------------

def action_bake_modules(params: dict[str, Any]) -> dict[str, Any]:
    work_p = ensure_and_open_work_blend(
        params.get("work_blend"),
        params.get("base_blend"),
        require_blend=True,
    )
    assert work_p is not None
    scene = bpy.context.scene

    raw_cache_root = params.get("cache_root")
    cache_root = resolve_path(raw_cache_root) if raw_cache_root else work_p.parent
    assert cache_root is not None
    assert_not_preserved(cache_root, "cache_root")

    filter_ids = set(params.get("module_ids") or [])

    # Collect fluid domains
    domain_entries: list[tuple[str, bpy.types.Object, bpy.types.Modifier]] = []
    for obj in bpy.data.objects:
        for mod in obj.modifiers:
            if mod.type == "FLUID" and mod.fluid_type == "DOMAIN" and mod.domain_settings:
                mid = str(obj.get("_studio_module_id") or sanitize_id(obj.name))
                if not filter_ids or mid in filter_ids or obj.name in filter_ids:
                    domain_entries.append((mid, obj, mod))

    has_rb_world = scene.rigidbody_world is not None and any(o.rigid_body is not None for o in bpy.data.objects)
    bake_rb = False
    if has_rb_world:
        if not filter_ids:
            bake_rb = True
        else:
            for o in bpy.data.objects:
                if o.rigid_body is not None:
                    mid = str(o.get("_studio_module_id") or sanitize_id(o.name))
                    if mid in filter_ids or o.name in filter_ids:
                        bake_rb = True
                        break

    total_steps = len(domain_entries) + (1 if bake_rb else 0)
    if total_steps == 0:
        raise BridgeError(
            "No matching Mantaflow domain or Rigid Body physics targets found to bake",
            code="NO_BAKE_TARGETS",
            details={"module_ids": sorted(filter_ids)},
        )

    baked_modules: list[dict[str, Any]] = []
    step_idx = 0

    for mid, dom_obj, fluid_mod in domain_entries:
        step_idx += 1
        ds = fluid_mod.domain_settings
        cdir = (cache_root / f"cache_{sanitize_id(mid)}").resolve()
        assert_not_preserved(cdir, f"bake_cache_dir:{mid}")
        cdir.mkdir(parents=True, exist_ok=True)

        ds.cache_directory = str(cdir)
        ds.cache_type = "ALL"
        ds.cache_data_format = "OPENVDB"

        emit_progress(step_idx - 1, total_steps, "steps", f"baking_fluid:{dom_obj.name}")
        select_only_object(dom_obj)
        with bpy.context.temp_override(object=dom_obj, active_object=dom_obj, selected_objects=[dom_obj]):
            try:
                bpy.ops.fluid.free_all()
            except Exception:
                pass
            res = bpy.ops.fluid.bake_all()
            if "FINISHED" not in res:
                raise BridgeError(
                    f"fluid.bake_all() did not finish cleanly for {dom_obj.name}: {res}",
                    code="FLUID_BAKE_FAILED",
                )

        vdb_files = sorted((cdir / "data").glob("*.vdb")) if (cdir / "data").exists() else []
        if not vdb_files and not ds.has_cache_baked_data:
            raise BridgeError(
                f"Mantaflow bake produced no .vdb cache files in {cdir}",
                code="FLUID_BAKE_EMPTY",
            )

        baked_modules.append(
            {
                "id": mid,
                "type": "mantaflow_domain",
                "object": dom_obj.name,
                "cache_dir": str(cdir),
                "frame_start": int(ds.cache_frame_start),
                "frame_end": int(ds.cache_frame_end),
                "vdb_count": len(vdb_files),
                "status": "baked",
            }
        )
        emit_progress(step_idx, total_steps, "steps", f"baked_fluid:{dom_obj.name}")

    if bake_rb and scene.rigidbody_world is not None:
        step_idx += 1
        emit_progress(step_idx - 1, total_steps, "steps", "baking_rigid_body")
        pc = scene.rigidbody_world.point_cache
        pc.frame_start = int(scene.frame_start)
        pc.frame_end = int(scene.frame_end)
        bpy.ops.ptcache.free_bake_all()
        res = bpy.ops.ptcache.bake_all(bake=True)
        if "FINISHED" not in res:
            raise BridgeError(
                f"ptcache.bake_all() failed: {res}",
                code="PTCACHE_BAKE_FAILED",
            )
        rb_ids = [
            str(o.get("_studio_module_id") or o.name)
            for o in bpy.data.objects
            if o.rigid_body is not None
        ]
        baked_modules.append(
            {
                "id": rb_ids[0] if len(rb_ids) == 1 else "rigid_body_world",
                "type": "rigid_body",
                "objects": rb_ids,
                "cache_dir": None,
                "frame_start": int(pc.frame_start),
                "frame_end": int(pc.frame_end),
                "is_baked": bool(pc.is_baked),
                "status": "baked",
            }
        )
        emit_progress(step_idx, total_steps, "steps", "baked_rigid_body")

    bpy.ops.wm.save_as_mainfile(filepath=str(work_p))

    return {
        "ok": True,
        "work_blend": str(work_p),
        "baked_modules": baked_modules,
    }


# ---------------------------------------------------------------------------
# Action 4: sync_beats
# ---------------------------------------------------------------------------

def ensure_beat_camera(
    cam_name: str,
    scene: bpy.types.Scene,
    rig_col: bpy.types.Collection,
) -> tuple[bpy.types.Object, bpy.types.Object, bpy.types.Object]:
    cam_obj = bpy.data.objects.get(cam_name)
    if cam_obj is None:
        cam_data = bpy.data.cameras.new(cam_name)
        cam_obj = bpy.data.objects.new(cam_name, cam_data)
        link_object_to_collection(cam_obj, rig_col)
    elif cam_obj.type != "CAMERA":
        raise BridgeError(
            f"Object '{cam_name}' exists and is not a CAMERA (got {cam_obj.type})",
            code="INVALID_CAMERA_OBJECT",
        )
    return cam_obj, cam_obj.data, cam_obj


def ensure_empty(name: str, rig_col: bpy.types.Collection, display_type="PLAIN_AXES") -> bpy.types.Object:
    obj = bpy.data.objects.get(name)
    if obj is None:
        obj = bpy.data.objects.new(name, None)
        obj.empty_display_type = display_type
        obj.empty_display_size = 0.15
        link_object_to_collection(obj, rig_col)
    return obj


def extract_beat_keyframes(beat: dict[str, Any]) -> list[dict[str, Any]]:
    motion = beat.get("camera_motion") or {}
    fs = int(beat.get("frame_start", 1))
    fe = int(beat.get("frame_end", fs))
    raw_kfs = motion.get("keyframes")

    if isinstance(raw_kfs, list) and len(raw_kfs) > 0:
        out = []
        default_fstop = float(motion.get("fstop", beat.get("fstop", 4.0)))
        default_lens = float(motion.get("lens_start_mm", beat.get("lens_mm", 50.0)))
        for kf in raw_kfs:
            f = int(kf.get("frame", fs))
            loc = kf.get("location") or kf.get("cam_loc") or kf.get("camera_loc") or motion.get("start_loc") or [0.0, -3.0, 1.0]
            tloc = kf.get("target") or kf.get("target_loc") or kf.get("tgt_loc") or motion.get("target_start") or [0.0, 0.0, 0.5]
            floc = kf.get("focus") or kf.get("focus_loc") or tloc
            lens = float(kf.get("lens_mm", kf.get("lens", default_lens)))
            fstop = float(kf.get("fstop", kf.get("aperture_fstop", default_fstop)))
            out.append(
                {
                    "frame": f,
                    "location": [float(v) for v in loc[:3]],
                    "target": [float(v) for v in tloc[:3]],
                    "focus": [float(v) for v in floc[:3]],
                    "lens_mm": lens,
                    "fstop": fstop,
                }
            )
        return sorted(out, key=lambda k: k["frame"])

    start_loc = motion.get("start_loc") or beat.get("cam_start") or [0.0, -3.0, 1.0]
    end_loc = motion.get("end_loc") or beat.get("cam_end") or start_loc
    tgt_start = motion.get("target_start") or beat.get("target_start") or [0.0, 0.0, 0.5]
    tgt_end = motion.get("target_end") or beat.get("target_end") or tgt_start
    foc_start = motion.get("focus_start") or beat.get("focus_start") or tgt_start
    foc_end = motion.get("focus_end") or beat.get("focus_end") or tgt_end
    lens_start = float(motion.get("lens_start_mm", beat.get("lens_mm", 50.0)))
    lens_end = float(motion.get("lens_end_mm", lens_start))
    fstop = float(motion.get("fstop", beat.get("fstop", 4.0)))

    kfs = [
        {
            "frame": fs,
            "location": [float(v) for v in start_loc[:3]],
            "target": [float(v) for v in tgt_start[:3]],
            "focus": [float(v) for v in foc_start[:3]],
            "lens_mm": lens_start,
            "fstop": fstop,
        }
    ]
    if fe > fs:
        kfs.append(
            {
                "frame": fe,
                "location": [float(v) for v in end_loc[:3]],
                "target": [float(v) for v in tgt_end[:3]],
                "focus": [float(v) for v in foc_end[:3]],
                "lens_mm": lens_end,
                "fstop": fstop,
            }
        )
    return kfs


def action_sync_beats(params: dict[str, Any]) -> dict[str, Any]:
    work_p = ensure_and_open_work_blend(
        params.get("work_blend"),
        params.get("base_blend"),
        require_blend=True,
    )
    assert work_p is not None
    scene = bpy.context.scene

    beats_doc = params.get("beats_doc")
    if not isinstance(beats_doc, dict) or not isinstance(beats_doc.get("beats"), list):
        raise BridgeError("sync_beats requires beats_doc with a 'beats' list", code="INVALID_BEATS_DOC")

    beats = sorted(
        beats_doc["beats"],
        key=lambda b: (int(b.get("frame_start", 1)), int(b.get("order", 0))),
    )
    if not beats:
        raise BridgeError("beats_doc.beats cannot be empty", code="EMPTY_BEATS")

    fps = int(beats_doc.get("fps", scene.render.fps or 24))
    scene.render.fps = fps
    f_min = min(int(b.get("frame_start", 1)) for b in beats)
    f_max = max(int(b.get("frame_end", b.get("frame_start", 1))) for b in beats)
    scene.frame_start = int(beats_doc.get("frame_start", f_min))
    scene.frame_end = int(beats_doc.get("frame_end", f_max))

    rig_col = ensure_collection("Studio_Camera_Rig", scene)

    # Identify all beat cameras, targets, focus empties and clear prior keyframes ONCE
    cam_cache: dict[str, tuple[bpy.types.Object, bpy.types.Camera]] = {}
    empty_cleared: set[str] = set()

    for beat in beats:
        cam_name = str(beat.get("camera") or f"Cam_{sanitize_id(beat.get('id', 'beat'))}")
        if cam_name not in cam_cache:
            cam_obj, cam_data, _ = ensure_beat_camera(cam_name, scene, rig_col)
            clear_fcurves_for_id(cam_obj)
            clear_fcurves_for_id(cam_data)
            cam_cache[cam_name] = (cam_obj, cam_data)

        motion = beat.get("camera_motion") or {}
        tgt_name = str(motion.get("target_object") or f"Tgt_{cam_name}")
        focus_name = str(motion.get("focus_object") or f"Focus_{cam_name}")
        for ename, dtype in ((tgt_name, "PLAIN_AXES"), (focus_name, "SPHERE")):
            eobj = ensure_empty(ename, rig_col, display_type=dtype)
            if ename not in empty_cleared:
                clear_fcurves_for_id(eobj)
                empty_cleared.add(ename)

    # Clear and rebuild timeline markers
    for m in list(scene.timeline_markers):
        scene.timeline_markers.remove(m)

    synced_cameras: list[str] = []
    markers_out: list[dict[str, Any]] = []

    for idx, beat in enumerate(beats):
        beat_id = str(beat.get("id") or f"beat_{idx + 1}")
        cam_name = str(beat.get("camera") or f"Cam_{sanitize_id(beat_id)}")
        cam_obj, cam_data = cam_cache[cam_name]
        motion = beat.get("camera_motion") or {}

        tgt_name = str(motion.get("target_object") or f"Tgt_{cam_name}")
        focus_name = str(motion.get("focus_object") or f"Focus_{cam_name}")
        tgt_obj = bpy.data.objects[tgt_name]
        focus_obj = bpy.data.objects[focus_name]

        # Ensure TRACK_TO constraint
        track_con = next((c for c in cam_obj.constraints if c.type == "TRACK_TO"), None)
        if track_con is None:
            track_con = cam_obj.constraints.new(type="TRACK_TO")
        track_con.target = tgt_obj
        track_con.track_axis = "TRACK_NEGATIVE_Z"
        track_con.up_axis = "UP_Y"

        # Configure DOF
        cam_data.dof.use_dof = True
        cam_data.dof.focus_object = focus_obj
        cam_data.dof.aperture_blades = 7

        kfs = extract_beat_keyframes(beat)
        for kf in kfs:
            f = int(kf["frame"])
            cam_obj.location = kf["location"]
            cam_obj.keyframe_insert(data_path="location", frame=f)

            tgt_obj.location = kf["target"]
            tgt_obj.keyframe_insert(data_path="location", frame=f)

            focus_obj.location = kf["focus"]
            focus_obj.keyframe_insert(data_path="location", frame=f)

            cam_data.lens = kf["lens_mm"]
            cam_data.keyframe_insert(data_path="lens", frame=f)

            cam_data.dof.aperture_fstop = kf["fstop"]
            cam_data.dof.keyframe_insert(data_path="aperture_fstop", frame=f)

        interp = str(beat.get("interpolation", "BEZIER")).upper()
        f_range = (float(kfs[0]["frame"]), float(kfs[-1]["frame"]))
        for id_item in (cam_obj, cam_data, tgt_obj, focus_obj):
            set_interpolation_for_id(id_item, interp, frame_range=f_range)

        fs = int(beat.get("frame_start", kfs[0]["frame"]))
        marker = scene.timeline_markers.new(beat_id, frame=fs)
        marker.camera = cam_obj
        markers_out.append({"name": marker.name, "frame": int(marker.frame), "camera": cam_obj.name})
        if cam_obj.name not in synced_cameras:
            synced_cameras.append(cam_obj.name)

    scene.camera = cam_cache[str(beats[0].get("camera") or f"Cam_{sanitize_id(beats[0].get('id', 'beat_1'))}")][0]

    # Sync physics_cues onto Studio_Cue_Rig
    rig = ensure_cue_rig(scene)
    cue_props_seen: set[str] = set()
    cue_entries: list[tuple[str, dict[str, Any]]] = []

    for beat in beats:
        for cue in beat.get("physics_cues") or []:
            cue_prop = cue.get("cue_name")
            if not cue_prop and cue.get("module_id"):
                cue_prop = f"cue_{sanitize_id(str(cue['module_id']))}"
            if not cue_prop:
                continue
            cue_props_seen.add(cue_prop)
            cue_entries.append((cue_prop, cue))

    for cue_prop in cue_props_seen:
        clear_fcurves_for_id(rig, data_path_prefix=f'["{cue_prop}"]')

    for cue_prop, cue in cue_entries:
        cfs = int(cue.get("frame_start", scene.frame_start))
        cfe = int(cue.get("frame_end", cfs))
        i_start = float(cue.get("intensity_start", 1.0))
        i_end = float(cue.get("intensity_end", i_start))
        easing = str(cue.get("easing", "BEZIER")).upper()

        rig[cue_prop] = i_start
        rig.keyframe_insert(data_path=f'["{cue_prop}"]', frame=cfs)
        if cfe > cfs:
            rig[cue_prop] = i_end
            rig.keyframe_insert(data_path=f'["{cue_prop}"]', frame=cfe)
        set_interpolation_for_id(
            rig,
            easing,
            frame_range=(float(cfs), float(cfe)),
            data_path_filter=f'["{cue_prop}"]',
        )

    bpy.ops.wm.save_as_mainfile(filepath=str(work_p))

    return {
        "ok": True,
        "work_blend": str(work_p),
        "synced_beats": len(beats),
        "cameras": synced_cameras,
        "markers": markers_out,
        "cue_properties": sorted(cue_props_seen),
    }


# ---------------------------------------------------------------------------
# Action 5: render_preview
# ---------------------------------------------------------------------------

def configure_cycles_metal(
    scene: bpy.types.Scene,
    samples: int,
    persistent: bool = False,
    quality: str | None = None,
    adaptive_threshold: float | None = None,
    max_bounces: int | None = None,
) -> str:
    scene.render.engine = "CYCLES"
    cp = bpy.context.preferences.addons["cycles"].preferences
    metal_available = False
    try:
        cp.compute_device_type = "METAL"
        cp.get_devices()
        metal_devices = [d for d in cp.devices if d.type == "METAL"]
        if metal_devices:
            for d in cp.devices:
                d.use = d.type == "METAL"
            scene.cycles.device = "GPU"
            metal_available = True
    except Exception:
        metal_available = False

    if not metal_available:
        scene.cycles.device = "CPU"

    scene.cycles.samples = int(samples)
    scene.cycles.use_adaptive_sampling = True

    if quality == "draft":
        thresh = 0.08 if adaptive_threshold is None else float(adaptive_threshold)
        scene.cycles.adaptive_threshold = thresh
        scene.cycles.max_bounces = int(max_bounces if max_bounces is not None else 4)
        scene.cycles.diffuse_bounces = 2
        scene.cycles.glossy_bounces = 2
        scene.cycles.transmission_bounces = 4
        scene.cycles.volume_bounces = 2
        scene.cycles.transparent_max_bounces = 4
    elif quality == "lookdev":
        thresh = 0.035 if adaptive_threshold is None else float(adaptive_threshold)
        scene.cycles.adaptive_threshold = thresh
        scene.cycles.max_bounces = int(max_bounces if max_bounces is not None else 8)
        scene.cycles.diffuse_bounces = 3
        scene.cycles.glossy_bounces = 4
        scene.cycles.transmission_bounces = 6
        scene.cycles.volume_bounces = 2
        scene.cycles.transparent_max_bounces = 8
    elif quality == "final":
        thresh = 0.025 if adaptive_threshold is None else float(adaptive_threshold)
        scene.cycles.adaptive_threshold = thresh
        if max_bounces is not None:
            scene.cycles.max_bounces = int(max_bounces)
        elif hasattr(scene.cycles, "max_bounces") and scene.cycles.max_bounces < 12:
            scene.cycles.max_bounces = 12
    else:
        thresh = (0.03 if samples >= 64 else 0.05) if adaptive_threshold is None else float(adaptive_threshold)
        scene.cycles.adaptive_threshold = thresh
        if max_bounces is not None:
            scene.cycles.max_bounces = int(max_bounces)

    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"
    scene.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
    if hasattr(scene.cycles, "denoising_use_gpu"):
        scene.cycles.denoising_use_gpu = metal_available
    scene.render.use_persistent_data = bool(persistent)
    return "METAL" if metal_available else "CPU"


def apply_eevee_in_memory_overrides(
    scene: bpy.types.Scene,
    samples: int,
    volumetric_samples: int = 64,
) -> None:
    scene.render.engine = "BLENDER_EEVEE"
    scene.eevee.taa_render_samples = int(samples)
    if hasattr(scene.eevee, "use_raytracing"):
        scene.eevee.use_raytracing = True
    if hasattr(scene.eevee, "volumetric_samples"):
        scene.eevee.volumetric_samples = int(volumetric_samples)
    for mat in bpy.data.materials:
        nt = mat.node_tree
        if nt is None:
            continue
        has_glass = any(
            n.bl_idname in {"ShaderNodeBsdfGlass", "ShaderNodeBsdfRefraction", "ShaderNodeBsdfPrincipled"}
            and (
                n.bl_idname in {"ShaderNodeBsdfGlass", "ShaderNodeBsdfRefraction"}
                or ("Transmission Weight" in n.inputs and n.inputs["Transmission Weight"].default_value > 0.1)
            )
            for n in nt.nodes
        )
        if has_glass and hasattr(mat, "surface_render_method"):
            mat.surface_render_method = "BLENDED"


def find_ffmpeg_bin() -> str | None:
    for candidate in ("/opt/homebrew/bin/ffmpeg", shutil.which("ffmpeg")):
        if candidate and Path(candidate).exists():
            return str(candidate)
    return None


def render_animation_with_ffmpeg(
    scene: bpy.types.Scene,
    out_p: Path,
    f_start: int,
    f_end: int,
    mode: str,
) -> None:
    ffmpeg_bin = find_ffmpeg_bin()
    if ffmpeg_bin is None:
        # Fallback to Blender native FFMPEG (must set media_type='VIDEO' first!)
        scene.frame_start = f_start
        scene.frame_end = f_end
        scene.render.image_settings.media_type = "VIDEO"
        scene.render.image_settings.file_format = "FFMPEG"
        scene.render.ffmpeg.format = "MPEG4"
        scene.render.ffmpeg.codec = "H264"
        scene.render.ffmpeg.constant_rate_factor = "HIGH"
        scene.render.ffmpeg.ffmpeg_preset = "GOOD"
        scene.render.ffmpeg.audio_codec = "NONE"
        scene.render.use_file_extension = True
        scene.render.filepath = str(out_p)
        bpy.ops.render.render(animation=True)
        return

    tmp_dir = out_p.parent / f".tmp_frames_{sanitize_id(out_p.stem)}_{os.getpid()}"
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_dir.mkdir(parents=True, exist_ok=True)

    try:
        scene.render.image_settings.media_type = "IMAGE"
        scene.render.image_settings.file_format = "PNG"
        scene.render.use_file_extension = True

        total = max(1, f_end - f_start + 1)
        for idx, frame in enumerate(range(f_start, f_end + 1), start=1):
            scene.frame_set(frame)
            frame_file = tmp_dir / f"frame_{idx:04d}.png"
            scene.render.filepath = str(frame_file)
            bpy.ops.render.render(write_still=True)
            emit_progress(idx, total, "frames", f"render_{mode}")

        cmd = [
            ffmpeg_bin,
            "-y",
            "-framerate",
            str(int(scene.render.fps)),
            "-i",
            str(tmp_dir / "frame_%04d.png"),
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            "18",
            "-movflags",
            "+faststart",
            str(out_p),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            raise BridgeError(
                f"ffmpeg encode failed (exit {proc.returncode}): {proc.stderr[-500:]}",
                code="FFMPEG_ENCODE_FAILED",
            )
    finally:
        if tmp_dir.exists():
            shutil.rmtree(tmp_dir, ignore_errors=True)


AUTO_CYCLES_MODULE_TYPES = {
    "optics_borosilicate",
    "volumetric_plasma",
    "mantaflow_domain",
}


def _walk_upstream_nodes(start_socket: Any) -> list[Any]:
    visited: set[int] = set()
    stack = [
        lk.from_node
        for lk in getattr(start_socket, "links", ())
        if getattr(lk, "from_node", None) is not None
    ]
    out_nodes: list[Any] = []
    while stack:
        node = stack.pop()
        ptr = node.as_pointer()
        if ptr in visited:
            continue
        visited.add(ptr)
        out_nodes.append(node)
        for inp in getattr(node, "inputs", ()):
            if getattr(inp, "is_linked", False):
                for lk in inp.links:
                    if lk.from_node is not None:
                        stack.append(lk.from_node)
    return out_nodes


def _is_shader_weight_active(node: Any) -> bool:
    w_in = node.inputs.get("Weight")
    if w_in is not None and getattr(w_in, "enabled", True):
        if not w_in.is_linked and float(w_in.default_value) <= 0.0:
            return False
    return True


def _is_scalar_socket_active(sock: Any, threshold: float = 0.0) -> bool:
    if sock is None:
        return False
    if sock.is_linked:
        return True
    return float(sock.default_value) > threshold


def select_auto_engine(
    scene: bpy.types.Scene,
    params: dict[str, Any],
    quality: str | None = None,
) -> tuple[str, str]:
    eff_quality = str(quality or "draft").lower()
    if eff_quality == "viewport":
        return ("workbench", "Viewport quality preset uses BLENDER_WORKBENCH")
    if eff_quality == "final":
        return ("cycles", "Final quality preset uses Cycles Metal GPU")

    reasons: list[str] = []

    raw_modules: list[Any] = []
    modules_doc = params.get("modules_doc")
    if isinstance(modules_doc, dict) and isinstance(modules_doc.get("modules"), list):
        raw_modules = modules_doc.get("modules", [])
    elif isinstance(params.get("modules"), list):
        raw_modules = params.get("modules", [])

    for mod in raw_modules:
        if not isinstance(mod, dict):
            continue
        if mod.get("enabled", True) is False:
            continue
        mtype = str(mod.get("type") or "")
        if mtype in AUTO_CYCLES_MODULE_TYPES:
            mid = str(mod.get("id") or mtype)
            tag = f"module:{mtype}({mid})"
            if tag not in reasons:
                reasons.append(tag)

    seen_mats: set[int] = set()
    for obj in scene.objects:
        if getattr(obj, "hide_render", False):
            continue
        for mod in getattr(obj, "modifiers", ()):
            if (
                mod.type == "FLUID"
                and getattr(mod, "fluid_type", None) == "DOMAIN"
                and getattr(mod, "show_render", True)
            ):
                tag = f"fluid_domain:{obj.name}"
                if tag not in reasons:
                    reasons.append(tag)

        for slot in getattr(obj, "material_slots", ()):
            mat = getattr(slot, "material", None)
            if mat is None:
                continue
            mat_ptr = mat.as_pointer()
            if mat_ptr in seen_mats:
                continue
            seen_mats.add(mat_ptr)
            nt = getattr(mat, "node_tree", None)
            if nt is None:
                continue

            out_nodes = [
                n
                for n in nt.nodes
                if n.bl_idname == "ShaderNodeOutputMaterial"
                and getattr(n, "is_active_output", True)
                and getattr(n, "target", "ALL") in {"ALL", "CYCLES"}
            ]
            if not out_nodes:
                out_nodes = [n for n in nt.nodes if n.bl_idname == "ShaderNodeOutputMaterial"]

            surface_nodes: list[Any] = []
            volume_nodes: list[Any] = []
            for out_n in out_nodes:
                surf_in = out_n.inputs.get("Surface")
                if surf_in is not None and surf_in.is_linked:
                    surface_nodes.extend(_walk_upstream_nodes(surf_in))
                vol_in = out_n.inputs.get("Volume")
                if vol_in is not None and vol_in.is_linked:
                    volume_nodes.extend(_walk_upstream_nodes(vol_in))

            has_active_refractive = False
            has_shadow_ray_lp = False
            for node in surface_nodes:
                bid = node.bl_idname
                if bid in {"ShaderNodeBsdfGlass", "ShaderNodeBsdfRefraction"} and _is_shader_weight_active(node):
                    has_active_refractive = True
                    tag = f"refractive:{mat.name}"
                    if tag not in reasons:
                        reasons.append(tag)
                elif bid == "ShaderNodeBsdfPrincipled" and _is_shader_weight_active(node):
                    tw = node.inputs.get("Transmission Weight")
                    if _is_scalar_socket_active(tw, threshold=0.1):
                        has_active_refractive = True
                        tag = f"transmission:{mat.name}"
                        if tag not in reasons:
                            reasons.append(tag)
                elif bid == "ShaderNodeLightPath":
                    sr = node.outputs.get("Is Shadow Ray")
                    if sr is not None and sr.is_linked:
                        has_shadow_ray_lp = True

            if has_shadow_ray_lp and has_active_refractive:
                tag = f"shadow_ray_glass:{mat.name}"
                if tag not in reasons:
                    reasons.append(tag)

            for node in volume_nodes:
                bid = node.bl_idname
                if bid == "ShaderNodeVolumePrincipled":
                    if _is_shader_weight_active(node) and (
                        _is_scalar_socket_active(node.inputs.get("Density"))
                        or _is_scalar_socket_active(node.inputs.get("Emission Strength"))
                        or _is_scalar_socket_active(node.inputs.get("Blackbody Intensity"))
                    ):
                        tag = f"volume_principled:{mat.name}"
                        if tag not in reasons:
                            reasons.append(tag)
                elif bid in {"ShaderNodeVolumeScatter", "ShaderNodeVolumeAbsorption"}:
                    if _is_shader_weight_active(node) and _is_scalar_socket_active(node.inputs.get("Density")):
                        tag = f"volume:{mat.name}"
                        if tag not in reasons:
                            reasons.append(tag)
                elif bid == "ShaderNodeEmission":
                    if _is_shader_weight_active(node) and _is_scalar_socket_active(node.inputs.get("Strength")):
                        tag = f"volume:{mat.name}"
                        if tag not in reasons:
                            reasons.append(tag)
                elif bid == "ShaderNodeGroup" and getattr(node, "node_tree", None) is not None:
                    tag = f"volume:{mat.name}"
                    if tag not in reasons:
                        reasons.append(tag)

    if reasons:
        return (
            "cycles",
            f"Active refractive/volumetric features ({', '.join(reasons[:6])}) require Cycles Metal GPU",
        )
    return (
        "eevee",
        "No active refractive glass, volumetric plasma, or Mantaflow domain; using BLENDER_EEVEE",
    )


def resolve_render_settings(
    scene: bpy.types.Scene,
    params: dict[str, Any],
    default_mode: str = "beat_still",
) -> dict[str, Any]:
    raw_mode = params.get("mode")
    mode = str(raw_mode or default_mode)
    raw_quality = params.get("quality")
    quality = str(raw_quality).lower() if raw_quality else None
    if quality is not None and quality not in {"viewport", "draft", "lookdev", "final"}:
        raise BridgeError(f"Unsupported render quality: '{quality}'", code="INVALID_RENDER_QUALITY")

    raw_engine = params.get("engine")
    requested_engine = str(raw_engine).lower() if raw_engine else None
    if requested_engine is not None and requested_engine not in {"auto", "workbench", "eevee", "cycles"}:
        raise BridgeError(f"Unsupported render engine: '{requested_engine}'", code="INVALID_RENDER_ENGINE")

    if requested_engine is None:
        if raw_mode in (None, "") and quality is not None:
            if quality == "viewport":
                requested_engine = "workbench"
            elif quality in {"draft", "lookdev"}:
                requested_engine = "auto"
            elif quality == "final":
                requested_engine = "cycles"
        else:
            implicit_engine = {
                "viewport": "workbench",
                "beat_still": "cycles",
                "eevee": "eevee",
                "cycles_final": "cycles",
                "batch_stills": (
                    "workbench"
                    if quality == "viewport"
                    else "cycles"
                    if quality == "final"
                    else "auto"
                ),
                "render_beats_batch": (
                    "workbench"
                    if quality == "viewport"
                    else "cycles"
                    if quality == "final"
                    else "auto"
                ),
            }.get(mode, "cycles")
            requested_engine = implicit_engine

    if requested_engine == "auto":
        resolved_engine, auto_reason = select_auto_engine(scene, params, quality=quality)
        auto_selected_engine = resolved_engine
    else:
        resolved_engine = requested_engine
        auto_selected_engine = None
        auto_reason = f"Explicit engine override: {resolved_engine}"

    if quality is not None:
        quality_table = {
            "viewport": {"workbench": (960, 540, 1), "eevee": (960, 540, 8), "cycles": (960, 540, 8)},
            "draft": {"workbench": (960, 540, 1), "eevee": (960, 540, 16), "cycles": (960, 540, 10)},
            "lookdev": {"workbench": (1920, 1080, 1), "eevee": (1920, 1080, 32), "cycles": (1920, 1080, 48)},
            "final": {"workbench": (1920, 1080, 1), "eevee": (1920, 1080, 32), "cycles": (1920, 1080, 96)},
        }
        default_w, default_h, default_s = quality_table[quality][resolved_engine]
    else:
        legacy_dims = {
            "viewport": (960, 540, 1),
            "beat_still": (1280, 720, 24),
            "eevee": (1280, 720, 16),
            "cycles_final": (1920, 1080, 64),
            "batch_stills": (960, 540, 10 if resolved_engine == "cycles" else 16 if resolved_engine == "eevee" else 1),
            "render_beats_batch": (960, 540, 10 if resolved_engine == "cycles" else 16 if resolved_engine == "eevee" else 1),
        }.get(mode, (1280, 720, 24))
        default_w, default_h, default_s = legacy_dims

    width = int(params.get("width") if params.get("width") is not None else default_w)
    height = int(params.get("height") if params.get("height") is not None else default_h)
    samples = int(params.get("samples") if params.get("samples") is not None else default_s)

    return {
        "mode": mode,
        "quality": quality,
        "requested_engine": requested_engine,
        "engine": resolved_engine,
        "auto_selected_engine": auto_selected_engine,
        "auto_reason": auto_reason,
        "width": width,
        "height": height,
        "samples": samples,
    }


def apply_resolved_engine(
    scene: bpy.types.Scene,
    settings: dict[str, Any],
    persistent: bool = False,
) -> str | None:
    eng = settings["engine"]
    samples = int(settings["samples"])
    quality = settings.get("quality")
    if eng == "workbench":
        scene.render.engine = "BLENDER_WORKBENCH"
        scene.render.use_persistent_data = bool(persistent)
        return "WORKBENCH"
    if eng == "eevee":
        vol_samples = 32 if quality == "draft" else 64
        apply_eevee_in_memory_overrides(scene, samples=samples, volumetric_samples=vol_samples)
        scene.render.use_persistent_data = bool(persistent)
        return "EEVEE"
    return configure_cycles_metal(
        scene,
        samples=samples,
        persistent=persistent,
        quality=quality,
    )


def action_render_preview(params: dict[str, Any]) -> dict[str, Any]:
    mode = str(params.get("mode") or "viewport")
    if mode in {"batch_stills", "render_beats_batch"}:
        return action_batch_stills(params)
    if mode not in {"viewport", "beat_still", "eevee", "cycles_final"}:
        raise BridgeError(f"Unsupported render mode: '{mode}'", code="INVALID_RENDER_MODE")

    ensure_and_open_work_blend(
        params.get("work_blend"),
        params.get("base_blend"),
        require_blend=False,
    )
    scene = bpy.context.scene

    out_path_raw = params.get("out_path")
    if not out_path_raw:
        raise BridgeError("render_preview requires --out-path", code="OUT_PATH_REQUIRED")
    out_p = resolve_path(str(out_path_raw))
    assert out_p is not None
    assert_not_preserved(out_p, "out_path")
    out_p.parent.mkdir(parents=True, exist_ok=True)

    # Resolve beat metadata if provided
    beat = None
    beat_id = params.get("beat_id")
    beats_doc = params.get("beats_doc")
    if beat_id:
        beats_list = beats_doc.get("beats", []) if isinstance(beats_doc, dict) else []
        if not isinstance(beats_list, list):
            beats_list = []
        beat = next((b for b in beats_list if b.get("id") == beat_id), None)
        if beat is None:
            raise BridgeError(
                f"Beat '{beat_id}' not found",
                code="BEAT_NOT_FOUND",
                details={"beat_id": beat_id},
            )

    frame = params.get("frame")
    if frame is None:
        if beat is not None:
            frame = beat.get("preview_frame", beat.get("frame_start", scene.frame_current))
        else:
            frame = scene.frame_current
    frame = int(frame)

    cam_name = params.get("camera") or (beat.get("camera") if beat else None)
    if cam_name:
        cam_obj = bpy.data.objects.get(str(cam_name))
        if cam_obj is None or cam_obj.type != "CAMERA":
            raise BridgeError(f"Camera not found: '{cam_name}'", code="CAMERA_NOT_FOUND")
        scene.camera = cam_obj

    settings = resolve_render_settings(scene, params, default_mode=mode)
    width = settings["width"]
    height = settings["height"]
    samples = settings["samples"]

    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100

    if mode in {"viewport", "beat_still"}:
        scene.frame_set(frame)
        persistent = bool(settings["quality"] is not None)
        apply_resolved_engine(scene, settings, persistent=persistent)

        emit_progress(0, 1, "frames", f"render_{mode}")
        scene.render.image_settings.media_type = "IMAGE"
        scene.render.image_settings.file_format = "PNG"
        scene.render.use_file_extension = False
        scene.render.filepath = str(out_p)
        bpy.ops.render.render(write_still=True)
        emit_progress(1, 1, "frames", f"render_{mode}")
        f_start = frame
        f_end = frame
    else:
        f_start = int(
            params.get("frame_start")
            if params.get("frame_start") is not None
            else (beat.get("frame_start", scene.frame_start) if beat else scene.frame_start)
        )
        f_end = int(
            params.get("frame_end")
            if params.get("frame_end") is not None
            else (beat.get("frame_end", scene.frame_end) if beat else scene.frame_end)
        )
        if f_end < f_start:
            f_end = f_start

        persistent = settings["engine"] == "cycles"
        apply_resolved_engine(scene, settings, persistent=persistent)
        render_animation_with_ffmpeg(scene, out_p, f_start, f_end, mode)

    if not out_p.exists() or out_p.stat().st_size == 0:
        raise BridgeError(
            f"Render output file was not created or is empty: {out_p}",
            code="RENDER_OUTPUT_MISSING",
        )

    # IMPORTANT: Never save work_blend during render_preview
    return {
        "ok": True,
        "mode": mode,
        "quality": settings["quality"],
        "engine": settings["engine"],
        "auto_selected_engine": settings["auto_selected_engine"],
        "auto_reason": settings["auto_reason"],
        "samples": samples,
        "out_path": str(out_p),
        "frame": frame,
        "frame_start": f_start,
        "frame_end": f_end,
        "camera": scene.camera.name if scene.camera else None,
        "width": width,
        "height": height,
    }


def action_batch_stills(params: dict[str, Any]) -> dict[str, Any]:
    beats_doc = params.get("beats_doc")
    beats_list = beats_doc.get("beats", []) if isinstance(beats_doc, dict) else []
    if not isinstance(beats_list, list):
        beats_list = []
    beats_by_id = {b.get("id"): b for b in beats_list if isinstance(b, dict) and b.get("id")}

    raw_targets = params.get("targets") or params.get("beats")
    items: list[dict[str, Any]] = []
    if isinstance(raw_targets, list) and len(raw_targets) > 0:
        for t in raw_targets:
            if isinstance(t, dict):
                items.append(dict(t))
            elif isinstance(t, str):
                items.append({"beat_id": t})
    else:
        beat_ids = params.get("beat_ids")
        single_beat_id = params.get("beat_id")
        if isinstance(beat_ids, list) and len(beat_ids) > 0:
            items = [{"beat_id": str(bid)} for bid in beat_ids]
        elif single_beat_id not in (None, ""):
            items = [{"beat_id": str(single_beat_id)}]
        elif beats_list:
            items = [{"beat_id": str(b.get("id"))} for b in beats_list if b.get("id")]

    if not items:
        raise BridgeError(
            "batch_stills requires targets[], beats[], beat_ids[], beat_id, or beats_doc.beats[]",
            code="BATCH_TARGETS_REQUIRED",
        )

    out_dir_raw = params.get("out_dir")
    out_dir_p = resolve_path(str(out_dir_raw)) if out_dir_raw else None
    quality_hint = str(params.get("quality") or "draft").lower()

    # Upfront resolve & preserved-asset check on EVERY output path before opening/rendering anything
    prepared_items: list[dict[str, Any]] = []
    for idx, item in enumerate(items):
        bid = item.get("beat_id")
        beat = beats_by_id.get(bid) if bid else None
        if bid and beat is None and item.get("frame") is None:
            raise BridgeError(
                f"Beat '{bid}' not found",
                code="BEAT_NOT_FOUND",
                details={"beat_id": bid},
            )

        out_path_raw = item.get("out_path") or (params.get("out_path") if len(items) == 1 else None)
        if not out_path_raw:
            if out_dir_p is None:
                raise BridgeError(
                    f"batch_stills item {idx} missing out_path (and no out_dir provided)",
                    code="OUT_PATH_REQUIRED",
                )
            frame_val = item.get("frame")
            if frame_val is None and beat is not None:
                frame_val = beat.get("preview_frame", beat.get("frame_start", 1))
            fnum = int(frame_val if frame_val is not None else 1)
            stem = f"beat_{bid}" if bid else f"frame_{fnum}"
            if quality_hint == "viewport":
                fname = f"viewport_{bid or f'f{fnum}'}.png"
            elif quality_hint == "lookdev":
                fname = f"{stem}_f{fnum}.png"
            else:
                fname = f"{stem}_{quality_hint}_f{fnum}.png"
            out_p = (out_dir_p / fname).resolve()
        else:
            out_p = resolve_path(str(out_path_raw))
            assert out_p is not None

        assert_not_preserved(out_p, f"batch_stills[{idx}].out_path")
        prepared_items.append({"item": item, "beat": beat, "beat_id": bid, "out_p": out_p})

    ensure_and_open_work_blend(
        params.get("work_blend"),
        params.get("base_blend"),
        require_blend=False,
    )
    scene = bpy.context.scene

    batch_params = dict(params)
    if not batch_params.get("quality"):
        batch_params["quality"] = "draft"
    if not batch_params.get("engine"):
        batch_params["engine"] = "auto"

    settings = resolve_render_settings(scene, batch_params, default_mode="beat_still")
    width = settings["width"]
    height = settings["height"]
    samples = settings["samples"]

    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.media_type = "IMAGE"
    scene.render.image_settings.file_format = "PNG"
    scene.render.use_file_extension = False

    # Configure engine ONCE with persistent=True before the loop
    apply_resolved_engine(scene, settings, persistent=True)

    total = len(prepared_items)
    emit_progress(0, total, "beats", "batch_stills:init")
    rendered: list[dict[str, Any]] = []

    for idx, entry in enumerate(prepared_items, start=1):
        item = entry["item"]
        beat = entry["beat"]
        bid = entry["beat_id"]
        out_p = entry["out_p"]
        out_p.parent.mkdir(parents=True, exist_ok=True)

        frame_val = item.get("frame")
        if frame_val is None:
            if beat is not None:
                frame_val = beat.get("preview_frame", beat.get("frame_start", scene.frame_current))
            else:
                frame_val = scene.frame_current
        frame_num = int(frame_val)

        cam_name = item.get("camera") or (beat.get("camera") if beat else None)
        if cam_name:
            cam_obj = bpy.data.objects.get(str(cam_name))
            if cam_obj is None or cam_obj.type != "CAMERA":
                raise BridgeError(f"Camera not found: '{cam_name}'", code="CAMERA_NOT_FOUND")
            scene.camera = cam_obj

        scene.frame_set(frame_num)
        scene.render.filepath = str(out_p)
        bpy.ops.render.render(write_still=True)

        if not out_p.exists() or out_p.stat().st_size == 0:
            raise BridgeError(
                f"Batch render output file was not created or is empty: {out_p}",
                code="RENDER_OUTPUT_MISSING",
            )

        emit_progress(idx, total, "beats", f"batch_stills:{bid or frame_num}")
        rendered.append(
            {
                "beat_id": bid,
                "frame": frame_num,
                "camera": scene.camera.name if scene.camera else None,
                "out_path": str(out_p),
                "width": width,
                "height": height,
                "samples": samples,
                "engine": settings["engine"],
                "quality": settings["quality"],
            }
        )

    # IMPORTANT: Never save work_blend during batch_stills
    return {
        "ok": True,
        "action": "batch_stills",
        "mode": settings["mode"],
        "quality": settings["quality"],
        "engine": settings["engine"],
        "auto_selected_engine": settings["auto_selected_engine"],
        "auto_reason": settings["auto_reason"],
        "width": width,
        "height": height,
        "samples": samples,
        "persistent_data": bool(scene.render.use_persistent_data),
        "rendered_count": len(rendered),
        "rendered": rendered,
    }


# ---------------------------------------------------------------------------
# Entrypoint
# ---------------------------------------------------------------------------

def main() -> int:
    cli_argv = extract_cli_argv()
    output_path = extract_output_path_early(cli_argv)

    try:
        args = parse_cli_args(cli_argv)
        output_path = args.output_path
        if output_path:
            assert_not_preserved(resolve_path(output_path), "output")

        payload = load_input_json(args.input_path)
        # Merge CLI overrides cleanly onto input JSON payload
        if args.work_blend:
            payload["work_blend"] = args.work_blend
        if args.base_blend:
            payload["base_blend"] = args.base_blend
        if args.mode:
            payload["mode"] = args.mode
        if args.quality:
            payload["quality"] = args.quality
        if args.engine:
            payload["engine"] = args.engine
        if args.beat_id:
            payload["beat_id"] = args.beat_id
        if args.frame is not None:
            payload["frame"] = args.frame
        if args.frame_start is not None:
            payload["frame_start"] = args.frame_start
        if args.frame_end is not None:
            payload["frame_end"] = args.frame_end
        if args.camera:
            payload["camera"] = args.camera
        if args.width is not None:
            payload["width"] = args.width
        if args.height is not None:
            payload["height"] = args.height
        if args.samples is not None:
            payload["samples"] = args.samples
        if args.out_path:
            payload["out_path"] = args.out_path

        # Upfront safety check on paths before opening anything
        assert_not_preserved(resolve_path(payload.get("work_blend")), "work_blend")
        assert_not_preserved(resolve_path(payload.get("out_path")), "out_path")
        assert_not_preserved(resolve_path(payload.get("out_dir")), "out_dir")
        assert_not_preserved(resolve_path(payload.get("cache_root")), "cache_root")

        actions = {
            "inspect_scene": action_inspect_scene,
            "apply_modules": action_apply_modules,
            "bake_modules": action_bake_modules,
            "sync_beats": action_sync_beats,
            "render_preview": action_render_preview,
            "batch_stills": action_batch_stills,
            "render_beats_batch": action_batch_stills,
        }
        result = actions[args.action](payload)
        emit_result(result, output_path=output_path)
        return 0

    except SystemExit as exc:
        if exc.code in (None, 0):
            return 0
        err_payload = {
            "ok": False,
            "error": f"CLI exited with code {exc.code}",
            "code": "INVALID_CLI_ARGS",
            "details": {"argv": cli_argv},
        }
        safe_out = None if is_preserved_path(resolve_path(output_path)) else output_path
        emit_result(err_payload, output_path=safe_out)
        return 1
    except BridgeError as exc:
        err_payload = {
            "ok": False,
            "error": str(exc),
            "code": exc.code,
            "details": exc.details,
        }
        is_pres_out = is_preserved_path(resolve_path(output_path))
        safe_out = None if is_pres_out else output_path
        emit_result(err_payload, output_path=safe_out)
        return 2 if (exc.code == "PRESERVED_ASSET_WRITE_BLOCKED" or is_pres_out) else 1
    except Exception as exc:
        err_payload = {
            "ok": False,
            "error": str(exc),
            "code": "BRIDGE_UNHANDLED_ERROR",
            "details": traceback.format_exc(),
        }
        is_pres_out = is_preserved_path(resolve_path(output_path))
        safe_out = None if is_pres_out else output_path
        emit_result(err_payload, output_path=safe_out)
        return 2 if is_pres_out else 1


if __name__ == "__main__":
    sys.exit(main())
