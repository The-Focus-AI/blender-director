import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  BLENDER_BIN,
  BRIDGE_SCRIPT,
  REPO_ROOT,
  connectSseClient,
  createIsolatedWorkspace,
  sha256File,
  startIsolatedStudio,
  stopIsolatedStudio,
} from "./helpers/test-env.mjs";

function runBlenderBridge(args, blendPath = null, timeoutMs = 120000) {
  const fullArgs = ["--background", "--factory-startup"];
  if (blendPath) {
    fullArgs.splice(1, 0, blendPath);
    // Remove --factory-startup when opening an existing .blend so standard startup doesn't interfere
    const fsIdx = fullArgs.indexOf("--factory-startup");
    if (fsIdx >= 0) fullArgs.splice(fsIdx, 1);
  }
  fullArgs.push("--python", BRIDGE_SCRIPT, "--", ...args);

  const proc = spawnSync(BLENDER_BIN, fullArgs, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return proc;
}

function parseBridgeJson(stdout) {
  const begin = stdout.indexOf("__STUDIO_JSON_BEGIN__");
  const end = stdout.indexOf("__STUDIO_JSON_END__");
  assert.ok(begin >= 0 && end > begin, `Missing __STUDIO_JSON__ markers in stdout:\n${stdout.slice(-1000)}`);
  const inner = stdout.slice(begin + "__STUDIO_JSON_BEGIN__".length, end).trim();
  return JSON.parse(inner);
}

function createSyntheticSceneBlend(blendPath) {
  const py = `
import bpy
bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
sc.frame_start = 1
sc.frame_end = 24
sc.render.fps = 24

bpy.ops.mesh.primitive_cube_add(size=0.6, location=(0.0, 0.0, 0.3))
cube = bpy.context.active_object
cube.name = "Mini_Cube"
mat = bpy.data.materials.new("Mat_Opaque")
mat.use_nodes = True
cube.data.materials.append(mat)

bpy.ops.object.light_add(type="AREA", location=(1.5, -1.5, 2.0))
light = bpy.context.active_object
light.name = "Key_Light"
light.data.energy = 120.0

for name, loc in [("Cam_01", (0.0, -3.0, 1.0)), ("Cam_02", (2.2, -2.2, 1.2))]:
    bpy.ops.object.camera_add(location=loc)
    cam = bpy.context.active_object
    cam.name = name

sc.camera = bpy.data.objects["Cam_01"]
bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(blendPath)})
`;
  const proc = spawnSync(BLENDER_BIN, ["--background", "--factory-startup", "--python-expr", py], {
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(proc.status, 0, `Synthetic blend creation failed:\n${proc.stderr || proc.stdout}`);
  assert.ok(fs.existsSync(blendPath));
}

test("Blender 5.3 CLI integration: inspect_scene, apply_modules, bake_modules, sync_beats, render_preview, batch_stills & /api/render/quick", async () => {
  assert.ok(fs.existsSync(BLENDER_BIN), `Blender binary not found at ${BLENDER_BIN}`);

  const ws = createIsolatedWorkspace({ copyConfigs: false, symlinkBlends: false, symlinkShots: false });
  try {
    // 1. Read-only inspect_scene on real gemini_study_v2_base.blend
    const v2Base = path.join(REPO_ROOT, "gemini_study_v2_base.blend");
    const v2OutJson = path.join(ws.tmpRoot, "inspect_v2.json");
    const inspProc = runBlenderBridge(
      ["--action", "inspect_scene", "--base-blend", v2Base, "--output", v2OutJson],
      v2Base
    );
    assert.equal(inspProc.status, 0, `inspect_scene failed:\n${inspProc.stderr}\n${inspProc.stdout}`);
    const inspJson = JSON.parse(fs.readFileSync(v2OutJson, "utf8"));
    assert.equal(inspJson.ok, true);
    assert.ok(inspJson.cameras.length > 0);
    assert.ok(inspJson.lights.length > 0);
    assert.ok(inspJson.objects.some((o) => o.modifiers?.some((m) => m.type === "FLUID" && m.fluid_type === "DOMAIN")));

    // 2. Create synthetic opaque mini_scene.blend in tmpRoot
    const miniBase = path.join(ws.tmpRoot, "mini_scene.blend");
    createSyntheticSceneBlend(miniBase);
    const workBlend = path.join(ws.tmpRoot, "studio", "work", "mini_scene", "working.blend");
    const cacheRoot = path.join(ws.tmpRoot, "studio", "work", "mini_scene", "caches");
    const renderDir = path.join(ws.tmpRoot, "renders", "studio", "mini_scene");
    fs.mkdirSync(path.dirname(workBlend), { recursive: true });
    fs.mkdirSync(renderDir, { recursive: true });

    // 3. Test auto engine on opaque base scene BEFORE applying refractive/volumetric modules -> eevee
    const opaqueOut = path.join(renderDir, "opaque_auto.png");
    const opaqueProc = runBlenderBridge(
      [
        "--action",
        "render_preview",
        "--base-blend",
        miniBase,
        "--work-blend",
        workBlend,
        "--mode",
        "beat_still",
        "--quality",
        "draft",
        "--engine",
        "auto",
        "--frame",
        "1",
        "--camera",
        "Cam_01",
        "--width",
        "320",
        "--height",
        "180",
        "--out-path",
        opaqueOut,
      ],
      miniBase
    );
    assert.equal(opaqueProc.status, 0, `opaque auto render failed:\n${opaqueProc.stderr}\n${opaqueProc.stdout}`);
    const opaqueRes = parseBridgeJson(opaqueProc.stdout);
    assert.equal(opaqueRes.ok, true);
    assert.equal(opaqueRes.auto_selected_engine, "eevee");
    assert.ok(opaqueRes.auto_reason && opaqueRes.auto_reason.length > 0);
    assert.ok(fs.existsSync(opaqueOut) && fs.statSync(opaqueOut).size > 0);

    // 4. apply_modules with volumetric_plasma, behavior_flicker, optics_borosilicate, and small mantaflow_domain+emitter
    const modulesDoc = {
      project: "mini_scene",
      modules: [
        {
          id: "mod_mini_domain",
          type: "mantaflow_domain",
          target_type: "object",
          target_name: "Mini_Domain",
          enabled: true,
          params: {
            resolution_max: 24,
            vorticity: 1.0,
            burning_rate: 1.2,
            dissolve_speed: 20,
            beta_buoyancy: 0.9,
            frame_start: 1,
            frame_end: 5,
            cache_dir: "cache_mini",
            domain_type: "GAS",
          },
        },
        {
          id: "mod_mini_emitter",
          type: "mantaflow_emitter",
          target_type: "object",
          target_name: "Mini_Emitter",
          enabled: true,
          params: { flow_type: "SMOKE", flow_behavior: "INFLOW", density: 1.0 },
        },
        {
          id: "mod_mini_plasma",
          type: "volumetric_plasma",
          target_type: "object",
          target_name: "Mini_Cube",
          enabled: true,
          params: { emission_power: 12.0, density: 0.08 },
        },
        {
          id: "mod_mini_glass",
          type: "optics_borosilicate",
          target_type: "material",
          target_name: "Mat_Mini_Glass",
          enabled: true,
          params: { ior: 1.47 },
        },
        {
          id: "mod_mini_flicker",
          type: "behavior_flicker",
          target_type: "object",
          target_name: "Mini_Cube",
          enabled: true,
          params: { target_property: "EmissionPower", frame_start: 1, frame_end: 24, amplitude: 0.2, frequency: 2.0 },
        },
      ],
    };

    const applyInput = path.join(ws.tmpRoot, "apply_input.json");
    fs.writeFileSync(
      applyInput,
      JSON.stringify({
        project: "mini_scene",
        work_blend: workBlend,
        base_blend: miniBase,
        cache_root: cacheRoot,
        modules: modulesDoc.modules,
      })
    );
    const applyProc = runBlenderBridge(["--action", "apply_modules", "--input", applyInput], miniBase);
    assert.equal(applyProc.status, 0, `apply_modules failed:\n${applyProc.stderr}\n${applyProc.stdout}`);
    const applyRes = parseBridgeJson(applyProc.stdout);
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.applied_modules.length, 5);
    assert.ok(fs.existsSync(workBlend));

    // 5. bake_modules on small mantaflow_domain -> .vdb files in tmpRoot cacheRoot & has_cache_baked_data === true
    const bakeInput = path.join(ws.tmpRoot, "bake_input.json");
    fs.writeFileSync(
      bakeInput,
      JSON.stringify({
        project: "mini_scene",
        work_blend: workBlend,
        base_blend: miniBase,
        cache_root: cacheRoot,
        module_ids: ["mod_mini_domain"],
        modules: modulesDoc.modules,
      })
    );
    const bakeProc = runBlenderBridge(["--action", "bake_modules", "--input", bakeInput], workBlend);
    assert.equal(bakeProc.status, 0, `bake_modules failed:\n${bakeProc.stderr}\n${bakeProc.stdout}`);
    const bakeRes = parseBridgeJson(bakeProc.stdout);
    assert.equal(bakeRes.ok, true);

    const inspectBaked = runBlenderBridge(["--action", "inspect_scene", "--work-blend", workBlend], workBlend);
    assert.equal(inspectBaked.status, 0);
    const bakedScene = parseBridgeJson(inspectBaked.stdout);
    const domObj = bakedScene.objects.find((o) => o.name === "Mini_Domain");
    assert.ok(domObj, "Mini_Domain missing after bake");
    const fluidMod = domObj.modifiers.find((m) => m.type === "FLUID" && m.fluid_type === "DOMAIN");
    assert.equal(fluidMod.domain_settings.has_cache_baked_data, true);
    assert.ok(
      fs.realpathSync(fluidMod.domain_settings.cache_directory).startsWith(fs.realpathSync(cacheRoot))
    );

    // Verify .vdb files exist strictly under cacheRoot
    let vdbCount = 0;
    const walkVdb = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walkVdb(p);
        else if (entry.name.endsWith(".vdb")) vdbCount += 1;
      }
    };
    walkVdb(cacheRoot);
    assert.ok(vdbCount > 0, "Expected at least one .vdb cache file");

    // 6. sync_beats -> verify Blender 5.3 layered actions (layers -> strip.channelbags), TRACK_TO & markers
    const beatsDoc = {
      schema_version: 1,
      project: "mini_scene",
      title: "Mini Scene Sequence",
      fps: 24,
      frame_start: 1,
      frame_end: 24,
      beats: [
        {
          id: "b1",
          order: 1,
          title: "Beat One",
          notes: "",
          frame_start: 1,
          frame_end: 12,
          preview_frame: 4,
          camera: "Cam_01",
          interpolation: "BEZIER",
          camera_motion: {
            start_loc: [0, -3.0, 1.0],
            end_loc: [0.4, -2.6, 1.1],
            target_start: [0, 0, 0.3],
            target_end: [0, 0, 0.3],
            focus_start: [0, 0, 0.3],
            focus_end: [0, 0, 0.3],
            lens_start_mm: 35,
            lens_end_mm: 42,
            fstop: 2.8,
            target_object: "Tgt_Cam_01",
            focus_object: "Focus_Cam_01",
            keyframes: [],
          },
          physics_cues: [
            { module_id: "mod_mini_flicker", cue_name: "flicker", frame_start: 2, frame_end: 10, intensity_start: 0, intensity_end: 1, easing: "BEZIER" },
          ],
        },
        {
          id: "b2",
          order: 2,
          title: "Beat Two",
          notes: "",
          frame_start: 13,
          frame_end: 24,
          preview_frame: 18,
          camera: "Cam_02",
          interpolation: "LINEAR",
          camera_motion: {
            start_loc: [2.2, -2.2, 1.2],
            end_loc: [1.8, -2.4, 1.4],
            target_start: [0, 0, 0.3],
            target_end: [0, 0, 0.3],
            focus_start: [0, 0, 0.3],
            focus_end: [0, 0, 0.3],
            lens_start_mm: 50,
            lens_end_mm: 50,
            fstop: 4.0,
            target_object: "Tgt_Cam_02",
            focus_object: "Focus_Cam_02",
            keyframes: [],
          },
          physics_cues: [],
        },
      ],
    };

    const syncInput = path.join(ws.tmpRoot, "sync_input.json");
    fs.writeFileSync(
      syncInput,
      JSON.stringify({ project: "mini_scene", work_blend: workBlend, base_blend: miniBase, beats_doc: beatsDoc, modules_doc: modulesDoc })
    );
    const syncProc = runBlenderBridge(["--action", "sync_beats", "--input", syncInput], workBlend);
    assert.equal(syncProc.status, 0, `sync_beats failed:\n${syncProc.stderr}\n${syncProc.stdout}`);
    const syncRes = parseBridgeJson(syncProc.stdout);
    assert.equal(syncRes.ok, true);

    // Verify Blender 5.3 layered actions & TRACK_TO in workBlend
    const verifyPy = `
import json, bpy
cam1 = bpy.data.objects["Cam_01"]
act = cam1.animation_data.action
has_bag = bool(act and len(act.layers) > 0 and len(act.layers[0].strips) > 0 and len(act.layers[0].strips[0].channelbags) > 0)
has_track = any(c.type == "TRACK_TO" and c.target is not None for c in cam1.constraints)
markers = [m.name for m in bpy.context.scene.timeline_markers]
print(json.dumps({"has_bag": has_bag, "has_track": has_track, "markers": markers}))
`;
    const verifyProc = spawnSync(BLENDER_BIN, ["--background", workBlend, "--python-expr", verifyPy], {
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(verifyProc.status, 0);
    const verifyLine = verifyProc.stdout.trim().split(/\r?\n/).find((l) => l.startsWith('{"has_bag"'));
    const vObj = JSON.parse(verifyLine);
    assert.equal(vObj.has_bag, true);
    assert.equal(vObj.has_track, true);
    assert.ok(vObj.markers.includes("b1") && vObj.markers.includes("b2"));

    // 7. render_preview checks: viewport, single-frame eevee still, auto->cycles (with volumetric/glass), beat-scoped eevee MP4
    const vpOut = path.join(renderDir, "vp_b1.png");
    const vpProc = runBlenderBridge(
      ["--action", "render_preview", "--work-blend", workBlend, "--mode", "viewport", "--frame", "4", "--camera", "Cam_01", "--width", "320", "--height", "180", "--out-path", vpOut],
      workBlend
    );
    assert.equal(vpProc.status, 0);
    assert.equal(parseBridgeJson(vpProc.stdout).engine, "workbench");
    assert.ok(fs.existsSync(vpOut) && fs.statSync(vpOut).size > 0);

    const eeveeStillOut = path.join(renderDir, "eevee_still_b1.png");
    const eeveeStillProc = runBlenderBridge(
      ["--action", "render_preview", "--work-blend", workBlend, "--mode", "beat_still", "--quality", "draft", "--engine", "eevee", "--frame", "4", "--camera", "Cam_01", "--width", "320", "--height", "180", "--samples", "4", "--out-path", eeveeStillOut],
      workBlend
    );
    assert.equal(eeveeStillProc.status, 0);
    assert.equal(parseBridgeJson(eeveeStillProc.stdout).engine, "eevee");
    assert.ok(fs.existsSync(eeveeStillOut) && fs.statSync(eeveeStillOut).size > 0);

    const autoCyclesInput = path.join(ws.tmpRoot, "auto_cycles_input.json");
    fs.writeFileSync(autoCyclesInput, JSON.stringify({ work_blend: workBlend, modules_doc: modulesDoc, beats_doc: beatsDoc }));
    const autoCyclesOut = path.join(renderDir, "auto_cycles_b1.png");
    const autoCyclesProc = runBlenderBridge(
      ["--action", "render_preview", "--input", autoCyclesInput, "--mode", "beat_still", "--quality", "draft", "--engine", "auto", "--beat-id", "b1", "--width", "320", "--height", "180", "--samples", "4", "--out-path", autoCyclesOut],
      workBlend
    );
    assert.equal(autoCyclesProc.status, 0);
    const autoCyclesRes = parseBridgeJson(autoCyclesProc.stdout);
    assert.equal(autoCyclesRes.auto_selected_engine, "cycles");
    assert.ok(autoCyclesRes.auto_reason.length > 0);
    assert.ok(fs.existsSync(autoCyclesOut) && fs.statSync(autoCyclesOut).size > 0);

    const beatMp4Out = path.join(renderDir, "beat_b1_eevee.mp4");
    const beatMp4Proc = runBlenderBridge(
      ["--action", "render_preview", "--work-blend", workBlend, "--mode", "eevee", "--quality", "draft", "--frame-start", "1", "--frame-end", "2", "--width", "320", "--height", "180", "--samples", "4", "--out-path", beatMp4Out],
      workBlend
    );
    assert.equal(beatMp4Proc.status, 0, `beat eevee mp4 failed:\n${beatMp4Proc.stderr}\n${beatMp4Proc.stdout}`);
    const beatMp4Res = parseBridgeJson(beatMp4Proc.stdout);
    assert.equal(beatMp4Res.engine, "eevee");
    assert.ok(fs.existsSync(beatMp4Out) && fs.statSync(beatMp4Out).size > 0);

    // 7b. Verify resolve_render_settings alignment: { mode: "eevee", quality: "draft" } -> "eevee" even with active optics_borosilicate,
    //     and { mode: "beat_still", quality: "draft" } -> "cycles" (matching beat-schema.mjs)
    const resolveProbePy = `
import json, sys
import bpy
sys.path.insert(0, ${JSON.stringify(path.dirname(BRIDGE_SCRIPT))})
import studio_bridge as sb
sc = bpy.context.scene
active_glass_mods = {"modules": [{"id": "g", "type": "optics_borosilicate", "enabled": True}]}
r_eevee = sb.resolve_render_settings(sc, {"mode": "eevee", "quality": "draft", "modules_doc": active_glass_mods})
r_still = sb.resolve_render_settings(sc, {"mode": "beat_still", "quality": "draft", "modules_doc": {"modules": []}})
r_vp = sb.resolve_render_settings(sc, {"mode": "viewport", "quality": "draft", "modules_doc": active_glass_mods})
print("__PROBE__" + json.dumps({"eevee": r_eevee, "beat_still": r_still, "viewport": r_vp}))
`;
    const resolveProbeProc = spawnSync(BLENDER_BIN, ["--background", "--factory-startup", "--python-expr", resolveProbePy], {
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(resolveProbeProc.status, 0, `resolve_render_settings probe failed:\n${resolveProbeProc.stderr}`);
    const probeLine = resolveProbeProc.stdout.split(/\r?\n/).find((l) => l.startsWith("__PROBE__"));
    assert.ok(probeLine, `Missing __PROBE__ output:\n${resolveProbeProc.stdout}`);
    const probeData = JSON.parse(probeLine.slice("__PROBE__".length));
    assert.equal(probeData.eevee.engine, "eevee");
    assert.equal(probeData.beat_still.engine, "cycles");
    assert.equal(probeData.viewport.engine, "workbench");

    // 7c. Disabled optics_borosilicate, disabled volumetric_plasma, and unlinked / zero-density ShaderNodeVolumePrincipled MUST select "eevee"
    const disabledBlend = path.join(ws.tmpRoot, "disabled_fx.blend");
    createSyntheticSceneBlend(disabledBlend);
    const disabledModsInput = path.join(ws.tmpRoot, "disabled_mods.json");
    fs.writeFileSync(
      disabledModsInput,
      JSON.stringify({
        project: "disabled_fx",
        work_blend: disabledBlend,
        base_blend: disabledBlend,
        modules: [
          {
            id: "mod_disabled_glass",
            type: "optics_borosilicate",
            target_type: "object",
            target_name: "Mini_Cube",
            enabled: false,
            params: { ior: 1.47 },
          },
          {
            id: "mod_disabled_plasma",
            type: "volumetric_plasma",
            target_type: "material",
            target_name: "Mat_Disabled_Plasma",
            enabled: false,
            params: { emission_power: 12.0, density: 0.12 },
          },
        ],
      })
    );
    const applyDisabledProc = runBlenderBridge(["--action", "apply_modules", "--input", disabledModsInput], disabledBlend);
    assert.equal(applyDisabledProc.status, 0, `apply disabled modules failed:\n${applyDisabledProc.stderr}\n${applyDisabledProc.stdout}`);

    // Also attach Mat_Disabled_Plasma and an unlinked/zero-density ShaderNodeVolumePrincipled to objects in disabledBlend
    const addZeroVolPy = `
import bpy
cube = bpy.data.objects["Mini_Cube"]
bpy.ops.mesh.primitive_cube_add(size=0.3, location=(1.0, 0.0, 0.3))
c2 = bpy.context.active_object
c2.name = "Plasma_Cube"
c2.data.materials.append(bpy.data.materials["Mat_Disabled_Plasma"])

bpy.ops.mesh.primitive_cube_add(size=0.3, location=(-1.0, 0.0, 0.3))
c3 = bpy.context.active_object
c3.name = "ZeroVol_Cube"
m_zv = bpy.data.materials.new("Mat_ZeroVol")
m_zv.use_nodes = True
nt = m_zv.node_tree
out = next(n for n in nt.nodes if n.bl_idname == "ShaderNodeOutputMaterial")
vp_unlinked = nt.nodes.new("ShaderNodeVolumePrincipled")
vp_unlinked.inputs["Density"].default_value = 0.8  # unlinked!
vp_linked_zero = nt.nodes.new("ShaderNodeVolumePrincipled")
vp_linked_zero.inputs["Density"].default_value = 0.0
vp_linked_zero.inputs["Emission Strength"].default_value = 0.0
vp_linked_zero.inputs["Blackbody Intensity"].default_value = 0.0
nt.links.new(vp_linked_zero.outputs["Volume"], out.inputs["Volume"])
c3.data.materials.append(m_zv)
bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(disabledBlend)})
`;
    const addZeroVolProc = spawnSync(BLENDER_BIN, ["--background", disabledBlend, "--python-expr", addZeroVolPy], {
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(addZeroVolProc.status, 0, `addZeroVolPy failed:\n${addZeroVolProc.stderr}`);

    const disabledAutoOut = path.join(renderDir, "disabled_auto_eevee.png");
    const disabledAutoProc = runBlenderBridge(
      [
        "--action",
        "render_preview",
        "--input",
        disabledModsInput,
        "--work-blend",
        disabledBlend,
        "--mode",
        "beat_still",
        "--quality",
        "draft",
        "--engine",
        "auto",
        "--frame",
        "1",
        "--camera",
        "Cam_01",
        "--width",
        "320",
        "--height",
        "180",
        "--samples",
        "4",
        "--out-path",
        disabledAutoOut,
      ],
      disabledBlend
    );
    assert.equal(disabledAutoProc.status, 0, `disabled auto render failed:\n${disabledAutoProc.stderr}\n${disabledAutoProc.stdout}`);
    const disabledAutoRes = parseBridgeJson(disabledAutoProc.stdout);
    assert.equal(disabledAutoRes.auto_selected_engine, "eevee");
    assert.equal(disabledAutoRes.engine, "eevee");
    assert.ok(fs.existsSync(disabledAutoOut) && fs.statSync(disabledAutoOut).size > 0);

    // 7d. batch_stills CLI --beat-id filtering & BEAT_NOT_FOUND enforcement
    const batchBeatInput = path.join(ws.tmpRoot, "batch_beat_id_input.json");
    const batchOutDir = path.join(renderDir, "batch_beat_id");
    fs.writeFileSync(
      batchBeatInput,
      JSON.stringify({
        project: "mini_scene",
        work_blend: workBlend,
        base_blend: miniBase,
        out_dir: batchOutDir,
        quality: "draft",
        engine: "eevee",
        width: 320,
        height: 180,
        samples: 4,
        beats_doc: beatsDoc,
        modules_doc: modulesDoc,
      })
    );
    const batchMissingProc = runBlenderBridge(
      ["--action", "batch_stills", "--input", batchBeatInput, "--beat-id", "nonexistent_beat"],
      workBlend
    );
    assert.equal(batchMissingProc.status, 1);
    const batchMissingRes = parseBridgeJson(batchMissingProc.stdout);
    assert.equal(batchMissingRes.ok, false);
    assert.equal(batchMissingRes.code, "BEAT_NOT_FOUND");

    const batchEmptyBeatsInput = path.join(ws.tmpRoot, "batch_empty_beats.json");
    fs.writeFileSync(
      batchEmptyBeatsInput,
      JSON.stringify({
        project: "mini_scene",
        work_blend: workBlend,
        base_blend: miniBase,
        out_dir: batchOutDir,
        beats_doc: { schema_version: 1, project: "mini_scene", fps: 24, frame_start: 1, frame_end: 24, beats: [] },
      })
    );
    const batchEmptyMissingProc = runBlenderBridge(
      ["--action", "batch_stills", "--input", batchEmptyBeatsInput, "--beat-id", "nonexistent_beat"],
      workBlend
    );
    assert.equal(batchEmptyMissingProc.status, 1);
    assert.equal(parseBridgeJson(batchEmptyMissingProc.stdout).code, "BEAT_NOT_FOUND");

    const batchSingleProc = runBlenderBridge(
      ["--action", "batch_stills", "--input", batchBeatInput, "--beat-id", "b2"],
      workBlend
    );
    assert.equal(batchSingleProc.status, 0, `batch_stills --beat-id b2 failed:\n${batchSingleProc.stderr}\n${batchSingleProc.stdout}`);
    const batchSingleRes = parseBridgeJson(batchSingleProc.stdout);
    assert.equal(batchSingleRes.ok, true);
    assert.equal(batchSingleRes.rendered_count, 1);
    assert.equal(batchSingleRes.rendered[0].beat_id, "b2");
    assert.ok(fs.existsSync(batchSingleRes.rendered[0].out_path));

    // 8. batch_stills across 2 beats in one Blender invocation; verify work_blend NOT mutated
    const workHashBefore = sha256File(workBlend);
    const workMtimeBefore = fs.statSync(workBlend).mtimeMs;
    const batchInput = path.join(ws.tmpRoot, "batch_input.json");
    const batchOut1 = path.join(renderDir, "batch_b1.png");
    const batchOut2 = path.join(renderDir, "batch_b2.png");
    fs.writeFileSync(
      batchInput,
      JSON.stringify({
        project: "mini_scene",
        work_blend: workBlend,
        base_blend: miniBase,
        quality: "draft",
        engine: "eevee",
        width: 320,
        height: 180,
        samples: 4,
        beats_doc: beatsDoc,
        modules_doc: modulesDoc,
        targets: [
          { beat_id: "b1", frame: 4, camera: "Cam_01", out_path: batchOut1 },
          { beat_id: "b2", frame: 18, camera: "Cam_02", out_path: batchOut2 },
        ],
      })
    );
    const batchProc = runBlenderBridge(["--action", "batch_stills", "--input", batchInput], workBlend);
    assert.equal(batchProc.status, 0, `batch_stills failed:\n${batchProc.stderr}\n${batchProc.stdout}`);
    const batchRes = parseBridgeJson(batchProc.stdout);
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.rendered_count, 2);
    assert.equal(batchRes.persistent_data, true);
    assert.ok(fs.existsSync(batchOut1) && fs.statSync(batchOut1).size > 0);
    assert.ok(fs.existsSync(batchOut2) && fs.statSync(batchOut2).size > 0);
    assert.equal(sha256File(workBlend), workHashBefore);
    assert.equal(fs.statSync(workBlend).mtimeMs, workMtimeBefore);

    // 9. Full POST /api/render/quick HTTP + SSE round-trip against isolated startServer with real Blender!
    const cfgPath = path.join(ws.tmpRoot, "studio", "configs", "mini_scene.studio.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ project: "mini_scene", modules: modulesDoc.modules, beats_doc: beatsDoc }, null, 2));

    let realSpawnCount = 0;
    const countingSpawn = (cmd, args, opts) => {
      realSpawnCount += 1;
      return spawn(cmd, args, opts);
    };
    const srv = await startIsolatedStudio(ws.tmpRoot, { spawnFn: countingSpawn });
    const sse = await connectSseClient(`${srv.url}/api/events?project=mini_scene`, 10000);
    try {
      // 9a. 1st quick render -> renders both dirty beats
      const r1 = await fetch(`${srv.url}/api/render/quick`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: "mini_scene", quality: "draft", engine: "eevee", width: 320, height: 180, samples: 4 }),
      });
      const j1 = await r1.json();
      assert.equal(r1.status, 202);
      assert.deepEqual(j1.dirty_beats, ["b1", "b2"]);
      const fin1 = await sse.waitForEvent((e) => e.event === "job_finished" && e.data.id === j1.job.id, 60000);
      assert.equal(fin1.data.status, "completed");
      assert.equal(realSpawnCount, 1);

      // 9b. 2nd quick render -> skipped immediately (0 Blender spawns!)
      const r2 = await fetch(`${srv.url}/api/render/quick`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: "mini_scene", quality: "draft", engine: "eevee", width: 320, height: 180, samples: 4 }),
      });
      const j2 = await r2.json();
      assert.equal(r2.status, 200);
      assert.equal(j2.skipped, true);
      assert.equal(j2.cached, true);
      assert.deepEqual(j2.skipped_beats, ["b1", "b2"]);
      assert.equal(realSpawnCount, 1);
      await sse.waitForEvent((e) => e.event === "job_skipped" && e.data.id === j2.job.id, 5000);

      // 9c. Edit 1 beat -> quick render runs ONLY for b2
      const updatedBeats = structuredClone(beatsDoc);
      updatedBeats.beats[1].camera_motion.end_loc = [1.5, -2.1, 1.6];
      const putRes = await fetch(`${srv.url}/api/beats?project=mini_scene`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updatedBeats),
      });
      assert.equal(putRes.status, 200);

      const r3 = await fetch(`${srv.url}/api/render/quick`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: "mini_scene", quality: "draft", engine: "eevee", width: 320, height: 180, samples: 4 }),
      });
      const j3 = await r3.json();
      assert.equal(r3.status, 202);
      assert.deepEqual(j3.dirty_beats, ["b2"]);
      assert.deepEqual(j3.skipped_beats, ["b1"]);
      const fin3 = await sse.waitForEvent((e) => e.event === "job_finished" && e.data.id === j3.job.id, 60000);
      assert.equal(fin3.data.status, "completed");
      assert.equal(realSpawnCount, 2);
    } finally {
      await sse.close();
      await stopIsolatedStudio(srv);
    }
  } finally {
    ws.cleanup();
  }
});
