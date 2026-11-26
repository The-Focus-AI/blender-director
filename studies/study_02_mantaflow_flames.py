"""Study 2: Real Mantaflow OpenVDB Combustion Physics (Carbon Bunsen vs. Hydrogen Jet).

Simulates two laboratory burners side-by-side with subframe continuity & organic sway:
  Left  (-0.10m): Hydrocarbon / Carbon Bunsen burner (blue premixed base cone + turbulent orange soot)
  Right (+0.10m): Hydrogen slotted Meker burner (slender zero-soot translucent indigo/cobalt plume)

Flags:
  --still-only       Bake both OpenVDB domains and render frame 52 still only.
  --render-anim-only Open existing baked study_02_mantaflow_flames.blend and render frames 25..64 + MP4.
"""

from __future__ import annotations

import math
import shutil
import subprocess
import sys
from pathlib import Path

import bpy
import bmesh

STUDIES_DIR = Path(__file__).resolve().parent
if str(STUDIES_DIR) not in sys.path:
    sys.path.insert(0, str(STUDIES_DIR))

import study_utils as su


def build_bunsen_burner(
    x_pos: float, mat_brass: bpy.types.Material, mat_steel: bpy.types.Material
) -> None:
    """Turned laboratory Bunsen burner with knurled air-collar and flared base."""
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=48, radius=0.032, depth=0.010, location=(x_pos, 0.0, 0.005)
    )
    foot = bpy.context.active_object
    foot.name = "Carbon_Foot"
    foot.data.materials.append(mat_steel)

    collar = su.build_knurled_brass_collar(
        "Carbon_AirCollar",
        radius=0.016,
        height=0.020,
        z_base=0.012,
        segments=44,
        rings=6,
        knurl_depth=0.0007,
    )
    collar.location = (x_pos, 0.0, 0.0)
    collar.data.materials.append(mat_brass)

    bpy.ops.mesh.primitive_cylinder_add(
        vertices=48, radius=0.0112, depth=0.056, location=(x_pos, 0.0, 0.058)
    )
    barrel = bpy.context.active_object
    barrel.name = "Carbon_Barrel"
    for f in barrel.data.polygons:
        f.use_smooth = True
    barrel.data.materials.append(mat_steel)

    ring_lip = su.build_knurled_brass_collar(
        "Carbon_NozzleLip",
        radius=0.0124,
        height=0.010,
        z_base=0.078,
        segments=44,
        rings=4,
        knurl_depth=0.0004,
        inner_radius=0.009,
    )
    ring_lip.location = (x_pos, 0.0, 0.0)
    ring_lip.data.materials.append(mat_brass)


def build_slotted_hydrogen_burner(
    x_pos: float, mat_brass: bpy.types.Material, mat_steel: bpy.types.Material
) -> None:
    """Turned Hydrogen burner with brass column and 12 milled vertical crown slots."""
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=48, radius=0.032, depth=0.010, location=(x_pos, 0.0, 0.005)
    )
    foot = bpy.context.active_object
    foot.name = "Hydrogen_Foot"
    foot.data.materials.append(mat_brass)

    collar = su.build_knurled_brass_collar(
        "Hydrogen_ValveCollar",
        radius=0.0165,
        height=0.020,
        z_base=0.012,
        segments=44,
        rings=6,
        knurl_depth=0.0007,
    )
    collar.location = (x_pos, 0.0, 0.0)
    collar.data.materials.append(mat_brass)

    bpy.ops.mesh.primitive_cylinder_add(
        vertices=48, radius=0.0098, depth=0.052, location=(x_pos, 0.0, 0.054)
    )
    stem = bpy.context.active_object
    stem.name = "Hydrogen_Stem"
    for f in stem.data.polygons:
        f.use_smooth = True
    stem.data.materials.append(mat_brass)

    mesh = bpy.data.meshes.new("Hydrogen_SlottedHead_Mesh")
    head = bpy.data.objects.new("Hydrogen_SlottedHead", mesh)
    bpy.context.collection.objects.link(head)
    head.location = (x_pos, 0.0, 0.0)

    bm = bmesh.new()
    teeth = 12
    segs_per_tooth = 3
    total_seg = teeth * segs_per_tooth
    r_out = 0.0118
    r_slot = 0.0094
    r_in = 0.0072
    z_bot = 0.072
    z_mid = 0.080
    z_top = 0.090

    ring_bot, ring_mid, ring_top, ring_in_top = [], [], [], []
    for i in range(total_seg):
        ang = (i / total_seg) * 2.0 * math.pi
        is_tooth = (i % segs_per_tooth) != 0
        r_use = r_out if is_tooth else r_slot
        ring_bot.append(bm.verts.new((r_out * math.cos(ang), r_out * math.sin(ang), z_bot)))
        ring_mid.append(bm.verts.new((r_out * math.cos(ang), r_out * math.sin(ang), z_mid)))
        ring_top.append(bm.verts.new((r_use * math.cos(ang), r_use * math.sin(ang), z_top)))
        ring_in_top.append(bm.verts.new((r_in * math.cos(ang), r_in * math.sin(ang), z_top)))

    for i in range(total_seg):
        j = (i + 1) % total_seg
        bm.faces.new((ring_bot[i], ring_bot[j], ring_mid[j], ring_mid[i]))
        bm.faces.new((ring_mid[i], ring_mid[j], ring_top[j], ring_top[i]))
        bm.faces.new((ring_top[i], ring_top[j], ring_in_top[j], ring_in_top[i]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    for f in bm.faces:
        f.smooth = False
    bm.to_mesh(mesh)
    bm.free()
    head.data.materials.append(mat_steel)


def make_carbon_flame_material(z_half: float = 0.16) -> bpy.types.Material:
    """Dual-zone combustion shader: saturated cyan-blue base cone -> turbulent amber-orange plume."""
    mat = bpy.data.materials.new("Mat_Flame_Carbon")
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    vi = nt.nodes.new("ShaderNodeVolumeInfo")

    tex = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tex.outputs["Generated"], sep.inputs["Vector"])

    # Lower premixed cyan-blue cone zone (Generated Z in [0..1], bottom ~4cm above nozzle)
    cone_mask = nt.nodes.new("ShaderNodeMapRange")
    cone_mask.clamp = True
    cone_mask.interpolation_type = "SMOOTHSTEP"
    cone_mask.inputs["From Min"].default_value = 0.09
    cone_mask.inputs["From Max"].default_value = 0.23
    cone_mask.inputs["To Min"].default_value = 1.0
    cone_mask.inputs["To Max"].default_value = 0.0
    nt.links.new(sep.outputs["Z"], cone_mask.inputs["Value"])

    plume_mask = nt.nodes.new("ShaderNodeMath")
    plume_mask.operation = "SUBTRACT"
    plume_mask.inputs[0].default_value = 1.0
    nt.links.new(cone_mask.outputs["Result"], plume_mask.inputs[1])

    flame_pow = nt.nodes.new("ShaderNodeMath")
    flame_pow.operation = "POWER"
    flame_pow.inputs[1].default_value = 1.45
    nt.links.new(vi.outputs["Flame"], flame_pow.inputs[0])

    # Saturated cyan-blue cone
    cone_em = nt.nodes.new("ShaderNodeMath")
    cone_em.operation = "MULTIPLY"
    nt.links.new(cone_mask.outputs["Result"], cone_em.inputs[0])
    nt.links.new(flame_pow.outputs["Value"], cone_em.inputs[1])

    cone_scale = nt.nodes.new("ShaderNodeMath")
    cone_scale.operation = "MULTIPLY"
    cone_scale.inputs[1].default_value = 48.0
    nt.links.new(cone_em.outputs["Value"], cone_scale.inputs[0])

    # Upper orange-amber turbulent soot plume (8.5 intensity keeps fiery saturation without clipping white)
    bb_mul = nt.nodes.new("ShaderNodeMath")
    bb_mul.operation = "MULTIPLY"
    nt.links.new(plume_mask.outputs["Value"], bb_mul.inputs[0])
    nt.links.new(flame_pow.outputs["Value"], bb_mul.inputs[1])

    bb_scale = nt.nodes.new("ShaderNodeMath")
    bb_scale.operation = "MULTIPLY"
    bb_scale.inputs[1].default_value = 8.5
    nt.links.new(bb_mul.outputs["Value"], bb_scale.inputs[0])

    temp_map = nt.nodes.new("ShaderNodeMapRange")
    temp_map.clamp = True
    temp_map.inputs["From Min"].default_value = 0.0
    temp_map.inputs["From Max"].default_value = 1.0
    temp_map.inputs["To Min"].default_value = 1150.0
    temp_map.inputs["To Max"].default_value = 1850.0
    nt.links.new(vi.outputs["Flame"], temp_map.inputs["Value"])

    pv = nt.nodes.new("ShaderNodeVolumePrincipled")
    pv.inputs["Density"].default_value = 0.0
    pv.inputs["Emission Color"].default_value = (0.01, 0.56, 1.0, 1.0)
    pv.inputs["Blackbody Tint"].default_value = (1.0, 0.54, 0.16, 1.0)

    nt.links.new(cone_scale.outputs["Value"], pv.inputs["Emission Strength"])
    nt.links.new(bb_scale.outputs["Value"], pv.inputs["Blackbody Intensity"])
    nt.links.new(temp_map.outputs["Result"], pv.inputs["Temperature"])
    nt.links.new(pv.outputs["Volume"], out.inputs["Volume"])
    return mat


def make_hydrogen_flame_material() -> bpy.types.Material:
    """Zero-soot Hydrogen combustion: slender translucent cobalt/indigo emission."""
    mat = bpy.data.materials.new("Mat_Flame_Hydrogen")
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    vi = nt.nodes.new("ShaderNodeVolumeInfo")

    flame_pow = nt.nodes.new("ShaderNodeMath")
    flame_pow.operation = "POWER"
    flame_pow.inputs[1].default_value = 1.50
    nt.links.new(vi.outputs["Flame"], flame_pow.inputs[0])

    em_scale = nt.nodes.new("ShaderNodeMath")
    em_scale.operation = "MULTIPLY"
    em_scale.inputs[1].default_value = 34.0
    nt.links.new(flame_pow.outputs["Value"], em_scale.inputs[0])

    col_ramp = nt.nodes.new("ShaderNodeValToRGB")
    col_ramp.color_ramp.elements[0].position = 0.12
    col_ramp.color_ramp.elements[0].color = (0.09, 0.18, 0.95, 1.0)
    col_ramp.color_ramp.elements[1].position = 0.88
    col_ramp.color_ramp.elements[1].color = (0.28, 0.48, 1.0, 1.0)
    nt.links.new(vi.outputs["Flame"], col_ramp.inputs["Fac"])

    em = nt.nodes.new("ShaderNodeEmission")
    nt.links.new(col_ramp.outputs["Color"], em.inputs["Color"])
    nt.links.new(em_scale.outputs["Value"], em.inputs["Strength"])
    nt.links.new(em.outputs["Emission"], out.inputs["Volume"])
    return mat


def create_mantaflow_burner_sim(
    name: str,
    x_pos: float,
    domain_w: float,
    domain_h: float,
    z_base: float,
    res_max: int,
    vorticity: float,
    burning_rate: float,
    beta_buoyancy: float,
    emitter_r: float,
    emitter_z: float,
    fuel_amount: float,
    vel_z: float,
    sway_amp: float,
    sway_freq: float,
    cache_dir: Path,
    frame_end: int = 68,
) -> tuple[bpy.types.Object, bpy.types.Object]:
    """Create isolated Gas Domain + multi-timestep smooth Fire Inflow with natural sway."""
    if cache_dir.exists():
        shutil.rmtree(cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)

    flow_col = bpy.data.collections.new(f"FlowCol_{name}")
    bpy.context.scene.collection.children.link(flow_col)

    bpy.ops.mesh.primitive_cube_add(
        size=1.0, location=(x_pos, 0.0, z_base + domain_h * 0.5)
    )
    dom = bpy.context.active_object
    dom.name = f"Domain_{name}"
    dom.scale = (domain_w, domain_w, domain_h)
    bpy.ops.object.transform_apply(scale=True)

    mod_d = dom.modifiers.new("Fluid", "FLUID")
    mod_d.fluid_type = "DOMAIN"
    ds = mod_d.domain_settings
    ds.domain_type = "GAS"
    ds.resolution_max = res_max
    ds.use_adaptive_domain = False
    ds.use_adaptive_timesteps = True
    ds.timesteps_min = 6
    ds.timesteps_max = 12
    ds.cfl_condition = 1.2
    ds.vorticity = vorticity
    ds.use_noise = False
    ds.burning_rate = burning_rate
    ds.flame_smoke = 0.0
    ds.flame_max_temp = 3.2
    ds.flame_ignition = 1.05
    ds.alpha = -0.001
    ds.beta = beta_buoyancy
    ds.use_dissolve_smoke = True
    ds.dissolve_speed = 10
    ds.cache_type = "ALL"
    ds.cache_data_format = "OPENVDB"
    ds.cache_directory = str(cache_dir)
    ds.cache_frame_start = 1
    ds.cache_frame_end = frame_end
    ds.fluid_group = flow_col

    bpy.ops.mesh.primitive_uv_sphere_add(
        segments=24, ring_count=16, radius=emitter_r, location=(x_pos, 0.0, emitter_z)
    )
    flow = bpy.context.active_object
    flow.name = f"Emitter_{name}"
    for col in list(flow.users_collection):
        col.objects.unlink(flow)
    flow_col.objects.link(flow)
    flow.hide_render = True

    mod_f = flow.modifiers.new("Fluid", "FLUID")
    mod_f.fluid_type = "FLOW"
    fs = mod_f.flow_settings
    fs.flow_type = "FIRE"
    fs.flow_behavior = "INFLOW"
    fs.subframes = 0
    fs.fuel_amount = fuel_amount
    fs.temperature = 2.5
    fs.surface_distance = 1.15
    fs.use_initial_velocity = True
    fs.velocity_coord = (0.0, 0.0, vel_z)
    fs.velocity_random = 0.0

    for f in range(1, frame_end + 1):
        vx = sway_amp * (math.sin(f * sway_freq) + 0.45 * math.sin(f * sway_freq * 2.13 + 1.2))
        vy = sway_amp * 0.7 * (math.cos(f * sway_freq * 0.78) + 0.4 * math.sin(f * sway_freq * 1.67))
        fs.velocity_coord = (vx, vy, vel_z)
        fs.keyframe_insert("velocity_coord", frame=f)

    return dom, flow


def bake_domain(domain_obj: bpy.types.Object) -> None:
    """Bake a Mantaflow domain reliably in headless Blender 5.3."""
    bpy.context.view_layer.objects.active = domain_obj
    for o in bpy.context.scene.objects:
        o.select_set(o == domain_obj)
    with bpy.context.temp_override(
        object=domain_obj,
        active_object=domain_obj,
        selected_objects=[domain_obj],
    ):
        bpy.ops.fluid.bake_all()


def render_anim_and_mp4(scene: bpy.types.Scene) -> None:
    su.configure_cycles_metal(scene, width=960, height=540, samples=32, volume_step_rate=0.14)
    scene.cycles.use_adaptive_sampling = False
    frames_dir = STUDIES_DIR / "frames_study_02"
    frames_dir.mkdir(parents=True, exist_ok=True)
    scene.render.fps = 24
    for idx, f in enumerate(range(25, 65), start=1):
        scene.frame_set(f)
        bpy.context.view_layer.update()
        scene.render.filepath = str(frames_dir / f"frame_{idx:04d}.png")
        bpy.ops.render.render(write_still=True)

    mp4_path = STUDIES_DIR / "study_02_mantaflow_flames.mp4"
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
    print(f"Study 2 animation complete: {mp4_path}")


def build_and_render() -> None:
    blend_path = STUDIES_DIR / "study_02_mantaflow_flames.blend"
    still_path = STUDIES_DIR / "study_02_flames_still.png"

    if "--recolor-and-render" in sys.argv or "--render-anim-only" in sys.argv:
        bpy.ops.wm.open_mainfile(filepath=str(blend_path))
        scene = bpy.context.scene
        dom_c = bpy.data.objects.get("Domain_Carbon")
        if dom_c is not None:
            dom_c.data.materials.clear()
            dom_c.data.materials.append(make_carbon_flame_material())
        bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))

        su.configure_cycles_metal(scene, width=1280, height=720, samples=56, volume_step_rate=0.12)
        scene.cycles.use_adaptive_sampling = False
        scene.frame_set(52)
        bpy.context.view_layer.update()
        scene.render.filepath = str(still_path)
        bpy.ops.render.render(write_still=True)

        if "--still-only" not in sys.argv:
            render_anim_and_mp4(scene)
        return

    scene = su.reset_scene()
    su.configure_cycles_metal(scene, width=1280, height=720, samples=56, volume_step_rate=0.12)
    scene.cycles.use_adaptive_sampling = False
    su.set_chiaroscuro_world(scene, strength=0.0)
    su.setup_subtle_glare(scene, threshold=3.4, strength=0.15, size=7)

    mat_slate = su.make_slate_bench_material()
    mat_brass = su.make_brass_material(roughness=0.20)
    mat_steel = su.make_dark_steel_material(roughness=0.28)

    bpy.ops.mesh.primitive_plane_add(size=2.6, location=(0.0, 0.0, 0.0))
    bench = bpy.context.active_object
    bench.name = "Slate_Bench"
    bench.data.materials.append(mat_slate)

    build_bunsen_burner(-0.10, mat_brass, mat_steel)
    build_slotted_hydrogen_burner(+0.10, mat_brass, mat_steel)

    dom_c, _ = create_mantaflow_burner_sim(
        name="Carbon",
        x_pos=-0.10,
        domain_w=0.14,
        domain_h=0.32,
        z_base=0.078,
        res_max=96,
        vorticity=1.15,
        burning_rate=1.22,
        beta_buoyancy=2.45,
        emitter_r=0.0085,
        emitter_z=0.088,
        fuel_amount=1.22,
        vel_z=1.08,
        sway_amp=0.14,
        sway_freq=0.45,
        cache_dir=STUDIES_DIR / "cache_flame_carbon",
        frame_end=68,
    )
    dom_c.data.materials.append(make_carbon_flame_material(z_half=0.16))

    dom_h, _ = create_mantaflow_burner_sim(
        name="Hydrogen",
        x_pos=+0.10,
        domain_w=0.12,
        domain_h=0.32,
        z_base=0.078,
        res_max=96,
        vorticity=0.68,
        burning_rate=1.48,
        beta_buoyancy=3.10,
        emitter_r=0.0068,
        emitter_z=0.090,
        fuel_amount=1.02,
        vel_z=1.35,
        sway_amp=0.07,
        sway_freq=0.38,
        cache_dir=STUDIES_DIR / "cache_flame_hydrogen",
        frame_end=68,
    )
    dom_h.data.materials.append(make_hydrogen_flame_material())

    # Elevated back-rim light + subtle side kiss so burner nozzles shine on dark obsidian slate
    bpy.ops.object.light_add(type="AREA", location=(0.0, 0.42, 0.42))
    rim = bpy.context.active_object
    rim.name = "Burner_Rim"
    rim.data.energy = 2.4
    rim.data.size = 0.28
    rim.data.spread = math.radians(40)
    rim.data.color = (0.86, 0.91, 1.0)
    tgt = bpy.data.objects.new("Rim_Target", None)
    bpy.context.collection.objects.link(tgt)
    tgt.location = (0.0, 0.0, 0.06)
    c = rim.constraints.new("TRACK_TO")
    c.target = tgt
    c.track_axis = "TRACK_NEGATIVE_Z"
    c.up_axis = "UP_Y"

    bpy.ops.object.light_add(type="AREA", location=(-0.34, -0.38, 0.16))
    kiss = bpy.context.active_object
    kiss.name = "Nozzle_SideKiss"
    kiss.data.energy = 0.45
    kiss.data.size = 0.16
    kiss.data.spread = math.radians(45)
    kiss.data.color = (0.94, 0.95, 1.0)
    c2 = kiss.constraints.new("TRACK_TO")
    c2.target = tgt
    c2.track_axis = "TRACK_NEGATIVE_Z"
    c2.up_axis = "UP_Y"

    su.add_tracked_camera(
        scene,
        name="Cam_Flames",
        location=(0.0, -0.78, 0.165),
        target=(0.0, 0.0, 0.165),
        lens_mm=68.0,
        fstop=4.0,
    )

    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))

    print("Baking Mantaflow Carbon flame domain...")
    bake_domain(dom_c)
    print("Baking Mantaflow Hydrogen flame domain...")
    bake_domain(dom_h)
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))

    scene.frame_set(52)
    bpy.context.view_layer.update()
    scene.render.filepath = str(still_path)
    bpy.ops.render.render(write_still=True)

    if "--still-only" in sys.argv:
        print(f"Study 2 still-only complete: {still_path}")
        return

    render_anim_and_mp4(scene)


if __name__ == "__main__":
    build_and_render()
