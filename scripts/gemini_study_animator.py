#!/usr/bin/env python3
"""Animate Brass Turret + Study Physics, render per-shot Cycles Start/Peak/End previews, contact sheet, and EEVEE preview."""

import argparse
import json
import math
import os
import random
import subprocess
import sys
import tempfile
import bpy
from mathutils import Vector

ROOT = "/Users/wschenk/The-Focus-AI/blender-video-test"
UV_BIN = "/Users/wschenk/.local/bin/uv"
FFMPEG_BIN = "/opt/homebrew/bin/ffmpeg"


def clear_drivers(struct):
    if struct and getattr(struct, "animation_data", None):
        for fc in list(struct.animation_data.drivers):
            struct.animation_data.drivers.remove(fc)


def add_driver(struct, data_path: str, expr: str, var_specs: list, index: int = -1):
    fcurve = struct.driver_add(data_path) if index < 0 else struct.driver_add(data_path, index)
    drv = fcurve.driver
    drv.type = "SCRIPTED"
    for v in list(drv.variables):
        drv.variables.remove(v)
    for name, target_id, prop_path in var_specs:
        var = drv.variables.new()
        var.name = name
        var.type = "SINGLE_PROP"
        tgt = var.targets[0]
        tgt.id_type = "OBJECT"
        tgt.id = target_id
        tgt.data_path = prop_path
    drv.expression = expr
    return fcurve


def get_action_fcurves(action):
    if not action:
        return []
    if hasattr(action, "fcurves") and action.fcurves:
        return list(action.fcurves)
    curves = []
    if hasattr(action, "layers"):
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    curves.extend(bag.fcurves)
    return curves


def build_rig_and_drivers(seq: dict):
    scene = bpy.context.scene
    cues = seq["cues"]
    f_start = int(seq.get("frame_start", 1))
    f_end = int(seq.get("frame_end", 672))
    scene.frame_start = f_start
    scene.frame_end = f_end
    scene.render.fps = int(seq.get("fps", 24))

    if "Gemini_Study_Rig" in bpy.data.objects:
        bpy.data.objects.remove(bpy.data.objects["Gemini_Study_Rig"], do_unlink=True)

    rig = bpy.data.objects.new("Gemini_Study_Rig", None)
    rig.empty_display_type = "SPHERE"
    rig.empty_display_size = 0.05
    rig.location = (0.0, 0.0, -0.5)
    scene.collection.objects.link(rig)

    props = [
        "argon_power",
        "argon_glitch",
        "argon_pop",
        "argon_scorch",
        "argon_smoke",
        "turret_swap",
        "carbon_switch",
        "rod_converge",
        "carbon_power",
        "strike_wipe",
        "carbon_write",
        "hydrogen_power",
        "neon_power",
        "spark_power",
    ]
    for p in props:
        rig[p] = 0.0

    def kf(prop: str, frame: int, val: float):
        rig[prop] = float(val)
        rig.keyframe_insert(data_path=f'["{prop}"]', frame=frame)

    f_argon = int(cues["argon_on"])
    f_glitch = int(cues.get("argon_glitch", 118))
    f_pop = int(cues.get("argon_pop", 140))
    f_swap = int(cues.get("turret_swap", 174))
    f_carbon = int(cues["carbon_on"])
    f_rewrite = int(cues.get("card_rewrite", 244))
    f_hydro = int(cues["hydrogen_on"])
    f_neon = int(cues["neon_on"])

    # Argon lights up smoothly -> sputters during overload -> spikes on pop -> burns out permanently
    kf("argon_power", f_start, 0.0)
    kf("argon_power", f_argon - 2, 0.0)
    kf("argon_power", f_argon + 14, 1.0)
    kf("argon_power", f_glitch, 1.0)
    kf("argon_power", f_pop - 1, 0.85)
    kf("argon_power", f_pop, 1.35)
    kf("argon_power", f_pop + 3, 0.0)
    kf("argon_power", f_end, 0.0)

    # Glitch & sideways short-circuit lightning arc (f_glitch .. f_pop+3)
    kf("argon_glitch", f_start, 0.0)
    kf("argon_glitch", f_glitch - 2, 0.0)
    kf("argon_glitch", f_glitch + 2, 1.0)
    kf("argon_glitch", f_pop + 1, 1.0)
    kf("argon_glitch", f_pop + 4, 0.0)
    kf("argon_glitch", f_end, 0.0)

    # Pop flash & spark spray burst at f_pop
    kf("argon_pop", f_start, 0.0)
    kf("argon_pop", f_pop - 1, 0.0)
    kf("argon_pop", f_pop, 1.0)
    kf("argon_pop", f_pop + 3, 0.75)
    kf("argon_pop", f_pop + 8, 0.0)
    kf("argon_pop", f_end, 0.0)

    # Permanent charred soot coat on dead Argon glass
    kf("argon_scorch", f_start, 0.0)
    kf("argon_scorch", f_pop - 1, 0.0)
    kf("argon_scorch", f_pop + 10, 1.0)
    kf("argon_scorch", f_end, 1.0)

    # Smoke rising from burned-out Argon tube even as turret swings it to the back
    kf("argon_smoke", f_start, 0.0)
    kf("argon_smoke", f_pop, 0.0)
    kf("argon_smoke", f_pop + 10, 1.0)
    kf("argon_smoke", f_swap + 34, 0.85)
    kf("argon_smoke", f_swap + 95, 0.0)
    kf("argon_smoke", f_end, 0.0)

    # Mechanical Knife Switch throws closed right ahead of turret swap
    kf("carbon_switch", f_start, 0.0)
    kf("carbon_switch", f_swap - 8, 0.0)
    kf("carbon_switch", f_swap + 2, 1.0)
    kf("carbon_switch", f_end, 1.0)

    # Brass Turret Pivot 0 -> pi (with slight mechanical overshoot clunk into contacts!)
    kf("turret_swap", f_start, 0.0)
    kf("turret_swap", f_swap, 0.0)
    kf("turret_swap", f_swap + 24, 1.022)
    kf("turret_swap", f_swap + 30, 1.0)
    kf("turret_swap", f_end, 1.0)

    # Right Carbon Electrode slides inward as turret locks into brass jaws
    kf("rod_converge", f_start, 0.0)
    kf("rod_converge", f_carbon - 10, 0.0)
    kf("rod_converge", f_carbon + 2, 1.0)
    kf("rod_converge", f_end, 1.0)

    # Voltaic Carbon Arc + Glowing Graphite Tips + Crystal Fissures + Embers
    kf("carbon_power", f_start, 0.0)
    kf("carbon_power", f_carbon - 1, 0.0)
    kf("carbon_power", f_carbon + 14, 1.0)
    kf("carbon_power", f_end, 1.0)

    # Live 2-stage parchment wipe right on camera (red strikeout across Argon -> write Carbon below)
    kf("strike_wipe", f_start, 0.0)
    kf("strike_wipe", f_rewrite, 0.0)
    kf("strike_wipe", f_rewrite + 18, 1.0)
    kf("strike_wipe", f_end, 1.0)

    kf("carbon_write", f_start, 0.0)
    kf("carbon_write", f_rewrite + 16, 0.0)
    kf("carbon_write", f_rewrite + 36, 1.0)
    kf("carbon_write", f_end, 1.0)

    # Hydrogen Balmer
    kf("hydrogen_power", f_start, 0.0)
    kf("hydrogen_power", f_hydro - 2, 0.0)
    kf("hydrogen_power", f_hydro + 18, 1.0)
    kf("hydrogen_power", f_end, 1.0)

    # Neon Striated Column
    kf("neon_power", f_start, 0.0)
    kf("neon_power", f_neon - 2, 0.0)
    kf("neon_power", f_neon + 18, 1.0)
    kf("neon_power", f_end, 1.0)

    # Ruhmkorff Spark bursts during excitation + short circuit
    kf("spark_power", f_start, 0.0)
    for sp_f in sorted({f_argon - 2, f_glitch + 4, f_pop, f_hydro - 3, f_neon - 3}):
        kf("spark_power", max(f_start + 1, sp_f - 3), 0.0)
        kf("spark_power", max(f_start + 2, sp_f), 1.0)
        kf("spark_power", max(f_start + 3, sp_f + 6), 0.85)
        kf("spark_power", max(f_start + 4, sp_f + 12), 0.0)
    kf("spark_power", f_end, 0.0)

    if rig.animation_data and rig.animation_data.action:
        for fc in get_action_fcurves(rig.animation_data.action):
            for kp in fc.keyframe_points:
                kp.interpolation = "BEZIER"
                kp.handle_left_type = "AUTO_CLAMPED"
                kp.handle_right_type = "AUTO_CLAMPED"

    # Clear old drivers cleanly
    for mname in [
        "Mat_ArgonFilament",
        "Mat_ArgonCorona",
        "Mat_ArgonScorch",
        "Mat_ShortArc",
        "Mat_ArgonPopFlash",
        "Mat_FaultSpark",
        "Mat_ArgonSmoke",
        "Mat_CarbonArc",
        "Mat_CarbonTipGlow",
        "Mat_CarbonCrystal",
        "Mat_CarbonEmber",
        "Mat_Parchment_1",
        "Mat_HydrogenCore",
        "Mat_HydrogenMantle",
        "Mat_BalmerScreen",
        "Mat_BalmerRay_Ha",
        "Mat_BalmerRay_Hb",
        "Mat_BalmerRay_Hg",
        "Mat_BalmerRay_Hd",
        "Mat_NeonStriated",
        "Mat_RuhmkorffSpark",
    ]:
        if mname in bpy.data.materials:
            clear_drivers(bpy.data.materials[mname].node_tree)

    for lname in ["Argon_Light", "Carbon_Arc_Light", "Hydrogen_Light", "Neon_Light", "Ruhmkorff_Spark_Light", "Candle_Key_Light"]:
        if lname in bpy.data.objects:
            clear_drivers(bpy.data.objects[lname].data)

    for oname in ["S1_Turret_Pivot", "KnifeSwitch_Blade", "Carbon_Rod_R"]:
        if oname in bpy.data.objects:
            clear_drivers(bpy.data.objects[oname])

    # Argon capillary plasma with dramatic erratic overload flicker during glitch window
    add_driver(
        bpy.data.materials["Mat_ArgonFilament"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "11.5 * ap * ((1.0 - gl) * (0.94 + 0.06 * sin(frame * 0.52)) + gl * (0.20 + 1.45 * abs(sin(frame * 2.3))))",
        [("ap", rig, '["argon_power"]'), ("gl", rig, '["argon_glitch"]')],
    )
    add_driver(
        bpy.data.materials["Mat_ArgonCorona"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "3.2 * ap * (1.0 + 0.9 * gl * abs(sin(frame * 2.3)))",
        [("ap", rig, '["argon_power"]'), ("gl", rig, '["argon_glitch"]')],
    )
    add_driver(
        bpy.data.objects["Argon_Light"].data,
        "energy",
        "14.0 * ap * (1.0 - 0.65 * gl * abs(sin(frame * 2.3)))",
        [("ap", rig, '["argon_power"]'), ("gl", rig, '["argon_glitch"]')],
    )

    # Short-circuit jagged lightning arcs, blowout pop flash, scorch soot, sparks & curling smoke
    add_driver(
        bpy.data.materials["Mat_ShortArc"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "34.0 * gl * (0.35 + 0.65 * abs(sin(frame * 2.7)))",
        [("gl", rig, '["argon_glitch"]')],
    )
    add_driver(
        bpy.data.materials["Mat_ArgonPopFlash"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "42.0 * pop",
        [("pop", rig, '["argon_pop"]')],
    )
    add_driver(
        bpy.data.materials["Mat_FaultSpark"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "26.0 * (1.0 if pop > 0.02 else 0.0)",
        [("pop", rig, '["argon_pop"]')],
    )
    rng_f = random.Random(1894)
    for fi in range(12):
        fname = f"Argon_FaultSpark_{fi:02d}"
        if fname in bpy.data.objects:
            fso = bpy.data.objects[fname]
            clear_drivers(fso)
            vx = rng_f.uniform(-0.011, 0.011)
            vz0 = rng_f.uniform(0.002, 0.012)
            x0, _, z0 = fso.location
            add_driver(
                fso,
                "location",
                f"{x0:.5f} + {vx:.5f} * max(0.0, frame - {f_pop - 1})",
                [],
                index=0,
            )
            add_driver(
                fso,
                "location",
                f"{z0:.5f} + {vz0:.5f} * max(0.0, frame - {f_pop - 1}) - 0.0011 * (max(0.0, frame - {f_pop - 1}) ** 2)",
                [],
                index=2,
            )

    add_driver(
        bpy.data.materials["Mat_ArgonScorch"].node_tree,
        'nodes["ScorchAmount"].outputs[0].default_value',
        "1.35 * sc",
        [("sc", rig, '["argon_scorch"]')],
    )
    add_driver(
        bpy.data.materials["Mat_ArgonSmoke"].node_tree,
        'nodes["SmokePower"].outputs[0].default_value',
        "sm",
        [("sm", rig, '["argon_smoke"]')],
    )
    for si in range(8):
        sname = f"Argon_Smoke_{si:02d}"
        if sname in bpy.data.objects:
            smo = bpy.data.objects[sname]
            clear_drivers(smo)
            sx0, _, sz0 = smo.location
            add_driver(
                smo,
                "location",
                f"{sx0:.5f} + sm * (0.014 * sin(frame * 0.16 + {si * 0.9:.2f}))",
                [("sm", rig, '["argon_smoke"]')],
                index=0,
            )
            add_driver(
                smo,
                "location",
                f"{sz0:.5f} + sm * (0.055 * ((frame * 0.022 + {si * 0.14:.3f}) % 1.0))",
                [("sm", rig, '["argon_smoke"]')],
                index=2,
            )

    # Turret Mechanical 180-deg Rotation (Z-axis)
    pivot = bpy.data.objects["S1_Turret_Pivot"]
    add_driver(
        pivot,
        "rotation_euler",
        "3.14159265 * ts",
        [("ts", rig, '["turret_swap"]')],
        index=2,
    )

    # Knife Switch + Carbon Rod converge along local X
    add_driver(
        bpy.data.objects["KnifeSwitch_Blade"],
        "rotation_euler",
        "0.75 * (1.0 - sw)",
        [("sw", rig, '["carbon_switch"]')],
        index=0,
    )
    rod_r = bpy.data.objects["Carbon_Rod_R"]
    add_driver(
        rod_r,
        "location",
        "0.054 - 0.012 * rc",
        [("rc", rig, '["rod_converge"]')],
        index=0,
    )

    # Carbon Arc, Crystal Fissure Glow, Electrode Tips, Embers
    add_driver(
        bpy.data.materials["Mat_CarbonArc"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "22.0 * cp * (0.90 + 0.10 * sin(frame * 1.15))",
        [("cp", rig, '["carbon_power"]')],
    )
    add_driver(
        bpy.data.materials["Mat_CarbonTipGlow"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "16.0 * cp",
        [("cp", rig, '["carbon_power"]')],
    )
    add_driver(
        bpy.data.materials["Mat_CarbonCrystal"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "18.0 * cp",
        [("cp", rig, '["carbon_power"]')],
    )
    add_driver(
        bpy.data.materials["Mat_CarbonEmber"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "14.0 * cp",
        [("cp", rig, '["carbon_power"]')],
    )
    add_driver(
        bpy.data.objects["Carbon_Arc_Light"].data,
        "energy",
        "32.0 * cp * (0.92 + 0.08 * sin(frame * 1.15))",
        [("cp", rig, '["carbon_power"]')],
    )

    for ei in range(18):
        ename = f"Carbon_Ember_{ei:02d}"
        if ename in bpy.data.objects:
            emb = bpy.data.objects[ename]
            clear_drivers(emb)
            ez0 = emb.location.z
            add_driver(
                emb,
                "location",
                f"{ez0:.5f} + cp * (0.045 * ((frame * 0.032 + {ei * 0.17:.3f}) % 1.0))",
                [("cp", rig, '["carbon_power"]')],
                index=2,
            )

    # Parchment progressive 2-stage wipe (StrikeWipe then CarbonWrite)
    add_driver(
        bpy.data.materials["Mat_Parchment_1"].node_tree,
        'nodes["StrikeWipe"].outputs[0].default_value',
        "1.12 * sw",
        [("sw", rig, '["strike_wipe"]')],
    )
    add_driver(
        bpy.data.materials["Mat_Parchment_1"].node_tree,
        'nodes["CarbonWrite"].outputs[0].default_value',
        "1.12 * cw",
        [("cw", rig, '["carbon_write"]')],
    )

    # Hydrogen Balmer + Rays + Screen
    add_driver(
        bpy.data.materials["Mat_HydrogenCore"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "24.0 * hp",
        [("hp", rig, '["hydrogen_power"]')],
    )
    add_driver(
        bpy.data.materials["Mat_HydrogenMantle"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "3.2 * hp",
        [("hp", rig, '["hydrogen_power"]')],
    )
    add_driver(
        bpy.data.materials["Mat_BalmerScreen"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "7.5 * hp",
        [("hp", rig, '["hydrogen_power"]')],
    )
    for tag in ("Ha", "Hb", "Hg", "Hd"):
        add_driver(
            bpy.data.materials[f"Mat_BalmerRay_{tag}"].node_tree,
            'nodes["EmissionPower"].outputs[0].default_value',
            "2.4 * hp",
            [("hp", rig, '["hydrogen_power"]')],
        )
    add_driver(
        bpy.data.objects["Hydrogen_Light"].data,
        "energy",
        "14.0 * hp",
        [("hp", rig, '["hydrogen_power"]')],
    )

    # Neon Striations
    add_driver(
        bpy.data.materials["Mat_NeonStriated"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "8.0 * np",
        [("np", rig, '["neon_power"]')],
    )
    add_driver(
        bpy.data.materials["Mat_NeonStriated"].node_tree,
        'nodes["StriationPhase"].outputs[0].default_value',
        "frame * 0.14",
        [],
    )
    add_driver(
        bpy.data.objects["Neon_Light"].data,
        "energy",
        "16.0 * np",
        [("np", rig, '["neon_power"]')],
    )

    # Ruhmkorff & Candle
    add_driver(
        bpy.data.materials["Mat_RuhmkorffSpark"].node_tree,
        'nodes["EmissionPower"].outputs[0].default_value',
        "26.0 * sp * abs(sin(frame * 2.1))",
        [("sp", rig, '["spark_power"]')],
    )
    add_driver(
        bpy.data.objects["Ruhmkorff_Spark_Light"].data,
        "energy",
        "22.0 * sp * abs(sin(frame * 2.1))",
        [("sp", rig, '["spark_power"]')],
    )
    add_driver(
        bpy.data.objects["Candle_Key_Light"].data,
        "energy",
        "15.5 + 1.8 * sin(frame * 0.37) + 0.9 * cos(frame * 0.89)",
        [],
    )


def build_multicam_animation(seq: dict):
    scene = bpy.context.scene
    scene.timeline_markers.clear()

    cam_names = {s["camera"] for s in seq["shots"]}
    for cname in cam_names:
        cam_obj = bpy.data.objects.get(cname)
        if cam_obj:
            cam_obj.animation_data_clear()
            if cam_obj.data:
                cam_obj.data.animation_data_clear()

    for shot in seq["shots"]:
        cname = shot["camera"]
        cam_obj = bpy.data.objects.get(cname)
        if not cam_obj:
            raise KeyError(f"Camera '{cname}' missing in scene")

        m = scene.timeline_markers.new(shot["id"], frame=int(shot["start_frame"]))
        m.camera = cam_obj

        if shot.get("aperture_fstop"):
            cam_obj.data.dof.use_dof = True
            cam_obj.data.dof.aperture_fstop = float(shot["aperture_fstop"])

        for kf_item in shot["keyframes"]:
            fr = int(kf_item["frame"])
            cloc = Vector(kf_item["camera_loc"])
            tloc = Vector(kf_item["target_loc"])
            lens = float(kf_item.get("lens_mm", shot.get("lens_mm", 45.0)))

            cam_obj.location = cloc
            vec = tloc - cloc
            cam_obj.rotation_mode = "XYZ"
            cam_obj.rotation_euler = vec.to_track_quat("-Z", "Y").to_euler()
            cam_obj.data.lens = lens
            cam_obj.data.dof.focus_distance = vec.length

            cam_obj.keyframe_insert(data_path="location", frame=fr)
            cam_obj.keyframe_insert(data_path="rotation_euler", frame=fr)
            cam_obj.data.keyframe_insert(data_path="lens", frame=fr)
            cam_obj.data.keyframe_insert(data_path="dof.focus_distance", frame=fr)

    for cname in cam_names:
        cam_obj = bpy.data.objects.get(cname)
        for id_data in (cam_obj, cam_obj.data):
            if id_data and id_data.animation_data and id_data.animation_data.action:
                for fc in get_action_fcurves(id_data.animation_data.action):
                    for kp in fc.keyframe_points:
                        kp.interpolation = "BEZIER"
                        kp.handle_left_type = "AUTO_CLAMPED"
                        kp.handle_right_type = "AUTO_CLAMPED"

    if seq["shots"]:
        scene.camera = bpy.data.objects[seq["shots"][0]["camera"]]


def active_camera_for_frame(seq: dict, frame: int) -> str:
    for shot in seq["shots"]:
        if int(shot["start_frame"]) <= frame <= int(shot["end_frame"]):
            return shot["camera"]
    return seq["shots"][0]["camera"]


def configure_cycles_metal(samples=24, width=960, height=540):
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    cp = bpy.context.preferences.addons["cycles"].preferences
    cp.compute_device_type = "METAL"
    cp.get_devices()
    for d in cp.devices:
        d.use = d.type == "METAL"
    scene.cycles.device = "GPU"
    scene.cycles.samples = samples
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.025
    scene.cycles.use_denoising = True
    scene.cycles.volume_bounces = 0
    scene.cycles.volume_step_rate = 5.0
    scene.cycles.volume_max_steps = 32
    scene.render.use_persistent_data = True
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"


def apply_eevee_glass_override():
    """EEVEE Next playblast optimization AFTER saving .blend: fast BLENDED transparent glass & plasma."""
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_EEVEE"
    scene.eevee.taa_render_samples = 8
    scene.render.use_persistent_data = True
    scene.render.resolution_x = 854
    scene.render.resolution_y = 480
    scene.render.resolution_percentage = 100

    blended_mats = [
        "Mat_TubeGlass",
        "Mat_LeydenGlass",
        "Mat_FlintPrism",
        "Mat_CrownWindowGlass",
        "Mat_ArgonFilament",
        "Mat_ArgonCorona",
        "Mat_ArgonScorch",
        "Mat_ShortArc",
        "Mat_ArgonPopFlash",
        "Mat_FaultSpark",
        "Mat_ArgonSmoke",
        "Mat_CarbonArc",
        "Mat_CarbonTipGlow",
        "Mat_CarbonCorona",
        "Mat_CarbonEmber",
        "Mat_HydrogenCore",
        "Mat_HydrogenMantle",
        "Mat_BalmerRay_Ha",
        "Mat_BalmerRay_Hb",
        "Mat_BalmerRay_Hg",
        "Mat_BalmerRay_Hd",
        "Mat_NeonStriated",
        "Mat_RuhmkorffSpark",
    ]
    for mname in blended_mats:
        mat = bpy.data.materials.get(mname)
        if mat:
            mat.surface_render_method = "BLENDED"

    for gname in ("Mat_TubeGlass", "Mat_LeydenGlass", "Mat_FlintPrism", "Mat_CrownWindowGlass"):
        mat = bpy.data.materials.get(gname)
        if not mat:
            continue
        nt = mat.node_tree
        nt.nodes.clear()
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        lw = nt.nodes.new("ShaderNodeLayerWeight")
        lw.inputs["Blend"].default_value = 0.25
        mul = nt.nodes.new("ShaderNodeMath")
        mul.operation = "MULTIPLY"
        mul.inputs[1].default_value = 0.22 if "Window" in gname else (0.55 if "Prism" in gname else 0.36)
        transp = nt.nodes.new("ShaderNodeBsdfTransparent")
        transp.inputs["Color"].default_value = (0.95, 0.97, 0.98, 1.0)
        gloss = nt.nodes.new("ShaderNodeBsdfGlossy")
        gloss.inputs["Color"].default_value = (0.96, 0.98, 1.0, 1.0)
        gloss.inputs["Roughness"].default_value = 0.04
        mix = nt.nodes.new("ShaderNodeMixShader")
        nt.links.new(lw.outputs["Fresnel"], mul.inputs[0])
        nt.links.new(mul.outputs["Value"], mix.inputs["Fac"])
        nt.links.new(transp.outputs["BSDF"], mix.inputs[1])
        nt.links.new(gloss.outputs["BSDF"], mix.inputs[2])
        nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])


def render_stills(seq: dict, out_dir: str, only_shot: int | None = None, only_slot: str | None = None):
    os.makedirs(out_dir, exist_ok=True)
    configure_cycles_metal(samples=24, width=960, height=540)
    scene = bpy.context.scene
    manifest_path = os.path.join(out_dir, "manifest.json")

    shots_out = []
    for s_idx, shot in enumerate(seq["shots"], start=1):
        previews = shot.get("previews") or [
            {"slot": "start", "frame": shot["start_frame"], "caption": f"{shot['label']} (Start)"},
            {"slot": "peak", "frame": (shot["start_frame"] + shot["end_frame"]) // 2, "caption": f"{shot['label']} (Peak)"},
            {"slot": "end", "frame": shot["end_frame"], "caption": f"{shot['label']} (End)"},
        ]
        prev_map = {}
        for pv in previews:
            slot = pv["slot"]
            fr = int(pv["frame"])
            fname = f"shot_{s_idx:02d}_{slot}.png"
            fpath = os.path.join(out_dir, fname)
            cam_name = shot["camera"]

            should_render = (only_shot is None or only_shot == s_idx) and (only_slot is None or only_slot == slot)
            if should_render:
                scene.camera = bpy.data.objects[cam_name]
                scene.frame_set(fr)
                scene.render.filepath = fpath
                bpy.ops.render.render(write_still=True)

            prev_map[slot] = {
                "slot": slot,
                "frame": fr,
                "caption": pv["caption"],
                "file": fname,
            }

        shots_out.append(
            {
                "shot": s_idx,
                "id": shot["id"],
                "label": shot["label"],
                "camera": shot["camera"],
                "start_frame": shot["start_frame"],
                "end_frame": shot["end_frame"],
                "previews": prev_map,
            }
        )

    manifest_data = {
        "project": seq.get("project", "gemini_study"),
        "title": seq.get("title", "Google Gemini Royal Study"),
        "fps": seq.get("fps", 24),
        "frame_end": seq.get("frame_end", 672),
        "shots": shots_out,
    }
    with open(manifest_path, "w") as f:
        json.dump(manifest_data, f, indent=2)
    print("WROTE SHOT MANIFEST", manifest_path)


def build_contact_sheet_with_pillow(seq: dict, seq_path: str, stills_dir: str, out_png: str):
    """Assemble 7-row (Shot 1..7) x 3-col (Start / Peak / End) storyboard contact sheet + timeline strip."""
    os.makedirs(os.path.dirname(out_png), exist_ok=True)
    helper = r"""
import json, os, sys
from PIL import Image, ImageDraw, ImageFont

seq_path, stills_dir, out_png = sys.argv[1:4]
with open(seq_path) as f:
    seq = json.load(f)

shots = seq["shots"]
slots = ["start", "peak", "end"]
tw, th = 384, 216
pad = 14
left_lbl = 160
hdr_h = 84
row_h = th + 32
dope_h = 148
W = left_lbl + len(slots) * (tw + pad) + pad
H = hdr_h + len(shots) * row_h + pad + dope_h

canvas = Image.new("RGB", (W, H), (14, 15, 19))
draw = ImageDraw.Draw(canvas)

font_path = "/System/Library/Fonts/Supplemental/Baskerville.ttc"
try:
    f_big = ImageFont.truetype(font_path, 30)
    f_sm = ImageFont.truetype(font_path, 18)
    f_xs = ImageFont.truetype(font_path, 15)
except Exception:
    f_big = f_sm = f_xs = ImageFont.load_default()

draw.text((pad, 16), f"TheFocus.AI — {seq.get('title', 'Gemini Study')} · Shot Storyboard", fill=(242, 224, 184), font=f_big)
draw.text((pad, 52), f"{len(shots)} Shots (Start / Peak / End) · {seq['frame_end']} frames ({seq['frame_end']/seq['fps']:.1f}s @ {seq['fps']} fps)", fill=(162, 174, 194), font=f_sm)

for si, sh in enumerate(shots):
    y0 = hdr_h + si * row_h
    draw.rectangle((pad, y0, left_lbl - 8, y0 + th), fill=(22, 24, 30), outline=(56, 62, 76), width=1)
    draw.text((pad + 10, y0 + 18), f"SHOT {si+1}", fill=(242, 206, 128), font=f_sm)
    draw.text((pad + 10, y0 + 48), f"f{sh['start_frame']}–f{sh['end_frame']}", fill=(142, 188, 224), font=f_xs)
    draw.text((pad + 10, y0 + 74), sh["camera"], fill=(154, 162, 176), font=f_xs)
    # Wrap short title
    words = sh["label"].replace("—", "").split()
    line1, line2 = " ".join(words[:3]), " ".join(words[3:6])
    draw.text((pad + 10, y0 + 112), line1, fill=(226, 228, 235), font=f_xs)
    if line2:
        draw.text((pad + 10, y0 + 134), line2, fill=(226, 228, 235), font=f_xs)

    pvs = {p["slot"]: p for p in sh.get("previews", [])}
    for ci, slot in enumerate(slots):
        x0 = left_lbl + ci * (tw + pad)
        img_p = os.path.join(stills_dir, f"shot_{si+1:02d}_{slot}.png")
        if os.path.exists(img_p):
            im = Image.open(img_p).convert("RGB").resize((tw, th), Image.Resampling.LANCZOS)
            canvas.paste(im, (x0, y0))
        draw.rectangle((x0, y0, x0 + tw, y0 + th), outline=(70, 76, 90), width=2)
        pv = pvs.get(slot, {})
        cap = pv.get("caption", slot.title())
        fr = pv.get("frame", sh["start_frame"])
        draw.text((x0 + 6, y0 + th + 5), f"{slot.upper()} f{fr} — {cap[:42]}", fill=(220, 224, 232), font=f_xs)

# Timeline Dope-Sheet Strip
dy0 = H - dope_h + 10
bx0, bx1 = pad + 88, W - pad - 20
f_max = max(1, int(seq["frame_end"]))
draw.rectangle((pad, dy0, W - pad, H - 14), fill=(22, 24, 30), outline=(54, 60, 74), width=1)
draw.text((pad + 12, dy0 + 12), "TIMELINE", fill=(214, 184, 122), font=f_xs)

palette = [(72, 102, 148), (118, 86, 172), (186, 126, 48), (168, 56, 98), (188, 72, 32), (82, 132, 118), (74, 96, 138)]
for si, sh in enumerate(shots):
    sx0 = int(bx0 + (sh["start_frame"] / f_max) * (bx1 - bx0))
    sx1 = int(bx0 + (sh["end_frame"] / f_max) * (bx1 - bx0))
    draw.rectangle((sx0, dy0 + 34, sx1 - 2, dy0 + 62), fill=palette[si % len(palette)])
    draw.text((sx0 + 6, dy0 + 40), f"S{si+1}", fill=(250, 250, 252), font=f_xs)

for ci, (k, vf) in enumerate(sorted(seq["cues"].items(), key=lambda kv: kv[1])):
    cx = int(bx0 + (int(vf) / f_max) * (bx1 - bx0))
    ty = dy0 + 70 + (ci % 3) * 18
    draw.line((cx, dy0 + 30, cx, ty + 14), fill=(255, 206, 96), width=2)
    draw.text((cx + 4, ty), f"{k} ({vf})", fill=(255, 206, 96), font=f_xs)

canvas.save(out_png)
print("WROTE CONTACT SHEET", out_png)
"""
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False) as tf:
        tf.write(helper)
        hp = tf.name
    try:
        subprocess.run(
            [UV_BIN, "run", "--with", "pillow", "python3", hp, seq_path, stills_dir, out_png],
            check=True,
        )
    finally:
        os.unlink(hp)


def render_animation_mp4(seq: dict, out_mp4: str, eevee: bool = True):
    os.makedirs(os.path.dirname(out_mp4), exist_ok=True)
    if eevee:
        apply_eevee_glass_override()
    else:
        configure_cycles_metal(samples=40, width=1920, height=1080)

    scene = bpy.context.scene
    frames_dir = (
        os.path.join(os.path.dirname(out_mp4), "_tmp_eevee_frames")
        if eevee
        else os.path.join(os.path.dirname(out_mp4), "gemini_final_frames")
    )
    os.makedirs(frames_dir, exist_ok=True)
    scene.render.image_settings.file_format = "PNG"
    scene.render.filepath = os.path.join(frames_dir, "frame_")
    if not eevee:
        scene.render.use_overwrite = False
        scene.render.use_placeholder = True
    bpy.ops.render.render(animation=True)

    encode_cmd = [
        FFMPEG_BIN,
        "-y",
        "-framerate",
        str(seq.get("fps", 24)),
        "-i",
        os.path.join(frames_dir, "frame_%04d.png"),
        "-c:v",
        "libx264",
    ]
    if not eevee:
        encode_cmd += ["-crf", "18", "-preset", "medium"]
    encode_cmd += ["-pix_fmt", "yuv420p", "-movflags", "+faststart", out_mp4]

    subprocess.run(encode_cmd, check=True)
    print("WROTE MP4", out_mp4, os.path.getsize(out_mp4))


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--blend", default=os.path.join(ROOT, "gemini_study_base.blend"))
    ap.add_argument("--sequence", default=os.path.join(ROOT, "shots", "gemini_promo_sequence.json"))
    ap.add_argument("--out-blend", default=os.path.join(ROOT, "gemini_study_promo.blend"))
    ap.add_argument("--render-stills", default=None)
    ap.add_argument("--only-shot", type=int, default=None)
    ap.add_argument("--only-slot", default=None)
    ap.add_argument("--contact-sheet", default=None)
    ap.add_argument("--render-eevee", default=None)
    ap.add_argument("--render-cycles-final", default=None)
    return ap.parse_args(argv)


def main():
    args = parse_args()
    with open(args.sequence, "r") as f:
        seq = json.load(f)

    bpy.ops.wm.open_mainfile(filepath=args.blend)
    build_rig_and_drivers(seq)
    build_multicam_animation(seq)

    if args.out_blend and not args.only_shot:
        bpy.ops.file.pack_all()
        bpy.ops.wm.save_as_mainfile(filepath=args.out_blend)
        print("SAVED ANIMATED BLEND", args.out_blend, os.path.getsize(args.out_blend))

    if args.render_stills:
        render_stills(seq, args.render_stills, only_shot=args.only_shot, only_slot=args.only_slot)

    if args.contact_sheet and not args.only_shot:
        stills_dir = args.render_stills or os.path.join(ROOT, "renders", "gemini_stills")
        build_contact_sheet_with_pillow(seq, args.sequence, stills_dir, args.contact_sheet)

    if args.render_eevee:
        render_animation_mp4(seq, args.render_eevee, eevee=True)

    if args.render_cycles_final:
        render_animation_mp4(seq, args.render_cycles_final, eevee=False)


if __name__ == "__main__":
    main()
