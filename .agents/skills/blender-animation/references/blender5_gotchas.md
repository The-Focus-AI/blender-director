# Blender 5.3 Gotchas & Recipes (Apple Silicon / Cycles / MCP)

Verified against **Blender 5.3.0** (`emission_spectra_lab.blend`) on **Apple M4 Max** with project-local `mcp-for-blender` (`.agents/plugins/blender-mcp/mcp_config.json`).

---

## 1. Blender 5.3 Compositor API: `compositing_node_group`, `NodeGroupOutput`, and `CompositorNodeGlare` Menu Sockets

In Blender 5.x, the legacy `scene.node_tree` and `CompositorNodeComposite` workflow is replaced by a `CompositorNodeTree` assigned to `scene.compositing_node_group` (with an output socket declared on `nt.interface` and terminated at `NodeGroupOutput`). In addition, `CompositorNodeGlare` exposes **menu sockets** (`NodeSocketMenu`) and float sockets (`Threshold`, `Strength`, `Size`) instead of legacy node attributes (`glare_type`, `quality`, `mix`).

```python
import bpy

scene = bpy.context.scene
nt = bpy.data.node_groups.new("LabComp_FogGlow", "CompositorNodeTree")
scene.compositing_node_group = nt
nt.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")

rl = nt.nodes.new("CompositorNodeRLayers")
glare = nt.nodes.new("CompositorNodeGlare")
out = nt.nodes.new("NodeGroupOutput")

# Blender 5.3 menu & float sockets (NOT glare.glare_type / glare.mix)
glare.inputs["Type"].default_value = "Fog Glow"
glare.inputs["Quality"].default_value = "High"
glare.inputs["Threshold"].default_value = 1.05
glare.inputs["Strength"].default_value = 0.48
glare.inputs["Size"].default_value = 0.62

nt.links.new(rl.outputs["Image"], glare.inputs["Image"])
nt.links.new(glare.outputs["Image"], out.inputs["Image"])
```

- Always verify `scene.render.use_compositing = True`.
- Note: `scene.node_tree` does **not** exist (`hasattr(scene, "node_tree") == False`) in Blender 5.3.0.

---

## 2. Apple Silicon Metal-Only GPU Preference Fix

On Apple M-series Macs, `cp.get_devices()` enumerates both the CPU (`type == 'CPU'`) and the Metal GPU (`type == 'METAL'`). If the CPU device remains enabled (`use = True`), Cycles splits tiles/work onto the CPU and significantly slows renders down. Always force Metal-only GPU + GPU OpenImageDenoise:

```python
import bpy

scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.device = "GPU"

cp = bpy.context.preferences.addons["cycles"].preferences
cp.compute_device_type = "METAL"
cp.get_devices()
for dev in cp.devices:
    dev.use = (dev.type == "METAL")

# Enable GPU OIDN denoising
scene.cycles.use_denoising = True
scene.cycles.denoiser = "OPENIMAGEDENOISE"
scene.cycles.denoising_input_passes = "RGB_ALBEDO_NORMAL"
scene.cycles.denoising_use_gpu = True
```

Verified device enumeration on M4 Max:
- `('Apple M4 Max', 'CPU', False)`
- `('Apple M4 Max (GPU - 40 cores)', 'METAL', True)`

---

## 3. Light Path `Is Shadow Ray` Glass Bypass

Refractive `Glass BSDF` materials in Cycles block direct shadow rays unless caustics are heavily sampled, causing dark opaque shadows inside discharge tubes and noisy interiors. Mix `Glass BSDF` with `Transparent BSDF` driven by `ShaderNodeLightPath` -> `Is Shadow Ray`:

```python
# Material: Mat_BorosilicateGlass
# Light Path (Is Shadow Ray) -> Mix Shader (Factor)
# Glass BSDF (BSDF)          -> Mix Shader (Shader 1)
# Transparent BSDF (BSDF)    -> Mix Shader (Shader 2)
# Mix Shader (Shader)        -> Material Output (Surface)
```

- Camera/glossy/transmission rays see physically accurate glass refraction and specular highlights (`Glass BSDF`).
- Shadow rays (`Is Shadow Ray == 1.0`) pass cleanly through `Transparent BSDF`, eliminating caustic fireflies and dark shadow artifacts.

---

## 4. AgX Color Management & EEVEE 5.3 Engine Identifier

- **AgX View Transform**: Set `scene.view_settings.view_transform = "AgX"`, `scene.view_settings.look = "AgX - Medium High Contrast"`, and `scene.view_settings.exposure = 0.0`. AgX preserves chromatic saturation in high-intensity spectral emissions (neon red-orange, argon violet, burner flames) without clipping to white as aggressively as Standard/Filmic.
- **EEVEE Engine ID**: In Blender 5.3.0, EEVEE uses `'BLENDER_EEVEE'` (the Blender 4.x `'BLENDER_EEVEE_NEXT'` identifier is gone). Keep `CompositorNodeGlare` `Strength` moderate (`~0.48`) and EEVEE raytracing configured cleanly so emissive blooms do not wash out labels in playblasts.

---

## 5. `use_persistent_data` for Multi-Frame Cycles Animation

Set `scene.render.use_persistent_data = True` for multi-frame Cycles animation renders (`--mode draft` and `--mode final`). This retains compiled BVH structures, textures, and shader data in Metal GPU memory across consecutive frames instead of rebuilding scene data every frame.

---

## 6. Layered Actions & Channelbags (Blender 4.4+ / 5.3)

Blender 5.3 uses layered actions instead of direct `action.fcurves`. When setting keyframe interpolation (`BEZIER`, `LINEAR`, etc.) programmatically, check `action.layers -> strip.channelbags -> cbag.fcurves` before falling back to `action.fcurves`:

```python
action = anim.action
fcurves = getattr(action, "fcurves", None)
if fcurves is None and hasattr(action, "layers"):
    for layer in action.layers:
        for strip in layer.strips:
            for cbag in getattr(strip, "channelbags", []):
                for fc in cbag.fcurves:
                    for kp in fc.keyframe_points:
                        kp.interpolation = mode
```

---

## 7. Avoiding Blender MCP Socket Timeouts on Long Renders

The Blender MCP server (`tools/blender_mcp.py`) runs a TCP socket listener on `localhost:9876` whose commands are drained on Blender's main UI thread via `bpy.app.timers`.
- **Never** run multi-frame renders, heavy Cycles passes, or `bpy.ops.render.render(animation=True)` inside an MCP `execute_blender_code` call: rendering blocks Blender's main thread, starving the command queue and causing MCP client `recv()` socket timeouts.
- **Use MCP (`mcp-for-blender`)** for interactive scene inspection, object/camera/material edits, and saving `.blend` checkpoints.
- **Use headless background CLI** (`/Applications/Blender.app/Contents/MacOS/Blender -b <file.blend> --python ...` via `scripts/render_pipeline.py`, `scripts/storyboard.py`, `scripts/multicam_builder.py`) for all multi-frame renders, contact sheets, and resumable finals (`--resume`).
