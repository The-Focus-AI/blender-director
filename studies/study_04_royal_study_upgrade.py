"""Study 4: Applying Sundar-Class Physics Back to Our 18th-Century Royal Study (Before vs. After).

Non-destructively loads gemini_study_promo.blend at frame 514 (Peak Neon Striated Column),
renders a controlled 640x720 portrait Before still, applies the 3 physical upgrades:
  1. True 3D Volumetric Striated Neon Plasma + blackened internal cathode + double-wall borosilicate + 3D knurled collar
  2. Chiaroscuro lighting ratio (~65% ambient/fill reduction) + varnished DarkOak multi-scale specular roughness (0.16..0.36)
  3. 72mm f/2.2 optical bokeh & restrained Fog Glow (Threshold=3.2, Strength=0.18)

Saves:
  - studies/study_04_before.png
  - studies/study_04_after.png
  - studies/study_04_ab_still.png (1280x720 side-by-side)
  - studies/study_04_royal_upgraded.blend
"""

from __future__ import annotations

import math
import subprocess
import sys
from pathlib import Path

import bpy
import bmesh
from mathutils import Vector

REPO_DIR = Path(__file__).resolve().parent.parent
STUDIES_DIR = Path(__file__).resolve().parent
if str(STUDIES_DIR) not in sys.path:
    sys.path.insert(0, str(STUDIES_DIR))

import study_utils as su
import study_01_volumetric_plasma as s1


def set_neon_portrait_camera(
    scene: bpy.types.Scene, fstop: float, lens_mm: float = 72.0, use_dof: bool = True
) -> bpy.types.Object:
    cam_data = bpy.data.cameras.new(f"Cam_Study4_{fstop}_Data")
    cam_data.lens = lens_mm
    cam_data.clip_start = 0.01
    cam_data.clip_end = 50.0
    cam_data.dof.use_dof = use_dof
    loc = Vector((0.73, -0.84, 0.21))
    tgt_loc = Vector((0.85, 0.0, 0.21))
    cam_data.dof.focus_distance = (tgt_loc - loc).length
    cam_data.dof.aperture_fstop = fstop
    cam_data.dof.aperture_blades = 7

    cam = bpy.data.objects.new(f"Cam_Study4_{fstop}", cam_data)
    bpy.context.collection.objects.link(cam)
    cam.location = loc

    tgt = bpy.data.objects.get("Study4_CamTarget")
    if tgt is None:
        tgt = bpy.data.objects.new("Study4_CamTarget", None)
        bpy.context.collection.objects.link(tgt)
    tgt.location = tgt_loc

    c = cam.constraints.new("TRACK_TO")
    c.target = tgt
    c.track_axis = "TRACK_NEGATIVE_Z"
    c.up_axis = "UP_Y"
    scene.camera = cam
    return cam


def add_varnish_roughness_to_oak() -> None:
    """Link multi-scale oil-varnish specular variation (0.16..0.36) into Mat_DarkOak."""
    mat = bpy.data.materials.get("Mat_DarkOak")
    if not mat or not mat.node_tree:
        return
    nt = mat.node_tree
    bsdf = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeBsdfPrincipled"), None)
    tex = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeTexCoord"), None)
    if not bsdf or not tex:
        return

    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 16.0
    noise.inputs["Detail"].default_value = 6.0
    noise.inputs["Roughness"].default_value = 0.65

    ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].position = 0.28
    ramp.color_ramp.elements[0].color = (0.15, 0.15, 0.15, 1.0)
    ramp.color_ramp.elements[1].position = 0.75
    ramp.color_ramp.elements[1].color = (0.36, 0.36, 0.36, 1.0)

    nt.links.new(tex.outputs["Object"], noise.inputs["Vector"])
    nt.links.new(noise.outputs["Fac"], ramp.inputs["Fac"])
    nt.links.new(ramp.outputs["Color"], bsdf.inputs["Roughness"])


def apply_chiaroscuro_lighting(scene: bpy.types.Scene) -> None:
    """Dial back uniform studio/world fill by ~65% so Neon volume + candle sculpt the desk."""
    if scene.world and scene.world.node_tree:
        bg = scene.world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs["Strength"].default_value = 0.08

    scales = {
        "Study_Desk_Fill": 0.30,
        "Bookcase_Rim_Fill": 0.35,
        "Moonlight_Key": 0.42,
        "Candle_Key_Light": 0.85,
        "Neon_Light": 0.85,
    }
    for name, factor in scales.items():
        obj = bpy.data.objects.get(name)
        if obj and obj.type == "LIGHT":
            obj.data.energy *= factor


def upgrade_station3_neon_to_volumetric() -> None:
    """Swap Station 3 surface-emissive Neon tube for volumetric plasma + borosilicate + knurled collar."""
    old_glass = bpy.data.objects.get("Neon_Tube_Glass")
    old_core = bpy.data.objects.get("Neon_StriatedCore")
    if old_glass:
        old_glass.hide_render = True
        old_glass.hide_viewport = True
    if old_core:
        old_core.hide_render = True
        old_core.hide_viewport = True

    x0 = 0.85
    mat_brass = su.make_brass_material("Mat_S3_KnurledBrass", roughness=0.20, color=(0.82, 0.60, 0.24))
    mat_steel = su.make_dark_steel_material("Mat_S3_CathodeSteel", roughness=0.28)
    mat_glass = su.make_borosilicate_glass_material("Mat_S3_Borosilicate")

    # Add precision 45-deg diamond-knurled collar sitting atop S3_BrassCap_Cathode (z=0.088..0.118)
    collar = su.build_knurled_brass_collar(
        "S3_Upgraded_KnurledCollar",
        radius=0.0255,
        height=0.030,
        z_base=0.088,
        segments=52,
        rings=8,
        knurl_depth=0.0010,
        inner_radius=0.017,
    )
    collar.location = (x0, 0.0, 0.0)
    collar.data.materials.append(mat_brass)

    # Internal blackened cathode cup + pin + anode cap visible inside the gas
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=32, radius=0.010, depth=0.036, location=(x0, 0.0, 0.116)
    )
    cath = bpy.context.active_object
    cath.name = "S3_Upgraded_CathodeCup"
    cath.data.materials.append(mat_steel)

    bpy.ops.mesh.primitive_cylinder_add(
        vertices=16, radius=0.0022, depth=0.032, location=(x0, 0.0, 0.144)
    )
    pin = bpy.context.active_object
    pin.name = "S3_Upgraded_CathodePin"
    pin.data.materials.append(mat_steel)

    # Solidified hollow borosilicate glass tube matching S3 dimensions (outer R=0.0225, z=0.10..0.478)
    glass = su.build_solidified_glass_tube(
        "S3_Upgraded_BorosilicateGlass",
        outer_radius=0.0225,
        wall_thickness=0.0034,
        z_bottom=0.098,
        z_top=0.480,
        segments=56,
    )
    glass.location = (x0, 0.0, 0.0)
    glass.data.materials.append(mat_glass)

    # True 3D Volumetric Neon Striated Plasma inside glass
    vol_r = 0.0185
    vol_h = 0.358
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=40, radius=vol_r, depth=vol_h, location=(x0, 0.0, 0.287)
    )
    vol = bpy.context.active_object
    vol.name = "S3_Upgraded_NeonVolume"
    vol.visible_shadow = False

    mat_vol = s1.make_volumetric_plasma_material(
        "Mat_S3_VolNeon",
        radius=vol_r,
        z_half=vol_h * 0.5,
        color_outer=(1.0, 0.08, 0.015),
        color_mid=(1.0, 0.24, 0.05),
        color_core=(1.0, 0.48, 0.18),
        peak_strength=88.0,
        striation_freq=56.0,
    )
    vol.data.materials.append(mat_vol)


def build_and_render() -> None:
    src_blend = REPO_DIR / "gemini_study_promo.blend"
    bpy.ops.wm.open_mainfile(filepath=str(src_blend))

    scene = bpy.context.scene
    scene.frame_set(514)
    bpy.context.view_layer.update()

    # 1) Render BEFORE still (unmodified lighting/materials/Neon tube, same portrait camera)
    su.configure_cycles_metal(scene, width=640, height=720, samples=48, volume_step_rate=0.35)
    set_neon_portrait_camera(scene, fstop=5.6, lens_mm=72.0, use_dof=True)
    before_path = STUDIES_DIR / "study_04_before.png"
    scene.render.filepath = str(before_path)
    bpy.ops.render.render(write_still=True)

    # 2) Apply the 3 Sundar-class physical upgrades
    su.configure_cycles_metal(scene, width=640, height=720, samples=56, volume_step_rate=0.22)
    upgrade_station3_neon_to_volumetric()
    apply_chiaroscuro_lighting(scene)
    add_varnish_roughness_to_oak()
    su.setup_subtle_glare(scene, threshold=3.2, strength=0.18, size=7)
    set_neon_portrait_camera(scene, fstop=2.2, lens_mm=72.0, use_dof=True)

    upgraded_blend = STUDIES_DIR / "study_04_royal_upgraded.blend"
    bpy.ops.wm.save_as_mainfile(filepath=str(upgraded_blend))

    after_path = STUDIES_DIR / "study_04_after.png"
    scene.render.filepath = str(after_path)
    bpy.ops.render.render(write_still=True)

    ab_path = STUDIES_DIR / "study_04_ab_still.png"
    subprocess.run(
        [
            "/Users/wschenk/.local/bin/uv",
            "run",
            "--with",
            "pillow",
            "python3",
            "-c",
            (
                "from PIL import Image, ImageDraw; "
                f"a = Image.open('{before_path}'); b = Image.open('{after_path}'); "
                "c = Image.new('RGB', (1280, 720)); c.paste(a, (0, 0)); c.paste(b, (640, 0)); "
                "d = ImageDraw.Draw(c); d.line([(640, 0), (640, 720)], fill=(210, 180, 110), width=3); "
                f"c.save('{ab_path}')"
            ),
        ],
        check=True,
    )
    print(f"Study 4 complete: {ab_path}")


if __name__ == "__main__":
    build_and_render()
