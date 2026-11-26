#!/usr/bin/env python3
"""
Master Cue-Rig Animator & Preview Builder for Blender 5.3.

Takes a static or base-animated .blend + declarative cue JSON
(shots/ignition_sequence.json), creates an Empty `Lab_Ignition_Rig` with
keyframed custom float properties, wires Blender drivers to every burner,
discharge tube, power supply, and light, animates the camera beats, saves a
new .blend (never overwriting the input), and optionally renders:
  - 12 Cycles Metal preview stills + annotated contact sheet PNG
  - Fast EEVEE 24fps motion preview MP4
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import time

DEFAULT_BLENDER = "/Applications/Blender.app/Contents/MacOS/Blender"
DEFAULT_FFMPEG = "/opt/homebrew/bin/ffmpeg"
DEFAULT_UV = "/Users/wschenk/.local/bin/uv"
FONT_BOLD = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"
FONT_REGULAR = "/System/Library/Fonts/Supplemental/Arial.ttf"


BLENDER_WORKER = r'''
import json
import math
import os
import sys
import time
import bpy

argv = sys.argv
payload_path = argv[argv.index("--") + 1]
with open(payload_path, "r", encoding="utf-8") as fh:
    cfg = json.load(fh)

with open(cfg["sequence_path"], "r", encoding="utf-8") as fh:
    seq = json.load(fh)

scene = bpy.context.scene
fps = int(seq.get("fps", 24))
f_start = int(seq.get("frame_start", 1))
f_end = int(seq.get("frame_end", 336))
scene.render.fps = fps
scene.render.fps_base = 1.0
scene.frame_start = f_start
scene.frame_end = f_end


def iter_fcurves(id_data):
    ad = getattr(id_data, "animation_data", None)
    if not ad or not ad.action:
        return []
    act = ad.action
    if getattr(act, "fcurves", None) is not None:
        return list(act.fcurves)
    out = []
    if hasattr(act, "layers"):
        for layer in act.layers:
            for strip in layer.strips:
                for cb in strip.channelbags:
                    out.extend(cb.fcurves)
    return out


def clear_drivers(id_data, data_path_substr=None):
    ad = getattr(id_data, "animation_data", None)
    if not ad or not ad.drivers:
        return
    for d in list(ad.drivers):
        if data_path_substr is None or data_path_substr in d.data_path:
            ad.drivers.remove(d)


def add_rig_driver(target_struct, data_path, rig_obj, prop_name, expr, index=-1):
    # Clear existing matching driver first
    ad = getattr(target_struct, "animation_data", None)
    if ad and ad.drivers:
        for d in list(ad.drivers):
            if d.data_path == data_path and (index == -1 or d.array_index == index):
                ad.drivers.remove(d)
    fcurve = (
        target_struct.driver_add(data_path)
        if index == -1
        else target_struct.driver_add(data_path, index)
    )
    drv = fcurve.driver
    drv.type = "SCRIPTED"
    while drv.variables:
        drv.variables.remove(drv.variables[0])
    var = drv.variables.new()
    var.name = "k"
    var.type = "SINGLE_PROP"
    tgt = var.targets[0]
    tgt.id_type = "OBJECT"
    tgt.id = rig_obj
    tgt.data_path = f'["{prop_name}"]'
    drv.expression = expr
    return fcurve


# 1. Create / replace Master Cue Rig Empty
col_env = bpy.data.collections.get("Environment") or scene.collection
if "Lab_Ignition_Rig" in bpy.data.objects:
    bpy.data.objects.remove(bpy.data.objects["Lab_Ignition_Rig"], do_unlink=True)

rig = bpy.data.objects.new("Lab_Ignition_Rig", None)
rig.empty_display_type = "PLAIN_AXES"
rig.empty_display_size = 0.05
col_env.objects.link(rig)

cues = seq["cues"]
for prop_name, spec in cues.items():
    rig[prop_name] = 0.0
    for f, val in spec["keys"]:
        rig[prop_name] = float(val)
        rig.keyframe_insert(data_path=f'["{prop_name}"]', frame=int(f))

# Set clean interpolation per cue property
for fc in iter_fcurves(rig):
    pname = fc.data_path.strip('[]"')
    interp = cues.get(pname, {}).get("interp", "LINEAR")
    for kp in fc.keyframe_points:
        kp.interpolation = interp
        if interp == "BEZIER":
            kp.handle_left_type = "AUTO_CLAMPED"
            kp.handle_right_type = "AUTO_CLAMPED"

# 2. Wire Burners (Scale, Hide when < 0.02, Flame Shader Emission, Flame Point Light)
burner_specs = [
    ("Burner_Methane", "methane_on", 14.5, 16.0, 5.2, 0.2, 1.35, 1.12),
    ("Burner_Bunsen",  "bunsen_on",  12.0, 16.0, 4.5, 1.7, 1.00, 1.00),
    ("Burner_Propane", "propane_on", 14.5, 16.0, 5.2, 3.1, 1.35, 1.12),
]

for bname, prop, s_out, s_in, l_base, phase, sx_base, sz_base in burner_specs:
    for suffix, s_base, is_outer in (("FlameOuter", s_out, True), ("FlameInner", s_in, False)):
        obj = bpy.data.objects[f"{bname}_{suffix}"]
        sx = sx_base if is_outer else 1.0
        sy = sx_base if is_outer else 1.0
        sz = sz_base if is_outer else 1.0
        add_rig_driver(obj, "scale", rig, prop, f"max(0.001, {sx:.3f} * (0.25 + 0.75 * min(1.35, k)))", index=0)
        add_rig_driver(obj, "scale", rig, prop, f"max(0.001, {sy:.3f} * (0.25 + 0.75 * min(1.35, k)))", index=1)
        add_rig_driver(obj, "scale", rig, prop, f"max(0.001, {sz:.3f} * k)", index=2)
        add_rig_driver(obj, "hide_render", rig, prop, "k < 0.02")
        add_rig_driver(obj, "hide_viewport", rig, prop, "k < 0.02")

        mat = bpy.data.materials[f"Mat_{bname}_{suffix}"]
        nt = mat.node_tree
        clear_drivers(nt, "Strength")
        clear_drivers(nt, "default_value")
        emit = next(n for n in nt.nodes if n.type == "EMISSION")
        fc = emit.inputs["Strength"].driver_add("default_value")
        drv = fc.driver
        drv.type = "SCRIPTED"
        var = drv.variables.new()
        var.name = "k"
        var.type = "SINGLE_PROP"
        var.targets[0].id_type = "OBJECT"
        var.targets[0].id = rig
        var.targets[0].data_path = f'["{prop}"]'
        drv.expression = f"{s_base:.2f} * k"

    l_obj = bpy.data.objects[f"{bname}_FlameLight"]
    clear_drivers(l_obj.data, "energy")
    add_rig_driver(
        l_obj.data, "energy", rig, prop,
        f"k * {l_base:.2f} * (1.0 + 0.14 * sin(frame * 0.85 + {phase:.2f}) + 0.08 * cos(frame * 1.9 + {phase * 2:.2f}))"
    )

# 3. Wire Gas Discharge Tubes (Hide Plasma when < 0.02, Plasma Emission, Spectral Area Lights)
tube_specs = [
    ("Tube_Argon",    "argon_on",    22.0, 11.0, 0.4),
    ("Tube_Neon",     "neon_on",     24.0, 12.0, 1.1),
    ("Tube_Hydrogen", "hydrogen_on", 18.0, 10.0, 2.0),
    ("Tube_Helium",   "helium_on",   19.0, 10.0, 2.8),
]

for tname, prop, p_strength, l_energy, phase in tube_specs:
    for obj_suffix in ("PlasmaCore", "PlasmaBulb_Bot", "PlasmaBulb_Top"):
        obj = bpy.data.objects[f"{tname}_{obj_suffix}"]
        add_rig_driver(obj, "hide_render", rig, prop, "k < 0.02")
        add_rig_driver(obj, "hide_viewport", rig, prop, "k < 0.02")

    for mat_suffix, mult in (("PlasmaCap", 1.0), ("PlasmaBulb", 0.32)):
        mat = bpy.data.materials[f"Mat_{tname}_{mat_suffix}"]
        nt = mat.node_tree
        clear_drivers(nt)
        emit = next(n for n in nt.nodes if n.type == "EMISSION")
        fc = emit.inputs["Strength"].driver_add("default_value")
        drv = fc.driver
        drv.type = "SCRIPTED"
        var = drv.variables.new()
        var.name = "k"
        var.type = "SINGLE_PROP"
        var.targets[0].id_type = "OBJECT"
        var.targets[0].id = rig
        var.targets[0].data_path = f'["{prop}"]'
        drv.expression = f"{p_strength * mult:.2f} * k * (1.0 + 0.04 * sin(frame * 0.9 + {phase:.2f}))"

    for lsuf, mult in (("SpectralLight", 1.0), ("SpectralBackLight", 0.55)):
        l_obj = bpy.data.objects[f"{tname}_{lsuf}"]
        clear_drivers(l_obj.data, "energy")
        add_rig_driver(l_obj.data, "energy", rig, prop, f"k * {l_energy * mult:.2f}")

# 4. Wire Power Supplies (Independent LED + Meter Materials, Rocker Switch Flip, Dial Turn)
for psu_name, prop in (("PSU_Left", "psu_left_on"), ("PSU_Right", "psu_right_on")):
    sw = bpy.data.objects[f"{psu_name}_PowerSwitch"]
    mtr = bpy.data.objects[f"{psu_name}_Meter"]
    knob = bpy.data.objects[f"{psu_name}_VoltageKnob"]

    # Duplicate LED material per PSU
    led_mat_name = f"Mat_{psu_name}_LED"
    if led_mat_name in bpy.data.materials:
        bpy.data.materials.remove(bpy.data.materials[led_mat_name])
    led_mat = bpy.data.materials["Mat_RedSwitchLED"].copy()
    led_mat.name = led_mat_name
    sw.data.materials.clear()
    sw.data.materials.append(led_mat)
    bsdf_led = next(n for n in led_mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    fc_led = bsdf_led.inputs["Emission Strength"].driver_add("default_value")
    drv_led = fc_led.driver
    drv_led.type = "SCRIPTED"
    v_led = drv_led.variables.new()
    v_led.name = "k"
    v_led.type = "SINGLE_PROP"
    v_led.targets[0].id_type = "OBJECT"
    v_led.targets[0].id = rig
    v_led.targets[0].data_path = f'["{prop}"]'
    drv_led.expression = "2.5 * k"

    # Duplicate Meter material per PSU
    mtr_mat_name = f"Mat_{psu_name}_Meter"
    if mtr_mat_name in bpy.data.materials:
        bpy.data.materials.remove(bpy.data.materials[mtr_mat_name])
    mtr_mat = bpy.data.materials["Mat_MeterBacklight"].copy()
    mtr_mat.name = mtr_mat_name
    mtr.data.materials.clear()
    mtr.data.materials.append(mtr_mat)
    bsdf_mtr = next(n for n in mtr_mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    fc_mtr = bsdf_mtr.inputs["Emission Strength"].driver_add("default_value")
    drv_mtr = fc_mtr.driver
    drv_mtr.type = "SCRIPTED"
    v_mtr = drv_mtr.variables.new()
    v_mtr.name = "k"
    v_mtr.type = "SINGLE_PROP"
    v_mtr.targets[0].id_type = "OBJECT"
    v_mtr.targets[0].id = rig
    v_mtr.targets[0].data_path = f'["{prop}"]'
    drv_mtr.expression = "0.14 * k"

    # Rocker switch flips from +14 deg (OFF) to -12 deg (ON)
    add_rig_driver(sw, "rotation_euler", rig, prop, "radians(14.0 - 26.0 * min(1.0, max(0.0, k)))", index=0)
    # Voltage knob rotates ~160 deg around local Z (which maps to dial spin on Y-rotated knob)
    add_rig_driver(knob, "rotation_euler", rig, prop, "radians(160.0 * min(1.0, max(0.0, k)))", index=1)

# 5. Overhead Rim Light energy keyframes
rim = bpy.data.objects["Light_OverheadRim"]
rim.data.animation_data_clear()
for f, en in seq["rim_light_energy"]:
    rim.data.energy = float(en)
    rim.data.keyframe_insert(data_path="energy", frame=int(f))
for fc in iter_fcurves(rim.data):
    for kp in fc.keyframe_points:
        kp.interpolation = "BEZIER"
        kp.handle_left_type = "AUTO_CLAMPED"
        kp.handle_right_type = "AUTO_CLAMPED"

# 6. Multi-Camera Shots via Timeline Markers (or single-camera camera_beats fallback)
def set_auto_clamped(id_data):
    for fc in iter_fcurves(id_data):
        for kp in fc.keyframe_points:
            kp.interpolation = "BEZIER"
            kp.handle_left_type = "AUTO_CLAMPED"
            kp.handle_right_type = "AUTO_CLAMPED"


def active_camera_for_frame(frame_num):
    markers = [m for m in scene.timeline_markers if m.camera is not None and m.frame <= frame_num]
    if markers:
        markers.sort(key=lambda m: m.frame)
        return markers[-1].camera
    return scene.camera


def resolve_target_loc(cam_obj):
    if cam_obj is None:
        return [0.0, 0.0, 0.0]
    for con in cam_obj.constraints:
        if not getattr(con, "mute", False) and getattr(con, "target", None) is not None:
            return [round(float(v), 3) for v in con.target.matrix_world.translation]
    return [0.0, 0.0, 0.0]


scene.timeline_markers.clear()
for obj in list(bpy.data.objects):
    if obj.name.startswith(("Cam_0", "Tgt_Cam_0", "Focus_Cam_0")):
        bpy.data.objects.remove(obj, do_unlink=True)

shot_cam_objs = []
if seq.get("shots"):
    for shot in seq["shots"]:
        cname = shot["camera_name"]
        tgt_obj = bpy.data.objects.new(f"Tgt_{cname}", None)
        col_env.objects.link(tgt_obj)

        has_focus = any("focus" in k for k in shot["keys"])
        focus_obj = None
        if has_focus:
            focus_obj = bpy.data.objects.new(f"Focus_{cname}", None)
            col_env.objects.link(focus_obj)

        cdata = bpy.data.cameras.new(cname)
        cdata.clip_start = 0.02
        cdata.clip_end = 50.0
        cdata.sensor_width = 36.0
        cdata.dof.use_dof = True
        cdata.dof.focus_object = focus_obj if focus_obj is not None else tgt_obj

        cobj = bpy.data.objects.new(cname, cdata)
        col_env.objects.link(cobj)
        con = cobj.constraints.new(type="TRACK_TO")
        con.target = tgt_obj
        con.track_axis = "TRACK_NEGATIVE_Z"
        con.up_axis = "UP_Y"

        for k in shot["keys"]:
            kf = int(k["frame"])
            scene.frame_set(kf)
            cobj.location = k["cam"]
            cobj.keyframe_insert(data_path="location", frame=kf)
            tgt_obj.location = k["tgt"]
            tgt_obj.keyframe_insert(data_path="location", frame=kf)
            if focus_obj is not None:
                focus_obj.location = k.get("focus", k["tgt"])
                focus_obj.keyframe_insert(data_path="location", frame=kf)
            cdata.lens = float(k["lens"])
            cdata.keyframe_insert(data_path="lens", frame=kf)
            cdata.dof.aperture_fstop = float(k["fstop"])
            cdata.dof.keyframe_insert(data_path="aperture_fstop", frame=kf)

        set_auto_clamped(cobj)
        set_auto_clamped(tgt_obj)
        if focus_obj is not None:
            set_auto_clamped(focus_obj)
        set_auto_clamped(cdata)

        marker = scene.timeline_markers.new(cname, frame=int(shot["frame_start"]))
        marker.camera = cobj
        shot_cam_objs.append(cobj)

    if shot_cam_objs:
        scene.camera = shot_cam_objs[0]
else:
    cam = bpy.data.objects["Cam_Hero"]
    tgt = bpy.data.objects["Cam_Target"]
    cam.animation_data_clear()
    tgt.animation_data_clear()
    cam.data.animation_data_clear()

    for beat in seq["camera_beats"]:
        f = int(beat["frame"])
        scene.frame_set(f)
        cam.location = beat["cam"]
        cam.keyframe_insert(data_path="location", frame=f)
        tgt.location = beat["tgt"]
        tgt.keyframe_insert(data_path="location", frame=f)
        cam.data.lens = float(beat["lens"])
        cam.data.keyframe_insert(data_path="lens", frame=f)
        cam.data.dof.aperture_fstop = float(beat["fstop"])
        cam.data.dof.keyframe_insert(data_path="aperture_fstop", frame=f)

    for id_data in (cam, tgt, cam.data):
        set_auto_clamped(id_data)

# Verify driver evaluation at Frame 1 (all OFF) and Frame f_end (all ON)
scene.frame_set(1)
bpy.context.view_layer.update()
f1_vals = {p: round(float(rig[p]), 3) for p in cues}
f1_methane_hide = bpy.data.objects["Burner_Methane_FlameOuter"].hide_render
f1_argon_hide = bpy.data.objects["Tube_Argon_PlasmaCore"].hide_render
scene.frame_set(f_end)
bpy.context.view_layer.update()
fend_vals = {p: round(float(rig[p]), 3) for p in cues}
fend_methane_hide = bpy.data.objects["Burner_Methane_FlameOuter"].hide_render
fend_argon_hide = bpy.data.objects["Tube_Argon_PlasmaCore"].hide_render
print("VERIFY_F1:", f1_vals, "hide:", f1_methane_hide, f1_argon_hide)
print(f"VERIFY_F{f_end}:", fend_vals, "hide:", fend_methane_hide, fend_argon_hide)

# Save out-blend (NEVER overwrite input .blend)
scene.frame_set(1)
bpy.ops.file.pack_all()
bpy.ops.wm.save_as_mainfile(filepath=cfg["out_blend"])
print("SAVED_IGNITION_BLEND:", cfg["out_blend"])

# 7. Render 12 Cycles Metal Preview Stills (if requested)
if cfg.get("render_stills"):
    stills_dir = cfg["render_stills"]
    os.makedirs(stills_dir, exist_ok=True)
    cp = bpy.context.preferences.addons["cycles"].preferences
    cp.compute_device_type = "METAL"
    cp.get_devices()
    for dev in cp.devices:
        dev.use = (dev.type == "METAL")
    scene.render.engine = "CYCLES"
    scene.cycles.device = "GPU"
    scene.cycles.samples = int(cfg["stills_samples"])
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.045
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"
    if hasattr(scene.cycles, "denoising_use_gpu"):
        scene.cycles.denoising_use_gpu = True
    scene.render.use_persistent_data = True
    scene.render.resolution_x = int(cfg["stills_width"])
    scene.render.resolution_y = int(cfg["stills_height"])
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"

    saved_cam = scene.camera
    only_beat = cfg.get("only_beat")
    manifest_path = os.path.join(stills_dir, "manifest.json")
    existing_beats = {}
    existing_total_s = 0.0
    if only_beat is not None and os.path.exists(manifest_path):
        with open(manifest_path, "r", encoding="utf-8") as efh:
            old_m = json.load(efh)
        existing_total_s = float(old_m.get("total_stills_seconds", 0.0))
        for ob in old_m.get("beats", []):
            existing_beats[int(ob["beat"])] = ob

    frames_to_render = [
        it for it in seq["storyboard_frames"]
        if only_beat is None or int(it["beat"]) == int(only_beat)
    ]
    if only_beat is not None and not frames_to_render:
        raise RuntimeError(f"Beat {only_beat} not found in storyboard_frames")

    manifest_items = []
    t0_all = time.perf_counter()
    for item in frames_to_render:
        bnum = int(item["beat"])
        fnum = int(item["frame"])
        scene.frame_set(fnum)
        active_cam = active_camera_for_frame(fnum)
        if active_cam is not None:
            scene.camera = active_cam
        bpy.context.view_layer.update()
        out_png = os.path.join(stills_dir, f"beat_{bnum:02d}.png")
        scene.render.filepath = out_png
        t0 = time.perf_counter()
        bpy.ops.render.render(write_still=True)
        dt_s = time.perf_counter() - t0
        sec_total = (fnum - 1) / float(fps)
        tc = f"00:00:{int(sec_total):02d}:{int((fnum - 1) % fps):02d}"
        cue_state = {p: round(float(rig[p]), 2) for p in cues}
        active = [cues[p]["label"] for p, v in cue_state.items() if v >= 0.05]
        entry = {
            "beat": bnum,
            "frame": fnum,
            "timecode": tc,
            "camera_name": active_cam.name if active_cam else "Cam_Hero",
            "title": item["title"],
            "note": item["note"],
            "image": f"beat_{bnum:02d}.png",
            "lens_mm": round(float(active_cam.data.lens), 1) if active_cam else 38.0,
            "fstop": round(float(active_cam.data.dof.aperture_fstop), 1) if active_cam else 4.0,
            "cam_loc": [round(float(v), 3) for v in active_cam.matrix_world.translation] if active_cam else [0, 0, 0],
            "target_loc": resolve_target_loc(active_cam),
            "cue_state": cue_state,
            "active_stations": active,
            "render_seconds": round(dt_s, 2),
        }
        existing_beats[bnum] = entry
        manifest_items.append(entry)
        print(f"STILL_DONE beat={bnum:02d} cam={active_cam.name if active_cam else '?'} frame={fnum} time={dt_s:.2f}s active={len(active)}")
    scene.camera = saved_cam
    total_stills_s = time.perf_counter() - t0_all
    merged_beats = [existing_beats[k] for k in sorted(existing_beats.keys())] if only_beat is not None else manifest_items
    with open(manifest_path, "w", encoding="utf-8") as mfh:
        json.dump({
            "title": seq["title"],
            "blend": cfg["out_blend"],
            "fps": fps,
            "frame_start": f_start,
            "frame_end": f_end,
            "total_stills_seconds": round(existing_total_s if (only_beat is not None and existing_total_s) else total_stills_s, 2),
            "cues": seq["cues"],
            "beats": merged_beats,
        }, mfh, indent=2)
    print(f"ALL_STILLS_DONE total={total_stills_s:.2f}s")

# 8. Render EEVEE 24fps Motion Preview Frames (if requested)
if cfg.get("render_eevee_dir"):
    eevee_dir = cfg["render_eevee_dir"]
    os.makedirs(eevee_dir, exist_ok=True)
    # In-memory only (after .blend is saved): make glass & flames EEVEE-blended so plasma cores shine cleanly
    mat_glass = bpy.data.materials.get("Mat_BorosilicateGlass")
    if mat_glass and mat_glass.use_nodes:
        if hasattr(mat_glass, "surface_render_method"):
            mat_glass.surface_render_method = "BLENDED"
        gnt = mat_glass.node_tree
        gnt.nodes.clear()
        g_out = gnt.nodes.new("ShaderNodeOutputMaterial")
        g_mix = gnt.nodes.new("ShaderNodeMixShader")
        g_tr = gnt.nodes.new("ShaderNodeBsdfTransparent")
        g_tr.inputs["Color"].default_value = (0.98, 0.99, 1.0, 1.0)
        g_gl = gnt.nodes.new("ShaderNodeBsdfGlossy")
        g_gl.inputs["Color"].default_value = (0.95, 0.98, 1.0, 1.0)
        g_gl.inputs["Roughness"].default_value = 0.04
        g_lw = gnt.nodes.new("ShaderNodeLayerWeight")
        g_lw.inputs["Blend"].default_value = 0.22
        g_mul = gnt.nodes.new("ShaderNodeMath")
        g_mul.operation = "MULTIPLY"
        g_mul.inputs[1].default_value = 0.35
        gnt.links.new(g_lw.outputs["Fresnel"], g_mul.inputs[0])
        gnt.links.new(g_mul.outputs["Value"], g_mix.inputs["Fac"])
        gnt.links.new(g_tr.outputs["BSDF"], g_mix.inputs[1])
        gnt.links.new(g_gl.outputs["BSDF"], g_mix.inputs[2])
        gnt.links.new(g_mix.outputs["Shader"], g_out.inputs["Surface"])

    for mat in bpy.data.materials:
        if ("Flame" in mat.name or "Plasma" in mat.name) and hasattr(mat, "surface_render_method"):
            mat.surface_render_method = "BLENDED"

    scene.render.engine = "BLENDER_EEVEE"
    if hasattr(scene, "eevee"):
        if hasattr(scene.eevee, "taa_render_samples"):
            scene.eevee.taa_render_samples = int(cfg["eevee_samples"])
        if hasattr(scene.eevee, "use_raytracing"):
            scene.eevee.use_raytracing = True
    scene.render.resolution_x = int(cfg["eevee_width"])
    scene.render.resolution_y = int(cfg["eevee_height"])
    scene.render.resolution_percentage = 100
    scene.frame_step = 1
    scene.render.use_overwrite = True
    scene.render.use_placeholder = False
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.filepath = os.path.join(eevee_dir, "frame_")
    t0_ee = time.perf_counter()
    bpy.ops.render.render(animation=True)
    dt_ee = time.perf_counter() - t0_ee
    print(f"EEVEE_ANIM_DONE total={dt_ee:.2f}s")
'''


PILLOW_CONTACT_SHEET = r'''
import datetime as dt
import json
import os
from PIL import Image, ImageDraw, ImageFont

manifest_path = __MANIFEST__
out_png = __OUT_PNG__
stills_dir = __STILLS_DIR__
font_bold_path = __FONT_BOLD__
font_reg_path = __FONT_REG__

with open(manifest_path, "r", encoding="utf-8") as fh:
    data = json.load(fh)

beats = data["beats"]
cues = data["cues"]
f_end = int(data["frame_end"])
fps_cs = int(data.get("fps", 24))

cols, rows = 4, 3
tw, th = 560, 315
pad = 20
card_pad = 12
info_h = 88
card_w = tw + card_pad * 2
card_h = th + card_pad * 2 + info_h
header_h = 86
dope_h = 260
footer_h = 44

W = pad * 2 + cols * card_w + (cols - 1) * 16
H = header_h + rows * card_h + (rows - 1) * 16 + dope_h + footer_h

canvas = Image.new("RGB", (W, H), (11, 14, 20))
draw = ImageDraw.Draw(canvas)

f_h1 = ImageFont.truetype(font_bold_path, 30)
f_sub = ImageFont.truetype(font_reg_path, 17)
f_badge = ImageFont.truetype(font_bold_path, 15)
f_title = ImageFont.truetype(font_bold_path, 17)
f_meta = ImageFont.truetype(font_reg_path, 14)
f_small = ImageFont.truetype(font_reg_path, 13)

# Header
draw.rectangle([pad, 20, pad + 6, 68], fill=(245, 158, 11))
draw.text((pad + 18, 20), "EMISSION SPECTRA LAB — DARK-TO-LIT IGNITION & FLY-BY", font=f_h1, fill=(241, 245, 249))
draw.text(
    (pad + 18, 56),
    f"emission_spectra_ignition.blend  •  {len(beats)} Beats / {f_end} Frames @ {fps_cs} fps ({f_end / fps_cs:.1f}s)  •  Cycles Metal 20 spp + OIDN ({data['total_stills_seconds']}s)",
    font=f_sub, fill=(148, 163, 184),
)

# 4x3 Beat Grid
for idx, b in enumerate(beats):
    r = idx // cols
    c = idx % cols
    x0 = pad + c * (card_w + 16)
    y0 = header_h + r * (card_h + 16)
    draw.rounded_rectangle([x0, y0, x0 + card_w, y0 + card_h], radius=10, fill=(19, 24, 34), outline=(38, 48, 66), width=2)

    im_path = os.path.join(stills_dir, b["image"])
    im = Image.open(im_path).convert("RGB").resize((tw, th), Image.Resampling.LANCZOS)
    canvas.paste(im, (x0 + card_pad, y0 + card_pad))

    # Top-left beat badge
    bx, by = x0 + card_pad + 10, y0 + card_pad + 10
    draw.rounded_rectangle([bx, by, bx + 84, by + 24], radius=5, fill=(245, 158, 11))
    draw.text((bx + 10, by + 4), f"BEAT {b['beat']:02d}", font=f_badge, fill=(15, 23, 42))

    # Top-right timecode pill
    tc_txt = f"{b['timecode']} • F{b['frame']:03d}"
    tb = draw.textbbox((0, 0), tc_txt, font=f_badge)
    pw = (tb[2] - tb[0]) + 18
    px = x0 + card_pad + tw - pw - 10
    draw.rounded_rectangle([px, by, px + pw, by + 24], radius=5, fill=(10, 14, 22), outline=(71, 85, 105), width=1)
    draw.text((px + 9, by + 4), tc_txt, font=f_badge, fill=(226, 232, 240))

    # Card text
    tx = x0 + card_pad
    ty = y0 + card_pad + th + 10
    draw.text((tx, ty), b["title"], font=f_title, fill=(248, 250, 252))
    cam_lbl = b.get("camera_name", "Cam_Hero")
    draw.text((tx, ty + 23), f"{cam_lbl} · {b['lens_mm']}mm · f/{b['fstop']} · {len(b['active_stations'])}/9 cues", font=f_meta, fill=(96, 165, 250))
    note_short = b["note"][:78] + ("..." if len(b["note"]) > 78 else "")
    draw.text((tx, ty + 45), note_short, font=f_small, fill=(148, 163, 184))

# Bottom Cue Dope-Sheet Diagram
dy0 = header_h + rows * card_h + (rows - 1) * 16 + 10
dy1 = dy0 + dope_h - 14
draw.rounded_rectangle([pad, dy0, W - pad, dy1], radius=10, fill=(16, 21, 30), outline=(45, 58, 78), width=2)
draw.text((pad + 16, dy0 + 12), "MASTER CUE RIG DOPE-SHEET (Lab_Ignition_Rig Drivers: 0.0 OFF -> 1.3 Strike Flare -> 1.0 Steady ON)", font=f_title, fill=(241, 245, 249))

chart_x0 = pad + 210
chart_x1 = W - pad - 24
chart_w = chart_x1 - chart_x0

# Beat vertical markers
for b in beats:
    fx = chart_x0 + int((b["frame"] - 1) / (f_end - 1) * chart_w)
    draw.line([(fx, dy0 + 40), (fx, dy1 - 14)], fill=(34, 44, 62), width=1)
    draw.text((fx - 12, dy0 + 36), f"F{b['frame']}", font=f_small, fill=(100, 116, 139))

row_y0 = dy0 + 58
row_step = 20
for idx, (pname, spec) in enumerate(cues.items()):
    ry = row_y0 + idx * row_step
    col_hex = spec["color"].lstrip("#")
    rgb = tuple(int(col_hex[i:i+2], 16) for i in (0, 2, 4))
    draw.text((pad + 18, ry - 2), f"{spec['label']} ({pname})", font=f_small, fill=(203, 213, 225))
    # Baseline track
    draw.line([(chart_x0, ry + 7), (chart_x1, ry + 7)], fill=(30, 41, 59), width=3)
    # Active segment & keyframe dots
    keys = spec["keys"]
    first_on_frame = next((k[0] for k in keys if k[1] > 0.05), f_end)
    on_x = chart_x0 + int((first_on_frame - 1) / (f_end - 1) * chart_w)
    draw.line([(on_x, ry + 7), (chart_x1, ry + 7)], fill=rgb, width=4)
    for kf, kv in keys:
        if kv > 0.02 and kf < f_end:
            kx = chart_x0 + int((kf - 1) / (f_end - 1) * chart_w)
            rad = 5 if kv > 1.05 else 3
            draw.ellipse([kx - rad, ry + 7 - rad, kx + rad, ry + 7 + rad], fill=rgb, outline=(255, 255, 255))

# Footer
draw.text((pad, H - 30), f"Generated {dt.datetime.now().strftime('%Y-%m-%d %H:%M')} • contact_sheet_ignition.png", font=f_small, fill=(100, 116, 139))
draw.text((W - pad - 240, H - 30), "TheFocus.AI • Cue-Rig Storyboard", font=f_small, fill=(100, 116, 139))

os.makedirs(os.path.dirname(out_png), exist_ok=True)
canvas.save(out_png)
print("SAVED_CONTACT_SHEET:", out_png, canvas.size)
'''


def main():
    p = argparse.ArgumentParser(description="Build & preview Master Cue-Rig ignition animation.")
    p.add_argument("--blend", default="emission_spectra_lab.blend")
    p.add_argument("--sequence", default="shots/ignition_sequence.json")
    p.add_argument("--out-blend", default="emission_spectra_ignition.blend")
    p.add_argument("--render-stills", default=None, help="Directory for 12 Cycles preview stills")
    p.add_argument("--only-beat", type=int, default=None, help="Render only a single beat number and merge into manifest.json")
    p.add_argument("--contact-sheet", default=None, help="Output PNG path for annotated 12-panel contact sheet + dope-sheet")
    p.add_argument("--render-eevee", default=None, help="Output MP4 path for full 24fps EEVEE preview")
    p.add_argument("--eevee-dir", default="renders/ignition_eevee")
    p.add_argument("--stills-width", type=int, default=960)
    p.add_argument("--stills-height", type=int, default=540)
    p.add_argument("--stills-samples", type=int, default=20)
    p.add_argument("--eevee-width", type=int, default=960)
    p.add_argument("--eevee-height", type=int, default=540)
    p.add_argument("--eevee-samples", type=int, default=12)
    p.add_argument("--blender-bin", default=DEFAULT_BLENDER)
    p.add_argument("--ffmpeg-bin", default=DEFAULT_FFMPEG)
    p.add_argument("--uv-bin", default=DEFAULT_UV)
    args = p.parse_args()

    blend_abs = os.path.abspath(args.blend)
    seq_abs = os.path.abspath(args.sequence)
    out_blend_abs = os.path.abspath(args.out_blend)
    if blend_abs == out_blend_abs:
        raise SystemExit("Refusing to overwrite input --blend; choose a different --out-blend.")

    stills_abs = os.path.abspath(args.render_stills) if args.render_stills else None
    eevee_dir_abs = os.path.abspath(args.eevee_dir) if args.render_eevee else None

    with tempfile.TemporaryDirectory() as tmp:
        worker_py = os.path.join(tmp, "worker.py")
        payload_json = os.path.join(tmp, "payload.json")
        with open(worker_py, "w", encoding="utf-8") as fh:
            fh.write(BLENDER_WORKER)
        with open(payload_json, "w", encoding="utf-8") as fh:
            json.dump({
                "sequence_path": seq_abs,
                "out_blend": out_blend_abs,
                "render_stills": stills_abs,
                "only_beat": args.only_beat,
                "stills_width": args.stills_width,
                "stills_height": args.stills_height,
                "stills_samples": args.stills_samples,
                "render_eevee_dir": eevee_dir_abs,
                "eevee_width": args.eevee_width,
                "eevee_height": args.eevee_height,
                "eevee_samples": args.eevee_samples,
            }, fh)

        cmd = [args.blender_bin, "-b", blend_abs, "--python", worker_py, "--", payload_json]
        t0 = time.perf_counter()
        proc = subprocess.run(cmd, check=False)
        if proc.returncode != 0:
            raise SystemExit(f"Blender exited with code {proc.returncode}")
        print(f"Blender stage finished in {time.perf_counter() - t0:.2f}s")

        if args.contact_sheet and stills_abs:
            cs_py = os.path.join(tmp, "cs.py")
            manifest_abs = os.path.join(stills_abs, "manifest.json")
            out_cs_abs = os.path.abspath(args.contact_sheet)
            code = (
                PILLOW_CONTACT_SHEET
                .replace("__MANIFEST__", repr(manifest_abs))
                .replace("__OUT_PNG__", repr(out_cs_abs))
                .replace("__STILLS_DIR__", repr(stills_abs))
                .replace("__FONT_BOLD__", repr(FONT_BOLD))
                .replace("__FONT_REG__", repr(FONT_REGULAR))
            )
            with open(cs_py, "w", encoding="utf-8") as fh:
                fh.write(code)
            subprocess.run([args.uv_bin, "run", "--with", "pillow", "python3", cs_py], check=True)

        if args.render_eevee and eevee_dir_abs:
            with open(seq_abs, "r", encoding="utf-8") as sfh:
                fps = int(json.load(sfh).get("fps", 24))
            out_mp4 = os.path.abspath(args.render_eevee)
            os.makedirs(os.path.dirname(out_mp4), exist_ok=True)
            t_enc = time.perf_counter()
            subprocess.run([
                args.ffmpeg_bin, "-y",
                "-framerate", str(fps),
                "-i", os.path.join(eevee_dir_abs, "frame_%04d.png"),
                "-c:v", "libx264", "-preset", "medium", "-crf", "18",
                "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                out_mp4,
            ], check=True)
            print(f"Encoded MP4 {out_mp4} in {time.perf_counter() - t_enc:.2f}s")


if __name__ == "__main__":
    main()
