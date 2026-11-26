#!/usr/bin/env python3
"""Upgrade gemini_study_base.blend -> gemini_study_v2_base.blend with volumetric plasma,
borosilicate glass, 45-deg diamond-knurled brass, Mantaflow burnout smoke, chiaroscuro lighting,
varnished oak/walnut speculars, and restrained glare. Never modifies v1 baseline files.
"""

from __future__ import annotations

import math
import os
import random
import shutil
import sys
from pathlib import Path

import bpy
import bmesh
from mathutils import Vector

ROOT = Path("/Users/wschenk/The-Focus-AI/blender-video-test")
STUDIES_DIR = ROOT / "studies"
if str(STUDIES_DIR) not in sys.path:
    sys.path.insert(0, str(STUDIES_DIR))

import study_utils as su

SRC_BLEND = ROOT / "gemini_study_base.blend"
OUT_BLEND = ROOT / "gemini_study_v2_base.blend"
SMOKE_CACHE_DIR = ROOT / "renders" / "cache_v2_argon_smoke"


def link_to_same_collection(obj: bpy.types.Object, col: bpy.types.Collection) -> None:
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    col.objects.link(obj)


def parent_local(obj: bpy.types.Object, pivot: bpy.types.Object, col: bpy.types.Collection, loc=(0.0, 0.0, 0.0), rot=(0.0, 0.0, 0.0)) -> None:
    link_to_same_collection(obj, col)
    obj.parent = pivot
    obj.location = loc
    obj.rotation_euler = rot


def build_closed_plucker_volume_mesh(
    name: str, bulb_r: float = 0.0182, waist_r: float = 0.0076, half_h: float = 0.156, segs: int = 36
) -> bpy.types.Mesh:
    """Closed manifold pinched Plucker capillary mesh suitable for Cycles volumetric ray-marching."""
    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm = bmesh.new()
    profile = [
        (0.009, -half_h),
        (bulb_r, -half_h + 0.020),
        (bulb_r * 0.92, -half_h + 0.048),
        (waist_r, -half_h + 0.074),
        (waist_r, +half_h - 0.074),
        (bulb_r * 0.92, +half_h - 0.048),
        (bulb_r, +half_h - 0.020),
        (0.009, +half_h),
    ]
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

    bot_pole = bm.verts.new((0.0, 0.0, -half_h))
    top_pole = bm.verts.new((0.0, 0.0, +half_h))
    for s in range(segs):
        sn = (s + 1) % segs
        bm.faces.new((rings[0][sn], rings[0][s], bot_pole))
        bm.faces.new((rings[-1][s], rings[-1][sn], top_pole))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()
    return mesh


def build_internal_cathode_assembly(
    prefix: str,
    col: bpy.types.Collection,
    mat_steel: bpy.types.Material,
    z_bot: float,
    z_top: float,
    cup_r: float = 0.0068,
    xy: tuple[float, float] = (0.0, 0.0),
    parent_obj: bpy.types.Object | None = None,
) -> None:
    """Create dark blackened steel cathode cup + central pin + upper anode cap inside glass."""
    x, y = xy
    # Hollowed cathode cup
    mesh = bpy.data.meshes.new(f"{prefix}_CathodeCup_Mesh")
    cup = bpy.data.objects.new(f"{prefix}_CathodeCup", mesh)
    col.objects.link(cup)
    bm = bmesh.new()
    segs = 28
    pts = [
        (0.0018, 0.0),
        (cup_r, 0.0),
        (cup_r, 0.032),
        (cup_r * 0.74, 0.032),
        (cup_r * 0.74, 0.012),
        (0.0018, 0.012),
    ]
    rings = []
    for r, z in pts:
        rings.append([bm.verts.new((r * math.cos(2 * math.pi * i / segs), r * math.sin(2 * math.pi * i / segs), z)) for i in range(segs)])
    for k in range(len(rings)):
        a, b = rings[k], rings[(k + 1) % len(rings)]
        for i in range(segs):
            j = (i + 1) % segs
            bm.faces.new((a[i], a[j], b[j], b[i]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    for f in bm.faces:
        f.smooth = True
    bm.to_mesh(mesh)
    bm.free()
    cup.data.materials.append(mat_steel)
    if parent_obj:
        parent_local(cup, parent_obj, col, (x, y, z_bot))
    else:
        cup.location = (x, y, z_bot)

    bpy.ops.mesh.primitive_cylinder_add(vertices=14, radius=0.0015, depth=0.028)
    pin = bpy.context.active_object
    pin.name = f"{prefix}_CathodePin"
    pin.data.materials.append(mat_steel)
    if parent_obj:
        parent_local(pin, parent_obj, col, (x, y, z_bot + 0.024))
    else:
        link_to_same_collection(pin, col)
        pin.location = (x, y, z_bot + 0.024)

    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=cup_r * 0.72, depth=0.022)
    anode = bpy.context.active_object
    anode.name = f"{prefix}_AnodeCap"
    anode.data.materials.append(mat_steel)
    if parent_obj:
        parent_local(anode, parent_obj, col, (x, y, z_top))
    else:
        link_to_same_collection(anode, col)
        anode.location = (x, y, z_top)


def make_plucker_volumetric_material(
    name: str,
    waist_r: float,
    bulb_r: float,
    half_h: float,
    peak_strength: float,
    dual_band_hydrogen: bool = False,
) -> bpy.types.Material:
    """True 3D Volume emission for pinched Plucker tubes with EmissionPower control."""
    mat = bpy.data.materials.new(name)
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")

    tex = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tex.outputs["Object"], sep.inputs["Vector"])

    # Axial norm zn in [0..1] across [-half_h..+half_h]
    zn = nt.nodes.new("ShaderNodeMapRange")
    zn.clamp = True
    zn.inputs["From Min"].default_value = -half_h
    zn.inputs["From Max"].default_value = half_h
    nt.links.new(sep.outputs["Z"], zn.inputs["Value"])

    # Pinched radius curve R(z): |zn - 0.5| * 2 -> smoothstep(0.42, 0.78) -> waist_r .. bulb_r
    z_abs = nt.nodes.new("ShaderNodeMath")
    z_abs.operation = "ABSOLUTE"
    nt.links.new(sep.outputs["Z"], z_abs.inputs[0])

    z_frac = nt.nodes.new("ShaderNodeMath")
    z_frac.operation = "DIVIDE"
    z_frac.inputs[1].default_value = half_h
    nt.links.new(z_abs.outputs["Value"], z_frac.inputs[0])

    r_eff = nt.nodes.new("ShaderNodeMapRange")
    r_eff.clamp = True
    r_eff.interpolation_type = "SMOOTHSTEP"
    r_eff.inputs["From Min"].default_value = 0.42
    r_eff.inputs["From Max"].default_value = 0.78
    r_eff.inputs["To Min"].default_value = waist_r
    r_eff.inputs["To Max"].default_value = bulb_r
    nt.links.new(z_frac.outputs["Value"], r_eff.inputs["Value"])

    # r^2 = (x^2 + y^2) / R_eff^2
    nx = nt.nodes.new("ShaderNodeMath")
    nx.operation = "DIVIDE"
    nt.links.new(sep.outputs["X"], nx.inputs[0])
    nt.links.new(r_eff.outputs["Result"], nx.inputs[1])

    ny = nt.nodes.new("ShaderNodeMath")
    ny.operation = "DIVIDE"
    nt.links.new(sep.outputs["Y"], ny.inputs[0])
    nt.links.new(r_eff.outputs["Result"], ny.inputs[1])

    sx = nt.nodes.new("ShaderNodeMath")
    sx.operation = "MULTIPLY"
    nt.links.new(nx.outputs["Value"], sx.inputs[0])
    nt.links.new(nx.outputs["Value"], sx.inputs[1])

    sy = nt.nodes.new("ShaderNodeMath")
    sy.operation = "MULTIPLY"
    nt.links.new(ny.outputs["Value"], sy.inputs[0])
    nt.links.new(ny.outputs["Value"], sy.inputs[1])

    r2 = nt.nodes.new("ShaderNodeMath")
    r2.operation = "ADD"
    nt.links.new(sx.outputs["Value"], r2.inputs[0])
    nt.links.new(sy.outputs["Value"], r2.inputs[1])

    # Gaussian core + halo
    dc = nt.nodes.new("ShaderNodeMath")
    dc.operation = "DIVIDE"
    dc.inputs[1].default_value = -0.18
    nt.links.new(r2.outputs["Value"], dc.inputs[0])
    ec = nt.nodes.new("ShaderNodeMath")
    ec.operation = "EXPONENT"
    nt.links.new(dc.outputs["Value"], ec.inputs[0])

    dm = nt.nodes.new("ShaderNodeMath")
    dm.operation = "DIVIDE"
    dm.inputs[1].default_value = -0.58
    nt.links.new(r2.outputs["Value"], dm.inputs[0])
    em = nt.nodes.new("ShaderNodeMath")
    em.operation = "EXPONENT"
    nt.links.new(dm.outputs["Value"], em.inputs[0])
    mm = nt.nodes.new("ShaderNodeMath")
    mm.operation = "MULTIPLY"
    mm.inputs[1].default_value = 0.32
    nt.links.new(em.outputs["Value"], mm.inputs[0])

    rsum = nt.nodes.new("ShaderNodeMath")
    rsum.operation = "ADD"
    nt.links.new(ec.outputs["Value"], rsum.inputs[0])
    nt.links.new(mm.outputs["Value"], rsum.inputs[1])

    efade = nt.nodes.new("ShaderNodeMapRange")
    efade.clamp = True
    efade.interpolation_type = "SMOOTHSTEP"
    efade.inputs["From Min"].default_value = 0.65
    efade.inputs["From Max"].default_value = 0.96
    efade.inputs["To Min"].default_value = 1.0
    efade.inputs["To Max"].default_value = 0.0
    nt.links.new(r2.outputs["Value"], efade.inputs["Value"])

    radial = nt.nodes.new("ShaderNodeMath")
    radial.operation = "MULTIPLY"
    nt.links.new(rsum.outputs["Value"], radial.inputs[0])
    nt.links.new(efade.outputs["Result"], radial.inputs[1])

    # Current density boost in pinched waist (pinch factor 1.55 in middle vs 0.85 in bulbs)
    pinch_boost = nt.nodes.new("ShaderNodeMapRange")
    pinch_boost.clamp = True
    pinch_boost.interpolation_type = "SMOOTHSTEP"
    pinch_boost.inputs["From Min"].default_value = 0.40
    pinch_boost.inputs["From Max"].default_value = 0.78
    pinch_boost.inputs["To Min"].default_value = 1.55
    pinch_boost.inputs["To Max"].default_value = 0.82
    nt.links.new(z_frac.outputs["Value"], pinch_boost.inputs["Value"])

    # Axial discharge profile (cathode sheath + Faraday dark gap + positive column)
    ax = nt.nodes.new("ShaderNodeValToRGB")
    ax.color_ramp.interpolation = "B_SPLINE"
    e0, e1 = ax.color_ramp.elements[0], ax.color_ramp.elements[1]
    e0.position = 0.04
    e0.color = (0.0, 0.0, 0.0, 1.0)
    e1.position = 0.14
    e1.color = (0.95, 0.95, 0.95, 1.0)
    for pos, v in [(0.21, 0.22), (0.30, 0.96), (0.85, 0.95), (0.96, 0.10)]:
        el = ax.color_ramp.elements.new(pos)
        el.color = (v, v, v, 1.0)
    nt.links.new(zn.outputs["Result"], ax.inputs["Fac"])

    density_1 = nt.nodes.new("ShaderNodeMath")
    density_1.operation = "MULTIPLY"
    nt.links.new(radial.outputs["Value"], density_1.inputs[0])
    nt.links.new(ax.outputs["Color"], density_1.inputs[1])

    density_2 = nt.nodes.new("ShaderNodeMath")
    density_2.operation = "MULTIPLY"
    nt.links.new(density_1.outputs["Value"], density_2.inputs[0])
    nt.links.new(pinch_boost.outputs["Result"], density_2.inputs[1])

    pow_node = nt.nodes.new("ShaderNodeValue")
    pow_node.name = "EmissionPower"
    pow_node.outputs[0].default_value = 0.0

    scaled_1 = nt.nodes.new("ShaderNodeMath")
    scaled_1.operation = "MULTIPLY"
    nt.links.new(density_2.outputs["Value"], scaled_1.inputs[0])
    nt.links.new(pow_node.outputs[0], scaled_1.inputs[1])

    scaled_2 = nt.nodes.new("ShaderNodeMath")
    scaled_2.operation = "MULTIPLY"
    scaled_2.inputs[1].default_value = peak_strength
    nt.links.new(scaled_1.outputs["Value"], scaled_2.inputs[0])

    col_ramp = nt.nodes.new("ShaderNodeValToRGB")
    c0, c1 = col_ramp.color_ramp.elements[0], col_ramp.color_ramp.elements[1]
    if dual_band_hydrogen:
        # Driven by r2: center (r2=0) is saturated Rose Ha, outer mantle (r2=0.68) is Cyan Hb!
        c0.position = 0.04
        c0.color = (1.0, 0.06, 0.28, 1.0)
        cm1 = col_ramp.color_ramp.elements.new(0.32)
        cm1.color = (0.98, 0.14, 0.42, 1.0)
        c1.position = 0.68
        c1.color = (0.06, 0.70, 1.0, 1.0)
        nt.links.new(r2.outputs["Value"], col_ramp.inputs["Fac"])
    else:
        # Argon electric violet mantle -> lavender-white core
        c0.position = 0.08
        c0.color = (0.24, 0.10, 1.0, 1.0)
        cm1 = col_ramp.color_ramp.elements.new(0.45)
        cm1.color = (0.44, 0.28, 1.0, 1.0)
        c1.position = 0.90
        c1.color = (0.68, 0.70, 1.0, 1.0)
        nt.links.new(radial.outputs["Value"], col_ramp.inputs["Fac"])

    pv = nt.nodes.new("ShaderNodeVolumePrincipled")
    pv.inputs["Density"].default_value = 0.09
    pv.inputs["Anisotropy"].default_value = 0.28
    nt.links.new(col_ramp.outputs["Color"], pv.inputs["Color"])
    nt.links.new(col_ramp.outputs["Color"], pv.inputs["Emission Color"])
    nt.links.new(scaled_2.outputs["Value"], pv.inputs["Emission Strength"])

    nt.links.new(pv.outputs["Volume"], out.inputs["Volume"])
    return mat


def make_neon_volumetric_material(
    name: str = "Mat_V2_NeonVol", radius: float = 0.0185, z_half: float = 0.179, peak_strength: float = 115.0, striation_freq: float = 52.0
) -> bpy.types.Material:
    """True 3D Volumetric Neon Geissler striated plasma with EmissionPower & StriationPhase."""
    mat = bpy.data.materials.new(name)
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")

    tex = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tex.outputs["Object"], sep.inputs["Vector"])

    dx = nt.nodes.new("ShaderNodeMath")
    dx.operation = "DIVIDE"
    dx.inputs[1].default_value = radius
    nt.links.new(sep.outputs["X"], dx.inputs[0])
    dy = nt.nodes.new("ShaderNodeMath")
    dy.operation = "DIVIDE"
    dy.inputs[1].default_value = radius
    nt.links.new(sep.outputs["Y"], dy.inputs[0])

    sx = nt.nodes.new("ShaderNodeMath")
    sx.operation = "MULTIPLY"
    nt.links.new(dx.outputs["Value"], sx.inputs[0])
    nt.links.new(dx.outputs["Value"], sx.inputs[1])
    sy = nt.nodes.new("ShaderNodeMath")
    sy.operation = "MULTIPLY"
    nt.links.new(dy.outputs["Value"], sy.inputs[0])
    nt.links.new(dy.outputs["Value"], sy.inputs[1])

    r2 = nt.nodes.new("ShaderNodeMath")
    r2.operation = "ADD"
    nt.links.new(sx.outputs["Value"], r2.inputs[0])
    nt.links.new(sy.outputs["Value"], r2.inputs[1])

    dc = nt.nodes.new("ShaderNodeMath")
    dc.operation = "DIVIDE"
    dc.inputs[1].default_value = -0.17
    nt.links.new(r2.outputs["Value"], dc.inputs[0])
    ec = nt.nodes.new("ShaderNodeMath")
    ec.operation = "EXPONENT"
    nt.links.new(dc.outputs["Value"], ec.inputs[0])

    dm = nt.nodes.new("ShaderNodeMath")
    dm.operation = "DIVIDE"
    dm.inputs[1].default_value = -0.56
    nt.links.new(r2.outputs["Value"], dm.inputs[0])
    em = nt.nodes.new("ShaderNodeMath")
    em.operation = "EXPONENT"
    nt.links.new(dm.outputs["Value"], em.inputs[0])
    mm = nt.nodes.new("ShaderNodeMath")
    mm.operation = "MULTIPLY"
    mm.inputs[1].default_value = 0.34
    nt.links.new(em.outputs["Value"], mm.inputs[0])

    rsum = nt.nodes.new("ShaderNodeMath")
    rsum.operation = "ADD"
    nt.links.new(ec.outputs["Value"], rsum.inputs[0])
    nt.links.new(mm.outputs["Value"], rsum.inputs[1])

    efade = nt.nodes.new("ShaderNodeMapRange")
    efade.clamp = True
    efade.interpolation_type = "SMOOTHSTEP"
    efade.inputs["From Min"].default_value = 0.65
    efade.inputs["From Max"].default_value = 0.96
    efade.inputs["To Min"].default_value = 1.0
    efade.inputs["To Max"].default_value = 0.0
    nt.links.new(r2.outputs["Value"], efade.inputs["Value"])

    radial = nt.nodes.new("ShaderNodeMath")
    radial.operation = "MULTIPLY"
    nt.links.new(rsum.outputs["Value"], radial.inputs[0])
    nt.links.new(efade.outputs["Result"], radial.inputs[1])

    zn = nt.nodes.new("ShaderNodeMapRange")
    zn.clamp = True
    zn.inputs["From Min"].default_value = -z_half
    zn.inputs["From Max"].default_value = z_half
    nt.links.new(sep.outputs["Z"], zn.inputs["Value"])

    ax = nt.nodes.new("ShaderNodeValToRGB")
    ax.color_ramp.interpolation = "B_SPLINE"
    e0, e1 = ax.color_ramp.elements[0], ax.color_ramp.elements[1]
    e0.position = 0.03
    e0.color = (0.0, 0.0, 0.0, 1.0)
    e1.position = 0.13
    e1.color = (1.0, 1.0, 1.0, 1.0)
    for pos, v in [(0.22, 0.14), (0.32, 0.92), (0.89, 0.92), (0.98, 0.08)]:
        el = ax.color_ramp.elements.new(pos)
        el.color = (v, v, v, 1.0)
    nt.links.new(zn.outputs["Result"], ax.inputs["Fac"])

    phase = nt.nodes.new("ShaderNodeValue")
    phase.name = "StriationPhase"
    phase.outputs[0].default_value = 0.0

    zf = nt.nodes.new("ShaderNodeMath")
    zf.operation = "MULTIPLY"
    zf.inputs[1].default_value = striation_freq
    nt.links.new(zn.outputs["Result"], zf.inputs[0])

    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 7.0
    noise.inputs["Detail"].default_value = 4.0
    nt.links.new(tex.outputs["Object"], noise.inputs["Vector"])

    nw = nt.nodes.new("ShaderNodeMath")
    nw.operation = "MULTIPLY"
    nw.inputs[1].default_value = 2.0
    nt.links.new(noise.outputs["Fac"], nw.inputs[0])

    zp = nt.nodes.new("ShaderNodeMath")
    zp.operation = "SUBTRACT"
    nt.links.new(zf.outputs["Value"], zp.inputs[0])
    nt.links.new(phase.outputs[0], zp.inputs[1])

    zw = nt.nodes.new("ShaderNodeMath")
    zw.operation = "ADD"
    nt.links.new(zp.outputs["Value"], zw.inputs[0])
    nt.links.new(nw.outputs["Value"], zw.inputs[1])

    sn = nt.nodes.new("ShaderNodeMath")
    sn.operation = "SINE"
    nt.links.new(zw.outputs["Value"], sn.inputs[0])

    smap = nt.nodes.new("ShaderNodeMapRange")
    smap.clamp = True
    smap.inputs["From Min"].default_value = -1.0
    smap.inputs["From Max"].default_value = 1.0
    smap.inputs["To Min"].default_value = 0.25
    smap.inputs["To Max"].default_value = 1.05
    nt.links.new(sn.outputs["Value"], smap.inputs["Value"])

    m1 = nt.nodes.new("ShaderNodeMath")
    m1.operation = "MULTIPLY"
    nt.links.new(radial.outputs["Value"], m1.inputs[0])
    nt.links.new(ax.outputs["Color"], m1.inputs[1])

    m2 = nt.nodes.new("ShaderNodeMath")
    m2.operation = "MULTIPLY"
    nt.links.new(m1.outputs["Value"], m2.inputs[0])
    nt.links.new(smap.outputs["Result"], m2.inputs[1])

    pow_node = nt.nodes.new("ShaderNodeValue")
    pow_node.name = "EmissionPower"
    pow_node.outputs[0].default_value = 0.0

    m3 = nt.nodes.new("ShaderNodeMath")
    m3.operation = "MULTIPLY"
    nt.links.new(m2.outputs["Value"], m3.inputs[0])
    nt.links.new(pow_node.outputs[0], m3.inputs[1])

    m4 = nt.nodes.new("ShaderNodeMath")
    m4.operation = "MULTIPLY"
    m4.inputs[1].default_value = peak_strength
    nt.links.new(m3.outputs["Value"], m4.inputs[0])

    cramp = nt.nodes.new("ShaderNodeValToRGB")
    c0, c1 = cramp.color_ramp.elements[0], cramp.color_ramp.elements[1]
    c0.position = 0.08
    c0.color = (1.0, 0.08, 0.015, 1.0)
    cm = cramp.color_ramp.elements.new(0.45)
    cm.color = (1.0, 0.24, 0.05, 1.0)
    c1.position = 0.90
    c1.color = (1.0, 0.48, 0.18, 1.0)
    nt.links.new(radial.outputs["Value"], cramp.inputs["Fac"])

    pv = nt.nodes.new("ShaderNodeVolumePrincipled")
    pv.inputs["Density"].default_value = 0.09
    pv.inputs["Anisotropy"].default_value = 0.28
    nt.links.new(cramp.outputs["Color"], pv.inputs["Color"])
    nt.links.new(cramp.outputs["Color"], pv.inputs["Emission Color"])
    nt.links.new(m4.outputs["Value"], pv.inputs["Emission Strength"])

    nt.links.new(pv.outputs["Volume"], out.inputs["Volume"])
    return mat


def make_carbon_arc_volume_material(radius: float = 0.038) -> bpy.types.Material:
    """Volumetric golden-white aura surrounding the Carbon voltaic crystal core."""
    mat = bpy.data.materials.new("Mat_V2_CarbonArcVol")
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")

    tex = nt.nodes.new("ShaderNodeTexCoord")
    len_n = nt.nodes.new("ShaderNodeVectorMath")
    len_n.operation = "LENGTH"
    nt.links.new(tex.outputs["Object"], len_n.inputs[0])

    rn = nt.nodes.new("ShaderNodeMath")
    rn.operation = "DIVIDE"
    rn.inputs[1].default_value = radius
    nt.links.new(len_n.outputs["Value"], rn.inputs[0])

    r2 = nt.nodes.new("ShaderNodeMath")
    r2.operation = "MULTIPLY"
    nt.links.new(rn.outputs["Value"], r2.inputs[0])
    nt.links.new(rn.outputs["Value"], r2.inputs[1])

    div_g = nt.nodes.new("ShaderNodeMath")
    div_g.operation = "DIVIDE"
    div_g.inputs[1].default_value = -0.18
    nt.links.new(r2.outputs["Value"], div_g.inputs[0])

    exp_g = nt.nodes.new("ShaderNodeMath")
    exp_g.operation = "EXPONENT"
    nt.links.new(div_g.outputs["Value"], exp_g.inputs[0])

    fade = nt.nodes.new("ShaderNodeMapRange")
    fade.clamp = True
    fade.interpolation_type = "SMOOTHSTEP"
    fade.inputs["From Min"].default_value = 0.55
    fade.inputs["From Max"].default_value = 0.98
    fade.inputs["To Min"].default_value = 1.0
    fade.inputs["To Max"].default_value = 0.0
    nt.links.new(r2.outputs["Value"], fade.inputs["Value"])

    mul_f = nt.nodes.new("ShaderNodeMath")
    mul_f.operation = "MULTIPLY"
    nt.links.new(exp_g.outputs["Value"], mul_f.inputs[0])
    nt.links.new(fade.outputs["Result"], mul_f.inputs[1])

    pow_node = nt.nodes.new("ShaderNodeValue")
    pow_node.name = "EmissionPower"
    pow_node.outputs[0].default_value = 0.0

    mul_p = nt.nodes.new("ShaderNodeMath")
    mul_p.operation = "MULTIPLY"
    nt.links.new(mul_f.outputs["Value"], mul_p.inputs[0])
    nt.links.new(pow_node.outputs[0], mul_p.inputs[1])

    mul_s = nt.nodes.new("ShaderNodeMath")
    mul_s.operation = "MULTIPLY"
    mul_s.inputs[1].default_value = 88.0
    nt.links.new(mul_p.outputs["Value"], mul_s.inputs[0])

    bb = nt.nodes.new("ShaderNodeBlackbody")
    bb.inputs["Temperature"].default_value = 3400.0

    pv = nt.nodes.new("ShaderNodeVolumePrincipled")
    pv.inputs["Density"].default_value = 0.0
    nt.links.new(bb.outputs["Color"], pv.inputs["Color"])
    nt.links.new(bb.outputs["Color"], pv.inputs["Emission Color"])
    nt.links.new(mul_s.outputs["Value"], pv.inputs["Emission Strength"])

    nt.links.new(pv.outputs["Volume"], out.inputs["Volume"])
    return mat


def make_carbon_heat_plume_material(radius: float = 0.026, half_h: float = 0.072) -> bpy.types.Material:
    """Procedural 3D advected thermal convection plume above Carbon arc."""
    mat = bpy.data.materials.new("Mat_V2_CarbonPlume")
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")

    tex = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tex.outputs["Object"], sep.inputs["Vector"])

    # Upward scrolled vector using PlumePhase
    phase = nt.nodes.new("ShaderNodeValue")
    phase.name = "PlumePhase"
    phase.outputs[0].default_value = 0.0

    sub_z = nt.nodes.new("ShaderNodeMath")
    sub_z.operation = "SUBTRACT"
    nt.links.new(sep.outputs["Z"], sub_z.inputs[0])
    nt.links.new(phase.outputs[0], sub_z.inputs[1])

    comb = nt.nodes.new("ShaderNodeCombineXYZ")
    nt.links.new(sep.outputs["X"], comb.inputs["X"])
    nt.links.new(sep.outputs["Y"], comb.inputs["Y"])
    nt.links.new(sub_z.outputs["Value"], comb.inputs["Z"])

    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 28.0
    noise.inputs["Detail"].default_value = 5.0
    noise.inputs["Roughness"].default_value = 0.62
    nt.links.new(comb.outputs["Vector"], noise.inputs["Vector"])

    nramp = nt.nodes.new("ShaderNodeMapRange")
    nramp.clamp = True
    nramp.inputs["From Min"].default_value = 0.42
    nramp.inputs["From Max"].default_value = 0.82
    nt.links.new(noise.outputs["Fac"], nramp.inputs["Value"])

    # Radial & axial fade
    sx = nt.nodes.new("ShaderNodeMath")
    sx.operation = "MULTIPLY"
    nt.links.new(sep.outputs["X"], sx.inputs[0])
    nt.links.new(sep.outputs["X"], sx.inputs[1])
    sy = nt.nodes.new("ShaderNodeMath")
    sy.operation = "MULTIPLY"
    nt.links.new(sep.outputs["Y"], sy.inputs[0])
    nt.links.new(sep.outputs["Y"], sy.inputs[1])
    rxy = nt.nodes.new("ShaderNodeMath")
    rxy.operation = "ADD"
    nt.links.new(sx.outputs["Value"], rxy.inputs[0])
    nt.links.new(sy.outputs["Value"], rxy.inputs[1])
    rr2 = nt.nodes.new("ShaderNodeMath")
    rr2.operation = "DIVIDE"
    rr2.inputs[1].default_value = radius * radius
    nt.links.new(rxy.outputs["Value"], rr2.inputs[0])

    rfade = nt.nodes.new("ShaderNodeMapRange")
    rfade.clamp = True
    rfade.interpolation_type = "SMOOTHSTEP"
    rfade.inputs["From Min"].default_value = 0.08
    rfade.inputs["From Max"].default_value = 0.85
    rfade.inputs["To Min"].default_value = 1.0
    rfade.inputs["To Max"].default_value = 0.0
    nt.links.new(rr2.outputs["Value"], rfade.inputs["Value"])

    zn = nt.nodes.new("ShaderNodeMapRange")
    zn.clamp = True
    zn.inputs["From Min"].default_value = -half_h
    zn.inputs["From Max"].default_value = half_h
    nt.links.new(sep.outputs["Z"], zn.inputs["Value"])

    z_fade_ramp = nt.nodes.new("ShaderNodeValToRGB")
    z_fade_ramp.color_ramp.elements[0].position = 0.02
    z_fade_ramp.color_ramp.elements[0].color = (0.0, 0.0, 0.0, 1.0)
    zm = z_fade_ramp.color_ramp.elements.new(0.22)
    zm.color = (1.0, 1.0, 1.0, 1.0)
    z_fade_ramp.color_ramp.elements[-1].position = 0.96
    z_fade_ramp.color_ramp.elements[-1].color = (0.0, 0.0, 0.0, 1.0)
    nt.links.new(zn.outputs["Result"], z_fade_ramp.inputs["Fac"])

    m1 = nt.nodes.new("ShaderNodeMath")
    m1.operation = "MULTIPLY"
    nt.links.new(nramp.outputs["Result"], m1.inputs[0])
    nt.links.new(rfade.outputs["Result"], m1.inputs[1])

    m2 = nt.nodes.new("ShaderNodeMath")
    m2.operation = "MULTIPLY"
    nt.links.new(m1.outputs["Value"], m2.inputs[0])
    nt.links.new(z_fade_ramp.outputs["Color"], m2.inputs[1])

    pow_node = nt.nodes.new("ShaderNodeValue")
    pow_node.name = "EmissionPower"
    pow_node.outputs[0].default_value = 0.0

    m3 = nt.nodes.new("ShaderNodeMath")
    m3.operation = "MULTIPLY"
    nt.links.new(m2.outputs["Value"], m3.inputs[0])
    nt.links.new(pow_node.outputs[0], m3.inputs[1])

    m4 = nt.nodes.new("ShaderNodeMath")
    m4.operation = "MULTIPLY"
    m4.inputs[1].default_value = 46.0
    nt.links.new(m3.outputs["Value"], m4.inputs[0])

    dens_mul = nt.nodes.new("ShaderNodeMath")
    dens_mul.operation = "MULTIPLY"
    dens_mul.inputs[1].default_value = 0.40
    nt.links.new(m2.outputs["Value"], dens_mul.inputs[0])

    bb = nt.nodes.new("ShaderNodeBlackbody")
    bb.inputs["Temperature"].default_value = 2150.0

    pv = nt.nodes.new("ShaderNodeVolumePrincipled")
    nt.links.new(dens_mul.outputs["Value"], pv.inputs["Density"])
    nt.links.new(bb.outputs["Color"], pv.inputs["Color"])
    nt.links.new(bb.outputs["Color"], pv.inputs["Emission Color"])
    nt.links.new(m4.outputs["Value"], pv.inputs["Emission Strength"])

    nt.links.new(pv.outputs["Volume"], out.inputs["Volume"])
    return mat


def make_filament_lightning_curve(
    name: str, pts: list[tuple[float, float, float]], mat, seed: int
) -> bpy.types.Object:
    """Create 24-segment organic displaced filamentary arc curve."""
    rng = random.Random(seed)
    dense = []
    for i in range(len(pts) - 1):
        p0 = Vector(pts[i])
        p1 = Vector(pts[i + 1])
        steps = 6
        for k in range(steps):
            t = k / steps
            p = p0.lerp(p1, t)
            if 0 < t < 1:
                p += Vector((rng.uniform(-0.004, 0.004), rng.uniform(-0.004, 0.004), rng.uniform(-0.005, 0.005)))
            dense.append(p)
    dense.append(Vector(pts[-1]))

    crv = bpy.data.curves.new(name, type="CURVE")
    crv.dimensions = "3D"
    crv.bevel_depth = 0.0014
    crv.bevel_resolution = 3
    sp = crv.splines.new("POLY")
    sp.points.add(len(dense) - 1)
    for idx, p in enumerate(dense):
        sp.points[idx].co = (p.x, p.y, p.z, 1.0)
    obj = bpy.data.objects.new(name, crv)
    obj.data.materials.append(mat)
    return obj


def upgrade_station_1_and_bake_smoke(mat_glass, mat_brass, mat_steel) -> None:
    col_s1 = bpy.data.collections["Station_1_Argon_Carbon_Turret"]
    pivot = bpy.data.objects["S1_Turret_Pivot"]
    ay = -0.075
    by = +0.075

    # Hide legacy surface emission / sprite smoke / coarse lightning arcs
    for old_name in [
        "Argon_Filament",
        "Argon_Corona",
        "Argon_Cap_Bot",
        "Argon_Cap_Top",
        "Argon_ShortArc_A",
        "Argon_ShortArc_B",
        *[f"Argon_Smoke_{i:02d}" for i in range(8)],
    ]:
        o = bpy.data.objects.get(old_name)
        if o:
            o.hide_render = True
            o.hide_viewport = True

    # Borosilicate thick glass on Argon
    ag = bpy.data.objects["Argon_Tube_Glass"]
    ag.data.materials.clear()
    ag.data.materials.append(mat_glass)
    if "Solidify" in ag.modifiers:
        ag.modifiers["Solidify"].thickness = 0.0024
        ag.modifiers["Solidify"].offset = 1.0

    # 45-deg diamond-knurled brass collars
    c_bot = su.build_knurled_brass_collar(
        "S1_Argon_KnurledBot", radius=0.0195, height=0.028, z_base=0.017, segments=48, rings=8, knurl_depth=0.0008
    )
    c_bot.data.materials.append(mat_brass)
    parent_local(c_bot, pivot, col_s1, (0.0, ay, 0.0))

    c_top = su.build_knurled_brass_collar(
        "S1_Argon_KnurledTop", radius=0.0195, height=0.028, z_base=0.351, segments=48, rings=8, knurl_depth=0.0008
    )
    c_top.data.materials.append(mat_brass)
    parent_local(c_top, pivot, col_s1, (0.0, ay, 0.0))

    # Internal dark cathode cup + pin + anode inside Argon glass
    build_internal_cathode_assembly(
        "S1_Argon", col_s1, mat_steel, z_bot=0.045, z_top=0.342, cup_r=0.0062, xy=(0.0, ay), parent_obj=pivot
    )

    # Volumetric pinched Plucker Argon tube
    vol_mesh = build_closed_plucker_volume_mesh("S1_Argon_PlasmaVolume", bulb_r=0.0182, waist_r=0.0076, half_h=0.156)
    vol_obj = bpy.data.objects.new("S1_Argon_PlasmaVolume", vol_mesh)
    vol_obj.visible_shadow = False
    mat_ar_vol = make_plucker_volumetric_material(
        "Mat_V2_ArgonVol", waist_r=0.0076, bulb_r=0.0182, half_h=0.156, peak_strength=135.0, dual_band_hydrogen=False
    )
    vol_obj.data.materials.append(mat_ar_vol)
    parent_local(vol_obj, pivot, col_s1, (0.0, ay, 0.198))

    # Organic 24-pt displaced filamentary short-circuit lightning arcs
    mat_short = bpy.data.materials["Mat_ShortArc"]
    arc_a = make_filament_lightning_curve(
        "S1_Argon_ArcV2_A",
        [(0.008, ay, 0.215), (0.044, ay + 0.018, 0.242), (0.082, ay + 0.036, 0.188), (0.112, ay + 0.056, 0.224), (0.132, 0.0, 0.200)],
        mat_short,
        seed=701,
    )
    parent_local(arc_a, pivot, col_s1, (0.0, 0.0, 0.0))
    arc_b = make_filament_lightning_curve(
        "S1_Argon_ArcV2_B",
        [(-0.010, ay, 0.105), (-0.048, ay + 0.014, 0.122), (-0.092, ay + 0.042, 0.086), (-0.132, 0.0, 0.108)],
        mat_short,
        seed=702,
    )
    parent_local(arc_b, pivot, col_s1, (0.0, 0.0, 0.0))

    # Carbon Arm B upgrades: knurled clamps, volumetric arc aura + procedural convection plume
    for side, dx in [("L", -0.066), ("R", 0.066)]:
        cl = su.build_knurled_brass_collar(
            f"S1_Carbon_KnurledClamp_{side}", radius=0.012, height=0.022, z_base=0.187, segments=36, rings=6, knurl_depth=0.00055, inner_radius=0.0055
        )
        cl.data.materials.append(mat_brass)
        parent_local(cl, pivot, col_s1, (dx, by, 0.0))

    bpy.ops.mesh.primitive_uv_sphere_add(segments=24, ring_count=16, radius=0.038)
    arc_vol = bpy.context.active_object
    arc_vol.name = "S1_Carbon_ArcVolume"
    arc_vol.visible_shadow = False
    arc_vol.data.materials.append(make_carbon_arc_volume_material(0.038))
    parent_local(arc_vol, pivot, col_s1, (0.0, by, 0.198))

    bpy.ops.mesh.primitive_cylinder_add(vertices=28, radius=0.026, depth=0.144)
    plume = bpy.context.active_object
    plume.name = "S1_Carbon_HeatPlume"
    plume.visible_shadow = False
    plume.data.materials.append(make_carbon_heat_plume_material(0.026, 0.072))
    parent_local(plume, pivot, col_s1, (0.0, by, 0.270))

    # Real Mantaflow OpenVDB Argon Burnout Smoke (world space, enclosing f138..245 arc)
    if SMOKE_CACHE_DIR.exists():
        shutil.rmtree(SMOKE_CACHE_DIR)
    SMOKE_CACHE_DIR.mkdir(parents=True, exist_ok=True)

    flow_col = bpy.data.collections.new("FlowCol_ArgonSmoke")
    bpy.context.scene.collection.children.link(flow_col)

    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(-0.85, 0.02, 0.48))
    dom = bpy.context.active_object
    dom.name = "S1_Argon_SmokeDomain"
    dom.scale = (0.28, 0.28, 0.34)
    bpy.ops.object.transform_apply(scale=True)
    link_to_same_collection(dom, col_s1)

    md = dom.modifiers.new("Fluid", "FLUID")
    md.fluid_type = "DOMAIN"
    ds = md.domain_settings
    ds.domain_type = "GAS"
    ds.resolution_max = 72
    ds.use_adaptive_domain = False
    ds.use_adaptive_timesteps = True
    ds.timesteps_min = 4
    ds.timesteps_max = 8
    ds.cfl_condition = 1.5
    ds.vorticity = 1.35
    ds.use_noise = False
    ds.alpha = -0.001
    ds.beta = 0.95
    ds.use_dissolve_smoke = True
    ds.dissolve_speed = 24
    ds.cache_type = "ALL"
    ds.cache_data_format = "OPENVDB"
    ds.cache_directory = str(SMOKE_CACHE_DIR)
    ds.cache_frame_start = 138
    ds.cache_frame_end = 245
    ds.fluid_group = flow_col

    mat_sm = bpy.data.materials.new("Mat_V2_MantaflowSmoke")
    nt = mat_sm.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    vi = nt.nodes.new("ShaderNodeVolumeInfo")
    mul = nt.nodes.new("ShaderNodeMath")
    mul.operation = "MULTIPLY"
    mul.inputs[1].default_value = 38.0
    pv = nt.nodes.new("ShaderNodeVolumePrincipled")
    pv.inputs["Color"].default_value = (0.68, 0.68, 0.72, 1.0)
    pv.inputs["Anisotropy"].default_value = 0.45
    nt.links.new(vi.outputs["Density"], mul.inputs[0])
    nt.links.new(mul.outputs["Value"], pv.inputs["Density"])
    nt.links.new(pv.outputs["Volume"], out.inputs["Volume"])
    dom.data.materials.append(mat_sm)

    # Keyframe domain hide_render outside burnout window [139..245]
    dom.hide_render = True
    dom.keyframe_insert("hide_render", frame=1)
    dom.keyframe_insert("hide_render", frame=138)
    dom.hide_render = False
    dom.keyframe_insert("hide_render", frame=139)
    dom.keyframe_insert("hide_render", frame=245)
    dom.hide_render = True
    dom.keyframe_insert("hide_render", frame=246)

    # Smoke inflow sphere at upper scorched bulb / collar (z=0.375) so smoke curls cleanly inside Shot 2 & 3 framing
    bpy.ops.mesh.primitive_uv_sphere_add(radius=0.015, location=(-0.85, -0.055, 0.375))
    em_obj = bpy.context.active_object
    em_obj.name = "S1_Argon_SmokeEmitter"
    link_to_same_collection(em_obj, flow_col)
    em_obj.hide_render = True

    mf = em_obj.modifiers.new("Fluid", "FLUID")
    mf.fluid_type = "FLOW"
    fs = mf.flow_settings
    fs.flow_type = "SMOKE"
    fs.flow_behavior = "INFLOW"
    fs.temperature = 1.6
    fs.surface_distance = 1.15
    fs.use_initial_velocity = True
    fs.velocity_coord = (0.04, 0.0, 0.20)
    fs.smoke_color = (0.66, 0.66, 0.70)

    for fr, dval in [(138, 0.0), (140, 2.2), (176, 2.2), (186, 0.0)]:
        fs.density = dval
        fs.keyframe_insert("density", frame=fr)

    # Follow turret rotation around (-0.85, 0.02) at r = 0.075 from f174 -> f194
    em_obj.location = (-0.85, -0.055, 0.375)
    em_obj.keyframe_insert("location", frame=138)
    em_obj.keyframe_insert("location", frame=174)
    for step_f in range(175, 195):
        t = min(1.0, (step_f - 174) / 24.0)
        ang = math.pi * t
        wx = -0.85 + 0.075 * math.sin(ang)
        wy = 0.02 - 0.075 * math.cos(ang)
        em_obj.location = (wx, wy, 0.375)
        em_obj.keyframe_insert("location", frame=step_f)


def upgrade_station_2_hydrogen(mat_glass, mat_brass, mat_steel) -> None:
    col_s2 = bpy.data.collections["Station_2_Hydrogen"]
    for old_name in ("Hydrogen_Core", "Hydrogen_Mantle", "S2_ElectrodeCap_Bot", "S2_ElectrodeCap_Top"):
        o = bpy.data.objects.get(old_name)
        if o:
            o.hide_render = True
            o.hide_viewport = True

    hg = bpy.data.objects["Hydrogen_Tube_Glass"]
    hg.data.materials.clear()
    hg.data.materials.append(mat_glass)
    if "Solidify" in hg.modifiers:
        hg.modifiers["Solidify"].thickness = 0.0024
        hg.modifiers["Solidify"].offset = 1.0

    sx, sy = 0.0, 0.03
    c_bot = su.build_knurled_brass_collar(
        "S2_KnurledCap_Bot", radius=0.0235, height=0.032, z_base=0.068, segments=48, rings=8, knurl_depth=0.00085
    )
    link_to_same_collection(c_bot, col_s2)
    c_bot.location = (sx, sy, 0.0)
    c_bot.data.materials.append(mat_brass)

    c_top = su.build_knurled_brass_collar(
        "S2_KnurledCap_Top", radius=0.0235, height=0.032, z_base=0.440, segments=48, rings=8, knurl_depth=0.00085
    )
    link_to_same_collection(c_top, col_s2)
    c_top.location = (sx, sy, 0.0)
    c_top.data.materials.append(mat_brass)

    build_internal_cathode_assembly(
        "S2_Hydrogen", col_s2, mat_steel, z_bot=0.098, z_top=0.428, cup_r=0.0072, xy=(sx, sy), parent_obj=None
    )

    hvol_mesh = build_closed_plucker_volume_mesh("S2_Hydrogen_PlasmaVolume", bulb_r=0.0185, waist_r=0.0085, half_h=0.165)
    hvol = bpy.data.objects.new("S2_Hydrogen_PlasmaVolume", hvol_mesh)
    col_s2.objects.link(hvol)
    hvol.location = (sx, sy, 0.27)
    hvol.visible_shadow = False
    hvol.data.materials.append(
        make_plucker_volumetric_material(
            "Mat_V2_HydrogenVol", waist_r=0.0085, bulb_r=0.0185, half_h=0.165, peak_strength=92.0, dual_band_hydrogen=True
        )
    )

    # Feather Balmer ray cards cleanly via UV sin(pi*u)*sin(pi*v) mask so no rectangular plane edges appear
    for tag in ("Ha", "Hb", "Hg", "Hd"):
        mat_r = bpy.data.materials.get(f"Mat_BalmerRay_{tag}")
        if not mat_r:
            continue
        nt = mat_r.node_tree
        mix_sh = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeMixShader"), None)
        map_a = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeMapRange"), None)
        if not mix_sh or not map_a:
            continue
        tc = nt.nodes.new("ShaderNodeTexCoord")
        sep = nt.nodes.new("ShaderNodeSeparateXYZ")
        nt.links.new(tc.outputs["UV"], sep.inputs["Vector"])

        mx = nt.nodes.new("ShaderNodeMath")
        mx.operation = "MULTIPLY"
        mx.inputs[1].default_value = math.pi
        nt.links.new(sep.outputs["X"], mx.inputs[0])
        sxn = nt.nodes.new("ShaderNodeMath")
        sxn.operation = "SINE"
        nt.links.new(mx.outputs["Value"], sxn.inputs[0])

        my = nt.nodes.new("ShaderNodeMath")
        my.operation = "MULTIPLY"
        my.inputs[1].default_value = math.pi
        nt.links.new(sep.outputs["Y"], my.inputs[0])
        syn = nt.nodes.new("ShaderNodeMath")
        syn.operation = "SINE"
        nt.links.new(my.outputs["Value"], syn.inputs[0])

        fmask = nt.nodes.new("ShaderNodeMath")
        fmask.operation = "MULTIPLY"
        nt.links.new(sxn.outputs["Value"], fmask.inputs[0])
        nt.links.new(syn.outputs["Value"], fmask.inputs[1])

        pow_m = nt.nodes.new("ShaderNodeMath")
        pow_m.operation = "POWER"
        pow_m.inputs[1].default_value = 1.6
        nt.links.new(fmask.outputs["Value"], pow_m.inputs[0])

        mul_fac = nt.nodes.new("ShaderNodeMath")
        mul_fac.operation = "MULTIPLY"
        nt.links.new(map_a.outputs["Result"], mul_fac.inputs[0])
        nt.links.new(pow_m.outputs["Value"], mul_fac.inputs[1])
        nt.links.new(mul_fac.outputs["Value"], mix_sh.inputs["Fac"])


def upgrade_station_3_neon(mat_glass, mat_brass, mat_steel) -> None:
    col_s3 = bpy.data.collections["Station_3_Neon"]
    for old_name in ("Neon_Tube_Glass", "Neon_StriatedCore", "S3_BrassCap_Cathode", "S3_BrassCap_Anode"):
        o = bpy.data.objects.get(old_name)
        if o:
            o.hide_render = True
            o.hide_viewport = True

    sx, sy = 0.85, 0.0
    c_bot = su.build_knurled_brass_collar(
        "S3_V2_KnurledBot", radius=0.0265, height=0.034, z_base=0.072, segments=52, rings=8, knurl_depth=0.00095, inner_radius=0.017
    )
    link_to_same_collection(c_bot, col_s3)
    c_bot.location = (sx, sy, 0.0)
    c_bot.data.materials.append(mat_brass)

    c_top = su.build_knurled_brass_collar(
        "S3_V2_KnurledTop", radius=0.0265, height=0.034, z_base=0.466, segments=52, rings=8, knurl_depth=0.00095, inner_radius=0.017
    )
    link_to_same_collection(c_top, col_s3)
    c_top.location = (sx, sy, 0.0)
    c_top.data.materials.append(mat_brass)

    build_internal_cathode_assembly(
        "S3_V2_Neon", col_s3, mat_steel, z_bot=0.100, z_top=0.456, cup_r=0.0092, xy=(sx, sy), parent_obj=None
    )

    glass = su.build_solidified_glass_tube(
        "S3_V2_BorosilicateGlass", outer_radius=0.0225, wall_thickness=0.0034, z_bottom=0.094, z_top=0.478, segments=56
    )
    link_to_same_collection(glass, col_s3)
    glass.location = (sx, sy, 0.0)
    glass.data.materials.append(mat_glass)

    bpy.ops.mesh.primitive_cylinder_add(vertices=40, radius=0.0185, depth=0.358, location=(sx, sy, 0.287))
    vol = bpy.context.active_object
    vol.name = "S3_V2_NeonVolume"
    vol.visible_shadow = False
    link_to_same_collection(vol, col_s3)
    vol.data.materials.append(make_neon_volumetric_material())


def upgrade_candle_lighting_materials_and_comp() -> None:
    scene = bpy.context.scene

    # Volumetric dual-zone candle flame
    mat_c = bpy.data.materials.get("Mat_CandleFlame")
    if mat_c:
        nt = mat_c.node_tree
        nt.nodes.clear()
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        tc = nt.nodes.new("ShaderNodeTexCoord")
        sep = nt.nodes.new("ShaderNodeSeparateXYZ")
        nt.links.new(tc.outputs["Generated"], sep.inputs["Vector"])

        zn = nt.nodes.new("ShaderNodeMapRange")
        zn.clamp = True
        zn.inputs["From Min"].default_value = 0.05
        zn.inputs["From Max"].default_value = 0.35
        nt.links.new(sep.outputs["Z"], zn.inputs["Value"])

        col_mix = nt.nodes.new("ShaderNodeMix")
        col_mix.data_type = "RGBA"
        col_mix.inputs["A"].default_value = (0.12, 0.55, 1.0, 1.0)
        col_mix.inputs["B"].default_value = (1.0, 0.54, 0.14, 1.0)
        nt.links.new(zn.outputs["Result"], col_mix.inputs["Factor"])

        pv = nt.nodes.new("ShaderNodeVolumePrincipled")
        pv.inputs["Density"].default_value = 0.25
        pv.inputs["Emission Strength"].default_value = 140.0
        nt.links.new(col_mix.outputs["Result"], pv.inputs["Color"])
        nt.links.new(col_mix.outputs["Result"], pv.inputs["Emission Color"])
        nt.links.new(pv.outputs["Volume"], out.inputs["Volume"])

    # Chiaroscuro lighting calibration
    if scene.world and scene.world.node_tree:
        bg = scene.world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs["Strength"].default_value = 0.075

    for lname, energy in [("Study_Desk_Fill", 2.4), ("Bookcase_Rim_Fill", 5.5), ("Moonlight_Key", 280.0)]:
        lo = bpy.data.objects.get(lname)
        if lo and lo.type == "LIGHT":
            lo.data.energy = energy

    # Cleaner atmospheric dust so tubes read razor-sharp
    mat_dust = bpy.data.materials.get("Mat_StudyDust")
    if mat_dust and mat_dust.node_tree:
        pvol = next((n for n in mat_dust.node_tree.nodes if n.bl_idname == "ShaderNodeVolumePrincipled"), None)
        if pvol:
            pvol.inputs["Density"].default_value = 0.0042

    # Oil-varnished multi-scale roughness (0.15..0.35) + Coat 0.30 on DarkOak & EnglishWalnut
    for wname in ("Mat_DarkOak", "Mat_EnglishWalnut"):
        mat = bpy.data.materials.get(wname)
        if not mat or not mat.node_tree:
            continue
        nt = mat.node_tree
        bsdf = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeBsdfPrincipled"), None)
        tc = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeTexCoord"), None)
        if not bsdf or not tc:
            continue
        bsdf.inputs["Coat Weight"].default_value = 0.30
        bsdf.inputs["Coat Roughness"].default_value = 0.18
        noise = nt.nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 16.0
        noise.inputs["Detail"].default_value = 6.0
        noise.inputs["Roughness"].default_value = 0.65
        ramp = nt.nodes.new("ShaderNodeValToRGB")
        ramp.color_ramp.elements[0].position = 0.28
        ramp.color_ramp.elements[0].color = (0.15, 0.15, 0.15, 1.0)
        ramp.color_ramp.elements[1].position = 0.76
        ramp.color_ramp.elements[1].color = (0.35, 0.35, 0.35, 1.0)
        nt.links.new(tc.outputs["Object"], noise.inputs["Vector"])
        nt.links.new(noise.outputs["Fac"], ramp.inputs["Fac"])
        nt.links.new(ramp.outputs["Color"], bsdf.inputs["Roughness"])

    # Crisper aged brass highlights (0.14..0.28)
    mat_br = bpy.data.materials.get("Mat_AgedBrass")
    if mat_br and mat_br.node_tree:
        nt = mat_br.node_tree
        ramp = next((n for n in nt.nodes if n.bl_idname == "ShaderNodeValToRGB"), None)
        if ramp:
            ramp.color_ramp.elements[0].color = (0.14, 0.14, 0.14, 1.0)
            ramp.color_ramp.elements[1].color = (0.28, 0.28, 0.28, 1.0)

    # Restrained Fog Glow
    comp = scene.compositing_node_group
    if comp:
        glare = next((n for n in comp.nodes if n.bl_idname == "CompositorNodeGlare"), None)
        if glare:
            glare.inputs["Threshold"].default_value = 3.0
            glare.inputs["Strength"].default_value = 0.18
            glare.inputs["Size"].default_value = 7

    # Cycles Metal volumetric & glass defaults
    su.configure_cycles_metal(scene, width=960, height=540, samples=32, volume_step_rate=0.25)
    scene.cycles.volume_max_steps = 512
    scene.view_settings.exposure = 0.10


def bake_argon_smoke() -> None:
    dom = bpy.data.objects["S1_Argon_SmokeDomain"]
    bpy.context.view_layer.objects.active = dom
    for o in bpy.context.scene.objects:
        o.select_set(o == dom)
    with bpy.context.temp_override(object=dom, active_object=dom, selected_objects=[dom]):
        bpy.ops.fluid.bake_all()
    vdb_files = list((SMOKE_CACHE_DIR / "data").glob("*.vdb"))
    print(f"BAKED V2 ARGON SMOKE: {len(vdb_files)} OpenVDB files in {SMOKE_CACHE_DIR / 'data'}")
    if len(vdb_files) == 0:
        raise RuntimeError("No OpenVDB files produced for S1_Argon_SmokeDomain")


def main() -> None:
    bpy.ops.wm.open_mainfile(filepath=str(SRC_BLEND))

    mat_glass = su.make_borosilicate_glass_material("Mat_BorosilicateGlass_V2")
    mat_brass = bpy.data.materials["Mat_AgedBrass"]
    mat_steel = su.make_dark_steel_material("Mat_V2_BlackSteel", roughness=0.28)

    upgrade_station_1_and_bake_smoke(mat_glass, mat_brass, mat_steel)
    upgrade_station_2_hydrogen(mat_glass, mat_brass, mat_steel)
    upgrade_station_3_neon(mat_glass, mat_brass, mat_steel)
    upgrade_candle_lighting_materials_and_comp()

    bpy.ops.file.pack_all()
    bpy.ops.wm.save_as_mainfile(filepath=str(OUT_BLEND))
    bake_argon_smoke()
    bpy.ops.file.pack_all()
    bpy.ops.wm.save_as_mainfile(filepath=str(OUT_BLEND))
    print("SAVED V2 BASE BLEND:", OUT_BLEND, os.path.getsize(OUT_BLEND))


if __name__ == "__main__":
    main()
