#!/usr/bin/env python3
"""Build gemini_study_base.blend: 18th-c. Georgian study, 3D moonlit exterior, antique books & Brass Optical Turret."""

import math
import os
import random
import bmesh
import bpy
from mathutils import Euler, Vector

ROOT = "/Users/wschenk/The-Focus-AI/blender-video-test"
TEX_DIR = os.path.join(ROOT, "textures", "study")
OUT_BLEND = os.path.join(ROOT, "gemini_study_base.blend")


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def get_or_create_collection(name: str, parent=None):
    if name in bpy.data.collections:
        return bpy.data.collections[name]
    col = bpy.data.collections.new(name)
    (parent or bpy.context.scene.collection).children.link(col)
    return col


def link_to(obj, col):
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    col.objects.link(obj)


def smooth_shade(obj):
    if obj.type == "MESH":
        for poly in obj.data.polygons:
            poly.use_smooth = True


def add_bevel(obj, width=0.004, segments=2):
    mod = obj.modifiers.new(name="Bevel", type="BEVEL")
    mod.width = width
    mod.segments = segments
    mod.limit_method = "ANGLE"
    return mod


def load_image(filename: str, colorspace: str = "sRGB"):
    path = os.path.join(TEX_DIR, filename)
    img = bpy.data.images.load(path, check_existing=True)
    try:
        img.colorspace_settings.name = colorspace
    except Exception:
        pass
    return img


# ---------------------------------------------------------------------------
# Procedural & Texture Materials (Blender 5.3 compatible)
# ---------------------------------------------------------------------------
def make_walnut_material(name="Mat_EnglishWalnut", dark=0.040, light=0.125, rough=0.33):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    tex_coord = nt.nodes.new("ShaderNodeTexCoord")
    mapping = nt.nodes.new("ShaderNodeMapping")
    mapping.inputs["Scale"].default_value = (1.6, 8.5, 2.2)

    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 4.2
    noise.inputs["Detail"].default_value = 8.0
    noise.inputs["Roughness"].default_value = 0.65
    noise.inputs["Distortion"].default_value = 2.6

    wave = nt.nodes.new("ShaderNodeTexWave")
    wave.wave_type = "RINGS"
    wave.rings_direction = "X"
    wave.inputs["Scale"].default_value = 2.8
    wave.inputs["Distortion"].default_value = 6.5
    wave.inputs["Detail"].default_value = 5.0

    mix_val = nt.nodes.new("ShaderNodeMix")
    mix_val.data_type = "FLOAT"
    mix_val.inputs["Factor"].default_value = 0.55

    ramp = nt.nodes.new("ShaderNodeValToRGB")
    e0, e1 = ramp.color_ramp.elements[0], ramp.color_ramp.elements[1]
    e0.position = 0.18
    e0.color = (dark, dark * 0.55, dark * 0.25, 1.0)
    e1.position = 0.85
    e1.color = (light, light * 0.58, light * 0.26, 1.0)

    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.08
    bump.inputs["Distance"].default_value = 0.005

    nt.links.new(tex_coord.outputs["Object"], mapping.inputs["Vector"])
    nt.links.new(mapping.outputs["Vector"], noise.inputs["Vector"])
    nt.links.new(mapping.outputs["Vector"], wave.inputs["Vector"])
    nt.links.new(noise.outputs["Fac"], mix_val.inputs["A"])
    nt.links.new(wave.outputs["Fac"], mix_val.inputs["B"])
    nt.links.new(mix_val.outputs["Result"], ramp.inputs["Fac"])
    nt.links.new(ramp.outputs["Color"], bsdf.inputs["Base Color"])
    nt.links.new(mix_val.outputs["Result"], bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

    bsdf.inputs["Roughness"].default_value = rough
    bsdf.inputs["Coat Weight"].default_value = 0.22
    bsdf.inputs["Coat Roughness"].default_value = 0.28
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def make_aged_brass_material(name="Mat_AgedBrass", rough=0.25, tint=(0.76, 0.56, 0.24)):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    tex_coord = nt.nodes.new("ShaderNodeTexCoord")
    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 22.0
    noise.inputs["Detail"].default_value = 6.0

    ramp_r = nt.nodes.new("ShaderNodeValToRGB")
    ramp_r.color_ramp.elements[0].color = (max(0.08, rough - 0.08),) * 3 + (1.0,)
    ramp_r.color_ramp.elements[1].color = (min(0.8, rough + 0.14),) * 3 + (1.0,)

    bsdf.inputs["Base Color"].default_value = (*tint, 1.0)
    bsdf.inputs["Metallic"].default_value = 0.96
    nt.links.new(tex_coord.outputs["Object"], noise.inputs["Vector"])
    nt.links.new(noise.outputs["Fac"], ramp_r.inputs["Fac"])
    nt.links.new(ramp_r.outputs["Color"], bsdf.inputs["Roughness"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def make_simple_pbr(name, color, metallic=0.0, roughness=0.5, coat=0.0):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = (*color, 1.0)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Coat Weight"].default_value = coat
    return mat


def make_glass_material(name="Mat_AntiqueGlass", ior=1.52, rough=0.02, dispersion=0.0, abbe=55.0, tint=(0.94, 0.96, 0.94)):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    lp = nt.nodes.new("ShaderNodeLightPath")
    mix = nt.nodes.new("ShaderNodeMixShader")
    transp = nt.nodes.new("ShaderNodeBsdfTransparent")
    transp.inputs["Color"].default_value = (0.95, 0.96, 0.97, 1.0)

    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (*tint, 1.0)
    bsdf.inputs["Roughness"].default_value = rough
    bsdf.inputs["IOR"].default_value = ior
    bsdf.inputs["Transmission Weight"].default_value = 1.0
    if dispersion > 0.0:
        bsdf.inputs["Transmission Dispersion Scale"].default_value = dispersion
        bsdf.inputs["Transmission Dispersion Abbe Number"].default_value = abbe

    nt.links.new(lp.outputs["Is Shadow Ray"], mix.inputs["Fac"])
    nt.links.new(bsdf.outputs["BSDF"], mix.inputs[1])
    nt.links.new(transp.outputs["BSDF"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    return mat


def make_crown_window_glass_material():
    """Antique wavy crown window glass with corner grime roughness map and shadow bypass."""
    mat = bpy.data.materials.new("Mat_CrownWindowGlass")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    lp = nt.nodes.new("ShaderNodeLightPath")
    mix = nt.nodes.new("ShaderNodeMixShader")
    transp = nt.nodes.new("ShaderNodeBsdfTransparent")
    transp.inputs["Color"].default_value = (0.94, 0.96, 1.0, 1.0)

    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (0.93, 0.96, 0.98, 1.0)
    bsdf.inputs["IOR"].default_value = 1.51
    bsdf.inputs["Transmission Weight"].default_value = 1.0
    bsdf.inputs["Thin Wall"].default_value = True

    tc = nt.nodes.new("ShaderNodeTexCoord")
    t_rough = nt.nodes.new("ShaderNodeTexImage")
    t_rough.image = load_image("window_frost_rough.png", "Non-Color")
    t_rough.extension = "EXTEND"
    mul_r = nt.nodes.new("ShaderNodeMath")
    mul_r.operation = "MULTIPLY"
    mul_r.inputs[1].default_value = 0.18
    nt.links.new(tc.outputs["UV"], t_rough.inputs["Vector"])
    nt.links.new(t_rough.outputs["Color"], mul_r.inputs[0])
    nt.links.new(mul_r.outputs["Value"], bsdf.inputs["Roughness"])

    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 6.0
    noise.inputs["Detail"].default_value = 3.0
    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.04
    bump.inputs["Distance"].default_value = 0.002
    nt.links.new(tc.outputs["Object"], noise.inputs["Vector"])
    nt.links.new(noise.outputs["Fac"], bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

    nt.links.new(lp.outputs["Is Shadow Ray"], mix.inputs["Fac"])
    nt.links.new(bsdf.outputs["BSDF"], mix.inputs[1])
    nt.links.new(transp.outputs["BSDF"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    return mat


def make_fresnel_plasma_material(name: str, core_rgb, edge_rgb, strength=0.0, max_alpha=0.88):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    lw = nt.nodes.new("ShaderNodeLayerWeight")
    lw.inputs["Blend"].default_value = 0.42

    mix_col = nt.nodes.new("ShaderNodeMix")
    mix_col.data_type = "RGBA"
    mix_col.inputs["A"].default_value = (*core_rgb, 1.0)
    mix_col.inputs["B"].default_value = (*edge_rgb, 1.0)

    val = nt.nodes.new("ShaderNodeValue")
    val.name = "EmissionPower"
    val.outputs[0].default_value = strength

    math_alpha = nt.nodes.new("ShaderNodeMath")
    math_alpha.operation = "MINIMUM"
    math_alpha.inputs[1].default_value = max_alpha

    map_alpha = nt.nodes.new("ShaderNodeMapRange")
    map_alpha.inputs["From Min"].default_value = 0.0
    map_alpha.inputs["From Max"].default_value = 0.5
    map_alpha.inputs["To Min"].default_value = 0.0
    map_alpha.inputs["To Max"].default_value = max_alpha

    em = nt.nodes.new("ShaderNodeEmission")
    transp = nt.nodes.new("ShaderNodeBsdfTransparent")
    mix_sh = nt.nodes.new("ShaderNodeMixShader")

    nt.links.new(lw.outputs["Facing"], mix_col.inputs["Factor"])
    nt.links.new(mix_col.outputs["Result"], em.inputs["Color"])
    nt.links.new(val.outputs[0], em.inputs["Strength"])
    nt.links.new(val.outputs[0], map_alpha.inputs["Value"])
    nt.links.new(map_alpha.outputs["Result"], math_alpha.inputs[0])
    nt.links.new(math_alpha.outputs["Value"], mix_sh.inputs["Fac"])
    nt.links.new(transp.outputs["BSDF"], mix_sh.inputs[1])
    nt.links.new(em.outputs["Emission"], mix_sh.inputs[2])
    nt.links.new(mix_sh.outputs["Shader"], out.inputs["Surface"])
    return mat


def make_blackbody_arc_material(name="Mat_CarbonArc", default_temp=4400.0):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bb = nt.nodes.new("ShaderNodeBlackbody")
    temp_val = nt.nodes.new("ShaderNodeValue")
    temp_val.name = "ArcTempK"
    temp_val.outputs[0].default_value = default_temp

    pow_val = nt.nodes.new("ShaderNodeValue")
    pow_val.name = "EmissionPower"
    pow_val.outputs[0].default_value = 0.0

    map_a = nt.nodes.new("ShaderNodeMapRange")
    map_a.inputs["From Min"].default_value = 0.0
    map_a.inputs["From Max"].default_value = 0.35
    map_a.inputs["To Min"].default_value = 0.0
    map_a.inputs["To Max"].default_value = 1.0

    em = nt.nodes.new("ShaderNodeEmission")
    transp = nt.nodes.new("ShaderNodeBsdfTransparent")
    mix_sh = nt.nodes.new("ShaderNodeMixShader")

    nt.links.new(temp_val.outputs[0], bb.inputs["Temperature"])
    nt.links.new(bb.outputs["Color"], em.inputs["Color"])
    nt.links.new(pow_val.outputs[0], em.inputs["Strength"])
    nt.links.new(pow_val.outputs[0], map_a.inputs["Value"])
    nt.links.new(map_a.outputs["Result"], mix_sh.inputs["Fac"])
    nt.links.new(transp.outputs["BSDF"], mix_sh.inputs[1])
    nt.links.new(em.outputs["Emission"], mix_sh.inputs[2])
    nt.links.new(mix_sh.outputs["Shader"], out.inputs["Surface"])
    return mat


def make_crystal_carbon_material(name="Mat_CarbonCrystal"):
    """Dark metallic-faceted graphite crystal whose internal cleavage veins glow red-gold on Carbon ignition."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (0.025, 0.024, 0.028, 1.0)
    bsdf.inputs["Metallic"].default_value = 0.42
    bsdf.inputs["Roughness"].default_value = 0.24
    bsdf.inputs["Coat Weight"].default_value = 0.4

    tc = nt.nodes.new("ShaderNodeTexCoord")
    vor = nt.nodes.new("ShaderNodeTexVoronoi")
    vor.feature = "DISTANCE_TO_EDGE"
    vor.inputs["Scale"].default_value = 42.0
    nt.links.new(tc.outputs["Object"], vor.inputs["Vector"])

    # Vein mask: tight edges of Voronoi cells glow
    ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].position = 0.0
    ramp.color_ramp.elements[0].color = (1.0, 1.0, 1.0, 1.0)
    ramp.color_ramp.elements[1].position = 0.14
    ramp.color_ramp.elements[1].color = (0.0, 0.0, 0.0, 1.0)
    nt.links.new(vor.outputs["Distance"], ramp.inputs["Fac"])

    pow_val = nt.nodes.new("ShaderNodeValue")
    pow_val.name = "EmissionPower"
    pow_val.outputs[0].default_value = 0.0

    mul = nt.nodes.new("ShaderNodeMath")
    mul.operation = "MULTIPLY"
    nt.links.new(ramp.outputs["Color"], mul.inputs[0])
    nt.links.new(pow_val.outputs[0], mul.inputs[1])

    bb = nt.nodes.new("ShaderNodeBlackbody")
    bb.inputs["Temperature"].default_value = 2850.0
    nt.links.new(bb.outputs["Color"], bsdf.inputs["Emission Color"])
    nt.links.new(mul.outputs["Value"], bsdf.inputs["Emission Strength"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def make_neon_striated_material(name="Mat_NeonStriated"):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")

    tc = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tc.outputs["Generated"], sep.inputs["Vector"])

    cath_ramp = nt.nodes.new("ShaderNodeValToRGB")
    cath_ramp.color_ramp.interpolation = "B_SPLINE"
    c_els = cath_ramp.color_ramp.elements
    c_els[0].position = 0.00
    c_els[0].color = (0.05, 0.05, 0.05, 1.0)
    c_mid = c_els.new(0.055)
    c_mid.color = (1.35, 1.35, 1.35, 1.0)
    c_els[-1].position = 0.11
    c_els[-1].color = (0.04, 0.04, 0.04, 1.0)
    nt.links.new(sep.outputs["Z"], cath_ramp.inputs["Fac"])

    env_ramp = nt.nodes.new("ShaderNodeValToRGB")
    env_ramp.color_ramp.interpolation = "EASE"
    e_els = env_ramp.color_ramp.elements
    e_els[0].position = 0.10
    e_els[0].color = (0.03, 0.03, 0.03, 1.0)
    e1 = e_els.new(0.17)
    e1.color = (0.04, 0.04, 0.04, 1.0)
    e2 = e_els.new(0.24)
    e2.color = (1.0, 1.0, 1.0, 1.0)
    e_els[-1].position = 0.96
    e_els[-1].color = (0.95, 0.95, 0.95, 1.0)
    nt.links.new(sep.outputs["Z"], env_ramp.inputs["Fac"])

    mul_z = nt.nodes.new("ShaderNodeMath")
    mul_z.operation = "MULTIPLY"
    mul_z.inputs[1].default_value = 56.0
    nt.links.new(sep.outputs["Z"], mul_z.inputs[0])

    phase_val = nt.nodes.new("ShaderNodeValue")
    phase_val.name = "StriationPhase"
    phase_val.outputs[0].default_value = 0.0

    sub_p = nt.nodes.new("ShaderNodeMath")
    sub_p.operation = "SUBTRACT"
    nt.links.new(mul_z.outputs["Value"], sub_p.inputs[0])
    nt.links.new(phase_val.outputs[0], sub_p.inputs[1])

    sin_n = nt.nodes.new("ShaderNodeMath")
    sin_n.operation = "SINE"
    nt.links.new(sub_p.outputs["Value"], sin_n.inputs[0])

    map_sin = nt.nodes.new("ShaderNodeMapRange")
    map_sin.inputs["From Min"].default_value = -1.0
    map_sin.inputs["From Max"].default_value = 1.0
    map_sin.inputs["To Min"].default_value = 0.25
    map_sin.inputs["To Max"].default_value = 1.25
    nt.links.new(sin_n.outputs["Value"], map_sin.inputs["Value"])

    mul_pos = nt.nodes.new("ShaderNodeMath")
    mul_pos.operation = "MULTIPLY"
    nt.links.new(env_ramp.outputs["Color"], mul_pos.inputs[0])
    nt.links.new(map_sin.outputs["Result"], mul_pos.inputs[1])

    add_prof = nt.nodes.new("ShaderNodeMath")
    add_prof.operation = "ADD"
    nt.links.new(cath_ramp.outputs["Color"], add_prof.inputs[0])
    nt.links.new(mul_pos.outputs["Value"], add_prof.inputs[1])

    pow_val = nt.nodes.new("ShaderNodeValue")
    pow_val.name = "EmissionPower"
    pow_val.outputs[0].default_value = 0.0

    mul_pow = nt.nodes.new("ShaderNodeMath")
    mul_pow.operation = "MULTIPLY"
    nt.links.new(add_prof.outputs["Value"], mul_pow.inputs[0])
    nt.links.new(pow_val.outputs[0], mul_pow.inputs[1])

    col_ramp = nt.nodes.new("ShaderNodeValToRGB")
    col_ramp.color_ramp.elements[0].position = 0.2
    col_ramp.color_ramp.elements[0].color = (0.95, 0.14, 0.01, 1.0)
    col_ramp.color_ramp.elements[1].position = 1.0
    col_ramp.color_ramp.elements[1].color = (1.0, 0.34, 0.04, 1.0)
    nt.links.new(map_sin.outputs["Result"], col_ramp.inputs["Fac"])

    em = nt.nodes.new("ShaderNodeEmission")
    nt.links.new(col_ramp.outputs["Color"], em.inputs["Color"])
    nt.links.new(mul_pow.outputs["Value"], em.inputs["Strength"])

    map_a = nt.nodes.new("ShaderNodeMapRange")
    map_a.inputs["From Min"].default_value = 0.0
    map_a.inputs["From Max"].default_value = 0.35
    map_a.inputs["To Min"].default_value = 0.0
    map_a.inputs["To Max"].default_value = 0.92
    nt.links.new(pow_val.outputs[0], map_a.inputs["Value"])

    transp = nt.nodes.new("ShaderNodeBsdfTransparent")
    mix_sh = nt.nodes.new("ShaderNodeMixShader")
    nt.links.new(map_a.outputs["Result"], mix_sh.inputs["Fac"])
    nt.links.new(transp.outputs["BSDF"], mix_sh.inputs[1])
    nt.links.new(em.outputs["Emission"], mix_sh.inputs[2])
    nt.links.new(mix_sh.outputs["Shader"], out.inputs["Surface"])
    return mat


def make_scorch_material(name="Mat_ArgonScorch"):
    """Organic soot/char pattern inside Plucker tube driven cleanly from Transparent -> charred soot by ScorchAmount."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    tc = nt.nodes.new("ShaderNodeTexCoord")
    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 26.0
    noise.inputs["Detail"].default_value = 6.0
    noise.inputs["Roughness"].default_value = 0.65

    ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].position = 0.28
    ramp.color_ramp.elements[0].color = (0.35, 0.35, 0.35, 1.0)
    ramp.color_ramp.elements[1].position = 0.68
    ramp.color_ramp.elements[1].color = (1.0, 1.0, 1.0, 1.0)

    sc_val = nt.nodes.new("ShaderNodeValue")
    sc_val.name = "ScorchAmount"
    sc_val.outputs[0].default_value = 0.0

    mul = nt.nodes.new("ShaderNodeMath")
    mul.operation = "MULTIPLY"
    clamp = nt.nodes.new("ShaderNodeClamp")
    clamp.inputs["Max"].default_value = 0.90

    soot = nt.nodes.new("ShaderNodeBsdfPrincipled")
    soot.inputs["Base Color"].default_value = (0.018, 0.015, 0.014, 1.0)
    soot.inputs["Roughness"].default_value = 0.92
    transp = nt.nodes.new("ShaderNodeBsdfTransparent")
    mix_sh = nt.nodes.new("ShaderNodeMixShader")

    nt.links.new(tc.outputs["Object"], noise.inputs["Vector"])
    nt.links.new(noise.outputs["Fac"], ramp.inputs["Fac"])
    nt.links.new(ramp.outputs["Color"], mul.inputs[0])
    nt.links.new(sc_val.outputs[0], mul.inputs[1])
    nt.links.new(mul.outputs["Value"], clamp.inputs["Value"])
    nt.links.new(clamp.outputs["Result"], mix_sh.inputs["Fac"])
    nt.links.new(transp.outputs["BSDF"], mix_sh.inputs[1])
    nt.links.new(soot.outputs["BSDF"], mix_sh.inputs[2])
    nt.links.new(mix_sh.outputs["Shader"], out.inputs["Surface"])
    return mat


def make_smoke_material(name="Mat_ArgonSmoke"):
    """Feathered dark-grey smoke wisps (Facing^2.2 falloff * SmokePower) with zero hard sphere edges."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    lw = nt.nodes.new("ShaderNodeLayerWeight")
    lw.inputs["Blend"].default_value = 0.55

    inv = nt.nodes.new("ShaderNodeMath")
    inv.operation = "SUBTRACT"
    inv.inputs[0].default_value = 1.0
    nt.links.new(lw.outputs["Facing"], inv.inputs[1])

    # Keep interior soft: Facing is high at center, 0 at silhouette edge -> power(Facing, 2.2)
    pwr = nt.nodes.new("ShaderNodeMath")
    pwr.operation = "POWER"
    pwr.inputs[1].default_value = 2.2
    nt.links.new(lw.outputs["Facing"], pwr.inputs[0])

    sm_val = nt.nodes.new("ShaderNodeValue")
    sm_val.name = "SmokePower"
    sm_val.outputs[0].default_value = 0.0

    mul = nt.nodes.new("ShaderNodeMath")
    mul.operation = "MULTIPLY"
    mul2 = nt.nodes.new("ShaderNodeMath")
    mul2.operation = "MULTIPLY"
    mul2.inputs[1].default_value = 0.52

    smoke_bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    smoke_bsdf.inputs["Base Color"].default_value = (0.28, 0.27, 0.30, 1.0)
    smoke_bsdf.inputs["Roughness"].default_value = 0.96
    transp = nt.nodes.new("ShaderNodeBsdfTransparent")
    mix_sh = nt.nodes.new("ShaderNodeMixShader")

    nt.links.new(pwr.outputs["Value"], mul.inputs[0])
    nt.links.new(sm_val.outputs[0], mul.inputs[1])
    nt.links.new(mul.outputs["Value"], mul2.inputs[0])
    nt.links.new(mul2.outputs["Value"], mix_sh.inputs["Fac"])
    nt.links.new(transp.outputs["BSDF"], mix_sh.inputs[1])
    nt.links.new(smoke_bsdf.outputs["BSDF"], mix_sh.inputs[2])
    nt.links.new(mix_sh.outputs["Shader"], out.inputs["Surface"])
    return mat


def make_parchment_material(name: str, img_a: str, img_mid: str | None = None, img_b: str | None = None):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = 0.84
    bsdf.inputs["Specular IOR Level"].default_value = 0.22

    tc = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tc.outputs["UV"], sep.inputs["Vector"])

    tex_a = nt.nodes.new("ShaderNodeTexImage")
    tex_a.image = load_image(img_a, "sRGB")
    tex_a.extension = "EXTEND"
    nt.links.new(tc.outputs["UV"], tex_a.inputs["Vector"])

    tex_bump = nt.nodes.new("ShaderNodeTexImage")
    tex_bump.image = load_image("parchment_bump.png", "Non-Color")
    tex_bump.extension = "EXTEND"
    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.14
    bump.inputs["Distance"].default_value = 0.003
    nt.links.new(tc.outputs["UV"], tex_bump.inputs["Vector"])
    nt.links.new(tex_bump.outputs["Color"], bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

    def add_wipe_mix(img_next: str, val_name: str, prev_socket):
        tex_n = nt.nodes.new("ShaderNodeTexImage")
        tex_n.image = load_image(img_next, "sRGB")
        tex_n.extension = "EXTEND"
        nt.links.new(tc.outputs["UV"], tex_n.inputs["Vector"])

        wval = nt.nodes.new("ShaderNodeValue")
        wval.name = val_name
        wval.outputs[0].default_value = 0.0

        # Smooth left-to-right reveal: X - wval <= -0.06 -> 1.0, >= 0.02 -> 0.0
        sub = nt.nodes.new("ShaderNodeMath")
        sub.operation = "SUBTRACT"
        nt.links.new(sep.outputs["X"], sub.inputs[0])
        nt.links.new(wval.outputs[0], sub.inputs[1])

        mr = nt.nodes.new("ShaderNodeMapRange")
        mr.clamp = True
        mr.inputs["From Min"].default_value = -0.06
        mr.inputs["From Max"].default_value = 0.02
        mr.inputs["To Min"].default_value = 1.0
        mr.inputs["To Max"].default_value = 0.0
        nt.links.new(sub.outputs["Value"], mr.inputs["Value"])

        mix_c = nt.nodes.new("ShaderNodeMix")
        mix_c.data_type = "RGBA"
        nt.links.new(mr.outputs["Result"], mix_c.inputs["Factor"])
        nt.links.new(prev_socket, mix_c.inputs["A"])
        nt.links.new(tex_n.outputs["Color"], mix_c.inputs["B"])
        return mix_c.outputs["Result"]

    cur_col = tex_a.outputs["Color"]
    if img_mid:
        cur_col = add_wipe_mix(img_mid, "StrikeWipe", cur_col)
    if img_b:
        cur_col = add_wipe_mix(img_b, "CarbonWrite", cur_col)

    nt.links.new(cur_col, bsdf.inputs["Base Color"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def make_book_spine_material():
    mat = bpy.data.materials.new("Mat_BookSpineAtlas")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = 0.56
    bsdf.inputs["Coat Weight"].default_value = 0.12

    tc = nt.nodes.new("ShaderNodeTexCoord")
    t_col = nt.nodes.new("ShaderNodeTexImage")
    t_col.image = load_image("book_spines_atlas.png", "sRGB")
    t_col.extension = "EXTEND"
    nt.links.new(tc.outputs["UV"], t_col.inputs["Vector"])
    nt.links.new(t_col.outputs["Color"], bsdf.inputs["Base Color"])

    t_bmp = nt.nodes.new("ShaderNodeTexImage")
    t_bmp.image = load_image("book_spines_bump.png", "Non-Color")
    t_bmp.extension = "EXTEND"
    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.25
    bump.inputs["Distance"].default_value = 0.004
    nt.links.new(tc.outputs["UV"], t_bmp.inputs["Vector"])
    nt.links.new(t_bmp.outputs["Color"], bump.inputs["Height"])
    nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def make_copperplate_material():
    mat = bpy.data.materials.new("Mat_Copperplate")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = 0.80

    tc = nt.nodes.new("ShaderNodeTexCoord")
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = load_image("copperplate_plate.png", "sRGB")
    tex.extension = "EXTEND"
    nt.links.new(tc.outputs["UV"], tex.inputs["Vector"])
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def make_night_sky_material():
    mat = bpy.data.materials.new("Mat_NightSky")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    em = nt.nodes.new("ShaderNodeEmission")
    em.inputs["Strength"].default_value = 1.55
    tc = nt.nodes.new("ShaderNodeTexCoord")
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = load_image("london_night_sky.png", "sRGB")
    tex.extension = "EXTEND"
    nt.links.new(tc.outputs["UV"], tex.inputs["Vector"])
    nt.links.new(tex.outputs["Color"], em.inputs["Color"])
    nt.links.new(em.outputs["Emission"], out.inputs["Surface"])
    return mat


def make_balmer_screen_material():
    mat = bpy.data.materials.new("Mat_BalmerScreen")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = 0.72

    tc = nt.nodes.new("ShaderNodeTexCoord")
    t_base = nt.nodes.new("ShaderNodeTexImage")
    t_base.image = load_image("balmer_screen.png", "sRGB")
    t_base.extension = "EXTEND"

    t_emit = nt.nodes.new("ShaderNodeTexImage")
    t_emit.image = load_image("balmer_screen_emit.png", "sRGB")
    t_emit.extension = "EXTEND"

    pow_val = nt.nodes.new("ShaderNodeValue")
    pow_val.name = "EmissionPower"
    pow_val.outputs[0].default_value = 0.0

    nt.links.new(tc.outputs["UV"], t_base.inputs["Vector"])
    nt.links.new(tc.outputs["UV"], t_emit.inputs["Vector"])
    nt.links.new(t_base.outputs["Color"], bsdf.inputs["Base Color"])
    nt.links.new(t_emit.outputs["Color"], bsdf.inputs["Emission Color"])
    nt.links.new(pow_val.outputs[0], bsdf.inputs["Emission Strength"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


# ---------------------------------------------------------------------------
# Rich 3D Builders (Books, Window Exterior, Stands)
# ---------------------------------------------------------------------------
def build_antique_book(col, name: str, loc: tuple, size: tuple, spine_idx: int, mat_spine, mat_pages, rot_euler=(0.0, 0.0, 0.0)):
    """Build detailed book mesh: recessed paper block + rounded UV-mapped spine + overhanging covers."""
    w, d, h = size  # width (X), depth (Y), height (Z)
    mesh = bpy.data.meshes.new(name)
    bm = bmesh.new()

    u0 = (spine_idx % 8) / 8.0 + 0.006
    u1 = ((spine_idx % 8) + 1) / 8.0 - 0.006
    uv_layer = bm.loops.layers.uv.new("UVMap")

    # Slot 0: spine/covers (mat_spine), Slot 1: paper pages (mat_pages)
    hw, hd, hh = w / 2.0, d / 2.0, h / 2.0
    board_t = min(0.0045, w * 0.14)
    page_inset = 0.004

    # 1) Recessed cream text block (index 1)
    res_block = bmesh.ops.create_cube(bm, size=1.0)
    for v in res_block["verts"]:
        v.co.x *= (w - board_t * 2.0)
        v.co.y = (v.co.y * (d - page_inset * 1.5)) + page_inset * 0.5
        v.co.z *= (h - 0.008)
    for f in bm.faces:
        f.material_index = 1

    # 2) Front & Back overhanging hard cover boards (mapped onto solid edge strip u0..u0+0.01)
    for side in (-1.0, 1.0):
        cb = bmesh.ops.create_cube(bm, size=1.0)
        cx = side * (hw - board_t * 0.5)
        for v in cb["verts"]:
            v.co.x = cx + v.co.x * board_t
            v.co.y = v.co.y * d
            v.co.z = v.co.z * h
        for v in cb["verts"]:
            for f in v.link_faces:
                f.material_index = 0
                for loop in f.loops:
                    loop[uv_layer].uv = (u0 + 0.002, 0.1)

    # 3) Rounded front-facing (-Y) leather spine strip spanning x in [-hw, +hw], bowed forward by 0.007m
    segs = 4
    pts_bot, pts_top = [], []
    for si in range(segs + 1):
        t = si / segs
        px = -hw + t * w
        py = -hd - 0.007 * math.sin(math.pi * t)
        pts_bot.append((t, bm.verts.new((px, py, -hh))))
        pts_top.append((t, bm.verts.new((px, py, +hh))))

    for si in range(segs):
        t0, vb0 = pts_bot[si]
        t1, vb1 = pts_bot[si + 1]
        _, vt0 = pts_top[si]
        _, vt1 = pts_top[si + 1]
        face = bm.faces.new((vb0, vb1, vt1, vt0))
        face.material_index = 0
        face.smooth = True
        ua = u0 + t0 * (u1 - u0)
        ub = u0 + t1 * (u1 - u0)
        uvs = [(ua, 0.01), (ub, 0.01), (ub, 0.99), (ua, 0.99)]
        for loop, uv in zip(face.loops, uvs):
            loop[uv_layer].uv = uv

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new(name, mesh)
    obj.data.materials.append(mat_spine)
    obj.data.materials.append(mat_pages)
    obj.location = loc
    obj.rotation_euler = rot_euler
    link_to(obj, col)
    return obj


def build_parchment_stand(col, name_prefix: str, loc: tuple, mat_card, rot_z_deg: float = 0.0):
    x, y, z = loc
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(x, y, z + 0.012))
    foot = bpy.context.active_object
    foot.name = f"{name_prefix}_StandFoot"
    foot.scale = (0.24, 0.08, 0.024)
    foot.rotation_euler = (0.0, 0.0, math.radians(rot_z_deg))
    bpy.ops.object.transform_apply(scale=True)
    add_bevel(foot, 0.004, 2)
    foot.data.materials.append(bpy.data.materials["Mat_DarkOak"])
    link_to(foot, col)

    tilt = math.radians(48.0)
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(x, y, z + 0.068))
    board = bpy.context.active_object
    board.name = f"{name_prefix}_Board"
    board.scale = (0.245, 0.012, 0.132)
    board.rotation_euler = Euler((tilt - math.pi / 2, 0.0, math.radians(rot_z_deg)), "XYZ")
    add_bevel(board, 0.003, 2)
    board.data.materials.append(bpy.data.materials["Mat_DarkOak"])
    link_to(board, col)

    bpy.ops.mesh.primitive_plane_add(size=1.0, location=(x, y - 0.0072, z + 0.0752))
    card = bpy.context.active_object
    card.name = name_prefix
    card.scale = (0.232, 0.118, 1.0)
    card.rotation_euler = Euler((math.radians(52.0), 0.0, math.radians(rot_z_deg)), "XYZ")
    bpy.ops.object.transform_apply(scale=True)
    card.data.materials.append(mat_card)
    link_to(card, col)
    return card


def build_room_books_window_and_props(col_room, col_props, col_ext):
    walnut = make_walnut_material("Mat_EnglishWalnut", 0.040, 0.125, 0.32)
    dark_oak = make_walnut_material("Mat_DarkOak", 0.022, 0.062, 0.44)
    floor_wood = make_walnut_material("Mat_FloorOak", 0.018, 0.050, 0.48)
    plaster = make_simple_pbr("Mat_AgedPlaster", (0.11, 0.10, 0.085), roughness=0.88)
    brass = make_aged_brass_material("Mat_AgedBrass", 0.24, (0.78, 0.57, 0.24))
    copper = make_aged_brass_material("Mat_DullCopper", 0.32, (0.72, 0.40, 0.22))
    steel = make_aged_brass_material("Mat_WroughtIron", 0.45, (0.12, 0.12, 0.13))
    ebony = make_simple_pbr("Mat_Ebony", (0.016, 0.014, 0.014), roughness=0.35, coat=0.2)
    gilt = make_aged_brass_material("Mat_GiltFrame", 0.28, (0.82, 0.62, 0.24))
    mat_spine = make_book_spine_material()
    mat_pages = make_simple_pbr("Mat_AgedPages", (0.74, 0.66, 0.50), roughness=0.86)
    mat_slate = make_simple_pbr("Mat_SlateRoof", (0.055, 0.062, 0.075), roughness=0.55)
    mat_brick = make_simple_pbr("Mat_WeatheredBrick", (0.14, 0.065, 0.048), roughness=0.82)
    mat_bark = make_simple_pbr("Mat_OakBark", (0.045, 0.036, 0.028), roughness=0.90)
    mat_foliage = make_simple_pbr("Mat_NightFoliage", (0.024, 0.036, 0.022), roughness=0.82)

    # Heavy Workbench Top (Z top = 0.0) + Apron + Floor
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, -0.02, -0.04))
    bench = bpy.context.active_object
    bench.name = "Study_Workbench"
    bench.scale = (3.4, 1.25, 0.08)
    bpy.ops.object.transform_apply(scale=True)
    add_bevel(bench, 0.008, 3)
    bench.data.materials.append(walnut)
    link_to(bench, col_room)

    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, -0.02, -0.14))
    apron = bpy.context.active_object
    apron.name = "Study_BenchApron"
    apron.scale = (3.1, 1.05, 0.12)
    bpy.ops.object.transform_apply(scale=True)
    apron.data.materials.append(dark_oak)
    link_to(apron, col_room)

    bpy.ops.mesh.primitive_plane_add(size=12.0, location=(0.0, 0.0, -0.78))
    floor = bpy.context.active_object
    floor.name = "Study_Floor"
    floor.data.materials.append(floor_wood)
    link_to(floor, col_room)

    # Back Wall Split Around True Window Opening (X in [-1.62, -0.86], Z in [0.38, 1.72] at Y = 1.12)
    # Also recessed behind bookcase bay (X in [0.08, 1.68]) to Y = 1.42
    wall_segments = [
        ("Wall_LeftOfWindow", (-2.61, 1.12, 0.95), (1.98, 0.16, 3.6)),
        ("Wall_BelowWindow", (-1.24, 1.12, -0.20), (0.80, 0.16, 1.16)),
        ("Wall_AboveWindow", (-1.24, 1.12, 2.26), (0.80, 0.16, 1.08)),
        ("Wall_CenterPanel", (-0.39, 1.12, 0.95), (0.94, 0.16, 3.6)),
        ("Wall_RightOfCase", (2.64, 1.12, 0.95), (1.92, 0.16, 3.6)),
        ("Wall_BehindBookcase", (0.88, 1.42, 0.95), (1.72, 0.12, 3.6)),
        ("Wall_AboveBookcase", (0.88, 1.12, 2.24), (1.72, 0.16, 1.02)),
        ("Wall_BelowBookcase", (0.88, 1.12, -0.22), (1.72, 0.16, 1.12)),
    ]
    for name, loc, sc in wall_segments:
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=loc)
        wobj = bpy.context.active_object
        wobj.name = name
        wobj.scale = sc
        bpy.ops.object.transform_apply(scale=True)
        wobj.data.materials.append(dark_oak)
        link_to(wobj, col_room)

    # Side walls & wainscot molding rails
    for name, loc, sc in [
        ("Study_SideWall_L", (-3.2, -0.5, 0.95), (0.14, 4.4, 3.6)),
        ("Study_SideWall_R", (3.2, -0.5, 0.95), (0.14, 4.4, 3.6)),
    ]:
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=loc)
        sw = bpy.context.active_object
        sw.name = name
        sw.scale = sc
        bpy.ops.object.transform_apply(scale=True)
        sw.data.materials.append(plaster)
        link_to(sw, col_room)

    for px in (-2.4, -1.66, -0.82, 0.04, 1.72, 2.55):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(px, 1.02, 0.95))
        pil = bpy.context.active_object
        pil.name = f"Wall_Pilaster_{px:+.2f}"
        pil.scale = (0.095, 0.055, 3.4)
        bpy.ops.object.transform_apply(scale=True)
        add_bevel(pil, 0.005, 2)
        pil.data.materials.append(walnut)
        link_to(pil, col_room)

    # Dado rail left & center (not cutting across recessed bookcase)
    for tag, rx, rw in [("Dado_L", -2.4, 1.56), ("Dado_C", -0.39, 0.88), ("Dado_R", 2.4, 1.36)]:
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(rx, 1.02, 0.14))
        dl = bpy.context.active_object
        dl.name = tag
        dl.scale = (rw, 0.06, 0.055)
        bpy.ops.object.transform_apply(scale=True)
        add_bevel(dl, 0.004, 2)
        dl.data.materials.append(walnut)
        link_to(dl, col_room)

    # Deep Oak Window Embrasure Frame, Sill, Mullions & Crown Glass (X = -1.24, Z = 1.05, Y = 1.14)
    wx, wy, wz = -1.24, 1.15, 1.05
    # Deep sill + head + left/right reveals
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(wx, wy - 0.02, 0.365))
    sill = bpy.context.active_object
    sill.name = "Window_OakSill"
    sill.scale = (0.86, 0.28, 0.042)
    bpy.ops.object.transform_apply(scale=True)
    add_bevel(sill, 0.005, 2)
    sill.data.materials.append(walnut)
    link_to(sill, col_room)

    for jname, loc, sc in [
        ("Window_Head", (wx, wy, 1.73), (0.84, 0.24, 0.045)),
        ("Window_Reveal_L", (wx - 0.39, wy, wz), (0.045, 0.24, 1.36)),
        ("Window_Reveal_R", (wx + 0.39, wy, wz), (0.045, 0.24, 1.36)),
    ]:
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=loc)
        jr = bpy.context.active_object
        jr.name = jname
        jr.scale = sc
        bpy.ops.object.transform_apply(scale=True)
        add_bevel(jr, 0.004, 2)
        jr.data.materials.append(walnut)
        link_to(jr, col_room)

    # Leaded Muntin Lattice (4 panes across, 3 panes tall) + Transparent Crown Glass Sheet at Y = 1.18
    for mx in (-0.19, 0.0, 0.19):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(wx + mx, 1.175, wz))
        m = bpy.context.active_object
        m.name = f"Window_Mullion_{mx:+.2f}"
        m.scale = (0.011, 0.024, 1.32)
        bpy.ops.object.transform_apply(scale=True)
        m.data.materials.append(steel)
        link_to(m, col_room)
    for mz in (-0.22, 0.22):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(wx, 1.175, wz + mz))
        m = bpy.context.active_object
        m.name = f"Window_Bar_{mz:+.2f}"
        m.scale = (0.76, 0.024, 0.011)
        bpy.ops.object.transform_apply(scale=True)
        m.data.materials.append(steel)
        link_to(m, col_room)

    crown_glass = make_crown_window_glass_material()
    bpy.ops.mesh.primitive_plane_add(size=1.0, location=(wx, 1.185, wz))
    gpane = bpy.context.active_object
    gpane.name = "Window_CrownGlass"
    gpane.scale = (0.76, 1.32, 1.0)
    gpane.rotation_euler = (math.pi / 2, 0.0, 0.0)
    bpy.ops.object.transform_apply(scale=True)
    gpane.data.materials.append(crown_glass)
    link_to(gpane, col_room)

    # 3D EXTERIOR WORLD OUTSIDE WINDOW (Y = 1.8 .. 6.8)
    # 1) Delicate Silhouetted Oak Bough & Fine Twigs Crossing Upper Right/Left Panes
    branch_pts = [
        ((-0.78, 1.98, 1.56), 0.015),
        ((-0.98, 2.02, 1.44), 0.011),
        ((-1.18, 2.05, 1.32), 0.007),
        ((-1.36, 2.04, 1.24), 0.003),
    ]
    bcrv = bpy.data.curves.new("Oak_Branch_Main", type="CURVE")
    bcrv.dimensions = "3D"
    bcrv.bevel_depth = 1.0
    bcrv.bevel_resolution = 4
    sp = bcrv.splines.new("NURBS")
    sp.points.add(len(branch_pts) - 1)
    for i, (co, rad) in enumerate(branch_pts):
        sp.points[i].co = (*co, 1.0)
        sp.points[i].radius = rad
    sp.use_endpoint_u = True
    bobj = bpy.data.objects.new("Oak_Branch_Main", bcrv)
    bobj.data.materials.append(mat_bark)
    link_to(bobj, col_ext)

    twig_specs = [
        [((-0.98, 2.02, 1.44), 0.007), ((-1.04, 2.04, 1.60), 0.004), ((-1.12, 2.05, 1.72), 0.002)],
        [((-1.16, 2.05, 1.33), 0.006), ((-1.10, 2.04, 1.18), 0.0035), ((-1.02, 2.04, 1.08), 0.002)],
        [((-1.26, 2.05, 1.28), 0.005), ((-1.34, 2.05, 1.44), 0.003), ((-1.42, 2.06, 1.56), 0.0018)],
    ]
    for ti, tpts in enumerate(twig_specs):
        tc = bpy.data.curves.new(f"Oak_Twig_{ti}", type="CURVE")
        tc.dimensions = "3D"
        tc.bevel_depth = 1.0
        tsp = tc.splines.new("NURBS")
        tsp.points.add(len(tpts) - 1)
        for i, (co, rad) in enumerate(tpts):
            tsp.points[i].co = (*co, 1.0)
            tsp.points[i].radius = rad
        tsp.use_endpoint_u = True
        tobj = bpy.data.objects.new(f"Oak_Twig_{ti}", tc)
        tobj.data.materials.append(mat_bark)
        link_to(tobj, col_ext)

    rng_ext = random.Random(1795)
    for fi, fpos in enumerate([(-0.96, 2.04, 1.58), (-1.12, 2.05, 1.52), (-1.34, 2.05, 1.42), (-1.04, 2.04, 1.16)]):
        bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=rng_ext.uniform(0.025, 0.045), location=fpos)
        fol = bpy.context.active_object
        fol.name = f"Oak_FoliageCluster_{fi}"
        fol.scale = (1.4, 0.5, 0.9)
        bpy.ops.object.transform_apply(scale=True)
        fol.data.materials.append(mat_foliage)
        link_to(fol, col_ext)

    # 2) Distant 18th-Century Georgian Slate Rooftops, Chimneys & Steeple (Y = 3.8..5.4, raised into window sightline)
    rooftops = [
        ("Roof_Left", (-1.85, 4.1, 0.62), (1.35, 0.8, 0.55), (0.0, math.radians(24), 0.0)),
        ("Roof_Mid", (-0.98, 4.4, 0.56), (1.15, 0.8, 0.52), (0.0, math.radians(-22), 0.0)),
        ("Roof_Far", (-1.40, 5.1, 0.72), (1.80, 0.9, 0.58), (0.0, math.radians(16), 0.0)),
    ]
    for rname, rloc, rsc, rrot in rooftops:
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=rloc)
        ro = bpy.context.active_object
        ro.name = rname
        ro.scale = rsc
        ro.rotation_euler = rrot
        bpy.ops.object.transform_apply(scale=True)
        ro.data.materials.append(mat_slate)
        link_to(ro, col_ext)

    for ci, (cxp, cyp, czp) in enumerate([(-1.62, 4.05, 0.96), (-1.06, 4.35, 0.90)]):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(cxp, cyp, czp))
        ch = bpy.context.active_object
        ch.name = f"Georgian_Chimney_{ci}"
        ch.scale = (0.14, 0.12, 0.28)
        bpy.ops.object.transform_apply(scale=True)
        ch.data.materials.append(mat_brick)
        link_to(ch, col_ext)

    bpy.ops.mesh.primitive_cone_add(vertices=4, radius1=0.095, radius2=0.008, depth=0.62, location=(-1.02, 5.2, 1.18))
    sp_obj = bpy.context.active_object
    sp_obj.name = "Georgian_Spire"
    sp_obj.data.materials.append(mat_slate)
    link_to(sp_obj, col_ext)

    # 3) Glowing Moonlit London Night Sky Backdrop (Y = 6.8, aligned so moon appears inside upper-left window panes)
    sky_mat = make_night_sky_material()
    bpy.ops.mesh.primitive_plane_add(size=1.0, location=(-0.82, 6.8, 1.30))
    sky_plane = bpy.context.active_object
    sky_plane.name = "London_NightSky"
    sky_plane.scale = (3.6, 2.3, 1.0)
    sky_plane.rotation_euler = (math.pi / 2, 0.0, 0.0)
    bpy.ops.object.transform_apply(scale=True)
    sky_plane.data.materials.append(sky_mat)
    link_to(sky_plane, col_ext)

    # FRAMED NEWTONIAN COPPERPLATE ENGRAVING on Center Wall (-0.39, 1.03, 0.96)
    fx, fy, fz = -0.39, 1.03, 0.96
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(fx, fy, fz))
    oframe = bpy.context.active_object
    oframe.name = "Copperplate_OuterFrame"
    oframe.scale = (0.56, 0.032, 0.56)
    bpy.ops.object.transform_apply(scale=True)
    add_bevel(oframe, 0.006, 2)
    oframe.data.materials.append(walnut)
    link_to(oframe, col_room)

    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(fx, fy - 0.012, fz))
    gframe = bpy.context.active_object
    gframe.name = "Copperplate_GiltSlip"
    gframe.scale = (0.48, 0.016, 0.48)
    bpy.ops.object.transform_apply(scale=True)
    add_bevel(gframe, 0.003, 2)
    gframe.data.materials.append(gilt)
    link_to(gframe, col_room)

    bpy.ops.mesh.primitive_plane_add(size=1.0, location=(fx, fy - 0.021, fz))
    engr = bpy.context.active_object
    engr.name = "Copperplate_Print"
    engr.scale = (0.44, 0.44, 1.0)
    engr.rotation_euler = (math.pi / 2, 0.0, 0.0)
    bpy.ops.object.transform_apply(scale=True)
    engr.data.materials.append(make_copperplate_material())
    link_to(engr, col_room)

    # MUSEUM-GRADE RECESSED GEORGIAN BOOKCASE (X in [0.08, 1.68], Y = 1.06..1.38)
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.88, 1.22, 1.68))
    corn = bpy.context.active_object
    corn.name = "Bookcase_CrownCornice"
    corn.scale = (1.68, 0.38, 0.09)
    bpy.ops.object.transform_apply(scale=True)
    add_bevel(corn, 0.008, 3)
    corn.data.materials.append(walnut)
    link_to(corn, col_room)

    for sx_post in (0.09, 0.88, 1.67):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(sx_post, 1.22, 0.88))
        post = bpy.context.active_object
        post.name = f"Bookcase_Stile_{sx_post:.2f}"
        post.scale = (0.048, 0.34, 1.56)
        bpy.ops.object.transform_apply(scale=True)
        add_bevel(post, 0.004, 2)
        post.data.materials.append(walnut)
        link_to(post, col_room)

    for sz in (0.36, 0.78, 1.20):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.88, 1.22, sz))
        shelf = bpy.context.active_object
        shelf.name = f"Bookcase_Shelf_{sz:.2f}"
        shelf.scale = (1.56, 0.32, 0.036)
        bpy.ops.object.transform_apply(scale=True)
        add_bevel(shelf, 0.005, 2)
        shelf.data.materials.append(walnut)
        link_to(shelf, col_room)

    # Populate Bookcase with Detailed Antique Books (standing, tilted, stacked folios) & Scholar Objects
    rng = random.Random(1789)
    # Bay geometry: left bay X in [0.13, 0.84], right bay X in [0.92, 1.63]
    bays = [
        (0.13, 0.84, 0.378, "dense"),
        (0.92, 1.63, 0.378, "mixed_stack"),
        (0.13, 0.84, 0.798, "with_armillary"),
        (0.92, 1.63, 0.798, "with_bottles"),
        (0.13, 0.84, 1.218, "dense"),
        (0.92, 1.63, 1.218, "mixed_stack"),
    ]
    book_idx = 0
    for bx0, bx1, z_base, style in bays:
        cur_x = bx0 + 0.015
        end_x = bx1 - 0.02
        if style == "with_armillary":
            # Left cluster of 7 books, then Brass Armillary Sphere center-right
            max_books_x = bx0 + 0.34
        elif style == "with_bottles":
            max_books_x = bx0 + 0.36
        elif style == "mixed_stack":
            max_books_x = bx0 + 0.44
        else:
            max_books_x = end_x - 0.02

        while cur_x < max_books_x:
            bw = rng.uniform(0.026, 0.048)
            bh = rng.uniform(0.22, 0.305)
            bd = rng.uniform(0.17, 0.21)
            by = 1.25 - (0.20 - bd) * 0.35 + rng.uniform(-0.012, 0.012)
            spine = rng.randrange(8)
            # Tilt last book in cluster cleanly onto its neighbor
            if cur_x + bw >= max_books_x and style in ("with_armillary", "mixed_stack"):
                tilt_y = math.radians(-16.0)
                dx_t = 0.038
                build_antique_book(
                    col_room,
                    f"AntiqueTome_{book_idx}",
                    (cur_x + bw / 2 + dx_t, by, z_base + bh / 2 - 0.004),
                    (bw, bd, bh),
                    spine,
                    mat_spine,
                    mat_pages,
                    rot_euler=(0.0, tilt_y, 0.0),
                )
            else:
                build_antique_book(
                    col_room,
                    f"AntiqueTome_{book_idx}",
                    (cur_x + bw / 2, by, z_base + bh / 2),
                    (bw, bd, bh),
                    spine,
                    mat_spine,
                    mat_pages,
                )
            cur_x += bw + 0.0025
            book_idx += 1

        if style == "mixed_stack":
            # Horizontal stacked folio pile on right half of shelf
            sx_st = max_books_x + 0.14
            sz_cur = z_base
            for si in range(3):
                fw = rng.uniform(0.18, 0.22)
                fd = rng.uniform(0.22, 0.26)
                fh = rng.uniform(0.032, 0.042)
                build_antique_book(
                    col_room,
                    f"StackedFolio_{book_idx}_{si}",
                    (sx_st, 1.21, sz_cur + fh / 2),
                    (fh, fw, fd),
                    rng.randrange(8),
                    mat_spine,
                    mat_pages,
                    rot_euler=(0.0, math.pi / 2, rng.uniform(-0.08, 0.08)),
                )
                sz_cur += fh + 0.001

    # Scholar Props on Shelves: Brass Armillary Sphere (X=0.64, Y=1.18, Z=0.798)
    ax, ay, az = 0.64, 1.18, 0.798
    bpy.ops.mesh.primitive_cone_add(vertices=24, radius1=0.045, radius2=0.015, depth=0.04, location=(ax, ay, az + 0.02))
    abase = bpy.context.active_object
    abase.name = "Armillary_Base"
    abase.data.materials.append(brass)
    smooth_shade(abase)
    link_to(abase, col_room)

    bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.007, depth=0.06, location=(ax, ay, az + 0.06))
    astem = bpy.context.active_object
    astem.name = "Armillary_Stem"
    astem.data.materials.append(brass)
    link_to(astem, col_room)

    for ri, rot in enumerate([(0.25, 0.0, 0.2), (math.pi / 2 + 0.3, 0.4, 0.0), (math.pi / 2 - 0.35, -0.5, 0.6)]):
        bpy.ops.mesh.primitive_torus_add(major_radius=0.085 - ri * 0.006, minor_radius=0.004, location=(ax, ay, az + 0.165), rotation=rot)
        ring = bpy.context.active_object
        ring.name = f"Armillary_Ring_{ri}"
        ring.data.materials.append(brass)
        smooth_shade(ring)
        link_to(ring, col_room)

    bpy.ops.mesh.primitive_uv_sphere_add(radius=0.018, location=(ax, ay, az + 0.165))
    aearth = bpy.context.active_object
    aearth.name = "Armillary_Core"
    aearth.data.materials.append(copper)
    smooth_shade(aearth)
    link_to(aearth, col_room)

    # Apothecary Bottles on right shelf (X=1.34..1.52, Z=0.798)
    bottle_specs = [
        ("Amber", (0.55, 0.22, 0.02), 1.34, 0.032, 0.13),
        ("Emerald", (0.04, 0.36, 0.14), 1.43, 0.028, 0.11),
        ("Cobalt", (0.05, 0.12, 0.48), 1.52, 0.025, 0.10),
    ]
    cork_mat = make_simple_pbr("Mat_Cork", (0.42, 0.28, 0.16), roughness=0.88)
    for btag, btint, bx, br, bh in bottle_specs:
        bmat = make_glass_material(f"Mat_ApothecaryGlass_{btag}", ior=1.52, rough=0.04, tint=btint)
        bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=br, depth=bh, location=(bx, 1.18, 0.798 + bh / 2))
        bt = bpy.context.active_object
        bt.name = f"ApothecaryBottle_{btag}"
        bt.data.materials.append(bmat)
        smooth_shade(bt)
        link_to(bt, col_room)

        bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=br * 0.38, depth=0.028, location=(bx, 1.18, 0.798 + bh + 0.012))
        nk = bpy.context.active_object
        nk.name = f"ApothecaryBottle_{btag}_Cork"
        nk.data.materials.append(cork_mat)
        link_to(nk, col_room)

    # Candlestick on Bench (-1.34, 0.28, 0.0)
    cx, cy = -1.34, 0.28
    bpy.ops.mesh.primitive_cone_add(vertices=28, radius1=0.075, radius2=0.024, depth=0.045, location=(cx, cy, 0.0225))
    cbase = bpy.context.active_object
    cbase.name = "Candlestick_Base"
    cbase.data.materials.append(brass)
    smooth_shade(cbase)
    link_to(cbase, col_props)

    bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.014, depth=0.14, location=(cx, cy, 0.115))
    cstem = bpy.context.active_object
    cstem.name = "Candlestick_Stem"
    cstem.data.materials.append(brass)
    smooth_shade(cstem)
    link_to(cstem, col_props)

    bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.036, depth=0.014, location=(cx, cy, 0.19))
    cdrip = bpy.context.active_object
    cdrip.name = "Candlestick_DripPan"
    cdrip.data.materials.append(brass)
    smooth_shade(cdrip)
    link_to(cdrip, col_props)

    wax_mat = make_simple_pbr("Mat_Beeswax", (0.85, 0.78, 0.56), roughness=0.45)
    wax_mat.node_tree.nodes["Principled BSDF"].inputs["Subsurface Weight"].default_value = 0.65
    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.016, depth=0.11, location=(cx, cy, 0.25))
    cwax = bpy.context.active_object
    cwax.name = "Candle_Wax"
    cwax.data.materials.append(wax_mat)
    smooth_shade(cwax)
    link_to(cwax, col_props)

    flame_mat = bpy.data.materials.new("Mat_CandleFlame")
    flame_mat.use_nodes = True
    fnt = flame_mat.node_tree
    fnt.nodes.clear()
    fout = fnt.nodes.new("ShaderNodeOutputMaterial")
    fl_em = fnt.nodes.new("ShaderNodeEmission")
    fl_em.inputs["Color"].default_value = (1.0, 0.56, 0.14, 1.0)
    fl_em.inputs["Strength"].default_value = 26.0
    fnt.links.new(fl_em.outputs["Emission"], fout.inputs["Surface"])

    bpy.ops.mesh.primitive_cone_add(vertices=16, radius1=0.0085, radius2=0.0008, depth=0.034, location=(cx, cy, 0.326))
    cflame = bpy.context.active_object
    cflame.name = "Candle_Flame"
    cflame.data.materials.append(flame_mat)
    smooth_shade(cflame)
    link_to(cflame, col_props)

    cl_data = bpy.data.lights.new("Candle_Key_Light", type="POINT")
    cl_data.energy = 16.0
    cl_data.color = (1.0, 0.66, 0.28)
    cl_data.shadow_soft_size = 0.04
    cl_obj = bpy.data.objects.new("Candle_Key_Light", cl_data)
    cl_obj.location = (cx + 0.02, cy - 0.03, 0.35)
    cl_obj.visible_transmission = False
    link_to(cl_obj, col_props)

    # Ruhmkorff Coil at (-0.40, 0.28, 0.0)
    rx, ry = -0.40, 0.28
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(rx, ry, 0.018))
    rbase = bpy.context.active_object
    rbase.name = "Ruhmkorff_Base"
    rbase.scale = (0.30, 0.16, 0.036)
    bpy.ops.object.transform_apply(scale=True)
    add_bevel(rbase, 0.004, 2)
    rbase.data.materials.append(walnut)
    link_to(rbase, col_props)

    bpy.ops.mesh.primitive_cylinder_add(vertices=28, radius=0.055, depth=0.20, location=(rx, ry, 0.095), rotation=(0.0, math.pi / 2, 0.0))
    rcoil = bpy.context.active_object
    rcoil.name = "Ruhmkorff_CoilBody"
    rcoil.data.materials.append(ebony)
    smooth_shade(rcoil)
    link_to(rcoil, col_props)

    for sdx in (-0.105, 0.105):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(rx + sdx, ry, 0.095))
        cheek = bpy.context.active_object
        cheek.name = f"Ruhmkorff_Cheek_{sdx:+.2f}"
        cheek.scale = (0.016, 0.125, 0.125)
        bpy.ops.object.transform_apply(scale=True)
        add_bevel(cheek, 0.003, 2)
        cheek.data.materials.append(walnut)
        link_to(cheek, col_props)

    for bdx, side in [(-0.06, "L"), (0.06, "R")]:
        bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.008, depth=0.08, location=(rx + bdx, ry, 0.175))
        post = bpy.context.active_object
        post.name = f"Ruhmkorff_SparkPost_{side}"
        post.data.materials.append(brass)
        smooth_shade(post)
        link_to(post, col_props)

        tip_x = rx + bdx * 0.36
        bpy.ops.mesh.primitive_cylinder_add(
            vertices=12, radius=0.003, depth=0.045, location=(rx + bdx * 0.68, ry, 0.212), rotation=(0.0, math.pi / 2, 0.0)
        )
        needle = bpy.context.active_object
        needle.name = f"Ruhmkorff_Needle_{side}"
        needle.data.materials.append(brass)
        link_to(needle, col_props)

        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.006, location=(tip_x, ry, 0.212))
        knob = bpy.context.active_object
        knob.name = f"Ruhmkorff_SparkKnob_{side}"
        knob.data.materials.append(brass)
        smooth_shade(knob)
        link_to(knob, col_props)

    spark_mat = make_fresnel_plasma_material("Mat_RuhmkorffSpark", (0.85, 0.94, 1.0), (0.35, 0.55, 1.0), strength=0.0)
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=12, radius=0.0045, depth=0.036, location=(rx, ry, 0.212), rotation=(0.0, math.pi / 2, 0.0)
    )
    spark_core = bpy.context.active_object
    spark_core.name = "Ruhmkorff_Spark"
    spark_core.data.materials.append(spark_mat)
    smooth_shade(spark_core)
    link_to(spark_core, col_props)

    sp_light_data = bpy.data.lights.new("Ruhmkorff_Spark_Light", type="POINT")
    sp_light_data.energy = 0.0
    sp_light_data.color = (0.62, 0.80, 1.0)
    sp_light_data.shadow_soft_size = 0.02
    sp_light = bpy.data.objects.new("Ruhmkorff_Spark_Light", sp_light_data)
    sp_light.location = (rx, ry - 0.02, 0.22)
    sp_light.visible_transmission = False
    link_to(sp_light, col_props)

    # Two Leyden Jars at (+0.43, 0.30, 0.0) and (+0.59, 0.26, 0.0)
    jar_glass = make_glass_material("Mat_LeydenGlass", ior=1.52, rough=0.035, tint=(0.90, 0.94, 0.88))
    for i, (jx, jy) in enumerate([(0.43, 0.30), (0.59, 0.26)]):
        bpy.ops.mesh.primitive_cylinder_add(vertices=28, radius=0.048, depth=0.17, location=(jx, jy, 0.085))
        jar = bpy.context.active_object
        jar.name = f"LeydenJar_Glass_{i}"
        mod = jar.modifiers.new("Solidify", "SOLIDIFY")
        mod.thickness = 0.003
        jar.data.materials.append(jar_glass)
        smooth_shade(jar)
        link_to(jar, col_props)

        bpy.ops.mesh.primitive_cylinder_add(vertices=28, radius=0.0495, depth=0.105, location=(jx, jy, 0.054))
        foil = bpy.context.active_object
        foil.name = f"LeydenJar_Foil_{i}"
        foil.data.materials.append(copper)
        smooth_shade(foil)
        link_to(foil, col_props)

        bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.006, depth=0.12, location=(jx, jy, 0.20))
        rod = bpy.context.active_object
        rod.name = f"LeydenJar_Rod_{i}"
        rod.data.materials.append(brass)
        smooth_shade(rod)
        link_to(rod, col_props)

        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.015, location=(jx, jy, 0.265))
        kn = bpy.context.active_object
        kn.name = f"LeydenJar_Knob_{i}"
        kn.data.materials.append(brass)
        smooth_shade(kn)
        link_to(kn, col_props)

    # Braided High-Tension Silk Leads across bench
    cord_mat = make_simple_pbr("Mat_BraidedWire", (0.14, 0.05, 0.04), roughness=0.78)
    wires = [
        [(-0.52, 0.28, 0.025), (-0.64, 0.14, 0.006), (-0.64, -0.14, 0.008), (-0.64, -0.22, 0.03)],
        [(-0.30, 0.28, 0.025), (-0.22, 0.16, 0.006), (-0.18, 0.08, 0.008), (-0.14, 0.03, 0.06)],
        [(0.43, 0.24, 0.025), (0.58, 0.15, 0.006), (0.68, 0.08, 0.008), (0.76, 0.02, 0.06)],
    ]
    for wi, pts in enumerate(wires):
        crv = bpy.data.curves.new(f"BraidedLead_{wi}", type="CURVE")
        crv.dimensions = "3D"
        crv.bevel_depth = 0.004
        crv.bevel_resolution = 4
        sp = crv.splines.new("NURBS")
        sp.points.add(len(pts) - 1)
        for pi, pt in enumerate(pts):
            sp.points[pi].co = (*pt, 1.0)
        sp.use_endpoint_u = True
        wobj = bpy.data.objects.new(f"BraidedLead_{wi}", crv)
        wobj.data.materials.append(cord_mat)
        link_to(wobj, col_props)


# ---------------------------------------------------------------------------
# Hero Apparatuses
# ---------------------------------------------------------------------------
def build_plucker_glass_mesh(name: str, bulb_r=0.021, waist_r=0.0085, half_h=0.16):
    """Create smooth revolved pinched Plucker capillary discharge glass mesh centered at Z=0."""
    mesh = bpy.data.meshes.new(name)
    bm = bmesh.new()
    # Profile (r, z) from -half_h to +half_h
    profile = [
        (0.011, -half_h),
        (bulb_r, -half_h + 0.022),
        (bulb_r * 0.92, -half_h + 0.052),
        (waist_r, -half_h + 0.080),
        (waist_r, +half_h - 0.080),
        (bulb_r * 0.92, +half_h - 0.052),
        (bulb_r, +half_h - 0.022),
        (0.011, +half_h),
    ]
    segs = 32
    rings = []
    for r, z in profile:
        ring = []
        for s in range(segs):
            a = 2.0 * math.pi * s / segs
            ring.append(bm.verts.new((r * math.cos(a), r * math.sin(a), z)))
        rings.append(ring)
    for ri in range(len(rings) - 1):
        r0, r1 = rings[ri], rings[ri + 1]
        for s in range(segs):
            sn = (s + 1) % segs
            f = bm.faces.new((r0[s], r0[sn], r1[sn], r1[s]))
            f.smooth = True
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()
    return mesh


def build_station_1_brass_turret(col):
    """Brass Rotating Optical Turret: Arm A (Plucker Argon capillary tube) <-> Arm B (Tapered Carbon Arc & Crystal Core)."""
    sx, sy = -0.85, 0.02
    walnut = bpy.data.materials["Mat_EnglishWalnut"]
    dark_oak = bpy.data.materials["Mat_DarkOak"]
    brass = bpy.data.materials["Mat_AgedBrass"]
    ebony = bpy.data.materials["Mat_Ebony"]
    graphite = make_simple_pbr("Mat_GraphiteElectrode", (0.042, 0.042, 0.048), metallic=0.22, roughness=0.58)
    tube_glass = make_glass_material("Mat_TubeGlass", ior=1.49, rough=0.018, tint=(0.95, 0.97, 0.98))

    # Turned Walnut Base + Geared Brass Index Ring (center sx, sy)
    bpy.ops.mesh.primitive_cylinder_add(vertices=40, radius=0.165, depth=0.036, location=(sx, sy, 0.018))
    ped = bpy.context.active_object
    ped.name = "S1_WalnutPedestal"
    ped.data.materials.append(walnut)
    add_bevel(ped, 0.004, 2)
    smooth_shade(ped)
    link_to(ped, col)

    bpy.ops.mesh.primitive_cylinder_add(vertices=40, radius=0.132, depth=0.022, location=(sx, sy, 0.047))
    index_ring = bpy.context.active_object
    index_ring.name = "S1_BrassIndexBase"
    index_ring.data.materials.append(brass)
    add_bevel(index_ring, 0.002, 2)
    smooth_shade(index_ring)
    link_to(index_ring, col)

    # Outer Fixed Brass Contact Gantry (clearance radius 0.138m so turret arms swing cleanly with zero clipping)
    for side, dx in [("L", -0.136), ("R", 0.136)]:
        bpy.ops.mesh.primitive_cylinder_add(vertices=18, radius=0.0075, depth=0.415, location=(sx + dx, sy, 0.255))
        post = bpy.context.active_object
        post.name = f"S1_GantryPost_{side}"
        post.data.materials.append(brass)
        smooth_shade(post)
        link_to(post, col)

    # Overhead Brass Gantry Bridge & Front Active Axis Upper Jaw at (sx, sy - 0.075, 0.455)
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=16, radius=0.007, depth=0.285, location=(sx, sy, 0.460), rotation=(0.0, math.pi / 2, 0.0)
    )
    top_bar = bpy.context.active_object
    top_bar.name = "S1_GantryBridge"
    top_bar.data.materials.append(brass)
    smooth_shade(top_bar)
    link_to(top_bar, col)

    # Spring-loaded upper contact jaw reaching forward onto active optical axis (sy - 0.075)
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(sx, sy - 0.038, 0.460))
    reach_top = bpy.context.active_object
    reach_top.name = "S1_ContactArm_Top"
    reach_top.scale = (0.018, 0.088, 0.012)
    bpy.ops.object.transform_apply(scale=True)
    reach_top.data.materials.append(brass)
    link_to(reach_top, col)

    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.016, depth=0.022, location=(sx, sy - 0.075, 0.448))
    jaw_top = bpy.context.active_object
    jaw_top.name = "S1_ContactJaw_Top"
    jaw_top.data.materials.append(brass)
    smooth_shade(jaw_top)
    link_to(jaw_top, col)

    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.024, depth=0.016, location=(sx, sy - 0.075, 0.068))
    jaw_bot = bpy.context.active_object
    jaw_bot.name = "S1_ContactJaw_Bot"
    jaw_bot.data.materials.append(brass)
    smooth_shade(jaw_bot)
    link_to(jaw_bot, col)

    # TURRET PIVOT EMPTY at (sx, sy, 0.060) — rot_z = 0 puts Arm A (Argon) in front; rot_z = pi swaps Arm B (Carbon) in!
    pivot = bpy.data.objects.new("S1_Turret_Pivot", None)
    pivot.empty_display_type = "ARROWS"
    pivot.empty_display_size = 0.06
    pivot.location = (sx, sy, 0.060)
    link_to(pivot, col)

    def attach(obj, local_loc=(0, 0, 0), local_rot=(0, 0, 0)):
        obj.parent = pivot
        obj.location = local_loc
        obj.rotation_euler = local_rot
        link_to(obj, col)

    # Turret Hub Wheel & Crossbar Arm (connects local Y=-0.075 to local Y=+0.075)
    bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=0.042, depth=0.022)
    hub = bpy.context.active_object
    hub.name = "Turret_CenterHub"
    hub.data.materials.append(brass)
    smooth_shade(hub)
    attach(hub, (0.0, 0.0, 0.011))

    bpy.ops.mesh.primitive_cube_add(size=1.0)
    arm_bar = bpy.context.active_object
    arm_bar.name = "Turret_Crossbar"
    arm_bar.scale = (0.036, 0.185, 0.014)
    bpy.ops.object.transform_apply(scale=True)
    add_bevel(arm_bar, 0.002, 2)
    arm_bar.data.materials.append(brass)
    attach(arm_bar, (0.0, 0.0, 0.014))

    # --- ARM A (local Y = -0.075): Pinch-Capillary Plucker Argon Discharge Tube ---
    ay = -0.075
    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.018, depth=0.032)
    a_cap_b = bpy.context.active_object
    a_cap_b.name = "Argon_Cap_Bot"
    a_cap_b.data.materials.append(brass)
    smooth_shade(a_cap_b)
    attach(a_cap_b, (0.0, ay, 0.032))

    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.018, depth=0.030)
    a_cap_t = bpy.context.active_object
    a_cap_t.name = "Argon_Cap_Top"
    a_cap_t.data.materials.append(brass)
    smooth_shade(a_cap_t)
    attach(a_cap_t, (0.0, ay, 0.365))

    # Thin brass return wire behind tube connecting bottom socket cleanly
    bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.0035, depth=0.335)
    a_spine = bpy.context.active_object
    a_spine.name = "Argon_BrassSpine"
    a_spine.data.materials.append(brass)
    attach(a_spine, (-0.024, ay, 0.198))

    ag_mesh = build_plucker_glass_mesh("Argon_Tube_Glass", bulb_r=0.020, waist_r=0.009, half_h=0.165)
    ag_obj = bpy.data.objects.new("Argon_Tube_Glass", ag_mesh)
    mod_a = ag_obj.modifiers.new("Solidify", "SOLIDIFY")
    mod_a.thickness = 0.0018
    ag_obj.data.materials.append(tube_glass)
    attach(ag_obj, (0.0, ay, 0.198))

    # Argon Filament + Soft Halo (deep spectral electric violet-indigo capillary glow)
    mat_ar_fil = make_fresnel_plasma_material("Mat_ArgonFilament", (0.64, 0.42, 1.0), (0.30, 0.12, 1.0), strength=0.0, max_alpha=0.95)
    afil_mesh = build_plucker_glass_mesh("Argon_Filament", bulb_r=0.011, waist_r=0.005, half_h=0.156)
    afil_obj = bpy.data.objects.new("Argon_Filament", afil_mesh)
    afil_obj.data.materials.append(mat_ar_fil)
    attach(afil_obj, (0.0, ay, 0.198))

    mat_ar_cor = make_fresnel_plasma_material("Mat_ArgonCorona", (0.42, 0.22, 1.0), (0.20, 0.08, 0.96), strength=0.0, max_alpha=0.26)
    acor_mesh = build_plucker_glass_mesh("Argon_Corona", bulb_r=0.016, waist_r=0.0075, half_h=0.158)
    acor_obj = bpy.data.objects.new("Argon_Corona", acor_mesh)
    acor_obj.data.materials.append(mat_ar_cor)
    attach(acor_obj, (0.0, ay, 0.198))

    # --- Burnout Failure FX attached to Argon Arm A (scorch, sideways shorting arc, pop flash, fault sparks, rising smoke) ---
    mat_scorch = make_scorch_material("Mat_ArgonScorch")
    ascorch_mesh = build_plucker_glass_mesh("Argon_ScorchShell", bulb_r=0.0185, waist_r=0.0080, half_h=0.157)
    ascorch_obj = bpy.data.objects.new("Argon_ScorchShell", ascorch_mesh)
    ascorch_obj.data.materials.append(mat_scorch)
    attach(ascorch_obj, (0.0, ay, 0.198))

    # Jagged sideways short-circuit arcs from Argon tube waist/bulb to brass gantry pillars
    mat_short = make_fresnel_plasma_material("Mat_ShortArc", (0.92, 0.98, 1.0), (0.38, 0.78, 1.0), strength=0.0, max_alpha=1.0)
    arc_paths = [
        ("Argon_ShortArc_A", [(0.008, ay, 0.215), (0.042, ay + 0.018, 0.242), (0.078, ay + 0.036, 0.188), (0.108, ay + 0.056, 0.224), (0.132, 0.0, 0.200)]),
        ("Argon_ShortArc_B", [(-0.012, ay, 0.095), (-0.048, ay + 0.014, 0.116), (-0.088, ay + 0.042, 0.082), (-0.132, 0.0, 0.105)]),
    ]
    for aname, apts in arc_paths:
        acrv = bpy.data.curves.new(aname, type="CURVE")
        acrv.dimensions = "3D"
        acrv.bevel_depth = 0.0022
        acrv.bevel_resolution = 3
        asp = acrv.splines.new("POLY")
        asp.points.add(len(apts) - 1)
        for pi, pt in enumerate(apts):
            asp.points[pi].co = (*pt, 1.0)
        aobj = bpy.data.objects.new(aname, acrv)
        aobj.data.materials.append(mat_short)
        attach(aobj, (0.0, 0.0, 0.0))

    mat_pop = make_fresnel_plasma_material("Mat_ArgonPopFlash", (1.0, 0.96, 1.0), (0.62, 0.72, 1.0), strength=0.0, max_alpha=0.85)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=16, ring_count=12, radius=0.022)
    pop_obj = bpy.context.active_object
    pop_obj.name = "Argon_PopFlash"
    pop_obj.data.materials.append(mat_pop)
    smooth_shade(pop_obj)
    attach(pop_obj, (0.0, ay, 0.225))

    mat_fspark = make_blackbody_arc_material("Mat_FaultSpark", default_temp=2900.0)
    rng_fs = random.Random(1894)
    for fi in range(12):
        bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=rng_fs.uniform(0.0018, 0.0032))
        fs = bpy.context.active_object
        fs.name = f"Argon_FaultSpark_{fi:02d}"
        fs.data.materials.append(mat_fspark)
        attach(fs, (rng_fs.uniform(-0.01, 0.01), ay + rng_fs.uniform(-0.008, 0.008), 0.215 + rng_fs.uniform(-0.02, 0.02)))

    mat_smoke = make_smoke_material("Mat_ArgonSmoke")
    rng_sm = random.Random(1899)
    for si in range(8):
        bpy.ops.mesh.primitive_uv_sphere_add(segments=18, ring_count=12, radius=rng_sm.uniform(0.022, 0.038))
        sm = bpy.context.active_object
        sm.name = f"Argon_Smoke_{si:02d}"
        sm.scale = (1.1, 0.9, 1.25)
        sm.data.materials.append(mat_smoke)
        smooth_shade(sm)
        attach(sm, (rng_sm.uniform(-0.018, 0.018), ay + rng_sm.uniform(-0.016, 0.016), 0.375 + si * 0.018))

    argon_light_data = bpy.data.lights.new("Argon_Light", type="POINT")
    argon_light_data.energy = 0.0
    argon_light_data.color = (0.54, 0.38, 1.0)
    argon_light_data.shadow_soft_size = 0.04
    argon_light = bpy.data.objects.new("Argon_Light", argon_light_data)
    argon_light.visible_transmission = False
    argon_light.visible_glossy = False
    link_to(argon_light, col)
    argon_light.location = (sx, sy - 0.10, 0.255)

    # --- ARM B (local Y = +0.075): Tapered Carbon Electrodes + Faceted Graphite Crystal Core ---
    by = 0.075
    z_arc_loc = 0.198  # Matches active optical height world Z = 0.258!

    # Twin Ebony-Insulated Brass Clamping Yoke on Arm B (X = +/- 0.068)
    for side, dx in [("L", -0.066), ("R", 0.066)]:
        bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.0055, depth=0.192)
        pil = bpy.context.active_object
        pil.name = f"Carbon_YokePillar_{side}"
        pil.data.materials.append(brass)
        smooth_shade(pil)
        attach(pil, (dx, by, 0.110))

        bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.011, depth=0.032)
        ins = bpy.context.active_object
        ins.name = f"Carbon_EbonyCollar_{side}"
        ins.data.materials.append(ebony)
        smooth_shade(ins)
        attach(ins, (dx, by, z_arc_loc))

    # Left Tapered Graphite Cone pointing toward central core (x: -0.068 -> -0.014)
    bpy.ops.mesh.primitive_cone_add(vertices=24, radius1=0.0068, radius2=0.0022, depth=0.056)
    rod_l = bpy.context.active_object
    rod_l.name = "Carbon_Rod_L"
    rod_l.data.materials.append(graphite)
    smooth_shade(rod_l)
    attach(rod_l, (-0.042, by, z_arc_loc), (0.0, math.pi / 2, 0.0))

    # Right Tapered Graphite Cone starting retracted (x: +0.054 -> +0.026) and sliding inward by -0.012 on ignition!
    bpy.ops.mesh.primitive_cone_add(vertices=24, radius1=0.0068, radius2=0.0022, depth=0.056)
    rod_r = bpy.context.active_object
    rod_r.name = "Carbon_Rod_R"
    rod_r.data.materials.append(graphite)
    smooth_shade(rod_r)
    attach(rod_r, (0.054, by, z_arc_loc), (0.0, -math.pi / 2, 0.0))

    # Incandescent Heated Electrode Tip Caps (Blackbody 2400K)
    mat_tip_glow = make_blackbody_arc_material("Mat_CarbonTipGlow", default_temp=2400.0)
    for side, tx, rot_y in [("L", -0.016, math.pi / 2), ("R", 0.022, -math.pi / 2)]:
        bpy.ops.mesh.primitive_cone_add(vertices=20, radius1=0.0038, radius2=0.0018, depth=0.014)
        tg = bpy.context.active_object
        tg.name = f"Carbon_TipGlow_{side}"
        tg.data.materials.append(mat_tip_glow)
        smooth_shade(tg)
        attach(tg, (tx, by, z_arc_loc), (0.0, rot_y, 0.0))

    # Faceted Dark Crystalline Graphite Core (veins glow magma-gold around dark facets)
    mat_crystal = make_crystal_carbon_material("Mat_CarbonCrystal")
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=0.0185)
    cryst = bpy.context.active_object
    cryst.name = "Carbon_CrystalCore"
    cryst.scale = (1.12, 0.92, 1.28)
    bpy.ops.object.transform_apply(scale=True)
    add_bevel(cryst, 0.0018, 1)
    cryst.data.materials.append(mat_crystal)
    attach(cryst, (0.0, by, z_arc_loc), (0.3, 0.4, 0.2))

    # Sharp Incandescent Electric Arc Filament & Bridge (Blackbody 4500K) + Sheer Corona
    mat_arc = make_blackbody_arc_material("Mat_CarbonArc", default_temp=4500.0)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=20, ring_count=14, radius=0.0058)
    arc_core = bpy.context.active_object
    arc_core.name = "Carbon_ArcCore"
    arc_core.scale = (2.1, 0.65, 0.72)
    arc_core.data.materials.append(mat_arc)
    smooth_shade(arc_core)
    attach(arc_core, (0.0, by, z_arc_loc))

    mat_corona = make_fresnel_plasma_material("Mat_CarbonCorona", (1.0, 0.86, 0.56), (1.0, 0.52, 0.10), strength=0.0, max_alpha=0.14)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=20, ring_count=14, radius=0.036)
    arc_cor = bpy.context.active_object
    arc_cor.name = "Carbon_ArcCorona"
    arc_cor.hide_render = True
    arc_cor.data.materials.append(mat_corona)
    smooth_shade(arc_cor)
    attach(arc_cor, (0.0, by, z_arc_loc))

    arc_light_data = bpy.data.lights.new("Carbon_Arc_Light", type="POINT")
    arc_light_data.energy = 0.0
    arc_light_data.color = (1.0, 0.82, 0.48)
    arc_light_data.shadow_soft_size = 0.025
    arc_light = bpy.data.objects.new("Carbon_Arc_Light", arc_light_data)
    arc_light.visible_transmission = False
    arc_light.visible_glossy = False
    link_to(arc_light, col)
    arc_light.location = (sx, sy - 0.095, 0.258)

    # 18 Rising Incandescent Carbon Embers parented to S1_Turret_Pivot around Arm B
    mat_ember = make_fresnel_plasma_material("Mat_CarbonEmber", (1.0, 0.62, 0.16), (1.0, 0.28, 0.02), strength=0.0)
    rng_e = random.Random(1808)
    for ei in range(18):
        ex = rng_e.uniform(-0.048, 0.048)
        ey = by + rng_e.uniform(-0.036, 0.036)
        ez = z_arc_loc + 0.015 + rng_e.uniform(0.0, 0.12)
        bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=rng_e.uniform(0.0014, 0.0028))
        emb = bpy.context.active_object
        emb.name = f"Carbon_Ember_{ei:02d}"
        emb.data.materials.append(mat_ember)
        attach(emb, (ex, ey, ez))

    # Brass Knife Switch at (-0.61, -0.22, 0.0)
    kx, ky = -0.61, -0.22
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(kx, ky, 0.014))
    kbase = bpy.context.active_object
    kbase.name = "KnifeSwitch_Base"
    kbase.scale = (0.065, 0.12, 0.028)
    bpy.ops.object.transform_apply(scale=True)
    add_bevel(kbase, 0.003, 2)
    kbase.data.materials.append(dark_oak)
    link_to(kbase, col)

    for jdy in (-0.042, 0.042):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(kx, ky + jdy, 0.036))
        jaw = bpy.context.active_object
        jaw.name = f"KnifeSwitch_Jaw_{jdy:+.2f}"
        jaw.scale = (0.018, 0.018, 0.024)
        bpy.ops.object.transform_apply(scale=True)
        jaw.data.materials.append(brass)
        link_to(jaw, col)

    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(kx, ky + 0.042, 0.042))
    blade = bpy.context.active_object
    blade.name = "KnifeSwitch_Blade"
    for v in blade.data.vertices:
        v.co.x *= 0.006
        v.co.y = v.co.y * 0.095 - 0.045
        v.co.z *= 0.016
    blade.data.materials.append(brass)
    link_to(blade, col)

    # Parchment Card 1 (3-stage wipe: Argon -> struck Argon -> Carbon)
    mat_p1 = make_parchment_material(
        "Mat_Parchment_1",
        "parchment_argon.png",
        img_mid="parchment_argon_struck.png",
        img_b="parchment_argon_to_carbon.png",
    )
    build_parchment_stand(col, "Parchment_Card_1", (-0.85, -0.35, 0.0), mat_p1, rot_z_deg=4.0)


def build_station_2_hydrogen(col):
    """Pinched Plucker Hydrogen Capillary Tube (Balmer Rose Core + Cyan Mantle) + Flint Prism + Balmer Screen."""
    sx, sy = 0.0, 0.03
    walnut = bpy.data.materials["Mat_EnglishWalnut"]
    brass = bpy.data.materials["Mat_AgedBrass"]
    tube_glass = bpy.data.materials["Mat_TubeGlass"]
    flint_prism_mat = make_glass_material(
        "Mat_FlintPrism", ior=1.62, rough=0.008, dispersion=1.0, abbe=34.0, tint=(0.98, 0.99, 1.0)
    )

    bpy.ops.mesh.primitive_cylinder_add(vertices=36, radius=0.14, depth=0.038, location=(sx, sy, 0.019))
    ped = bpy.context.active_object
    ped.name = "S2_WalnutPedestal"
    ped.data.materials.append(walnut)
    add_bevel(ped, 0.004, 2)
    smooth_shade(ped)
    link_to(ped, col)

    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.014, depth=0.055, location=(sx, sy, 0.058))
    bot_post = bpy.context.active_object
    bot_post.name = "S2_BottomMount"
    bot_post.data.materials.append(brass)
    smooth_shade(bot_post)
    link_to(bot_post, col)

    for zc, tag in [(0.085, "Bot"), (0.455, "Top")]:
        bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.022, depth=0.035, location=(sx, sy, zc))
        cap = bpy.context.active_object
        cap.name = f"S2_ElectrodeCap_{tag}"
        cap.data.materials.append(brass)
        smooth_shade(cap)
        link_to(cap, col)

    bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.007, depth=0.42, location=(sx - 0.058, sy + 0.02, 0.245))
    spine = bpy.context.active_object
    spine.name = "S2_BrassStandRod"
    spine.data.materials.append(brass)
    smooth_shade(spine)
    link_to(spine, col)

    bpy.ops.mesh.primitive_cylinder_add(
        vertices=14, radius=0.006, depth=0.068, location=(sx - 0.028, sy + 0.01, 0.455), rotation=(0.0, math.pi / 2, 0.25)
    )
    arm_top = bpy.context.active_object
    arm_top.name = "S2_TopArm"
    arm_top.data.materials.append(brass)
    link_to(arm_top, col)

    # Pinched Plucker Capillary Hydrogen Tube
    hg_mesh = build_plucker_glass_mesh("Hydrogen_Tube_Glass", bulb_r=0.021, waist_r=0.010, half_h=0.175)
    htube = bpy.data.objects.new("Hydrogen_Tube_Glass", hg_mesh)
    htube.location = (sx, sy, 0.27)
    mod = htube.modifiers.new("Solidify", "SOLIDIFY")
    mod.thickness = 0.002
    htube.data.materials.append(tube_glass)
    link_to(htube, col)

    mat_h_core = make_fresnel_plasma_material("Mat_HydrogenCore", (1.0, 0.14, 0.36), (1.0, 0.30, 0.54), strength=0.0)
    hcore_mesh = build_plucker_glass_mesh("Hydrogen_Core", bulb_r=0.009, waist_r=0.005, half_h=0.165)
    hcore = bpy.data.objects.new("Hydrogen_Core", hcore_mesh)
    hcore.location = (sx, sy, 0.27)
    hcore.data.materials.append(mat_h_core)
    link_to(hcore, col)

    mat_h_mantle = make_fresnel_plasma_material("Mat_HydrogenMantle", (0.14, 0.72, 1.0), (0.08, 0.42, 0.98), strength=0.0, max_alpha=0.34)
    hmant_mesh = build_plucker_glass_mesh("Hydrogen_Mantle", bulb_r=0.016, waist_r=0.0085, half_h=0.165)
    hmantle = bpy.data.objects.new("Hydrogen_Mantle", hmant_mesh)
    hmantle.location = (sx, sy, 0.27)
    hmantle.data.materials.append(mat_h_mantle)
    link_to(hmantle, col)

    h_light_data = bpy.data.lights.new("Hydrogen_Light", type="POINT")
    h_light_data.energy = 0.0
    h_light_data.color = (0.95, 0.32, 0.68)
    h_light_data.shadow_soft_size = 0.05
    h_light = bpy.data.objects.new("Hydrogen_Light", h_light_data)
    h_light.location = (sx, sy - 0.03, 0.27)
    h_light.visible_transmission = False
    h_light.visible_glossy = False
    link_to(h_light, col)

    # Brass Tripod + Equilateral Flint-Glass Prism
    px, py, pz = sx + 0.16, sy - 0.11, 0.24
    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.048, depth=0.012, location=(px, py, pz - 0.058))
    ptable = bpy.context.active_object
    ptable.name = "Prism_BrassTable"
    ptable.data.materials.append(brass)
    smooth_shade(ptable)
    link_to(ptable, col)

    bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.007, depth=0.18, location=(px, py, 0.09))
    pstem = bpy.context.active_object
    pstem.name = "Prism_BrassStem"
    pstem.data.materials.append(brass)
    smooth_shade(pstem)
    link_to(pstem, col)

    bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.052, depth=0.018, location=(px, py, 0.009))
    pfoot = bpy.context.active_object
    pfoot.name = "Prism_BrassFoot"
    pfoot.data.materials.append(brass)
    smooth_shade(pfoot)
    link_to(pfoot, col)

    bpy.ops.mesh.primitive_cylinder_add(vertices=3, radius=0.046, depth=0.108, location=(px, py, pz), rotation=(0.0, 0.0, math.radians(18.0)))
    prism = bpy.context.active_object
    prism.name = "Flint_Prism"
    add_bevel(prism, 0.0015, 1)
    prism.data.materials.append(flint_prism_mat)
    link_to(prism, col)

    ray_specs = [
        ("Ha", (1.0, 0.10, 0.18), -0.052),
        ("Hb", (0.10, 0.88, 1.0), -0.012),
        ("Hg", (0.24, 0.45, 1.0), 0.024),
        ("Hd", (0.52, 0.22, 1.0), 0.052),
    ]
    for tag, rgb, dy in ray_specs:
        rmat = make_fresnel_plasma_material(f"Mat_BalmerRay_{tag}", rgb, rgb, strength=0.0, max_alpha=0.45)
        bpy.ops.mesh.primitive_plane_add(size=1.0, location=(px + 0.052, py + 0.028 + dy * 0.45, pz))
        ray = bpy.context.active_object
        ray.name = f"Balmer_Ray_{tag}"
        ray.scale = (0.066, 0.0085, 1.0)
        ray.rotation_euler = (math.pi / 2 - 0.15, 0.0, math.atan2(dy, 0.14))
        bpy.ops.object.transform_apply(scale=True)
        ray.data.materials.append(rmat)
        link_to(ray, col)

    # Brass-Framed Balmer Spectral Screen
    bx, by, bz = 0.34, -0.02, 0.24
    bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.007, depth=0.19, location=(bx, by, 0.095))
    bstem = bpy.context.active_object
    bstem.name = "BalmerScreen_Stem"
    bstem.data.materials.append(brass)
    link_to(bstem, col)

    bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.045, depth=0.016, location=(bx, by, 0.008))
    bfoot = bpy.context.active_object
    bfoot.name = "BalmerScreen_Foot"
    bfoot.data.materials.append(brass)
    link_to(bfoot, col)

    screen_rot = Euler((math.pi / 2, 0.0, math.radians(-24.0)), "XYZ")
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(bx, by, bz))
    bframe = bpy.context.active_object
    bframe.name = "BalmerScreen_BrassFrame"
    bframe.scale = (0.21, 0.012, 0.118)
    bframe.rotation_euler = Euler((0.0, 0.0, math.radians(-24.0)), "XYZ")
    bpy.ops.object.transform_apply(scale=True)
    add_bevel(bframe, 0.003, 2)
    bframe.data.materials.append(brass)
    link_to(bframe, col)

    mat_bscreen = make_balmer_screen_material()
    off = Vector((0.0, -0.007, 0.0))
    off.rotate(Euler((0.0, 0.0, math.radians(-24.0)), "XYZ"))
    bpy.ops.mesh.primitive_plane_add(size=1.0, location=(bx + off.x, by + off.y, bz))
    bplane = bpy.context.active_object
    bplane.name = "Balmer_Screen"
    bplane.scale = (0.194, 0.102, 1.0)
    bplane.rotation_euler = screen_rot
    bpy.ops.object.transform_apply(scale=True)
    bplane.data.materials.append(mat_bscreen)
    link_to(bplane, col)

    mat_p2 = make_parchment_material("Mat_Parchment_2", "parchment_hydrogen.png")
    build_parchment_stand(col, "Parchment_Card_2", (-0.04, -0.35, 0.0), mat_p2, rot_z_deg=0.0)


def build_station_3_neon(col):
    """Tall Geissler Neon Discharge Tube with Cathode Glow, Faraday Dark Space, and Striations."""
    sx, sy = 0.85, 0.0
    walnut = bpy.data.materials["Mat_EnglishWalnut"]
    brass = bpy.data.materials["Mat_AgedBrass"]
    tube_glass = bpy.data.materials["Mat_TubeGlass"]

    bpy.ops.mesh.primitive_cylinder_add(vertices=36, radius=0.145, depth=0.042, location=(sx, sy, 0.021))
    ped = bpy.context.active_object
    ped.name = "S3_WalnutPedestal"
    ped.data.materials.append(walnut)
    add_bevel(ped, 0.004, 2)
    smooth_shade(ped)
    link_to(ped, col)

    bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.007, depth=0.46, location=(sx + 0.068, sy, 0.25))
    post = bpy.context.active_object
    post.name = "S3_BrassReturnRod"
    post.data.materials.append(brass)
    smooth_shade(post)
    link_to(post, col)

    for zc, tag in [(0.085, "Cathode"), (0.485, "Anode")]:
        bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.026, depth=0.036, location=(sx, sy, zc))
        cap = bpy.context.active_object
        cap.name = f"S3_BrassCap_{tag}"
        cap.data.materials.append(brass)
        smooth_shade(cap)
        link_to(cap, col)

    bpy.ops.mesh.primitive_cylinder_add(
        vertices=14, radius=0.006, depth=0.072, location=(sx + 0.034, sy, 0.485), rotation=(0.0, math.pi / 2, 0.0)
    )
    bridge = bpy.context.active_object
    bridge.name = "S3_TopBridge"
    bridge.data.materials.append(brass)
    link_to(bridge, col)

    bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=0.023, depth=0.38, location=(sx, sy, 0.285))
    ntube = bpy.context.active_object
    ntube.name = "Neon_Tube_Glass"
    mod = ntube.modifiers.new("Solidify", "SOLIDIFY")
    mod.thickness = 0.0022
    ntube.data.materials.append(tube_glass)
    smooth_shade(ntube)
    link_to(ntube, col)

    mat_neon = make_neon_striated_material("Mat_NeonStriated")
    bpy.ops.mesh.primitive_cylinder_add(vertices=28, radius=0.0175, depth=0.365, location=(sx, sy, 0.285))
    ncore = bpy.context.active_object
    ncore.name = "Neon_StriatedCore"
    ncore.data.materials.append(mat_neon)
    smooth_shade(ncore)
    link_to(ncore, col)

    n_light_data = bpy.data.lights.new("Neon_Light", type="POINT")
    n_light_data.energy = 0.0
    n_light_data.color = (1.0, 0.24, 0.04)
    n_light_data.shadow_soft_size = 0.06
    n_light = bpy.data.objects.new("Neon_Light", n_light_data)
    n_light.location = (sx, sy - 0.04, 0.285)
    n_light.visible_transmission = False
    n_light.visible_glossy = False
    link_to(n_light, col)

    mat_p3 = make_parchment_material("Mat_Parchment_3", "parchment_neon.png")
    build_parchment_stand(col, "Parchment_Card_3", (sx, -0.35, 0.0), mat_p3, rot_z_deg=-4.0)


# ---------------------------------------------------------------------------
# Atmosphere, Spot Moonlight, Compositor, Cameras
# ---------------------------------------------------------------------------
def build_lights_cameras_and_world(col_lights, col_cams):
    scene = bpy.context.scene
    world = bpy.data.worlds.new("Study_World")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs["Color"].default_value = (0.010, 0.014, 0.025, 1.0)
    bg.inputs["Strength"].default_value = 0.28

    vol_mat = bpy.data.materials.new("Mat_StudyDust")
    vol_mat.use_nodes = True
    vnt = vol_mat.node_tree
    vnt.nodes.clear()
    vout = vnt.nodes.new("ShaderNodeOutputMaterial")
    pvol = vnt.nodes.new("ShaderNodeVolumePrincipled")
    pvol.inputs["Color"].default_value = (0.76, 0.74, 0.78, 1.0)
    pvol.inputs["Density"].default_value = 0.0085
    pvol.inputs["Anisotropy"].default_value = 0.48
    vnt.links.new(pvol.outputs["Volume"], vout.inputs["Volume"])

    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.10, 0.55))
    dust = bpy.context.active_object
    dust.name = "Study_Dust_Domain"
    dust.scale = (3.4, 2.2, 1.8)
    bpy.ops.object.transform_apply(scale=True)
    dust.display_type = "WIRE"
    dust.data.materials.append(vol_mat)
    link_to(dust, col_lights)

    # Exterior Moonlight SPOT projecting through leaded window & oak branches across study
    moon_data = bpy.data.lights.new("Moonlight_Key", type="SPOT")
    moon_data.energy = 620.0
    moon_data.color = (0.58, 0.74, 1.0)
    moon_data.spot_size = math.radians(52.0)
    moon_data.spot_blend = 0.35
    moon_data.shadow_soft_size = 0.035
    moon = bpy.data.objects.new("Moonlight_Key", moon_data)
    moon.location = (-1.68, 2.75, 1.72)
    d = Vector((-0.20, -0.05, 0.14)) - moon.location
    moon.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()
    moon.visible_transmission = False
    link_to(moon, col_lights)

    # Low Chiaroscuro Desk Fill (8W instead of 26W for richer dark oak contrast)
    fill_data = bpy.data.lights.new("Study_Desk_Fill", type="AREA")
    fill_data.shape = "RECTANGLE"
    fill_data.size = 2.6
    fill_data.size_y = 1.0
    fill_data.energy = 8.0
    fill_data.color = (1.0, 0.84, 0.66)
    fill = bpy.data.objects.new("Study_Desk_Fill", fill_data)
    fill.location = (0.15, -1.75, 1.05)
    df = Vector((0.0, -0.10, 0.12)) - fill.location
    fill.rotation_euler = df.to_track_quat("-Z", "Y").to_euler()
    fill.visible_transmission = False
    link_to(fill, col_lights)

    # Gentle warm overhead shelf kiss light so leather gold titles read crisply in chiaroscuro
    shelf_data = bpy.data.lights.new("Bookcase_Rim_Fill", type="AREA")
    shelf_data.shape = "RECTANGLE"
    shelf_data.size = 1.5
    shelf_data.size_y = 0.4
    shelf_data.energy = 14.0
    shelf_data.color = (1.0, 0.78, 0.52)
    shelf_l = bpy.data.objects.new("Bookcase_Rim_Fill", shelf_data)
    shelf_l.location = (0.88, 0.65, 1.52)
    ds = Vector((0.88, 1.25, 0.82)) - shelf_l.location
    shelf_l.rotation_euler = ds.to_track_quat("-Z", "Y").to_euler()
    shelf_l.visible_transmission = False
    link_to(shelf_l, col_lights)

    target = bpy.data.objects.new("Cam_Target", None)
    target.empty_display_type = "PLAIN_AXES"
    target.location = (0.0, -0.05, 0.22)
    link_to(target, col_cams)

    cam_specs = [
        ("Cam_Wide_Off", (0.0, -2.54, 0.60), (0.0, -0.02, 0.25), 34.0, 3.8),
        ("Cam_Argon_Carbon", (-0.82, -0.98, 0.31), (-0.85, -0.08, 0.22), 46.0, 2.8),
        ("Cam_Hydrogen", (0.10, -0.96, 0.34), (0.10, -0.11, 0.19), 46.0, 2.8),
        ("Cam_Neon", (0.86, -1.00, 0.35), (0.85, -0.10, 0.21), 46.0, 2.8),
        ("Cam_Flyby", (0.95, -1.42, 0.52), (-0.15, -0.05, 0.22), 40.0, 3.4),
    ]
    for name, loc, tgt_loc, lens, fstop in cam_specs:
        cdata = bpy.data.cameras.new(name)
        cdata.lens = lens
        cdata.dof.use_dof = True
        cdata.dof.focus_distance = (Vector(tgt_loc) - Vector(loc)).length
        cdata.dof.aperture_fstop = fstop
        cobj = bpy.data.objects.new(name, cdata)
        cobj.location = loc
        vec = Vector(tgt_loc) - Vector(loc)
        cobj.rotation_euler = vec.to_track_quat("-Z", "Y").to_euler()
        link_to(cobj, col_cams)

    scene.camera = bpy.data.objects["Cam_Wide_Off"]

    comp_ng = bpy.data.node_groups.new("Study_Compositor", "CompositorNodeTree")
    comp_ng.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
    scene.compositing_node_group = comp_ng
    rl = comp_ng.nodes.new("CompositorNodeRLayers")
    glare = comp_ng.nodes.new("CompositorNodeGlare")
    glare.inputs["Type"].default_value = "Fog Glow"
    glare.inputs["Quality"].default_value = "High"
    glare.inputs["Threshold"].default_value = 0.95
    glare.inputs["Smoothness"].default_value = 0.15
    glare.inputs["Strength"].default_value = 0.58
    glare.inputs["Size"].default_value = 7
    gout = comp_ng.nodes.new("NodeGroupOutput")
    comp_ng.links.new(rl.outputs["Image"], glare.inputs["Image"])
    comp_ng.links.new(glare.outputs["Image"], gout.inputs["Image"])


def configure_render_defaults():
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    cp = bpy.context.preferences.addons["cycles"].preferences
    cp.compute_device_type = "METAL"
    cp.get_devices()
    for dev in cp.devices:
        dev.use = dev.type == "METAL"
    scene.cycles.device = "GPU"
    scene.cycles.samples = 32
    scene.cycles.use_denoising = True
    scene.render.use_persistent_data = True
    scene.cycles.max_bounces = 8
    scene.cycles.transmission_bounces = 6
    scene.cycles.transparent_max_bounces = 8
    scene.cycles.volume_bounces = 0
    scene.cycles.volume_step_rate = 5.0
    scene.cycles.volume_max_steps = 32
    scene.render.resolution_x = 960
    scene.render.resolution_y = 540
    scene.render.resolution_percentage = 100
    scene.render.fps = 24
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
    scene.view_settings.exposure = 0.18


def main():
    clear_scene()
    col_room = get_or_create_collection("Study_Architecture")
    col_ext = get_or_create_collection("Study_MoonlitExterior")
    col_props = get_or_create_collection("Study_Props")
    col_s1 = get_or_create_collection("Station_1_Argon_Carbon_Turret")
    col_s2 = get_or_create_collection("Station_2_Hydrogen")
    col_s3 = get_or_create_collection("Station_3_Neon")
    col_lights = get_or_create_collection("Study_Lighting")
    col_cams = get_or_create_collection("Study_Cameras")

    build_room_books_window_and_props(col_room, col_props, col_ext)
    build_station_1_brass_turret(col_s1)
    build_station_2_hydrogen(col_s2)
    build_station_3_neon(col_s3)
    build_lights_cameras_and_world(col_lights, col_cams)
    configure_render_defaults()

    bpy.ops.file.pack_all()
    bpy.ops.wm.save_as_mainfile(filepath=OUT_BLEND)
    print("SAVED", OUT_BLEND, os.path.getsize(OUT_BLEND))


if __name__ == "__main__":
    main()
