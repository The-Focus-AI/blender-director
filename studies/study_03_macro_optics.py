"""Study 3: Macro Optics, Micro-Geometry & Contact Grounding (Before vs. After).

Renders two 640x720 scenes and stitches them into studies/study_03_ab_still.png (1280x720):
  LEFT  ("Before"): Flat ambient world + smooth cylinder + flat label + 35mm f/8 deep DOF
  RIGHT ("After") : Chiaroscuro lighting + torn curled masking tape + knurled brass & GAS valve + 95mm f/1.8 bokeh

Outputs:
  - studies/study_03_before.png
  - studies/study_03_after.png
  - studies/study_03_ab_still.png
  - studies/study_03_macro_optics.blend (After scene saved)
"""

from __future__ import annotations

import math
import random
import subprocess
import sys
from pathlib import Path

import bpy
import bmesh

STUDIES_DIR = Path(__file__).resolve().parent
if str(STUDIES_DIR) not in sys.path:
    sys.path.insert(0, str(STUDIES_DIR))

import study_utils as su


def make_tape_material(flat: bool = False) -> bpy.types.Material:
    mat = bpy.data.materials.new("Mat_Tape_Flat" if flat else "Mat_Tape_Crepe")
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")

    tex_coord = nt.nodes.new("ShaderNodeTexCoord")
    img_col = nt.nodes.new("ShaderNodeTexImage")
    img_col.image = bpy.data.images.load(str(STUDIES_DIR / "textures/tape_argon.png"))
    img_col.extension = "EXTEND"
    nt.links.new(tex_coord.outputs["UV"], img_col.inputs["Vector"])
    nt.links.new(img_col.outputs["Color"], bsdf.inputs["Base Color"])

    if flat:
        bsdf.inputs["Roughness"].default_value = 0.58
    else:
        bsdf.inputs["Roughness"].default_value = 0.82
        bsdf.inputs["Subsurface Weight"].default_value = 0.22
        bsdf.inputs["Subsurface Scale"].default_value = 0.002

        img_bump = nt.nodes.new("ShaderNodeTexImage")
        img_bump.image = bpy.data.images.load(
            str(STUDIES_DIR / "textures/tape_argon_bump.png")
        )
        img_bump.image.colorspace_settings.name = "Non-Color"
        img_bump.extension = "EXTEND"

        bump = nt.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.14
        bump.inputs["Distance"].default_value = 0.0005

        nt.links.new(tex_coord.outputs["UV"], img_bump.inputs["Vector"])
        nt.links.new(img_bump.outputs["Color"], bump.inputs["Height"])
        nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def build_flat_tape(mat_tape: bpy.types.Material) -> bpy.types.Object:
    bpy.ops.mesh.primitive_plane_add(size=1.0, location=(0.0, 0.0, 0.0006))
    obj = bpy.context.active_object
    obj.name = "Tape_Flat"
    obj.scale = (0.088, 0.025, 1.0)
    bpy.ops.object.transform_apply(scale=True)
    obj.data.materials.append(mat_tape)
    return obj


def build_torn_curled_tape(mat_tape: bpy.types.Material) -> bpy.types.Object:
    """Build jagged torn masking tape in bmesh with lifted end curls casting contact shadows."""
    mesh = bpy.data.meshes.new("Tape_Torn_Mesh")
    obj = bpy.data.objects.new("Tape_Torn", mesh)
    bpy.context.collection.objects.link(obj)

    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")

    w = 0.088
    h = 0.025
    nx = 32
    ny = 18
    rng = random.Random(17)

    # Jagged torn profiles along left (i=0) and right (i=nx) edges
    left_tear = [rng.uniform(-0.0025, 0.0038) for _ in range(ny + 1)]
    right_tear = [rng.uniform(-0.0038, 0.0025) for _ in range(ny + 1)]

    grid = []
    for iy in range(ny + 1):
        v_coord = iy / ny
        y = (v_coord - 0.5) * h
        row = []
        for ix in range(nx + 1):
            u_coord = ix / nx
            x_base = (u_coord - 0.5) * w
            if ix == 0:
                x = x_base + left_tear[iy]
            elif ix == nx:
                x = x_base + right_tear[iy]
            else:
                x = x_base

            # Realistic peel curl at both torn ends + subtle paper wave
            dist_edge = max(0.0, abs(u_coord - 0.5) - 0.34) / 0.16
            curl_z = 0.00018 + 0.00125 * (dist_edge ** 2.1)
            wave_z = 0.00012 * math.sin(u_coord * math.pi * 3.0 + v_coord * 1.4)
            z = curl_z + wave_z
            vert = bm.verts.new((x, y, z))
            row.append((vert, u_coord, v_coord))
        grid.append(row)

    for iy in range(ny):
        for ix in range(nx):
            v00, u00, w00 = grid[iy][ix]
            v10, u10, w10 = grid[iy][ix + 1]
            v11, u11, w11 = grid[iy + 1][ix + 1]
            v01, u01, w01 = grid[iy + 1][ix]
            f = bm.faces.new((v00, v10, v11, v01))
            f.smooth = True
            uvs = [(u00, w00), (u10, w10), (u11, w11), (u01, w01)]
            for loop, uv in zip(f.loops, uvs):
                loop[uv_layer].uv = uv

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()

    solid = obj.modifiers.new("PaperThickness", "SOLIDIFY")
    solid.thickness = 0.00024
    solid.offset = 1.0
    obj.data.materials.append(mat_tape)
    return obj


def build_background_gas_valve(
    loc: tuple[float, float, float],
    mat_brass: bpy.types.Material,
    mat_steel: bpy.types.Material,
) -> None:
    """Machined brass GAS stopcock valve & hose barb sitting in optical bokeh."""
    x, y, z = loc
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=32, radius=0.017, depth=0.008, location=(x, y, z + 0.004)
    )
    flange = bpy.context.active_object
    flange.data.materials.append(mat_brass)

    bpy.ops.mesh.primitive_cylinder_add(
        vertices=32, radius=0.011, depth=0.036, location=(x, y, z + 0.026)
    )
    stem = bpy.context.active_object
    for f in stem.data.polygons:
        f.use_smooth = True
    stem.data.materials.append(mat_brass)

    # Side gas spout + curved lever
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=24,
        radius=0.0055,
        depth=0.028,
        location=(x + 0.014, y - 0.006, z + 0.032),
        rotation=(0.0, math.radians(108), math.radians(-20)),
    )
    spout = bpy.context.active_object
    for f in spout.data.polygons:
        f.use_smooth = True
    spout.data.materials.append(mat_brass)

    bpy.ops.mesh.primitive_cylinder_add(
        vertices=16,
        radius=0.0032,
        depth=0.038,
        location=(x - 0.015, y + 0.004, z + 0.044),
        rotation=(math.radians(82), 0.0, math.radians(72)),
    )
    lever = bpy.context.active_object
    for f in lever.data.polygons:
        f.use_smooth = True
    lever.data.materials.append(mat_brass)

    bpy.ops.mesh.primitive_cylinder_add(
        vertices=24, radius=0.010, depth=0.005, location=(x, y, z + 0.046)
    )
    cap = bpy.context.active_object
    cap.data.materials.append(mat_steel)


def render_before() -> Path:
    scene = su.reset_scene()
    su.configure_cycles_metal(scene, width=640, height=720, samples=56)
    # Flat warm ambient world
    su.set_chiaroscuro_world(scene, strength=0.30)

    # Flat uniform bench
    mat_flat_bench = bpy.data.materials.new("Mat_FlatBench")
    bsdf = mat_flat_bench.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (0.045, 0.048, 0.055, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.50

    bpy.ops.mesh.primitive_plane_add(size=2.4, location=(0.0, 0.0, 0.0))
    bench = bpy.context.active_object
    bench.data.materials.append(mat_flat_bench)

    mat_brass = su.make_brass_material("Mat_FlatBrass", roughness=0.28)
    mat_tape = make_tape_material(flat=True)
    build_flat_tape(mat_tape)

    # Simple smooth cylinder stand behind tape (no knurling, no valve)
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=36, radius=0.028, depth=0.014, location=(0.005, 0.115, 0.007)
    )
    bpy.context.active_object.data.materials.append(mat_brass)
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=36, radius=0.018, depth=0.045, location=(0.005, 0.115, 0.036)
    )
    bpy.context.active_object.data.materials.append(mat_brass)

    # Broad flat overhead studio fill
    bpy.ops.object.light_add(type="AREA", location=(0.0, -0.18, 0.55))
    fill = bpy.context.active_object
    fill.data.energy = 8.5
    fill.data.size = 1.1
    fill.data.spread = math.radians(170)

    su.add_tracked_camera(
        scene,
        name="Cam_Before",
        location=(0.0, -0.165, 0.062),
        target=(0.0, 0.008, 0.002),
        lens_mm=40.0,
        fstop=8.0,
    )

    out_path = STUDIES_DIR / "study_03_before.png"
    scene.render.filepath = str(out_path)
    bpy.ops.render.render(write_still=True)
    return out_path


def render_after() -> Path:
    scene = su.reset_scene()
    su.configure_cycles_metal(scene, width=640, height=720, samples=64)
    su.set_chiaroscuro_world(scene, strength=0.0)
    su.setup_subtle_glare(scene, threshold=3.4, strength=0.14, size=7)

    mat_bench = su.make_slate_bench_material()
    mat_brass = su.make_brass_material(roughness=0.18)
    mat_steel = su.make_dark_steel_material(roughness=0.26)
    mat_tape = make_tape_material(flat=False)

    bpy.ops.mesh.primitive_plane_add(size=2.4, location=(0.0, 0.0, 0.0))
    bench = bpy.context.active_object
    bench.data.materials.append(mat_bench)

    build_torn_curled_tape(mat_tape)

    # Hex brass base + diamond knurled collar behind tape in bokeh
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=6, radius=0.031, depth=0.012, location=(0.010, 0.120, 0.006)
    )
    hex_b = bpy.context.active_object
    bev = hex_b.modifiers.new("Bev", "BEVEL")
    bev.width = 0.0014
    hex_b.data.materials.append(mat_brass)

    collar = su.build_knurled_brass_collar(
        "After_KnurledCollar",
        radius=0.020,
        height=0.025,
        z_base=0.012,
        segments=48,
        rings=8,
        knurl_depth=0.0009,
    )
    collar.location = (0.010, 0.120, 0.0)
    collar.data.materials.append(mat_brass)

    build_background_gas_valve((-0.044, 0.142, 0.0), mat_brass, mat_steel)

    # Chiaroscuro lighting: gentle grazing rim (macro 0.25m scale -> ~0.3-0.7W, NOT multi-watt!)
    tgt = bpy.data.objects.new("Light_Tgt", None)
    bpy.context.collection.objects.link(tgt)
    tgt.location = (0.0, 0.015, 0.005)

    bpy.ops.object.light_add(type="AREA", location=(-0.14, 0.26, 0.28))
    rim = bpy.context.active_object
    rim.data.energy = 0.36
    rim.data.size = 0.24
    rim.data.spread = math.radians(52)
    rim.data.color = (0.86, 0.91, 1.0)
    c1 = rim.constraints.new("TRACK_TO")
    c1.target = tgt
    c1.track_axis = "TRACK_NEGATIVE_Z"
    c1.up_axis = "UP_Y"

    # Subtle Argon lavender glow catching rough-specular slate behind tape
    bpy.ops.object.light_add(type="AREA", location=(0.010, 0.120, 0.12))
    argon_bounce = bpy.context.active_object
    argon_bounce.data.energy = 0.26
    argon_bounce.data.size = 0.08
    argon_bounce.data.spread = math.radians(90)
    argon_bounce.data.color = (0.42, 0.34, 1.0)
    argon_bounce.rotation_euler = (math.radians(24), 0.0, 0.0)

    # Warm kiss for brass valve bokeh highlights
    bpy.ops.object.light_add(type="AREA", location=(0.20, 0.04, 0.18))
    brass_kiss = bpy.context.active_object
    brass_kiss.data.energy = 0.15
    brass_kiss.data.size = 0.14
    brass_kiss.data.spread = math.radians(46)
    brass_kiss.data.color = (1.0, 0.88, 0.72)
    c2 = brass_kiss.constraints.new("TRACK_TO")
    c2.target = collar
    c2.track_axis = "TRACK_NEGATIVE_Z"
    c2.up_axis = "UP_Y"

    # 95mm macro telephoto f/1.8 locked onto torn Argon tape ink
    su.add_tracked_camera(
        scene,
        name="Cam_After",
        location=(0.0, -0.255, 0.088),
        target=(0.0, 0.002, 0.001),
        lens_mm=95.0,
        fstop=2.0,
        aperture_blades=7,
    )

    blend_path = STUDIES_DIR / "study_03_macro_optics.blend"
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))

    out_path = STUDIES_DIR / "study_03_after.png"
    scene.render.filepath = str(out_path)
    bpy.ops.render.render(write_still=True)
    return out_path


def build_and_render() -> None:
    before_path = render_before()
    after_path = render_after()

    ab_path = STUDIES_DIR / "study_03_ab_still.png"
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
    print(f"Study 3 complete: {ab_path}")


if __name__ == "__main__":
    build_and_render()
