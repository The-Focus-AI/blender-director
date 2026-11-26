import fs from "node:fs";
import path from "node:path";
import { assertWritablePath } from "./projects.mjs";
import { loadProjectModules, loadStudioConfig, saveStudioConfig } from "./module-catalog.mjs";

const VALID_INTERP = ["BEZIER", "LINEAR", "CONSTANT"];
const VALID_EASING = ["BEZIER", "LINEAR", "CONSTANT", "EASE_IN_OUT"];
export const VALID_RENDER_MODES = ["viewport", "beat_still", "eevee", "cycles_final"];
export const VALID_RENDER_QUALITIES = ["viewport", "draft", "lookdev", "final"];
export const VALID_RENDER_ENGINES = ["auto", "workbench", "eevee", "cycles"];

const AUTO_CYCLES_MODULE_TYPES = new Set([
  "optics_borosilicate",
  "volumetric_plasma",
  "mantaflow_domain",
]);

export function resolveAutoEngine(modulesDoc = null, quality = "draft") {
  const q = String(quality || "draft").toLowerCase();
  if (q === "viewport") {
    return {
      engine: "workbench",
      blender_engine: "BLENDER_WORKBENCH",
      reason: "Viewport quality selects BLENDER_WORKBENCH",
    };
  }
  if (q === "final") {
    return {
      engine: "cycles",
      blender_engine: "CYCLES",
      reason: "Final quality selects Cycles Metal GPU",
    };
  }
  const modules = Array.isArray(modulesDoc?.modules) ? modulesDoc.modules : [];
  const activeReasons = modules
    .filter((m) => m && m.enabled !== false && AUTO_CYCLES_MODULE_TYPES.has(m.type))
    .map((m) => `${m.type}:${m.id}`);
  if (activeReasons.length > 0) {
    return {
      engine: "cycles",
      blender_engine: "CYCLES",
      reason: `Active refractive/volumetric modules (${activeReasons.join(", ")}) require Cycles Metal GPU`,
    };
  }
  return {
    engine: "eevee",
    blender_engine: "BLENDER_EEVEE",
    reason: "No active volumetric/refractive modules; fast BLENDER_EEVEE selected",
  };
}

const CUE_TO_MODULE_ID = {
  argon_on: "mod_argon_plasma",
  argon_glitch: "mod_argon_plasma",
  argon_pop: "mod_argon_smoke_domain",
  turret_swap: "mod_turret_pivot",
  carbon_on: "mod_carbon_plume_scroll",
  hydrogen_on: "mod_hydrogen_plasma",
  neon_on: "mod_neon_plasma",
  methane_on: "mod_methane_flicker",
};

const PROJECT_CUE_TO_MODULE_ID = {
  gemini_study: {
    argon_on: "mod_v1_argon_flicker",
    argon_glitch: "mod_v1_argon_flicker",
    turret_swap: "mod_v1_turret_pivot",
  },
  dark_lab: {
    methane_on: "mod_methane_flicker",
    argon_on: "mod_argon_power_ramp",
  },
};

function resolveCueModuleId(cueName, projectId, knownSet = null) {
  const projMap = PROJECT_CUE_TO_MODULE_ID[projectId];
  const candidate = (projMap ? projMap[cueName] : CUE_TO_MODULE_ID[cueName]) || "";
  if (!candidate) return "";
  if (knownSet && !knownSet.has(candidate)) return "";
  return candidate;
}

function isFiniteVec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n));
}

function roundVec3(v) {
  return [Number(v[0]), Number(v[1]), Number(v[2])];
}

function slugify(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {
    // ignore
  }
  return fallback;
}

export function importLegacySequence(seq, projectId, manifest = null, knownModuleIds = null) {
  const knownSet =
    knownModuleIds instanceof Set
      ? knownModuleIds
      : Array.isArray(knownModuleIds)
      ? new Set(knownModuleIds)
      : null;

  if (!seq || typeof seq !== "object") {
    return {
      schema_version: 1,
      project: projectId,
      title: `${projectId} Studio Sequence`,
      fps: 24,
      frame_start: 1,
      frame_end: 240,
      beats: [],
      cue_defs: {},
      rim_light_energy: null,
    };
  }

  // Already canonical v1 doc?
  if (seq.schema_version === 1 && Array.isArray(seq.beats)) {
    const validated = validateBeatsDoc({ ...seq, project: seq.project || projectId }, { projectId, knownModuleIds: knownSet });
    if (validated.ok) return validated.value;
  }

  const fps = Math.max(1, Math.round(Number(seq.fps || 24)));
  const frameStart = Math.max(1, Math.round(Number(seq.frame_start || 1)));
  const frameEnd = Math.max(frameStart, Math.round(Number(seq.frame_end || 672)));
  const title = seq.title || `${projectId} Sequence`;
  const rawCues = seq.cues && typeof seq.cues === "object" ? seq.cues : {};
  const storyboardFrames = Array.isArray(seq.storyboard_frames) ? seq.storyboard_frames : [];
  const manifestShots = Array.isArray(manifest?.shots) ? manifest.shots : [];
  const rawShots = Array.isArray(seq.shots) ? seq.shots : [];

  const normalizedCueTriggers = Object.entries(rawCues).map(([cueName, val]) => {
    if (typeof val === "number") {
      return {
        cue_name: cueName,
        module_id: resolveCueModuleId(cueName, projectId, knownSet),
        frame_start: Math.max(1, Math.round(val)),
        frame_end: Math.min(frameEnd, Math.max(1, Math.round(val)) + 14),
        intensity_start: 0.0,
        intensity_end: 1.0,
        easing: "BEZIER",
      };
    }
    const keys = Array.isArray(val?.keys) ? val.keys : [];
    const onsetIdx = keys.findIndex(([, v]) => Number(v) > 0.05);
    const onset = onsetIdx >= 0 ? keys[onsetIdx] : keys[1] || keys[0] || [1, 0];
    const peak = keys.find(([, v], idx) => idx >= Math.max(0, onsetIdx) && Number(v) >= 0.99) || onset;
    const fStart = Math.max(1, Math.round(Number(onset[0] || 1)));
    const fEnd = Math.max(fStart, Math.round(Number(peak[0] || fStart + 12)));
    return {
      cue_name: cueName,
      module_id: resolveCueModuleId(cueName, projectId, knownSet),
      frame_start: fStart,
      frame_end: Math.min(frameEnd, fEnd),
      intensity_start: 0.0,
      intensity_end: 1.0,
      easing: VALID_EASING.includes(val?.interp) ? val.interp : "BEZIER",
    };
  });

  const beats = rawShots.map((s, idx) => {
    const order = Number(s.order ?? s.shot_number ?? idx + 1);
    const camName = s.camera || s.camera_name || `Cam_${String(idx + 1).padStart(2, "0")}`;
    const bId = s.id || `shot_${String(order).padStart(2, "0")}_${slugify(camName) || "beat"}`;
    const bTitle = s.label || s.title || bId;
    const bNotes = s.notes || s.description || s.handle || "";
    const bStart = Math.max(1, Math.round(Number(s.start_frame ?? s.frame_start ?? frameStart)));
    const bEnd = Math.max(bStart, Math.round(Number(s.end_frame ?? s.frame_end ?? frameEnd)));
    const interp = VALID_INTERP.includes(s.interpolation) ? s.interpolation : "BEZIER";

    // Build normalized keyframes from Dialect A (keyframes[]), Dialect B (keys[]), or Dialect C (cam_start/cam_end)
    let kfs = [];
    const rawKfs = Array.isArray(s.keyframes) ? s.keyframes : Array.isArray(s.keys) ? s.keys : null;
    if (rawKfs && rawKfs.length > 0) {
      kfs = rawKfs.map((kf) => {
        const cLoc = roundVec3(kf.camera_loc || kf.cam || [0, -2.0, 0.5]);
        const tLoc = roundVec3(kf.target_loc || kf.tgt || [0, 0, 0.2]);
        const fLoc = roundVec3(kf.focus_loc || kf.focus || tLoc);
        return {
          frame: Math.max(1, Math.round(Number(kf.frame || bStart))),
          camera_loc: cLoc,
          target_loc: tLoc,
          focus_loc: fLoc,
          lens_mm: Number(kf.lens_mm ?? kf.lens ?? s.lens_mm ?? 42.0),
          fstop: Number(kf.fstop ?? s.aperture_fstop ?? s.fstop ?? 2.8),
        };
      });
    } else {
      const startLoc = roundVec3(s.cam_start || [0, -2.0, 0.5]);
      const endLoc = roundVec3(s.cam_end || startLoc);
      const tgtStart = roundVec3(s.target_start || [0, 0, 0.2]);
      const tgtEnd = roundVec3(s.target_end || tgtStart);
      const focStart = roundVec3(s.focus_start || tgtStart);
      const focEnd = roundVec3(s.focus_end || tgtEnd);
      const lens = Number(s.lens_mm ?? 42.0);
      const fstop = Number(s.fstop ?? s.aperture_fstop ?? 2.8);
      kfs = [
        { frame: bStart, camera_loc: startLoc, target_loc: tgtStart, focus_loc: focStart, lens_mm: lens, fstop },
        { frame: bEnd, camera_loc: endLoc, target_loc: tgtEnd, focus_loc: focEnd, lens_mm: Number(s.lens_end_mm ?? lens), fstop },
      ];
    }

    const firstKf = kfs[0];
    const lastKf = kfs[kfs.length - 1];

    // Previews & preview_frame
    const mShot = manifestShots.find((ms) => ms.id === bId || ms.shot === idx + 1);
    let previews = [];
    if (Array.isArray(s.previews) && s.previews.length > 0) {
      previews = s.previews.map((pv) => ({
        slot: pv.slot,
        frame: Math.max(bStart, Math.min(bEnd, Math.round(Number(pv.frame || bStart)))),
        caption: pv.caption || bTitle,
        file: mShot?.previews?.[pv.slot]?.file || pv.file || undefined,
      }));
    } else if (storyboardFrames.length > 0) {
      const matching = storyboardFrames.filter((sb) => Number(sb.frame) >= bStart && Number(sb.frame) <= bEnd);
      if (matching.length > 0) {
        previews = matching.map((sb, mIdx) => ({
          slot: mIdx === 0 && matching.length > 1 ? "start" : mIdx === matching.length - 1 ? "peak" : "end",
          frame: Math.round(Number(sb.frame)),
          caption: sb.title || sb.note || bTitle,
          beat_num: sb.beat,
        }));
      }
    }

    const peakPv = previews.find((p) => p.slot === "peak") || previews[previews.length - 1];
    const rawPreviewFrame = s.still_frame ?? peakPv?.frame ?? Math.round((bStart + bEnd) / 2);
    const previewFrame = Math.max(bStart, Math.min(bEnd, Math.round(Number(rawPreviewFrame))));

    const physicsCues = normalizedCueTriggers.filter(
      (c) => c.frame_start >= bStart && c.frame_start <= bEnd
    );

    return {
      id: bId,
      order,
      title: bTitle,
      notes: bNotes,
      frame_start: bStart,
      frame_end: bEnd,
      preview_frame: previewFrame,
      camera: camName,
      interpolation: interp,
      camera_motion: {
        start_loc: [...firstKf.camera_loc],
        end_loc: [...lastKf.camera_loc],
        target_start: [...firstKf.target_loc],
        target_end: [...lastKf.target_loc],
        focus_start: [...firstKf.focus_loc],
        focus_end: [...lastKf.focus_loc],
        lens_start_mm: firstKf.lens_mm,
        lens_end_mm: lastKf.lens_mm,
        fstop: Number(s.aperture_fstop ?? s.fstop ?? firstKf.fstop ?? 2.8),
        target_object: `Tgt_${camName}`,
        focus_object: `Focus_${camName}`,
        keyframes: kfs,
      },
      physics_cues: physicsCues,
      previews,
    };
  });

  return {
    schema_version: 1,
    project: projectId,
    title,
    fps,
    frame_start: frameStart,
    frame_end: frameEnd,
    beats,
    cue_defs: rawCues,
    rim_light_energy: Array.isArray(seq.rim_light_energy) ? seq.rim_light_energy : null,
  };
}

export function toLegacySequenceView(beatsDoc) {
  const doc = beatsDoc || {};
  const beats = Array.isArray(doc.beats) ? doc.beats : [];
  const cues = doc.cue_defs && Object.keys(doc.cue_defs).length > 0 ? { ...doc.cue_defs } : {};

  if (Object.keys(cues).length === 0) {
    for (const beat of beats) {
      for (const cue of beat.physics_cues || []) {
        if (cue.cue_name && cues[cue.cue_name] === undefined) {
          cues[cue.cue_name] = cue.frame_start;
        }
      }
    }
  }

  const shots = beats.map((b, idx) => {
    const cm = b.camera_motion || {};
    const kfs =
      Array.isArray(cm.keyframes) && cm.keyframes.length > 0
        ? cm.keyframes.map((kf) => ({
            frame: kf.frame,
            camera_loc: kf.camera_loc,
            target_loc: kf.target_loc,
            focus_loc: kf.focus_loc,
            lens_mm: kf.lens_mm,
            fstop: kf.fstop ?? cm.fstop ?? 2.8,
          }))
        : [
            {
              frame: b.frame_start,
              camera_loc: cm.start_loc || [0, -2, 0.5],
              target_loc: cm.target_start || [0, 0, 0.2],
              focus_loc: cm.focus_start || cm.target_start || [0, 0, 0.2],
              lens_mm: cm.lens_start_mm ?? 42,
              fstop: cm.fstop ?? 2.8,
            },
            {
              frame: b.frame_end,
              camera_loc: cm.end_loc || cm.start_loc || [0, -2, 0.5],
              target_loc: cm.target_end || cm.target_start || [0, 0, 0.2],
              focus_loc: cm.focus_end || cm.target_end || [0, 0, 0.2],
              lens_mm: cm.lens_end_mm ?? cm.lens_start_mm ?? 42,
              fstop: cm.fstop ?? 2.8,
            },
          ];

    const previews =
      Array.isArray(b.previews) && b.previews.length > 0
        ? b.previews
        : [
            { slot: "start", frame: b.frame_start, caption: `${b.title} (Start)` },
            { slot: "peak", frame: b.preview_frame ?? Math.round((b.frame_start + b.frame_end) / 2), caption: b.title },
            { slot: "end", frame: b.frame_end, caption: `${b.title} (End)` },
          ];

    return {
      id: b.id,
      shot_number: b.order ?? idx + 1,
      label: b.title,
      title: b.title,
      camera: b.camera,
      start_frame: b.frame_start,
      end_frame: b.frame_end,
      frame_start: b.frame_start,
      frame_end: b.frame_end,
      lens_mm: cm.lens_start_mm ?? 42,
      aperture_fstop: cm.fstop ?? 2.8,
      keyframes: kfs,
      previews,
    };
  });

  const out = {
    project: doc.project,
    title: doc.title || `${doc.project} Sequence`,
    fps: doc.fps || 24,
    frame_start: doc.frame_start || 1,
    frame_end: doc.frame_end || 672,
    cues,
    shots,
  };
  if (Array.isArray(doc.rim_light_energy)) {
    out.rim_light_energy = doc.rim_light_energy;
  }
  return out;
}

function isPositiveIntegerValue(val) {
  return typeof val === "number" && Number.isFinite(val) && Number.isInteger(val) && val >= 1;
}

export function applyLegacySequencePut(payload, currentBeatsDoc, projectId, knownModuleIds = null) {
  const nextSeq = payload?.sequence || payload;
  if (
    !nextSeq ||
    typeof nextSeq !== "object" ||
    Array.isArray(nextSeq) ||
    !Array.isArray(nextSeq.shots) ||
    !nextSeq.cues ||
    typeof nextSeq.cues !== "object" ||
    Array.isArray(nextSeq.cues)
  ) {
    const err = new Error("Invalid sequence payload: shots[] and cues{} required");
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = [{ path: "$", message: "Expected { shots: [...], cues: {...} }" }];
    throw err;
  }

  const details = [];
  if (nextSeq.fps !== undefined) {
    if (typeof nextSeq.fps !== "number" || !Number.isInteger(nextSeq.fps) || nextSeq.fps < 1 || nextSeq.fps > 120) {
      details.push({ path: "$.fps", message: "fps must be an integer between 1 and 120" });
    }
  }
  if (nextSeq.frame_start !== undefined && !isPositiveIntegerValue(nextSeq.frame_start)) {
    details.push({ path: "$.frame_start", message: "frame_start must be an integer >= 1" });
  }
  if (nextSeq.frame_end !== undefined && !isPositiveIntegerValue(nextSeq.frame_end)) {
    details.push({ path: "$.frame_end", message: "frame_end must be an integer >= 1" });
  }

  const baseSeqView = currentBeatsDoc ? toLegacySequenceView(currentBeatsDoc) : {};
  const effStart = nextSeq.frame_start !== undefined ? nextSeq.frame_start : baseSeqView.frame_start ?? 1;
  const effEnd = nextSeq.frame_end !== undefined ? nextSeq.frame_end : baseSeqView.frame_end ?? 672;
  if (isPositiveIntegerValue(effStart) && isPositiveIntegerValue(effEnd) && effEnd < effStart) {
    details.push({ path: "$.frame_end", message: "frame_end must be an integer >= frame_start" });
  }

  for (const [cueKey, cueVal] of Object.entries(nextSeq.cues)) {
    const cPath = `$.cues[${JSON.stringify(cueKey)}]`;
    if (!cueKey || !cueKey.trim()) {
      details.push({ path: cPath, message: "Cue name must be a non-empty string" });
      continue;
    }
    if (typeof cueVal === "number") {
      if (!isPositiveIntegerValue(cueVal)) {
        details.push({ path: cPath, message: "Cue frame must be a finite integer >= 1" });
      }
    } else if (cueVal && typeof cueVal === "object" && !Array.isArray(cueVal)) {
      if (!Array.isArray(cueVal.keys) || cueVal.keys.length === 0) {
        details.push({ path: `${cPath}.keys`, message: "Cue object must have a non-empty keys array" });
      } else {
        cueVal.keys.forEach((pair, pIdx) => {
          if (
            !Array.isArray(pair) ||
            pair.length < 2 ||
            !isPositiveIntegerValue(pair[0]) ||
            typeof pair[1] !== "number" ||
            !Number.isFinite(pair[1])
          ) {
            details.push({
              path: `${cPath}.keys[${pIdx}]`,
              message: "Each cue keyframe must be [integer frame >= 1, value]",
            });
          }
        });
      }
      if (cueVal.interp !== undefined && !VALID_EASING.includes(cueVal.interp)) {
        details.push({ path: `${cPath}.interp`, message: `interp must be one of [${VALID_EASING.join(", ")}]` });
      }
    } else {
      details.push({
        path: cPath,
        message: "Cue value must be a positive integer frame >= 1 or an object with non-empty keys[]",
      });
    }
  }

  nextSeq.shots.forEach((s, idx) => {
    const sPath = `$.shots[${idx}]`;
    if (!s || typeof s !== "object" || Array.isArray(s)) {
      details.push({ path: sPath, message: "Shot must be an object" });
      return;
    }
    if (s.start_frame !== undefined && !isPositiveIntegerValue(s.start_frame)) {
      details.push({ path: `${sPath}.start_frame`, message: "start_frame must be an integer >= 1" });
    }
    if (s.frame_start !== undefined && !isPositiveIntegerValue(s.frame_start)) {
      details.push({ path: `${sPath}.frame_start`, message: "frame_start must be an integer >= 1" });
    }
    if (s.end_frame !== undefined && !isPositiveIntegerValue(s.end_frame)) {
      details.push({ path: `${sPath}.end_frame`, message: "end_frame must be an integer >= 1" });
    }
    if (s.frame_end !== undefined && !isPositiveIntegerValue(s.frame_end)) {
      details.push({ path: `${sPath}.frame_end`, message: "frame_end must be an integer >= 1" });
    }
    const rawStart = s.start_frame !== undefined ? s.start_frame : s.frame_start;
    const rawEnd = s.end_frame !== undefined ? s.end_frame : s.frame_end;
    if (isPositiveIntegerValue(rawStart) && isPositiveIntegerValue(rawEnd) && rawEnd < rawStart) {
      const endField = s.end_frame !== undefined ? "end_frame" : "frame_end";
      details.push({ path: `${sPath}.${endField}`, message: "frame_end must be >= frame_start" });
    }
    if (s.still_frame !== undefined && !isPositiveIntegerValue(s.still_frame)) {
      details.push({ path: `${sPath}.still_frame`, message: "still_frame must be an integer >= 1" });
    }
    for (const [kfField, kfArr] of [
      ["keyframes", s.keyframes],
      ["keys", s.keys],
    ]) {
      if (kfArr === undefined) continue;
      if (!Array.isArray(kfArr)) {
        details.push({ path: `${sPath}.${kfField}`, message: `${kfField} must be an array` });
        continue;
      }
      kfArr.forEach((kf, kIdx) => {
        const kfPath = `${sPath}.${kfField}[${kIdx}]`;
        if (!kf || typeof kf !== "object" || Array.isArray(kf)) {
          details.push({ path: kfPath, message: "keyframe must be an object" });
          return;
        }
        if (kf.frame !== undefined && !isPositiveIntegerValue(kf.frame)) {
          details.push({ path: `${kfPath}.frame`, message: "keyframe frame must be an integer >= 1" });
        }
      });
    }
    if (s.previews !== undefined) {
      if (!Array.isArray(s.previews)) {
        details.push({ path: `${sPath}.previews`, message: "previews must be an array" });
      } else {
        s.previews.forEach((pv, pIdx) => {
          const pvPath = `${sPath}.previews[${pIdx}]`;
          if (!pv || typeof pv !== "object" || Array.isArray(pv)) {
            details.push({ path: pvPath, message: "preview must be an object" });
            return;
          }
          if (pv.frame !== undefined && !isPositiveIntegerValue(pv.frame)) {
            details.push({ path: `${pvPath}.frame`, message: "preview frame must be an integer >= 1" });
          }
        });
      }
    }
  });

  if (details.length > 0) {
    const err = new Error(`Sequence validation failed (${details.length} issue${details.length === 1 ? "" : "s"})`);
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = details;
    throw err;
  }

  const mergedSeq = {
    ...baseSeqView,
    ...nextSeq,
    project: projectId,
  };
  const imported = importLegacySequence(mergedSeq, projectId, null, knownModuleIds);
  const validated = validateBeatsDoc(imported, { projectId, knownModuleIds });
  if (!validated.ok) {
    const err = new Error(validated.error);
    err.code = validated.code;
    err.statusCode = 400;
    err.details = validated.details;
    throw err;
  }
  return validated.value;
}

export function validateBeatsDoc(doc, expectedProjectIdOrOptions = null, extraOptions = {}) {
  let expectedProjectId = null;
  let knownModuleIds = null;
  if (expectedProjectIdOrOptions && typeof expectedProjectIdOrOptions === "object") {
    expectedProjectId = expectedProjectIdOrOptions.projectId ?? expectedProjectIdOrOptions.expectedProjectId ?? null;
    knownModuleIds = expectedProjectIdOrOptions.knownModuleIds ?? null;
  } else {
    expectedProjectId = expectedProjectIdOrOptions;
    knownModuleIds = extraOptions?.knownModuleIds ?? null;
  }
  const knownModuleSet =
    knownModuleIds instanceof Set
      ? knownModuleIds
      : Array.isArray(knownModuleIds)
      ? new Set(knownModuleIds)
      : null;

  const details = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      error: "Beats payload must be a JSON object",
      details: [{ path: "$", message: "Expected object" }],
    };
  }

  if (doc.schema_version !== 1) {
    details.push({ path: "$.schema_version", message: "schema_version must equal 1" });
  }

  const project = doc.project ?? expectedProjectId;
  if (typeof project !== "string" || !project.trim()) {
    details.push({ path: "$.project", message: "project must be a non-empty string" });
  }

  const fps = doc.fps;
  if (typeof fps !== "number" || !Number.isInteger(fps) || fps < 1 || fps > 120) {
    details.push({ path: "$.fps", message: "fps must be an integer between 1 and 120" });
  }

  const frameStart = doc.frame_start;
  if (typeof frameStart !== "number" || !Number.isInteger(frameStart) || frameStart < 1) {
    details.push({ path: "$.frame_start", message: "frame_start must be an integer >= 1" });
  }

  const frameEnd = doc.frame_end;
  if (typeof frameEnd !== "number" || !Number.isInteger(frameEnd) || (typeof frameStart === "number" && frameEnd < frameStart)) {
    details.push({ path: "$.frame_end", message: "frame_end must be an integer >= frame_start" });
  }

  if (!Array.isArray(doc.beats)) {
    details.push({ path: "$.beats", message: "beats must be an array" });
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      error: "Beats validation failed",
      details,
    };
  }

  const seenIds = new Set();
  const normalizedBeats = [];
  const docMaxFrame = typeof frameEnd === "number" && Number.isInteger(frameEnd) ? frameEnd : 100000;

  doc.beats.forEach((beat, idx) => {
    const base = `$.beats[${idx}]`;
    if (!beat || typeof beat !== "object" || Array.isArray(beat)) {
      details.push({ path: base, message: "Beat must be an object" });
      return;
    }

    const id = typeof beat.id === "string" ? beat.id.trim() : "";
    if (!id || !/^[a-zA-Z0-9_.-]+$/.test(id)) {
      details.push({ path: `${base}.id`, message: "id must be a non-empty alphanumeric/underscore/dash string" });
    } else if (seenIds.has(id)) {
      details.push({ path: `${base}.id`, message: `Duplicate beat id: ${id}` });
    } else {
      seenIds.add(id);
    }

    const title = typeof beat.title === "string" ? beat.title.trim() : "";
    if (!title) {
      details.push({ path: `${base}.title`, message: "title must be a non-empty string" });
    }

    const camera = typeof beat.camera === "string" ? beat.camera.trim() : "";
    if (!camera) {
      details.push({ path: `${base}.camera`, message: "camera must be a non-empty string" });
    }

    const bStart = beat.frame_start;
    const bEnd = beat.frame_end;
    if (typeof bStart !== "number" || !Number.isInteger(bStart) || bStart < 1) {
      details.push({ path: `${base}.frame_start`, message: "frame_start must be an integer >= 1" });
    }
    if (typeof bEnd !== "number" || !Number.isInteger(bEnd) || (typeof bStart === "number" && bEnd < bStart)) {
      details.push({ path: `${base}.frame_end`, message: "frame_end must be an integer >= frame_start" });
    }

    const previewFrame =
      beat.preview_frame !== undefined
        ? beat.preview_frame
        : typeof bStart === "number" && typeof bEnd === "number"
        ? Math.round((bStart + bEnd) / 2)
        : 1;
    if (
      typeof previewFrame !== "number" ||
      !Number.isInteger(previewFrame) ||
      (typeof bStart === "number" && typeof bEnd === "number" && (previewFrame < bStart || previewFrame > bEnd))
    ) {
      details.push({
        path: `${base}.preview_frame`,
        message: "preview_frame must be an integer within [frame_start, frame_end]",
      });
    }

    const interp = beat.interpolation ?? "BEZIER";
    if (!VALID_INTERP.includes(interp)) {
      details.push({ path: `${base}.interpolation`, message: `interpolation must be one of [${VALID_INTERP.join(", ")}]` });
    }

    const cm = beat.camera_motion;
    if (!cm || typeof cm !== "object" || Array.isArray(cm)) {
      details.push({ path: `${base}.camera_motion`, message: "camera_motion must be an object" });
      return;
    }

    if (!isFiniteVec3(cm.start_loc)) details.push({ path: `${base}.camera_motion.start_loc`, message: "start_loc must be [x,y,z]" });
    if (!isFiniteVec3(cm.end_loc)) details.push({ path: `${base}.camera_motion.end_loc`, message: "end_loc must be [x,y,z]" });
    if (!isFiniteVec3(cm.target_start)) details.push({ path: `${base}.camera_motion.target_start`, message: "target_start must be [x,y,z]" });
    if (!isFiniteVec3(cm.target_end)) details.push({ path: `${base}.camera_motion.target_end`, message: "target_end must be [x,y,z]" });
    if (cm.focus_start !== undefined && !isFiniteVec3(cm.focus_start)) {
      details.push({ path: `${base}.camera_motion.focus_start`, message: "focus_start must be [x,y,z]" });
    }
    if (cm.focus_end !== undefined && !isFiniteVec3(cm.focus_end)) {
      details.push({ path: `${base}.camera_motion.focus_end`, message: "focus_end must be [x,y,z]" });
    }

    const lensStart = cm.lens_start_mm ?? 42;
    const lensEnd = cm.lens_end_mm ?? lensStart;
    if (typeof lensStart !== "number" || !Number.isFinite(lensStart) || lensStart < 8 || lensStart > 300) {
      details.push({ path: `${base}.camera_motion.lens_start_mm`, message: "lens_start_mm must be in [8, 300]" });
    }
    if (typeof lensEnd !== "number" || !Number.isFinite(lensEnd) || lensEnd < 8 || lensEnd > 300) {
      details.push({ path: `${base}.camera_motion.lens_end_mm`, message: "lens_end_mm must be in [8, 300]" });
    }

    const fstop = cm.fstop ?? 2.8;
    if (typeof fstop !== "number" || !Number.isFinite(fstop) || fstop < 0.7 || fstop > 32) {
      details.push({ path: `${base}.camera_motion.fstop`, message: "fstop must be in [0.7, 32]" });
    }

    const normKfs = [];
    if (cm.keyframes !== undefined) {
      if (!Array.isArray(cm.keyframes)) {
        details.push({ path: `${base}.camera_motion.keyframes`, message: "keyframes must be an array" });
      } else {
        cm.keyframes.forEach((kf, kIdx) => {
          const kfPath = `${base}.camera_motion.keyframes[${kIdx}]`;
          if (!kf || typeof kf !== "object" || Array.isArray(kf)) {
            details.push({ path: kfPath, message: "keyframe must be an object" });
            return;
          }
          if (typeof kf.frame !== "number" || !Number.isInteger(kf.frame) || kf.frame < 1 || kf.frame > Math.max(docMaxFrame, bEnd || 1)) {
            details.push({ path: `${kfPath}.frame`, message: "keyframe frame must be an integer within timeline range" });
          }
          if (!isFiniteVec3(kf.camera_loc)) {
            details.push({ path: `${kfPath}.camera_loc`, message: "camera_loc must be [x,y,z]" });
          }
          if (!isFiniteVec3(kf.target_loc)) {
            details.push({ path: `${kfPath}.target_loc`, message: "target_loc must be [x,y,z]" });
          }
          if (kf.focus_loc !== undefined && !isFiniteVec3(kf.focus_loc)) {
            details.push({ path: `${kfPath}.focus_loc`, message: "focus_loc must be [x,y,z]" });
          }
          const kfLens = kf.lens_mm ?? lensStart;
          if (typeof kfLens !== "number" || !Number.isFinite(kfLens) || kfLens < 8 || kfLens > 300) {
            details.push({ path: `${kfPath}.lens_mm`, message: "lens_mm must be in [8, 300]" });
          }
          const kfFstop = kf.fstop ?? fstop;
          if (typeof kfFstop !== "number" || !Number.isFinite(kfFstop) || kfFstop < 0.7 || kfFstop > 32) {
            details.push({ path: `${kfPath}.fstop`, message: "fstop must be in [0.7, 32]" });
          }
          normKfs.push({
            frame: kf.frame,
            camera_loc: isFiniteVec3(kf.camera_loc) ? roundVec3(kf.camera_loc) : [0, 0, 0],
            target_loc: isFiniteVec3(kf.target_loc) ? roundVec3(kf.target_loc) : [0, 0, 0],
            focus_loc: isFiniteVec3(kf.focus_loc) ? roundVec3(kf.focus_loc) : isFiniteVec3(kf.target_loc) ? roundVec3(kf.target_loc) : [0, 0, 0],
            lens_mm: kfLens,
            fstop: kfFstop,
          });
        });
      }
    }

    const normCues = [];
    const rawCues = beat.physics_cues === undefined ? [] : beat.physics_cues;
    if (!Array.isArray(rawCues)) {
      details.push({ path: `${base}.physics_cues`, message: "physics_cues must be an array" });
    } else {
      rawCues.forEach((cue, cIdx) => {
        const cPath = `${base}.physics_cues[${cIdx}]`;
        if (!cue || typeof cue !== "object" || Array.isArray(cue)) {
          details.push({ path: cPath, message: "physics cue must be an object" });
          return;
        }
        if (cue.module_id !== undefined && cue.module_id !== null && typeof cue.module_id !== "string") {
          details.push({ path: `${cPath}.module_id`, message: "module_id must be a string" });
        }
        const cname = typeof cue.cue_name === "string" ? cue.cue_name.trim() : "";
        const modId = typeof cue.module_id === "string" ? cue.module_id.trim() : "";
        if (!cname && !modId) {
          details.push({ path: `${cPath}.cue_name`, message: "cue_name or module_id is required" });
        }
        if (modId && knownModuleSet && !knownModuleSet.has(modId)) {
          details.push({
            path: `${cPath}.module_id`,
            message: `Unknown module_id '${modId}' (not found in project modules)`,
          });
        }
        const cfStart = cue.frame_start;
        const cfEnd = cue.frame_end;
        if (typeof cfStart !== "number" || !Number.isInteger(cfStart) || cfStart < 1) {
          details.push({ path: `${cPath}.frame_start`, message: "frame_start must be integer >= 1" });
        }
        if (typeof cfEnd !== "number" || !Number.isInteger(cfEnd) || (typeof cfStart === "number" && cfEnd < cfStart)) {
          details.push({ path: `${cPath}.frame_end`, message: "frame_end must be integer >= frame_start" });
        }
        const intStart = cue.intensity_start ?? 0.0;
        const intEnd = cue.intensity_end ?? 1.0;
        if (typeof intStart !== "number" || !Number.isFinite(intStart) || intStart < 0 || intStart > 100) {
          details.push({ path: `${cPath}.intensity_start`, message: "intensity_start must be in [0, 100]" });
        }
        if (typeof intEnd !== "number" || !Number.isFinite(intEnd) || intEnd < 0 || intEnd > 100) {
          details.push({ path: `${cPath}.intensity_end`, message: "intensity_end must be in [0, 100]" });
        }
        const easing = cue.easing ?? "BEZIER";
        if (!VALID_EASING.includes(easing)) {
          details.push({ path: `${cPath}.easing`, message: `easing must be one of [${VALID_EASING.join(", ")}]` });
        }

        normCues.push({
          module_id: modId,
          cue_name: cname || modId,
          frame_start: cfStart,
          frame_end: cfEnd,
          intensity_start: intStart,
          intensity_end: intEnd,
          easing,
        });
      });
    }

    if (beat.previews !== undefined) {
      if (!Array.isArray(beat.previews)) {
        details.push({ path: `${base}.previews`, message: "previews must be an array" });
      } else {
        beat.previews.forEach((pv, pIdx) => {
          const pvPath = `${base}.previews[${pIdx}]`;
          if (!pv || typeof pv !== "object" || Array.isArray(pv)) {
            details.push({ path: pvPath, message: "preview must be an object" });
            return;
          }
          if (pv.frame !== undefined && !isPositiveIntegerValue(pv.frame)) {
            details.push({ path: `${pvPath}.frame`, message: "preview frame must be an integer >= 1" });
          }
        });
      }
    }

    normalizedBeats.push({
      id,
      order: Number.isInteger(beat.order) ? beat.order : idx + 1,
      title,
      notes: typeof beat.notes === "string" ? beat.notes : "",
      frame_start: bStart,
      frame_end: bEnd,
      preview_frame: previewFrame,
      camera,
      interpolation: interp,
      camera_motion: {
        start_loc: isFiniteVec3(cm.start_loc) ? roundVec3(cm.start_loc) : [0, 0, 0],
        end_loc: isFiniteVec3(cm.end_loc) ? roundVec3(cm.end_loc) : [0, 0, 0],
        target_start: isFiniteVec3(cm.target_start) ? roundVec3(cm.target_start) : [0, 0, 0],
        target_end: isFiniteVec3(cm.target_end) ? roundVec3(cm.target_end) : [0, 0, 0],
        focus_start: isFiniteVec3(cm.focus_start)
          ? roundVec3(cm.focus_start)
          : isFiniteVec3(cm.target_start)
          ? roundVec3(cm.target_start)
          : [0, 0, 0],
        focus_end: isFiniteVec3(cm.focus_end)
          ? roundVec3(cm.focus_end)
          : isFiniteVec3(cm.target_end)
          ? roundVec3(cm.target_end)
          : [0, 0, 0],
        lens_start_mm: lensStart,
        lens_end_mm: lensEnd,
        fstop,
        target_object: cm.target_object || `Tgt_${camera}`,
        focus_object: cm.focus_object || `Focus_${camera}`,
        keyframes: normKfs,
      },
      physics_cues: normCues,
      previews: Array.isArray(beat.previews) ? beat.previews : undefined,
    });
  });

  if (details.length > 0) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      error: `Beats validation failed (${details.length} issue${details.length === 1 ? "" : "s"})`,
      details,
    };
  }

  const out = {
    schema_version: 1,
    project: String(project).trim(),
    title: typeof doc.title === "string" && doc.title.trim() ? doc.title.trim() : `${String(project).trim()} Sequence`,
    fps,
    frame_start: frameStart,
    frame_end: frameEnd,
    beats: normalizedBeats,
  };
  if (doc.cue_defs && typeof doc.cue_defs === "object") out.cue_defs = doc.cue_defs;
  if (Array.isArray(doc.rim_light_energy)) out.rim_light_energy = doc.rim_light_energy;

  return { ok: true, value: out };
}

export function loadProjectBeats(proj, { strictModules = false } = {}) {
  const modulesDoc = loadProjectModules(proj);
  const knownModuleIds = new Set((modulesDoc?.modules || []).map((m) => m.id));
  const cfg = loadStudioConfig(proj);
  if (cfg && cfg.beats_doc !== undefined && cfg.beats_doc !== null) {
    const candidate =
      cfg.beats_doc && typeof cfg.beats_doc === "object" && !Array.isArray(cfg.beats_doc)
        ? { ...cfg.beats_doc, project: cfg.beats_doc.project || proj.id }
        : cfg.beats_doc;
    const res = validateBeatsDoc(candidate, {
      projectId: proj.id,
      knownModuleIds: strictModules ? knownModuleIds : null,
    });
    if (!res.ok) {
      const err = new Error(`Invalid beats_doc in studio config for ${proj.id}: ${res.error}`);
      err.code = "INVALID_BEATS_CONFIG";
      err.statusCode = 500;
      err.details = res.details;
      throw err;
    }
    return res.value;
  }

  const overrideSeq = readJsonSafe(proj.sequenceOverridePath, null);
  const manifest = readJsonSafe(proj.manifestPath, null);
  if (overrideSeq) {
    return importLegacySequence(overrideSeq, proj.id, manifest, knownModuleIds);
  }

  const baseSeq = readJsonSafe(proj.seqPath, null);
  return importLegacySequence(baseSeq, proj.id, manifest, knownModuleIds);
}

export function saveProjectBeats(proj, beatsDoc, { rootDir, knownModuleIds } = {}) {
  const effectiveKnownIds =
    knownModuleIds === false
      ? null
      : knownModuleIds ?? new Set((loadProjectModules(proj)?.modules || []).map((m) => m.id));
  const res = validateBeatsDoc(
    { ...beatsDoc, project: proj.id },
    { projectId: proj.id, knownModuleIds: effectiveKnownIds }
  );
  if (!res.ok) {
    const err = new Error(res.error);
    err.code = res.code;
    err.statusCode = 400;
    err.details = res.details;
    throw err;
  }

  const existing = loadStudioConfig(proj) || {};
  saveStudioConfig(
    proj,
    {
      ...existing,
      project: proj.id,
      beats_doc: res.value,
    },
    { rootDir }
  );

  // Also write isolated legacy sequence view to studio/work/<project>/sequence.json (NEVER shots/*.json!)
  assertWritablePath(rootDir, proj.sequenceOverridePath, "sequenceOverridePath");
  fs.mkdirSync(path.dirname(proj.sequenceOverridePath), { recursive: true });
  const legacyView = toLegacySequenceView(res.value);
  const tmpSeq = `${proj.sequenceOverridePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpSeq, JSON.stringify(legacyView, null, 2) + "\n", "utf8");
  fs.renameSync(tmpSeq, proj.sequenceOverridePath);

  return res.value;
}

export function buildSyncBeatsPayload(proj, beatsDoc, modulesDoc = null) {
  return {
    project: proj.id,
    work_blend: proj.workingBlend,
    base_blend: proj.baseBlend,
    beats_doc: beatsDoc,
    modules_doc: modulesDoc,
  };
}

function parseOptionalPositiveInt(val, fieldName, details) {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "boolean" || typeof val === "object" || (typeof val === "string" && val.trim() === "")) {
    details.push({ path: `$.${fieldName}`, message: `${fieldName} must be a positive integer >= 1` });
    return undefined;
  }
  const n = Number(val);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    details.push({ path: `$.${fieldName}`, message: `${fieldName} must be a positive integer >= 1` });
    return undefined;
  }
  return n;
}

export function buildRenderPreviewPayload(proj, params = {}, beatsDoc = null, modulesDoc = null) {
  const mode = String(params.mode || "").trim();
  if (!VALID_RENDER_MODES.includes(mode)) {
    const err = new Error(`Invalid render mode '${mode}'. Expected one of: ${VALID_RENDER_MODES.join(", ")}`);
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = [{ path: "$.mode", message: `Must be one of [${VALID_RENDER_MODES.join(", ")}]` }];
    throw err;
  }

  const details = [];
  const explicitQuality =
    params.quality !== undefined && params.quality !== null && String(params.quality).trim() !== ""
      ? String(params.quality).trim().toLowerCase()
      : null;
  if (explicitQuality !== null && !VALID_RENDER_QUALITIES.includes(explicitQuality)) {
    details.push({
      path: "$.quality",
      message: `quality must be one of [${VALID_RENDER_QUALITIES.join(", ")}]`,
    });
  }

  const explicitEngine =
    params.engine !== undefined && params.engine !== null && String(params.engine).trim() !== ""
      ? String(params.engine).trim().toLowerCase()
      : null;
  if (explicitEngine !== null && !VALID_RENDER_ENGINES.includes(explicitEngine)) {
    details.push({
      path: "$.engine",
      message: `engine must be one of [${VALID_RENDER_ENGINES.join(", ")}]`,
    });
  }

  const beats = Array.isArray(beatsDoc?.beats) ? beatsDoc.beats : [];
  let beat = null;
  if (params.beat_id) {
    beat = beats.find((b) => b.id === params.beat_id) || null;
    if (!beat) {
      const err = new Error(`Unknown beat_id: ${params.beat_id}`);
      err.code = "VALIDATION_ERROR";
      err.statusCode = 400;
      err.details = [{ path: "$.beat_id", message: `Beat '${params.beat_id}' not found in project ${proj.id}` }];
      throw err;
    }
  }

  const parsedFrame = parseOptionalPositiveInt(params.frame, "frame", details);
  const parsedWidth = parseOptionalPositiveInt(params.width, "width", details);
  const parsedHeight = parseOptionalPositiveInt(params.height, "height", details);
  const parsedSamples = parseOptionalPositiveInt(params.samples, "samples", details);
  const parsedFrameStart = parseOptionalPositiveInt(params.frame_start, "frame_start", details);
  const parsedFrameEnd = parseOptionalPositiveInt(params.frame_end, "frame_end", details);

  const effFrameStart = parsedFrameStart ?? beat?.frame_start ?? beatsDoc?.frame_start;
  const effFrameEnd = parsedFrameEnd ?? beat?.frame_end ?? beatsDoc?.frame_end;
  if (
    parsedFrameStart !== undefined &&
    parsedFrameEnd !== undefined &&
    parsedFrameEnd < parsedFrameStart
  ) {
    details.push({ path: "$.frame_end", message: "frame_end must be >= frame_start" });
  } else if (
    (parsedFrameStart !== undefined || parsedFrameEnd !== undefined) &&
    effFrameStart !== undefined &&
    effFrameEnd !== undefined &&
    effFrameEnd < effFrameStart
  ) {
    details.push({ path: "$.frame_end", message: "frame_end must be >= frame_start" });
  }

  if (details.length > 0) {
    const err = new Error(`Render preview validation failed (${details.length} issue${details.length === 1 ? "" : "s"})`);
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = details;
    throw err;
  }

  const quality =
    explicitQuality ||
    (mode === "viewport"
      ? "viewport"
      : mode === "beat_still"
      ? "lookdev"
      : mode === "eevee"
      ? "draft"
      : "final");
  const engine =
    explicitEngine ||
    (mode === "viewport"
      ? "workbench"
      : mode === "eevee"
      ? "eevee"
      : "cycles");

  const frame = parsedFrame !== undefined ? parsedFrame : beat?.preview_frame ?? beat?.frame_start ?? 1;
  const camera = params.camera || beat?.camera || null;

  let filename;
  if (mode === "viewport") {
    filename = `viewport_${beat ? beat.id : `f${frame}`}.png`;
  } else if (mode === "beat_still") {
    filename =
      explicitQuality && explicitQuality !== "lookdev"
        ? `beat_${beat ? beat.id : `f${frame}`}_${explicitQuality}_f${frame}.png`
        : `beat_${beat ? beat.id : `f${frame}`}_f${frame}.png`;
  } else if (mode === "eevee") {
    filename = beat ? `beat_${beat.id}_eevee.mp4` : "preview_eevee.mp4";
  } else {
    filename = beat ? `beat_${beat.id}_cycles_final.mp4` : "final_cycles.mp4";
  }

  const outPath = path.join(proj.renderDir, filename);
  const imageOrVideoUrl = `${proj.renderUrlPrefix}/${filename}`;

  const preset = {
    mode,
    quality,
    engine,
    width: parsedWidth ?? null,
    height: parsedHeight ?? null,
    samples: parsedSamples ?? null,
    frame: mode === "viewport" || mode === "beat_still" ? frame : null,
    frame_start: mode === "eevee" || mode === "cycles_final" ? effFrameStart ?? null : null,
    frame_end: mode === "eevee" || mode === "cycles_final" ? effFrameEnd ?? null : null,
    camera,
  };

  const payload = {
    project: proj.id,
    work_blend: proj.workingBlend,
    base_blend: proj.baseBlend,
    mode,
    beat_id: beat ? beat.id : params.beat_id || null,
    frame,
    camera,
    out_path: outPath,
    width: parsedWidth,
    height: parsedHeight,
    samples: parsedSamples,
    frame_start: effFrameStart,
    frame_end: effFrameEnd,
    beats_doc: beatsDoc,
  };
  if (explicitQuality) payload.quality = explicitQuality;
  if (explicitQuality || explicitEngine) payload.engine = engine;
  if (modulesDoc) payload.modules_doc = modulesDoc;

  return {
    mode,
    quality,
    explicitQuality,
    engine,
    explicitEngine,
    force: Boolean(params.force),
    dirty_only: Boolean(params.dirty_only),
    preset,
    beat,
    frame,
    camera,
    outPath,
    url: imageOrVideoUrl,
    payload,
  };
}

export function buildQuickRenderPayload(proj, params = {}, beatsDoc = null, modulesDoc = null) {
  const details = [];

  const quality =
    params.quality !== undefined && params.quality !== null && String(params.quality).trim() !== ""
      ? String(params.quality).trim().toLowerCase()
      : "draft";
  if (!VALID_RENDER_QUALITIES.includes(quality)) {
    details.push({
      path: "$.quality",
      message: `quality must be one of [${VALID_RENDER_QUALITIES.join(", ")}]`,
    });
  }

  const engine =
    params.engine !== undefined && params.engine !== null && String(params.engine).trim() !== ""
      ? String(params.engine).trim().toLowerCase()
      : "auto";
  if (!VALID_RENDER_ENGINES.includes(engine)) {
    details.push({
      path: "$.engine",
      message: `engine must be one of [${VALID_RENDER_ENGINES.join(", ")}]`,
    });
  }

  const defaultMode = quality === "viewport" ? "viewport" : "beat_still";
  const mode =
    params.mode !== undefined && params.mode !== null && String(params.mode).trim() !== ""
      ? String(params.mode).trim()
      : defaultMode;
  if (mode !== "viewport" && mode !== "beat_still") {
    details.push({
      path: "$.mode",
      message: "quick render mode must be 'viewport' or 'beat_still'",
    });
  }

  const parsedWidth = parseOptionalPositiveInt(params.width, "width", details);
  const parsedHeight = parseOptionalPositiveInt(params.height, "height", details);
  const parsedSamples = parseOptionalPositiveInt(params.samples, "samples", details);

  const allBeats = Array.isArray(beatsDoc?.beats) ? beatsDoc.beats : [];
  const beatsById = new Map(allBeats.map((b) => [b.id, b]));
  let selectedBeats = [];

  if (params.beat_ids !== undefined) {
    if (!Array.isArray(params.beat_ids) || params.beat_ids.length === 0) {
      details.push({ path: "$.beat_ids", message: "beat_ids must be a non-empty array of beat IDs" });
    } else {
      const seen = new Set();
      params.beat_ids.forEach((rawId, idx) => {
        const bid = typeof rawId === "string" ? rawId.trim() : "";
        if (!bid || !beatsById.has(bid)) {
          details.push({
            path: `$.beat_ids[${idx}]`,
            message: `Unknown beat_id '${rawId}' in project ${proj.id}`,
          });
        } else if (!seen.has(bid)) {
          seen.add(bid);
          selectedBeats.push(beatsById.get(bid));
        }
      });
    }
  } else if (params.beat_id !== undefined && params.beat_id !== null && String(params.beat_id).trim() !== "") {
    const bid = String(params.beat_id).trim();
    const beat = beatsById.get(bid);
    if (!beat) {
      details.push({
        path: "$.beat_id",
        message: `Beat '${bid}' not found in project ${proj.id}`,
      });
    } else {
      selectedBeats = [beat];
    }
  } else {
    selectedBeats = [...allBeats];
    if (selectedBeats.length === 0) {
      details.push({ path: "$.beats", message: `Project ${proj.id} has no beats to render` });
    }
  }

  if (details.length > 0) {
    const err = new Error(`Quick render validation failed (${details.length} issue${details.length === 1 ? "" : "s"})`);
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = details;
    throw err;
  }

  const autoEngine =
    engine === "auto"
      ? resolveAutoEngine(modulesDoc, quality)
      : {
          engine,
          blender_engine:
            engine === "workbench"
              ? "BLENDER_WORKBENCH"
              : engine === "eevee"
              ? "BLENDER_EEVEE"
              : "CYCLES",
          reason: `Explicit engine override (${engine})`,
        };

  const targets = selectedBeats.map((beat) => {
    const frame = beat.preview_frame ?? beat.frame_start ?? 1;
    const camera = beat.camera || null;
    const filename =
      mode === "viewport"
        ? `viewport_${beat.id}.png`
        : quality === "lookdev"
        ? `beat_${beat.id}_f${frame}.png`
        : `beat_${beat.id}_${quality}_f${frame}.png`;
    const outPath = path.join(proj.renderDir, filename);
    const url = `${proj.renderUrlPrefix}/${filename}`;
    const preset = {
      mode,
      quality,
      engine,
      width: parsedWidth ?? null,
      height: parsedHeight ?? null,
      samples: parsedSamples ?? null,
      frame,
      frame_start: null,
      frame_end: null,
      camera,
    };
    return {
      beat,
      beat_id: beat.id,
      frame,
      camera,
      filename,
      out_path: outPath,
      url,
      preset,
    };
  });

  return {
    project: proj.id,
    mode,
    quality,
    engine,
    autoEngine,
    force: Boolean(params.force),
    width: parsedWidth,
    height: parsedHeight,
    samples: parsedSamples,
    targets,
  };
}
