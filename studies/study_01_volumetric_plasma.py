"""Study 1: True 3D Volumetric Gas-Discharge Plasma + Solidified Double-Wall Glass.

Builds three tubes side-by-side:
  Left  (-0.095m): OLD Surface-Emission Baseline (flat core whiteout, thin glass, smooth brass)
  Center (0.000m): NEW Volumetric Argon (Ar) in 45-deg diamond-knurled brass collar + borosilicate glass
  Right (+0.095m): NEW Volumetric Neon (Ne) in 45-deg diamond-knurled brass collar + borosilicate glass

Outputs:
  - studies/study_01_volumetric_plasma.blend
  - studies/study_01_ab_still.png (1280x720, 64 spp)
  - studies/study_01_plasma_volume.mp4 (960x540, 28 spp, 48 frames @ 24 fps)
"""

from __future__ import annotations

import math
import subprocess
import sys
from pathlib import Path

import bpy
import bmesh

STUDIES_DIR = Path(__file__).resolve().parent
if str(STUDIES_DIR) not in sys.path:
    sys.path.insert(0, str(STUDIES_DIR))

import study_utils as su


def make_volumetric_plasma_material(
    name: str,
    radius: float,
    z_half: float,
    color_outer: tuple[float, float, float],
    color_mid: tuple[float, float, float],
    color_core: tuple[float, float, float],
    peak_strength: float = 155.0,
    striation_freq: float = 38.0,
):
    """True 3D Volume emission shader with radial Gaussian falloff, Faraday dark space, and striations."""
    mat = bpy.data.materials.new(name)
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    tex = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tex.outputs["Object"], sep.inputs["Vector"])

    # Normalize x, y -> [-1, 1] and compute r^2 = (x/R)^2 + (y/R)^2
    div_x = nt.nodes.new("ShaderNodeMath")
    div_x.operation = "DIVIDE"
    div_x.inputs[1].default_value = radius
    nt.links.new(sep.outputs["X"], div_x.inputs[0])

    div_y = nt.nodes.new("ShaderNodeMath")
    div_y.operation = "DIVIDE"
    div_y.inputs[1].default_value = radius
    nt.links.new(sep.outputs["Y"], div_y.inputs[0])

    sq_x = nt.nodes.new("ShaderNodeMath")
    sq_x.operation = "MULTIPLY"
    nt.links.new(div_x.outputs["Value"], sq_x.inputs[0])
    nt.links.new(div_x.outputs["Value"], sq_x.inputs[1])

    sq_y = nt.nodes.new("ShaderNodeMath")
    sq_y.operation = "MULTIPLY"
    nt.links.new(div_y.outputs["Value"], sq_y.inputs[0])
    nt.links.new(div_y.outputs["Value"], sq_y.inputs[1])

    r2 = nt.nodes.new("ShaderNodeMath")
    r2.operation = "ADD"
    nt.links.new(sq_x.outputs["Value"], r2.inputs[0])
    nt.links.new(sq_y.outputs["Value"], r2.inputs[1])

    # Radial Gaussian core: exp(-r2 / 0.16)
    div_core = nt.nodes.new("ShaderNodeMath")
    div_core.operation = "DIVIDE"
    div_core.inputs[1].default_value = -0.16
    nt.links.new(r2.outputs["Value"], div_core.inputs[0])

    exp_core = nt.nodes.new("ShaderNodeMath")
    exp_core.operation = "EXPONENT"
    nt.links.new(div_core.outputs["Value"], exp_core.inputs[0])

    # Radial halo mantle: 0.34 * exp(-r2 / 0.55)
    div_mantle = nt.nodes.new("ShaderNodeMath")
    div_mantle.operation = "DIVIDE"
    div_mantle.inputs[1].default_value = -0.55
    nt.links.new(r2.outputs["Value"], div_mantle.inputs[0])

    exp_mantle = nt.nodes.new("ShaderNodeMath")
    exp_mantle.operation = "EXPONENT"
    nt.links.new(div_mantle.outputs["Value"], exp_mantle.inputs[0])

    mul_mantle = nt.nodes.new("ShaderNodeMath")
    mul_mantle.operation = "MULTIPLY"
    mul_mantle.inputs[1].default_value = 0.34
    nt.links.new(exp_mantle.outputs["Value"], mul_mantle.inputs[0])

    rad_sum = nt.nodes.new("ShaderNodeMath")
    rad_sum.operation = "ADD"
    nt.links.new(exp_core.outputs["Value"], rad_sum.inputs[0])
    nt.links.new(mul_mantle.outputs["Value"], rad_sum.inputs[1])

    # Soft zero taper before boundary r^2 = 0.96
    edge_fade = nt.nodes.new("ShaderNodeMapRange")
    edge_fade.clamp = True
    edge_fade.interpolation_type = "SMOOTHSTEP"
    edge_fade.inputs["From Min"].default_value = 0.65
    edge_fade.inputs["From Max"].default_value = 0.96
    edge_fade.inputs["To Min"].default_value = 1.0
    edge_fade.inputs["To Max"].default_value = 0.0
    nt.links.new(r2.outputs["Value"], edge_fade.inputs["Value"])

    radial = nt.nodes.new("ShaderNodeMath")
    radial.operation = "MULTIPLY"
    nt.links.new(rad_sum.outputs["Value"], radial.inputs[0])
    nt.links.new(edge_fade.outputs["Result"], radial.inputs[1])

    # Normalize Z -> [0, 1]
    z_norm = nt.nodes.new("ShaderNodeMapRange")
    z_norm.clamp = True
    z_norm.inputs["From Min"].default_value = -z_half
    z_norm.inputs["From Max"].default_value = z_half
    nt.links.new(sep.outputs["Z"], z_norm.inputs["Value"])

    # Axial profile: cathode negative glow + Faraday dark space + positive column
    axial_ramp = nt.nodes.new("ShaderNodeValToRGB")
    axial_ramp.color_ramp.interpolation = "B_SPLINE"
    e0 = axial_ramp.color_ramp.elements[0]
    e0.position = 0.03
    e0.color = (0.0, 0.0, 0.0, 1.0)
    e1 = axial_ramp.color_ramp.elements[1]
    e1.position = 0.14
    e1.color = (1.05, 1.05, 1.05, 1.0)  # Negative glow wrapping cathode top
    for pos, val in [
        (0.24, 0.14),  # Faraday dark space!
        (0.36, 0.88),  # Positive column onset
        (0.88, 0.92),
        (0.98, 0.08),
    ]:
        el = axial_ramp.color_ramp.elements.new(pos)
        el.color = (val, val, val, 1.0)
    nt.links.new(z_norm.outputs["Result"], axial_ramp.inputs["Fac"])

    # Axial striations in positive column: sin(zn * freq - phase) + subtle 3D noise
    phase_val = nt.nodes.new("ShaderNodeValue")
    phase_val.name = "Phase"
    phase_val.outputs[0].default_value = 0.0

    z_mul_freq = nt.nodes.new("ShaderNodeMath")
    z_mul_freq.operation = "MULTIPLY"
    z_mul_freq.inputs[1].default_value = striation_freq
    nt.links.new(z_norm.outputs["Result"], z_mul_freq.inputs[0])

    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 7.5
    noise.inputs["Detail"].default_value = 4.0
    nt.links.new(tex.outputs["Object"], noise.inputs["Vector"])

    noise_wobble = nt.nodes.new("ShaderNodeMath")
    noise_wobble.operation = "MULTIPLY"
    noise_wobble.inputs[1].default_value = 2.2
    nt.links.new(noise.outputs["Fac"], noise_wobble.inputs[0])

    z_phase = nt.nodes.new("ShaderNodeMath")
    z_phase.operation = "SUBTRACT"
    nt.links.new(z_mul_freq.outputs["Value"], z_phase.inputs[0])
    nt.links.new(phase_val.outputs[0], z_phase.inputs[1])

    z_wobbled = nt.nodes.new("ShaderNodeMath")
    z_wobbled.operation = "ADD"
    nt.links.new(z_phase.outputs["Value"], z_wobbled.inputs[0])
    nt.links.new(noise_wobble.outputs["Value"], z_wobbled.inputs[1])

    sin_node = nt.nodes.new("ShaderNodeMath")
    sin_node.operation = "SINE"
    nt.links.new(z_wobbled.outputs["Value"], sin_node.inputs[0])

    striation_map = nt.nodes.new("ShaderNodeMapRange")
    striation_map.clamp = True
    striation_map.inputs["From Min"].default_value = -1.0
    striation_map.inputs["From Max"].default_value = 1.0
    striation_map.inputs["To Min"].default_value = 0.24
    striation_map.inputs["To Max"].default_value = 1.05
    nt.links.new(sin_node.outputs["Value"], striation_map.inputs["Value"])

    # Combine radial * axial * striations * ignition
    rad_ax = nt.nodes.new("ShaderNodeMath")
    rad_ax.operation = "MULTIPLY"
    nt.links.new(radial.outputs["Value"], rad_ax.inputs[0])
    nt.links.new(axial_ramp.outputs["Color"], rad_ax.inputs[1])

    rad_ax_st = nt.nodes.new("ShaderNodeMath")
    rad_ax_st.operation = "MULTIPLY"
    nt.links.new(rad_ax.outputs["Value"], rad_ax_st.inputs[0])
    nt.links.new(striation_map.outputs["Result"], rad_ax_st.inputs[1])

    ignition_val = nt.nodes.new("ShaderNodeValue")
    ignition_val.name = "Ignition"
    ignition_val.outputs[0].default_value = 1.0

    ig_mul = nt.nodes.new("ShaderNodeMath")
    ig_mul.operation = "MULTIPLY"
    nt.links.new(rad_ax_st.outputs["Value"], ig_mul.inputs[0])
    nt.links.new(ignition_val.outputs[0], ig_mul.inputs[1])

    strength_mul = nt.nodes.new("ShaderNodeMath")
    strength_mul.operation = "MULTIPLY"
    strength_mul.inputs[1].default_value = peak_strength
    nt.links.new(ig_mul.outputs["Value"], strength_mul.inputs[0])

    # Color ramp keyed off radial Gaussian density so outer mantle stays saturated
    col_ramp = nt.nodes.new("ShaderNodeValToRGB")
    e_start = col_ramp.color_ramp.elements[0]
    e_end = col_ramp.color_ramp.elements[1]
    e_start.position = 0.08
    e_start.color = (*color_outer, 1.0)
    e_end.position = 0.92
    e_end.color = (*color_core, 1.0)
    col_mid_el = col_ramp.color_ramp.elements.new(0.45)
    col_mid_el.color = (*color_mid, 1.0)
    nt.links.new(radial.outputs["Value"], col_ramp.inputs["Fac"])

    pv = nt.nodes.new("ShaderNodeVolumePrincipled")
    pv.inputs["Density"].default_value = 0.12
    pv.inputs["Anisotropy"].default_value = 0.28
    nt.links.new(col_ramp.outputs["Color"], pv.inputs["Color"])
    nt.links.new(col_ramp.outputs["Color"], pv.inputs["Emission Color"])
    nt.links.new(strength_mul.outputs["Value"], pv.inputs["Emission Strength"])

    nt.links.new(pv.outputs["Volume"], out.inputs["Volume"])
    return mat


def build_internal_electrodes(
    prefix: str, x_pos: float, mat_steel: bpy.types.Material
) -> None:
    """Internal blackened cathode cup + pin + anode wire visible through plasma."""
    # Hollow cathode cup at bottom
    mesh = bpy.data.meshes.new(f"{prefix}_CathodeCup_Mesh")
    obj = bpy.data.objects.new(f"{prefix}_CathodeCup", mesh)
    bpy.context.collection.objects.link(obj)
    obj.location = (x_pos, 0.0, 0.0)

    bm = bmesh.new()
    segs = 32
    pts = [
        (0.0020, 0.018),
        (0.0068, 0.018),
        (0.0068, 0.058),
        (0.0052, 0.058),
        (0.0052, 0.036),
        (0.0018, 0.036),
    ]
    rings = []
    for r, z in pts:
        ring = []
        for i in range(segs):
            a = (i / segs) * 2.0 * math.pi
            ring.append(bm.verts.new((r * math.cos(a), r * math.sin(a), z)))
        rings.append(ring)
    for k in range(len(rings)):
        a = rings[k]
        b = rings[(k + 1) % len(rings)]
        for i in range(segs):
            j = (i + 1) % segs
            bm.faces.new((a[i], a[j], b[j], b[i]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    for f in bm.faces:
        f.smooth = True
    bm.to_mesh(mesh)
    bm.free()
    obj.data.materials.append(mat_steel)

    # Central cathode pin + top anode lead
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=16, radius=0.0015, depth=0.032, location=(x_pos, 0.0, 0.054)
    )
    pin = bpy.context.active_object
    pin.name = f"{prefix}_CathodePin"
    pin.data.materials.append(mat_steel)

    bpy.ops.mesh.primitive_cylinder_add(
        vertices=24, radius=0.0046, depth=0.022, location=(x_pos, 0.0, 0.214)
    )
    anode = bpy.context.active_object
    anode.name = f"{prefix}_AnodeCap"
    anode.data.materials.append(mat_steel)


def build_hex_pedestal(name: str, x_pos: float, mat_brass: bpy.types.Material) -> None:
    """Machined hexagonal brass base flange beneath the knurled collar."""
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=6, radius=0.029, depth=0.010, location=(x_pos, 0.0, 0.005)
    )
    hex_base = bpy.context.active_object
    hex_base.name = name
    bev = hex_base.modifiers.new("Bevel", "BEVEL")
    bev.width = 0.0014
    bev.segments = 2
    hex_base.data.materials.append(mat_brass)

    bpy.ops.mesh.primitive_cylinder_add(
        vertices=48, radius=0.0225, depth=0.006, location=(x_pos, 0.0, 0.013)
    )
    step = bpy.context.active_object
    step.name = name + "_Step"
    step.data.materials.append(mat_brass)


def build_old_baseline_tube(
    x_pos: float, mat_glass: bpy.types.Material, mat_brass: bpy.types.Material
) -> None:
    """Old method: smooth un-knurled collar + thin single glass + opaque surface-emissive core."""
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=48, radius=0.023, depth=0.012, location=(x_pos, 0.0, 0.006)
    )
    base = bpy.context.active_object
    base.name = "Old_SmoothBase"
    base.data.materials.append(mat_brass)

    bpy.ops.mesh.primitive_cylinder_add(
        vertices=48, radius=0.0185, depth=0.026, location=(x_pos, 0.0, 0.025)
    )
    collar = bpy.context.active_object
    collar.name = "Old_SmoothCollar"
    collar.data.materials.append(mat_brass)

    # Simple single-wall glass cylinder
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=48, radius=0.0145, depth=0.205, location=(x_pos, 0.0, 0.132)
    )
    glass = bpy.context.active_object
    glass.name = "Old_ThinGlass"
    for f in glass.data.polygons:
        f.use_smooth = True
    glass.data.materials.append(mat_glass)

    # Surface-emissive core cylinder (causes flat whiteout)
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=32, radius=0.010, depth=0.190, location=(x_pos, 0.0, 0.132)
    )
    core = bpy.context.active_object
    core.name = "Old_SurfaceEmissiveCore"
    for f in core.data.polygons:
        f.use_smooth = True

    mat_old = bpy.data.materials.new("Mat_OldSurfacePlasma")
    nt = mat_old.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    em = nt.nodes.new("ShaderNodeEmission")
    em.inputs["Color"].default_value = (0.46, 0.34, 1.0, 1.0)
    em.inputs["Strength"].default_value = 26.0
    nt.links.new(em.outputs["Emission"], out.inputs["Surface"])
    core.data.materials.append(mat_old)


def build_volumetric_tube(
    label: str,
    x_pos: float,
    mat_brass: bpy.types.Material,
    mat_steel: bpy.types.Material,
    mat_glass: bpy.types.Material,
    color_outer: tuple[float, float, float],
    color_mid: tuple[float, float, float],
    color_core: tuple[float, float, float],
    striation_freq: float,
    peak_strength: float,
) -> bpy.types.Material:
    """Build complete physical tube: hex base + diamond knurled collar + cathode + solidified glass + volume plasma."""
    build_hex_pedestal(f"{label}_HexBase", x_pos, mat_brass)
    collar = su.build_knurled_brass_collar(
        f"{label}_KnurledCollar",
        radius=0.0195,
        height=0.024,
        z_base=0.014,
        segments=52,
        rings=8,
        knurl_depth=0.0009,
    )
    collar.location = (x_pos, 0.0, 0.0)
    collar.data.materials.append(mat_brass)

    build_internal_electrodes(label, x_pos, mat_steel)

    glass = su.build_solidified_glass_tube(
        f"{label}_BorosilicateGlass",
        outer_radius=0.0145,
        wall_thickness=0.0026,
        z_bottom=0.026,
        z_top=0.240,
    )
    glass.location = (x_pos, 0.0, 0.0)
    glass.data.materials.append(mat_glass)

    vol_r = 0.0114
    vol_h = 0.194
    vol_z = 0.133
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=40, radius=vol_r, depth=vol_h, location=(x_pos, 0.0, vol_z)
    )
    vol_obj = bpy.context.active_object
    vol_obj.name = f"{label}_PlasmaVolume"
    vol_obj.visible_shadow = False

    mat_vol = make_volumetric_plasma_material(
        f"Mat_VolPlasma_{label}",
        radius=vol_r,
        z_half=vol_h * 0.5,
        color_outer=color_outer,
        color_mid=color_mid,
        color_core=color_core,
        peak_strength=peak_strength,
        striation_freq=striation_freq,
    )
    vol_obj.data.materials.append(mat_vol)
    return mat_vol


def add_studio_lights() -> None:
    """Restrained chiaroscuro rim/edge lights so knurled brass and glass walls catch speculars."""
    # Cool back-left rim light
    bpy.ops.object.light_add(type="AREA", location=(-0.38, 0.42, 0.34))
    rim_l = bpy.context.active_object
    rim_l.name = "Rim_Left"
    rim_l.data.energy = 3.2
    rim_l.data.size = 0.36
    rim_l.data.spread = math.radians(48)
    rim_l.data.color = (0.80, 0.88, 1.0)
    d = rim_l.constraints.new("TRACK_TO")
    tgt = bpy.data.objects.new("Rim_Target", None)
    bpy.context.collection.objects.link(tgt)
    tgt.location = (0.0, 0.0, 0.065)
    d.target = tgt
    d.track_axis = "TRACK_NEGATIVE_Z"
    d.up_axis = "UP_Y"

    # Subtle warm top-right rim to kiss brass knurling
    bpy.ops.object.light_add(type="AREA", location=(0.38, 0.36, 0.24))
    rim_r = bpy.context.active_object
    rim_r.name = "Rim_Right"
    rim_r.data.energy = 2.4
    rim_r.data.size = 0.28
    rim_r.data.spread = math.radians(44)
    rim_r.data.color = (1.0, 0.90, 0.78)
    d2 = rim_r.constraints.new("TRACK_TO")
    d2.target = tgt
    d2.track_axis = "TRACK_NEGATIVE_Z"
    d2.up_axis = "UP_Y"

    # Very subtle front-top collar kiss light (grazing angle)
    bpy.ops.object.light_add(type="AREA", location=(-0.14, -0.45, 0.19))
    front = bpy.context.active_object
    front.name = "Grazing_Key"
    front.data.energy = 0.85
    front.data.size = 0.28
    front.data.spread = math.radians(50)
    front.data.color = (0.92, 0.94, 1.0)
    d3 = front.constraints.new("TRACK_TO")
    d3.target = tgt
    d3.track_axis = "TRACK_NEGATIVE_Z"
    d3.up_axis = "UP_Y"


def build_and_render() -> None:
    scene = su.reset_scene()
    su.configure_cycles_metal(scene, width=1280, height=720, samples=64, volume_step_rate=0.22)
    su.set_chiaroscuro_world(scene, strength=0.0)
    su.setup_subtle_glare(scene, threshold=3.2, strength=0.18, size=7)

    mat_slate = su.make_slate_bench_material()
    mat_brass = su.make_brass_material(roughness=0.19)
    mat_steel = su.make_dark_steel_material(roughness=0.28)
    mat_glass = su.make_borosilicate_glass_material()

    # Slate lab bench
    bpy.ops.mesh.primitive_plane_add(size=2.6, location=(0.0, 0.0, 0.0))
    bench = bpy.context.active_object
    bench.name = "Slate_Bench"
    bench.data.materials.append(mat_slate)

    # 3 tubes side-by-side
    build_old_baseline_tube(-0.095, mat_glass, mat_brass)
    mat_ar = build_volumetric_tube(
        "Vol_Argon",
        x_pos=0.0,
        mat_brass=mat_brass,
        mat_steel=mat_steel,
        mat_glass=mat_glass,
        color_outer=(0.24, 0.10, 1.0),
        color_mid=(0.42, 0.26, 1.0),
        color_core=(0.64, 0.62, 1.0),
        striation_freq=38.0,
        peak_strength=92.0,
    )
    mat_ne = build_volumetric_tube(
        "Vol_Neon",
        x_pos=0.095,
        mat_brass=mat_brass,
        mat_steel=mat_steel,
        mat_glass=mat_glass,
        color_outer=(1.0, 0.08, 0.015),
        color_mid=(1.0, 0.24, 0.05),
        color_core=(1.0, 0.46, 0.16),
        striation_freq=44.0,
        peak_strength=105.0,
    )

    add_studio_lights()

    # Macro 85mm f/2.2 camera showing all 3 bases + knurled collars + full lower tubes
    su.add_tracked_camera(
        scene,
        name="Cam_AB_Compare",
        location=(0.0, -0.62, 0.102),
        target=(0.0, 0.0, 0.068),
        lens_mm=85.0,
        fstop=2.2,
    )

    blend_path = STUDIES_DIR / "study_01_volumetric_plasma.blend"
    still_path = STUDIES_DIR / "study_01_ab_still.png"
    scene.frame_set(1)
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))

    scene.render.filepath = str(still_path)
    bpy.ops.render.render(write_still=True)

    if "--still-only" in sys.argv:
        print(f"Study 1 still-only complete: {still_path}")
        return

    # Animate 48-frame close macro pass across Volumetric Argon -> Neon
    cam_anim = su.add_tracked_camera(
        scene,
        name="Cam_Volume_Macro",
        location=(-0.03, -0.35, 0.082),
        target=(0.0, 0.0, 0.072),
        lens_mm=85.0,
        fstop=2.0,
    )
    tgt = cam_anim.constraints[0].target

    cam_anim.location = (-0.04, -0.34, 0.078)
    cam_anim.keyframe_insert("location", frame=1)
    cam_anim.location = (0.12, -0.34, 0.092)
    cam_anim.keyframe_insert("location", frame=48)

    tgt.location = (0.0, 0.0, 0.068)
    tgt.keyframe_insert("location", frame=1)
    tgt.location = (0.095, 0.0, 0.088)
    tgt.keyframe_insert("location", frame=48)

    for mat in (mat_ar, mat_ne):
        ph = mat.node_tree.nodes["Phase"].outputs[0]
        ph.default_value = 0.0
        ph.keyframe_insert("default_value", frame=1)
        ph.default_value = 4.0 * math.pi
        ph.keyframe_insert("default_value", frame=48)

        ig = mat.node_tree.nodes["Ignition"].outputs[0]
        ig.default_value = 0.08
        ig.keyframe_insert("default_value", frame=1)
        ig.default_value = 1.0
        ig.keyframe_insert("default_value", frame=14)
        ig.default_value = 1.0
        ig.keyframe_insert("default_value", frame=48)

    # Re-sync focus distance dynamically with driver? Simpler: update focus_distance per frame in loop
    su.configure_cycles_metal(scene, width=960, height=540, samples=28, volume_step_rate=0.25)
    frames_dir = STUDIES_DIR / "frames_study_01"
    frames_dir.mkdir(parents=True, exist_ok=True)
    scene.frame_start = 1
    scene.frame_end = 48
    scene.render.fps = 24
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))

    for f in range(1, 49):
        scene.frame_set(f)
        bpy.context.view_layer.update()
        cam_anim.data.dof.focus_distance = (
            tgt.matrix_world.translation - cam_anim.matrix_world.translation
        ).length
        scene.render.filepath = str(frames_dir / f"frame_{f:04d}.png")
        bpy.ops.render.render(write_still=True)

    mp4_path = STUDIES_DIR / "study_01_plasma_volume.mp4"
    subprocess.run(
        [
            "/opt/homebrew/bin/ffmpeg",
            "-y",
            "-framerate",
            "24",
            "-i",
            str(frames_dir / "frame_%04d.png"),
            "-c:v",
            "libx264",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            str(mp4_path),
        ],
        check=True,
    )
    print(f"Study 1 complete: {still_path} and {mp4_path}")


if __name__ == "__main__":
    build_and_render()
