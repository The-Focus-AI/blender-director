"""Shared Blender 5.3 physics, optics, geometry, and Cycles Metal helpers."""

from __future__ import annotations

import math
from pathlib import Path
import bpy
import bmesh
from mathutils import Vector

STUDIES_DIR = Path(__file__).resolve().parent


def reset_scene() -> bpy.types.Scene:
    """Reset the Blender scene cleanly."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1.0
    return scene


def configure_cycles_metal(
    scene: bpy.types.Scene,
    width: int = 1280,
    height: int = 720,
    samples: int = 64,
    volume_step_rate: float = 0.25,
) -> None:
    """Configure Cycles on Apple Metal GPU with proper glass + volume bounces."""
    scene.render.engine = "CYCLES"
    scene.cycles.device = "GPU"

    prefs = bpy.context.preferences
    cp = prefs.addons["cycles"].preferences
    cp.compute_device_type = "METAL"
    cp.get_devices()
    for d in cp.devices:
        d.use = d.type == "METAL"

    scene.render.use_persistent_data = True
    scene.cycles.samples = samples
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.02
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"

    # Glass + volumetric bounce tuning
    scene.cycles.max_bounces = 12
    scene.cycles.diffuse_bounces = 4
    scene.cycles.glossy_bounces = 6
    scene.cycles.transmission_bounces = 12
    scene.cycles.transparent_max_bounces = 12
    scene.cycles.volume_bounces = 2
    scene.cycles.volume_step_rate = volume_step_rate
    scene.cycles.volume_max_steps = 1024

    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"

    # Filmic / AgX balanced high-contrast color management
    scene.view_settings.view_transform = "AgX"
    try:
        scene.view_settings.look = "AgX - Medium High Contrast"
    except Exception:
        scene.view_settings.look = "None"
    scene.view_settings.exposure = 0.0


def setup_subtle_glare(
    scene: bpy.types.Scene,
    threshold: float = 3.2,
    strength: float = 0.18,
    size: int = 7,
) -> bpy.types.NodeTree:
    """Create a restrained Blender 5.3 Fog Glow compositor node group."""
    scene.use_nodes = True
    tree = bpy.data.node_groups.new("StudyComp", "CompositorNodeTree")
    scene.compositing_node_group = tree

    tree.interface.new_socket(
        "Image", in_out="OUTPUT", socket_type="NodeSocketColor"
    )
    rl = tree.nodes.new("CompositorNodeRLayers")
    rl.location = (-300, 0)

    glare = tree.nodes.new("CompositorNodeGlare")
    glare.location = (20, 0)
    glare.inputs["Type"].default_value = "Fog Glow"
    glare.inputs["Quality"].default_value = "High"
    glare.inputs["Threshold"].default_value = threshold
    glare.inputs["Strength"].default_value = strength
    glare.inputs["Size"].default_value = size

    out = tree.nodes.new("NodeGroupOutput")
    out.location = (320, 0)

    tree.links.new(rl.outputs["Image"], glare.inputs["Image"])
    tree.links.new(glare.outputs["Image"], out.inputs["Image"])
    return tree


def set_chiaroscuro_world(scene: bpy.types.Scene, strength: float = 0.0) -> None:
    """Create a near-zero background world so real emission sources sculpt the bench."""
    world = bpy.data.worlds.new("ChiaroscuroWorld")
    scene.world = world
    nt = world.node_tree
    nt.nodes.clear()
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Color"].default_value = (0.015, 0.018, 0.025, 1.0)
    bg.inputs["Strength"].default_value = strength
    out = nt.nodes.new("ShaderNodeOutputWorld")
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])


def make_slate_bench_material(name: str = "Mat_SlateBench") -> bpy.types.Material:
    """Dark textured slate lab bench with multi-scale rough-specular sheen."""
    mat = bpy.data.materials.new(name)
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (0.026, 0.029, 0.035, 1.0)
    bsdf.inputs["Specular IOR Level"].default_value = 0.55

    tex = nt.nodes.new("ShaderNodeTexCoord")
    noise_macro = nt.nodes.new("ShaderNodeTexNoise")
    noise_macro.inputs["Scale"].default_value = 18.0
    noise_macro.inputs["Detail"].default_value = 8.0
    noise_macro.inputs["Roughness"].default_value = 0.62

    noise_micro = nt.nodes.new("ShaderNodeTexNoise")
    noise_micro.inputs["Scale"].default_value = 180.0
    noise_micro.inputs["Detail"].default_value = 6.0
    noise_micro.inputs["Roughness"].default_value = 0.7

    ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].position = 0.25
    ramp.color_ramp.elements[0].color = (0.17, 0.17, 0.17, 1.0)
    ramp.color_ramp.elements[1].position = 0.78
    ramp.color_ramp.elements[1].color = (0.37, 0.37, 0.37, 1.0)

    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.035
    bump.inputs["Distance"].default_value = 0.002

    nt.links.new(tex.outputs["Object"], noise_macro.inputs["Vector"])
    nt.links.new(tex.outputs["Object"], noise_micro.inputs["Vector"])
    nt.links.new(noise_macro.outputs["Fac"], ramp.inputs["Fac"])
    nt.links.new(ramp.outputs["Color"], bsdf.inputs["Roughness"])
    nt.links.new(noise_micro.outputs["Fac"], bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def make_brass_material(
    name: str = "Mat_MachinedBrass",
    roughness: float = 0.19,
    color: tuple[float, float, float] = (0.86, 0.64, 0.26),
) -> bpy.types.Material:
    """Turned and knurled laboratory brass with subtle patina and micro-brush."""
    mat = bpy.data.materials.new(name)
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (*color, 1.0)
    bsdf.inputs["Metallic"].default_value = 1.0

    tex = nt.nodes.new("ShaderNodeTexCoord")
    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 120.0
    noise.inputs["Detail"].default_value = 6.0

    map_r = nt.nodes.new("ShaderNodeMapRange")
    map_r.inputs["To Min"].default_value = max(0.08, roughness - 0.06)
    map_r.inputs["To Max"].default_value = min(0.45, roughness + 0.08)

    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.02
    bump.inputs["Distance"].default_value = 0.0005

    nt.links.new(tex.outputs["Object"], noise.inputs["Vector"])
    nt.links.new(noise.outputs["Fac"], map_r.inputs["Value"])
    nt.links.new(map_r.outputs["Result"], bsdf.inputs["Roughness"])
    nt.links.new(noise.outputs["Fac"], bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def make_dark_steel_material(
    name: str = "Mat_DarkSteel",
    base_color: tuple[float, float, float] = (0.045, 0.048, 0.055),
    roughness: float = 0.30,
) -> bpy.types.Material:
    """Blued/dark anodized metal for electrodes and burner barrels."""
    mat = bpy.data.materials.new(name)
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (*base_color, 1.0)
    bsdf.inputs["Metallic"].default_value = 0.92
    bsdf.inputs["Roughness"].default_value = roughness

    tex = nt.nodes.new("ShaderNodeTexCoord")
    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 95.0
    noise.inputs["Detail"].default_value = 5.0
    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.015
    bump.inputs["Distance"].default_value = 0.0005

    nt.links.new(tex.outputs["Object"], noise.inputs["Vector"])
    nt.links.new(noise.outputs["Fac"], bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def make_borosilicate_glass_material(
    name: str = "Mat_BorosilicateGlass",
) -> bpy.types.Material:
    """Double-wall physical borosilicate glass (IOR 1.47) with Cycles shadow bypass."""
    mat = bpy.data.materials.new(name)
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (0.97, 0.985, 1.0, 1.0)
    bsdf.inputs["IOR"].default_value = 1.47
    bsdf.inputs["Transmission Weight"].default_value = 1.0
    bsdf.inputs["Coat Weight"].default_value = 0.35
    bsdf.inputs["Coat IOR"].default_value = 1.50
    bsdf.inputs["Coat Roughness"].default_value = 0.02

    tex = nt.nodes.new("ShaderNodeTexCoord")
    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 42.0
    noise.inputs["Detail"].default_value = 4.0

    map_r = nt.nodes.new("ShaderNodeMapRange")
    map_r.inputs["To Min"].default_value = 0.018
    map_r.inputs["To Max"].default_value = 0.045

    transp = nt.nodes.new("ShaderNodeBsdfTransparent")
    transp.inputs["Color"].default_value = (0.96, 0.98, 1.0, 1.0)

    lp = nt.nodes.new("ShaderNodeLightPath")
    shadow_mul = nt.nodes.new("ShaderNodeMath")
    shadow_mul.operation = "MULTIPLY"
    shadow_mul.inputs[1].default_value = 0.88

    mix = nt.nodes.new("ShaderNodeMixShader")

    nt.links.new(tex.outputs["Object"], noise.inputs["Vector"])
    nt.links.new(noise.outputs["Fac"], map_r.inputs["Value"])
    nt.links.new(map_r.outputs["Result"], bsdf.inputs["Roughness"])

    nt.links.new(lp.outputs["Is Shadow Ray"], shadow_mul.inputs[0])
    nt.links.new(shadow_mul.outputs["Value"], mix.inputs["Fac"])
    nt.links.new(bsdf.outputs["BSDF"], mix.inputs[1])
    nt.links.new(transp.outputs["BSDF"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    return mat


def build_knurled_brass_collar(
    name: str,
    radius: float = 0.0195,
    height: float = 0.024,
    z_base: float = 0.0,
    segments: int = 48,
    rings: int = 8,
    knurl_depth: float = 0.00085,
    inner_radius: float | None = None,
) -> bpy.types.Object:
    """Build a turned brass collar in bmesh with 45-deg diamond-knurled facets."""
    if segments % 2 != 0:
        segments += 1
    if rings % 2 != 0:
        rings += 1
    if inner_radius is None:
        inner_radius = radius * 0.62

    mesh = bpy.data.meshes.new(name + "_Mesh")
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)

    bm = bmesh.new()

    flange_h = height * 0.22
    knurl_z0 = z_base + flange_h
    knurl_z1 = z_base + height - flange_h
    r_flange = radius * 1.055
    r_groove = radius * 0.945

    def add_ring(r_val: float, z_val: float, phase: float = 0.0):
        verts = []
        for i in range(segments):
            ang = ((i + phase) / segments) * 2.0 * math.pi
            verts.append(bm.verts.new((r_val * math.cos(ang), r_val * math.sin(ang), z_val)))
        return verts

    # Lower turned flange & undercut groove
    r0_in = add_ring(inner_radius, z_base)
    r0_out = add_ring(radius * 0.96, z_base)
    r1_out = add_ring(r_flange, z_base + flange_h * 0.35)
    r2_out = add_ring(r_flange, z_base + flange_h * 0.72)
    r3_out = add_ring(r_groove, knurl_z0)

    def bridge_rings(ring_a, ring_b):
        for i in range(segments):
            j = (i + 1) % segments
            bm.faces.new((ring_a[i], ring_a[j], ring_b[j], ring_b[i]))

    bridge_rings(r0_in, r0_out)
    bridge_rings(r0_out, r1_out)
    bridge_rings(r1_out, r2_out)
    bridge_rings(r2_out, r3_out)

    # Staggered diamond knurl grid rings
    knurl_rings = [r3_out]
    for k in range(1, rings):
        t = k / rings
        zk = knurl_z0 + t * (knurl_z1 - knurl_z0)
        phase = 0.5 if (k % 2 == 1) else 0.0
        knurl_rings.append(add_ring(radius, zk, phase=phase))

    r_top_groove = add_ring(r_groove, knurl_z1, phase=0.0)
    knurl_rings.append(r_top_groove)

    # Bottom boundary triangles (r=0..1) and top boundary triangles (r=rings-1..rings)
    for i in range(segments):
        j = (i + 1) % segments
        bm.faces.new((knurl_rings[0][i], knurl_rings[0][j], knurl_rings[1][i]))
        bm.faces.new((knurl_rings[-2][i], knurl_rings[-1][j], knurl_rings[-1][i]))

    # Diamond quads across interior
    diamond_faces = []
    for k in range(rings - 1):
        if k % 2 == 0:
            # bottom on even ring k (phase 0), top on even ring k+2
            for i in range(segments):
                left_idx = (i - 1) % segments
                f = bm.faces.new(
                    (
                        knurl_rings[k][i],
                        knurl_rings[k + 1][i],
                        knurl_rings[k + 2][i],
                        knurl_rings[k + 1][left_idx],
                    )
                )
                diamond_faces.append(f)
        else:
            # bottom on odd ring k (phase 0.5), top on odd ring k+2
            for i in range(segments):
                right_idx = (i + 1) % segments
                f = bm.faces.new(
                    (
                        knurl_rings[k][i],
                        knurl_rings[k + 1][right_idx],
                        knurl_rings[k + 2][i],
                        knurl_rings[k + 1][i],
                    )
                )
                diamond_faces.append(f)

    # Upper turned bevel flange + inner bore back down
    r4_out = add_ring(r_flange * 0.99, knurl_z1 + flange_h * 0.30)
    r5_out = add_ring(r_flange * 0.97, knurl_z1 + flange_h * 0.72)
    r6_out = add_ring(radius * 0.93, z_base + height)
    r6_in = add_ring(inner_radius, z_base + height)

    bridge_rings(r_top_groove, r4_out)
    bridge_rings(r4_out, r5_out)
    bridge_rings(r5_out, r6_out)
    bridge_rings(r6_out, r6_in)
    bridge_rings(r6_in, r0_in)

    # Poke every diamond quad outward into a sharp 4-sided knurl pyramid
    res = bmesh.ops.poke(bm, faces=diamond_faces, offset=knurl_depth, center_mode="MEAN")
    poked_faces = set(res["faces"])

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    for f in bm.faces:
        f.smooth = f not in poked_faces

    bm.to_mesh(mesh)
    bm.free()
    return obj


def build_solidified_glass_tube(
    name: str,
    outer_radius: float = 0.0145,
    wall_thickness: float = 0.0026,
    z_bottom: float = 0.022,
    z_top: float = 0.235,
    segments: int = 56,
) -> bpy.types.Object:
    """Build a single-manifold hollow borosilicate glass tube with domed closed top."""
    inner_r = outer_radius - wall_thickness
    mesh = bpy.data.meshes.new(name + "_Mesh")
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)

    bm = bmesh.new()
    profile_pts = []

    # Outer wall from bottom inside socket up to curved crown dome
    dome_start_z = z_top - outer_radius * 0.9
    profile_pts.append((inner_r, z_bottom))
    profile_pts.append((outer_radius, z_bottom))
    profile_pts.append((outer_radius, z_bottom + 0.015))
    profile_pts.append((outer_radius, dome_start_z))

    dome_steps = 8
    for s in range(1, dome_steps + 1):
        a = (s / dome_steps) * (math.pi * 0.5)
        r = outer_radius * math.cos(a)
        z = dome_start_z + (z_top - dome_start_z) * math.sin(a)
        if r > 0.0005:
            profile_pts.append((r, z))

    # Inner dome back down to inner wall base (never zero radius, cap poles cleanly)
    inner_top = z_top - wall_thickness * 1.15
    inner_dome_start = dome_start_z - wall_thickness * 0.3
    for s in range(dome_steps - 1, 0, -1):
        a = (s / dome_steps) * (math.pi * 0.5)
        r = inner_r * math.cos(a)
        z = inner_dome_start + (inner_top - inner_dome_start) * math.sin(a)
        if r > 0.0005:
            profile_pts.append((r, z))
    profile_pts.append((inner_r, z_bottom + 0.015))

    rings = []
    for r, z in profile_pts:
        ring = []
        for i in range(segments):
            ang = (i / segments) * 2.0 * math.pi
            ring.append(bm.verts.new((r * math.cos(ang), r * math.sin(ang), z)))
        rings.append(ring)

    for k in range(len(rings) - 1):
        a = rings[k]
        b = rings[k + 1]
        for i in range(segments):
            j = (i + 1) % segments
            bm.faces.new((a[i], a[j], b[j], b[i]))

    # Close outer apex and inner apex cleanly with center verts
    outer_apex_idx = profile_pts.index(max(profile_pts, key=lambda p: p[1]))
    outer_pole = bm.verts.new((0.0, 0.0, z_top))
    inner_pole = bm.verts.new((0.0, 0.0, inner_top))

    top_outer_ring = rings[outer_apex_idx]
    top_inner_ring = rings[outer_apex_idx + 1]
    for i in range(segments):
        j = (i + 1) % segments
        bm.faces.new((top_outer_ring[i], top_outer_ring[j], outer_pole))
        bm.faces.new((top_inner_ring[j], top_inner_ring[i], inner_pole))

    # Stitch bottom annulus
    a = rings[-1]
    b = rings[0]
    for i in range(segments):
        j = (i + 1) % segments
        bm.faces.new((a[i], a[j], b[j], b[i]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    for f in bm.faces:
        f.smooth = True

    bm.to_mesh(mesh)
    bm.free()
    return obj


def add_tracked_camera(
    scene: bpy.types.Scene,
    name: str,
    location: tuple[float, float, float],
    target: tuple[float, float, float],
    lens_mm: float = 85.0,
    fstop: float = 2.2,
    aperture_blades: int = 7,
) -> bpy.types.Object:
    """Create a camera aimed smoothly at target with exact optical focus distance."""
    cam_data = bpy.data.cameras.new(name + "_Data")
    cam_data.lens = lens_mm
    cam_data.clip_start = 0.01
    cam_data.clip_end = 50.0
    cam_data.dof.use_dof = True
    cam_data.dof.focus_distance = (Vector(target) - Vector(location)).length
    cam_data.dof.aperture_fstop = fstop
    cam_data.dof.aperture_blades = aperture_blades

    cam_obj = bpy.data.objects.new(name, cam_data)
    bpy.context.collection.objects.link(cam_obj)
    cam_obj.location = location

    tgt = bpy.data.objects.new(name + "_Target", None)
    bpy.context.collection.objects.link(tgt)
    tgt.location = target
    tgt.empty_display_size = 0.02

    track = cam_obj.constraints.new("TRACK_TO")
    track.target = tgt
    track.track_axis = "TRACK_NEGATIVE_Z"
    track.up_axis = "UP_Y"

    scene.camera = cam_obj
    return cam_obj
