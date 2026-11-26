import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { getProjectById } from "../lib/projects.mjs";
import { loadProjectModules, saveProjectModules } from "../lib/module-catalog.mjs";
import {
  VALID_RENDER_ENGINES,
  VALID_RENDER_MODES,
  VALID_RENDER_QUALITIES,
  applyLegacySequencePut,
  buildQuickRenderPayload,
  buildRenderPreviewPayload,
  importLegacySequence,
  loadProjectBeats,
  resolveAutoEngine,
  saveProjectBeats,
  toLegacySequenceView,
  validateBeatsDoc,
} from "../lib/beat-schema.mjs";
import {
  buildPresetKey,
  computeBeatContentHash,
  computeBeatRenderHash,
  computeFreshness,
  hashSingleBeat,
  isBeatRenderClean,
  markApplied,
  markBaked,
  markBeatsRendered,
  markBeatsSynced,
  markRendered,
  readFreshness,
  sha256Json,
} from "../lib/staleness.mjs";
import { REPO_ROOT, TINY_PNG_BYTES, createIsolatedWorkspace } from "./helpers/test-env.mjs";

test("beat-schema.mjs: importLegacySequence adapts all 4 shots/*.json dialects cleanly", () => {
  const cases = [
    { rel: "shots/gemini_promo_v2_sequence.json", project: "gemini_study_v2", minBeats: 7 },
    { rel: "shots/gemini_promo_sequence.json", project: "gemini_study", minBeats: 7 },
    { rel: "shots/ignition_sequence.json", project: "dark_lab", minBeats: 9 },
    { rel: "shots/shot_list.json", project: "emission_spectra_multicam", minBeats: 6 },
  ];

  for (const tc of cases) {
    const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, tc.rel), "utf8"));
    const beatsDoc = importLegacySequence(raw, tc.project);
    assert.equal(beatsDoc.schema_version, 1);
    assert.equal(beatsDoc.project, tc.project);
    assert.ok(beatsDoc.beats.length >= tc.minBeats, `${tc.rel} expected >= ${tc.minBeats} beats`);

    const v = validateBeatsDoc(beatsDoc, { projectId: tc.project });
    assert.equal(v.ok, true, `${tc.rel} failed validateBeatsDoc: ${v.error}`);

    // Legacy round-trip view & PUT adapter
    const legacyView = toLegacySequenceView(beatsDoc);
    assert.equal(legacyView.shots.length, beatsDoc.beats.length);
    const updated = applyLegacySequencePut(legacyView, beatsDoc, tc.project);
    assert.equal(updated.beats.length, beatsDoc.beats.length);
  }
});

test("beat-schema.mjs: physics_cues[].module_id cross-check, validations, strict on-disk configs, and corrupt 500", () => {
  const ws = createIsolatedWorkspace({ copyConfigs: true });
  try {
    // All 3 on-disk studio configs pass loadProjectBeats({ strictModules: true })
    for (const id of ["gemini_study_v2", "gemini_study", "dark_lab"]) {
      const proj = getProjectById(ws.tmpRoot, id);
      const beatsDoc = loadProjectBeats(proj, { strictModules: true });
      assert.ok(beatsDoc.beats.length >= 7);
    }

    // Known module check: empty module_id with cue_name allowed, unknown non-empty module_id rejected
    const baseDoc = loadProjectBeats(getProjectById(ws.tmpRoot, "gemini_study_v2"));
    const known = new Set(loadProjectModules(getProjectById(ws.tmpRoot, "gemini_study_v2")).modules.map((m) => m.id));

    const withEmptyMod = structuredClone(baseDoc);
    withEmptyMod.beats[0].physics_cues = [
      { cue_name: "card_rewrite", module_id: "", frame_start: 10, frame_end: 20, intensity_start: 0, intensity_end: 1, easing: "BEZIER" },
    ];
    assert.equal(validateBeatsDoc(withEmptyMod, { knownModuleIds: known }).ok, true);

    const withUnknownMod = structuredClone(baseDoc);
    withUnknownMod.beats[0].physics_cues = [
      { cue_name: "bad", module_id: "nonexistent_mod_id", frame_start: 10, frame_end: 20, intensity_start: 0, intensity_end: 1, easing: "BEZIER" },
    ];
    const badRes = validateBeatsDoc(withUnknownMod, { knownModuleIds: known });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.code, "VALIDATION_ERROR");

    // Bad lens_mm, fstop, preview_frame, duplicate beat id
    const badLens = structuredClone(baseDoc);
    badLens.beats[0].camera_motion.lens_start_mm = 2; // < 8
    assert.equal(validateBeatsDoc(badLens).ok, false);

    const badFstop = structuredClone(baseDoc);
    badFstop.beats[0].camera_motion.fstop = 0.2; // < 0.7
    assert.equal(validateBeatsDoc(badFstop).ok, false);

    const badPreview = structuredClone(baseDoc);
    badPreview.beats[0].preview_frame = badPreview.beats[0].frame_end + 50;
    assert.equal(validateBeatsDoc(badPreview).ok, false);

    const dupBeat = structuredClone(baseDoc);
    dupBeat.beats[1].id = dupBeat.beats[0].id;
    assert.equal(validateBeatsDoc(dupBeat).ok, false);

    // Corrupt cfg.beats_doc throws 500 INVALID_BEATS_CONFIG
    const proj = getProjectById(ws.tmpRoot, "gemini_study_v2");
    const cfg = JSON.parse(fs.readFileSync(proj.configPath, "utf8"));
    cfg.beats_doc = { project: proj.id, beats: "not-an-array" };
    fs.writeFileSync(proj.configPath, JSON.stringify(cfg, null, 2));

    assert.throws(
      () => loadProjectBeats(proj, { strictModules: true }),
      (err) => err.statusCode === 500 && err.code === "INVALID_BEATS_CONFIG"
    );
  } finally {
    ws.cleanup();
  }
});

test("beat-schema.mjs: buildRenderPreviewPayload, buildQuickRenderPayload & resolveAutoEngine", () => {
  const ws = createIsolatedWorkspace({ copyConfigs: true });
  try {
    assert.deepEqual(VALID_RENDER_MODES, ["viewport", "beat_still", "eevee", "cycles_final"]);
    assert.deepEqual(VALID_RENDER_QUALITIES, ["viewport", "draft", "lookdev", "final"]);
    assert.deepEqual(VALID_RENDER_ENGINES, ["auto", "workbench", "eevee", "cycles"]);

    const projV2 = getProjectById(ws.tmpRoot, "gemini_study_v2");
    const beatsV2 = loadProjectBeats(projV2);
    const modsV2 = loadProjectModules(projV2);
    const firstBeat = beatsV2.beats[0];

    // Default beat_still preserves exact beat_<id>_f<frame>.png naming
    const stillPlan = buildRenderPreviewPayload(projV2, { mode: "beat_still", beat_id: firstBeat.id }, beatsV2, modsV2);
    assert.equal(path.basename(stillPlan.outPath), `beat_${firstBeat.id}_f${stillPlan.frame}.png`);
    assert.equal(stillPlan.payload.quality, undefined);
    assert.equal(stillPlan.payload.engine, undefined);

    // Draft beat_still gets draft-scoped filename and pins payload.engine === "cycles" when engine omitted
    const draftPlan = buildRenderPreviewPayload(projV2, { mode: "beat_still", beat_id: firstBeat.id, quality: "draft" }, beatsV2, modsV2);
    assert.equal(path.basename(draftPlan.outPath), `beat_${firstBeat.id}_draft_f${draftPlan.frame}.png`);
    assert.equal(draftPlan.engine, "cycles");
    assert.equal(draftPlan.payload.quality, "draft");
    assert.equal(draftPlan.payload.engine, "cycles");

    // mode: "eevee" + quality: "draft" without engine resolves to "eevee" and sets payload.engine === "eevee" even with optics_borosilicate active
    const eeveeDraftPlan = buildRenderPreviewPayload(projV2, { mode: "eevee", quality: "draft", beat_id: firstBeat.id }, beatsV2, modsV2);
    assert.equal(eeveeDraftPlan.engine, "eevee");
    assert.equal(eeveeDraftPlan.payload.quality, "draft");
    assert.equal(eeveeDraftPlan.payload.engine, "eevee");

    // mode: "viewport" + quality: "draft" without engine resolves to "workbench" and sets payload.engine === "workbench"
    const viewportDraftPlan = buildRenderPreviewPayload(projV2, { mode: "viewport", quality: "draft", beat_id: firstBeat.id }, beatsV2, modsV2);
    assert.equal(viewportDraftPlan.engine, "workbench");
    assert.equal(viewportDraftPlan.payload.engine, "workbench");

    // mode: "cycles_final" + quality: "draft" without engine resolves to "cycles" and sets payload.engine === "cycles"
    const cyclesDraftPlan = buildRenderPreviewPayload(projV2, { mode: "cycles_final", quality: "draft", beat_id: firstBeat.id }, beatsV2, modsV2);
    assert.equal(cyclesDraftPlan.engine, "cycles");
    assert.equal(cyclesDraftPlan.payload.engine, "cycles");

    // Beat-scoped MP4 vs full-sequence MP4
    const beatEevee = buildRenderPreviewPayload(projV2, { mode: "eevee", beat_id: firstBeat.id }, beatsV2, modsV2);
    assert.equal(path.basename(beatEevee.outPath), `beat_${firstBeat.id}_eevee.mp4`);
    assert.equal(beatEevee.payload.frame_start, firstBeat.frame_start);
    assert.equal(beatEevee.payload.frame_end, firstBeat.frame_end);

    const fullEevee = buildRenderPreviewPayload(projV2, { mode: "eevee" }, beatsV2, modsV2);
    assert.equal(path.basename(fullEevee.outPath), "preview_eevee.mp4");
    assert.equal(fullEevee.payload.frame_start, beatsV2.frame_start);
    assert.equal(fullEevee.payload.frame_end, beatsV2.frame_end);

    const fullCycles = buildRenderPreviewPayload(projV2, { mode: "cycles_final" }, beatsV2, modsV2);
    assert.equal(path.basename(fullCycles.outPath), "final_cycles.mp4");

    // resolveAutoEngine selects cycles when glass/volumetric/mantaflow active, eevee otherwise
    assert.equal(resolveAutoEngine(modsV2, "draft").engine, "cycles");
    assert.equal(resolveAutoEngine(modsV2, "viewport").engine, "workbench");
    assert.equal(resolveAutoEngine({ modules: [] }, "draft").engine, "eevee");
    assert.equal(resolveAutoEngine({ modules: [] }, "final").engine, "cycles");

    // buildQuickRenderPayload
    const qPlan = buildQuickRenderPayload(projV2, { quality: "draft", engine: "auto", beat_ids: [firstBeat.id] }, beatsV2, modsV2);
    assert.equal(qPlan.targets.length, 1);
    assert.equal(qPlan.autoEngine.engine, "cycles");
    assert.throws(
      () => buildQuickRenderPayload(projV2, { beat_ids: ["missing_beat"] }, beatsV2, modsV2),
      (err) => err.statusCode === 400 && err.code === "VALIDATION_ERROR"
    );
  } finally {
    ws.cleanup();
  }
});

test("staleness.mjs: key-order invariance, partial apply/bake isolation, per-beat hashing & T3-12 invariant", () => {
  const ws = createIsolatedWorkspace({ copyConfigs: true });
  try {
    assert.equal(sha256Json({ b: 2, a: { y: 1, x: 0 } }), sha256Json({ a: { x: 0, y: 1 }, b: 2 }));

    const proj = getProjectById(ws.tmpRoot, "gemini_study_v2");
    fs.mkdirSync(proj.workDir, { recursive: true });
    fs.writeFileSync(proj.workingBlend, "WORK-BLEND");

    const modsDoc = loadProjectModules(proj);
    const beatsDoc = loadProjectBeats(proj);

    // Partial apply: only first module applied -> modules_dirty must stay true
    markApplied(proj, modsDoc, [modsDoc.modules[0].id]);
    let fresh = computeFreshness(proj, { modulesDoc: modsDoc, beatsDoc });
    assert.equal(fresh.modules_dirty, true);

    // Full apply + bake + sync + render -> stale: false
    markApplied(proj, modsDoc);
    const bakedMods = structuredClone(modsDoc);
    for (const m of bakedMods.modules) {
      if (m.type === "mantaflow_domain" || m.type === "mantaflow_emitter") {
        m.bake_status = "baked";
      }
    }
    markApplied(proj, bakedMods);
    markBaked(proj, bakedMods);
    markBeatsSynced(proj, beatsDoc);

    const fullOut = path.join(proj.renderDir, "preview_eevee.mp4");
    fs.mkdirSync(proj.renderDir, { recursive: true });
    fs.writeFileSync(fullOut, Buffer.from("MP4"));
    markRendered(proj, { modulesDoc: bakedMods, beatsDoc, mode: "eevee", outPath: fullOut, url: "/renders/studio/gemini_study_v2/preview_eevee.mp4" });

    fresh = computeFreshness(proj, { modulesDoc: bakedMods, beatsDoc });
    assert.equal(fresh.modules_dirty, false);
    assert.equal(fresh.bake_dirty, false);
    assert.equal(fresh.beats_dirty, false);
    assert.equal(fresh.renders_stale, false);
    assert.equal(fresh.stale, false);

    // Per-beat render caching & preset isolation
    const b1 = beatsDoc.beats[0];
    const b2 = beatsDoc.beats[1];
    const draftPreset = { mode: "beat_still", quality: "draft", engine: "auto", frame: b1.preview_frame, camera: b1.camera };
    const lookdevPreset = { mode: "beat_still", quality: "lookdev", engine: "auto", frame: b1.preview_frame, camera: b1.camera };

    assert.equal(isBeatRenderClean(proj, { beat: b1, beatsDoc, modulesDoc: bakedMods, preset: draftPreset }).clean, false);

    const b1Out = path.join(proj.renderDir, `beat_${b1.id}_draft_f${b1.preview_frame}.png`);
    const b2Out = path.join(proj.renderDir, `beat_${b2.id}_draft_f${b2.preview_frame}.png`);
    fs.writeFileSync(b1Out, TINY_PNG_BYTES);
    fs.writeFileSync(b2Out, TINY_PNG_BYTES);

    const curFresh = readFreshness(proj);
    markBeatsRendered(proj, {
      modulesDoc: bakedMods,
      beatsDoc,
      entries: [
        {
          beat_id: b1.id,
          preset_key: buildPresetKey(draftPreset),
          mode: "beat_still",
          quality: "draft",
          engine: "auto",
          frame: b1.preview_frame,
          camera: b1.camera,
          out_path: b1Out,
          content_hash: computeBeatContentHash(b1, { beatsDoc, modulesDoc: bakedMods, fresh: curFresh }),
          state_hash: computeBeatRenderHash(b1, { beatsDoc, modulesDoc: bakedMods, fresh: curFresh, preset: draftPreset }),
        },
        {
          beat_id: b2.id,
          preset_key: buildPresetKey({ ...draftPreset, frame: b2.preview_frame, camera: b2.camera }),
          mode: "beat_still",
          quality: "draft",
          engine: "auto",
          frame: b2.preview_frame,
          camera: b2.camera,
          out_path: b2Out,
          content_hash: computeBeatContentHash(b2, { beatsDoc, modulesDoc: bakedMods, fresh: curFresh }),
          state_hash: computeBeatRenderHash(b2, { beatsDoc, modulesDoc: bakedMods, fresh: curFresh, preset: { ...draftPreset, frame: b2.preview_frame, camera: b2.camera } }),
        },
      ],
    });

    assert.equal(isBeatRenderClean(proj, { beat: b1, beatsDoc, modulesDoc: bakedMods, preset: draftPreset }).clean, true);
    // Different quality preset is NOT clean
    assert.equal(isBeatRenderClean(proj, { beat: b1, beatsDoc, modulesDoc: bakedMods, preset: lookdevPreset }).clean, false);

    // Edit b2 camera motion -> b1 stays clean, b2 becomes dirty
    const editedBeats = structuredClone(beatsDoc);
    editedBeats.beats[1].camera_motion.end_loc = [9.9, -9.9, 4.2];
    saveProjectBeats(proj, editedBeats, { rootDir: ws.tmpRoot });
    assert.equal(isBeatRenderClean(proj, { beat: editedBeats.beats[0], beatsDoc: editedBeats, modulesDoc: bakedMods, preset: draftPreset }).clean, true);
    assert.equal(isBeatRenderClean(proj, { beat: editedBeats.beats[1], beatsDoc: editedBeats, modulesDoc: bakedMods, preset: { ...draftPreset, frame: b2.preview_frame, camera: b2.camera } }).clean, false);

    // Missing output file flips b1 dirty
    fs.rmSync(b1Out);
    const missingCheck = isBeatRenderClean(proj, { beat: editedBeats.beats[0], beatsDoc: editedBeats, modulesDoc: bakedMods, preset: draftPreset });
    assert.equal(missingCheck.clean, false);
    assert.equal(missingCheck.reason, "output_missing");

    // T3-12 invariant: editing ONLY beat.title must flip global renders_stale === true
    const titleBeats = structuredClone(beatsDoc);
    titleBeats.beats[0].title = "Updated Title for T3-12";
    markBeatsSynced(proj, titleBeats);
    const t312Fresh = computeFreshness(proj, { modulesDoc: bakedMods, beatsDoc: titleBeats });
    assert.equal(t312Fresh.renders_stale, true);
    // While hashSingleBeat excludes title so per-beat geometry/motion hash stays identical
    assert.equal(hashSingleBeat(titleBeats.beats[0], titleBeats), hashSingleBeat(beatsDoc.beats[0], beatsDoc));
  } finally {
    ws.cleanup();
  }
});

test("saveProjectModules: detaches orphaned physics_cues[].module_id while keeping validateBeatsDoc strict", () => {
  const ws = createIsolatedWorkspace({ copyConfigs: true });
  try {
    const proj = getProjectById(ws.tmpRoot, "gemini_study_v2");
    const initialBeats = loadProjectBeats(proj, { strictModules: true });
    assert.ok(initialBeats.beats.some((b) => (b.physics_cues || []).some((c) => c.module_id === "mod_argon_plasma")));

    // Add a cue with empty cue_name-like scenario? Check cue_name preservation and fallback
    const seededBeats = structuredClone(initialBeats);
    seededBeats.beats[0].physics_cues = [
      {
        module_id: "mod_argon_plasma",
        cue_name: "argon_cue_keep_name",
        frame_start: 1,
        frame_end: 12,
        intensity_start: 0,
        intensity_end: 1,
        easing: "BEZIER",
      },
    ];
    const initialKnown = new Set(loadProjectModules(proj).modules.map((m) => m.id));
    saveProjectBeats(proj, seededBeats, { rootDir: ws.tmpRoot, knownModuleIds: initialKnown });

    // Replace project modules with only one unrelated module (T1-F10-05 pattern)
    const replacementMod = {
      id: "mod_ui_cue",
      type: "behavior_flicker",
      label: "Argon Flicker Cue",
      target_type: "object",
      target_name: "Argon_Light",
      enabled: true,
      params: { target_object: "Argon_Light", target_property: "energy" },
    };
    saveProjectModules(proj, { project: proj.id, modules: [replacementMod] }, { rootDir: ws.tmpRoot });

    // Persisted beats_doc passes strict module loading and detaches orphaned cues
    const reconciled = loadProjectBeats(proj, { strictModules: true });
    const beat0Cue = reconciled.beats[0].physics_cues[0];
    assert.equal(beat0Cue.module_id, "");
    assert.equal(beat0Cue.cue_name, "argon_cue_keep_name");

    for (const beat of reconciled.beats) {
      for (const cue of beat.physics_cues || []) {
        assert.ok(
          cue.module_id === "" || cue.module_id === "mod_ui_cue",
          `Unexpected dangling module_id '${cue.module_id}' in beat '${beat.id}'`,
        );
        assert.ok(cue.cue_name && cue.cue_name.length > 0, "Detached cue must retain non-empty cue_name");
      }
    }

    // Saving reconciled beats_doc back with strict knownModuleIds succeeds
    const nextKnown = new Set(["mod_ui_cue"]);
    const savedReconciled = saveProjectBeats(proj, reconciled, { rootDir: ws.tmpRoot, knownModuleIds: nextKnown });
    assert.equal(savedReconciled.beats.length, reconciled.beats.length);

    // Explicit unknown non-empty module_id is still strictly rejected (T2-F9-04 invariant)
    const invalidExplicit = structuredClone(reconciled);
    invalidExplicit.beats[0].physics_cues.push({
      module_id: "unknown_module_xyz",
      cue_name: "invalid_explicit",
      frame_start: 1,
      frame_end: 10,
      intensity_start: 0,
      intensity_end: 1,
      easing: "BEZIER",
    });
    const invalidCheck = validateBeatsDoc(invalidExplicit, { knownModuleIds: nextKnown });
    assert.equal(invalidCheck.ok, false);
    assert.equal(invalidCheck.code, "VALIDATION_ERROR");
  } finally {
    ws.cleanup();
  }
});
