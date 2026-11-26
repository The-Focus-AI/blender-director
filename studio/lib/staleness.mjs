import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function stableSortValue(value) {
  if (Array.isArray(value)) {
    return value.map(stableSortValue);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = stableSortValue(value[key]);
    }
    return out;
  }
  return value;
}

export function sha256Json(value) {
  const canonical = JSON.stringify(stableSortValue(value ?? null));
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function normalizeModuleForHash(mod) {
  if (!mod || typeof mod !== "object") return mod;
  return {
    id: mod.id ?? null,
    type: mod.type ?? null,
    label: mod.label ?? null,
    target_type: mod.target_type ?? null,
    target_name: mod.target_name ?? null,
    enabled: mod.enabled !== false,
    params: mod.params && typeof mod.params === "object" ? mod.params : {},
  };
}

function hashSingleModule(mod) {
  return sha256Json(normalizeModuleForHash(mod));
}

function hashModulesConfig(modulesDoc) {
  const modules = Array.isArray(modulesDoc?.modules)
    ? modulesDoc.modules
    : Array.isArray(modulesDoc)
    ? modulesDoc
    : [];
  return sha256Json(modules.map(normalizeModuleForHash));
}

function normalizeBeatForHash(beat, beatsDoc = null) {
  if (!beat || typeof beat !== "object") return beat;
  return {
    id: beat.id ?? null,
    frame_start: beat.frame_start ?? null,
    frame_end: beat.frame_end ?? null,
    preview_frame: beat.preview_frame ?? beat.frame_start ?? null,
    camera: beat.camera ?? null,
    interpolation: beat.interpolation ?? "BEZIER",
    camera_motion: beat.camera_motion ?? {},
    physics_cues: Array.isArray(beat.physics_cues) ? beat.physics_cues : [],
    fps: beatsDoc?.fps ?? 24,
  };
}

export function hashSingleBeat(beat, beatsDoc = null) {
  return sha256Json(normalizeBeatForHash(beat, beatsDoc));
}

function getAffectingModulesForBeat(beat, modulesDoc) {
  const modules = Array.isArray(modulesDoc?.modules)
    ? modulesDoc.modules
    : Array.isArray(modulesDoc)
    ? modulesDoc
    : [];
  const cuedIds = new Set(
    (Array.isArray(beat?.physics_cues) ? beat.physics_cues : [])
      .map((c) => (typeof c?.module_id === "string" ? c.module_id.trim() : ""))
      .filter(Boolean)
  );
  const bStart = Number(beat?.frame_start ?? 1);
  const bEnd = Number(beat?.frame_end ?? bStart);

  return modules
    .filter((m) => {
      if (!m || typeof m !== "object") return false;
      if (cuedIds.has(m.id)) return true;
      if (m.target_type === "scene") return true;
      const mStart = m.params?.frame_start;
      const mEnd = m.params?.frame_end;
      if (mStart === undefined || mEnd === undefined) return true;
      return Number(mStart) <= bEnd && Number(mEnd) >= bStart;
    })
    .sort((a, b) => String(a.id || "").localeCompare(String(b.id || "")));
}

export function computeBeatContentHash(beat, { beatsDoc = null, modulesDoc = null, fresh = null } = {}) {
  const affecting = getAffectingModulesForBeat(beat, modulesDoc);
  return sha256Json({
    beat_hash: hashSingleBeat(beat, beatsDoc),
    modules: affecting.map((m) => ({
      id: m.id,
      config_hash: hashSingleModule(m),
      applied_hash: fresh?.last_applied_module_hashes?.[m.id] ?? null,
      baked_hash: fresh?.last_baked_module_hashes?.[m.id] ?? null,
      bake_status: m.bake_status ?? null,
      last_baked_at: m.last_baked_at ?? null,
    })),
  });
}

export function buildPresetKey({ mode = "beat_still", quality = "draft", engine = "auto" } = {}) {
  return `${mode || "beat_still"}:${quality || "draft"}:${engine || "auto"}`;
}

function normalizePresetForHash(preset = {}, beat = null) {
  return {
    mode: preset?.mode || "beat_still",
    quality: preset?.quality || "draft",
    engine: preset?.engine || "auto",
    width: preset?.width ?? null,
    height: preset?.height ?? null,
    samples: preset?.samples ?? null,
    frame: preset?.frame ?? null,
    frame_start: preset?.frame_start ?? null,
    frame_end: preset?.frame_end ?? null,
    camera: preset?.camera ?? beat?.camera ?? null,
  };
}

export function computeBeatRenderHash(beat, { beatsDoc = null, modulesDoc = null, fresh = null, preset = {} } = {}) {
  const contentHash = computeBeatContentHash(beat, { beatsDoc, modulesDoc, fresh });
  return sha256Json({
    content_hash: contentHash,
    preset: normalizePresetForHash(preset, beat),
  });
}

function fileExistsNonEmpty(filePath) {
  try {
    if (!filePath) return false;
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function getEnabledBakeableModules(modules, catalogByType = null) {
  const bakeableTypes = new Set(
    catalogByType
      ? Object.values(catalogByType)
          .filter((m) => m.bakeable)
          .map((m) => m.type)
      : ["mantaflow_domain", "mantaflow_emitter", "rigid_body", "force_field"]
  );
  const hasEnabledDomain = modules.some((m) => m.type === "mantaflow_domain" && m.enabled !== false);
  return modules.filter((m) => {
    if (m.enabled === false || !bakeableTypes.has(m.type)) return false;
    if (m.type === "mantaflow_emitter" && !hasEnabledDomain) return false;
    return true;
  });
}

export function readFreshness(proj) {
  try {
    const raw = fs.readFileSync(proj.freshnessPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return {
        ...parsed,
        last_applied_module_hashes:
          parsed.last_applied_module_hashes && typeof parsed.last_applied_module_hashes === "object"
            ? parsed.last_applied_module_hashes
            : {},
        last_baked_module_hashes:
          parsed.last_baked_module_hashes && typeof parsed.last_baked_module_hashes === "object"
            ? parsed.last_baked_module_hashes
            : {},
        last_renders:
          parsed.last_renders && typeof parsed.last_renders === "object" ? parsed.last_renders : {},
        last_rendered_beats:
          parsed.last_rendered_beats && typeof parsed.last_rendered_beats === "object"
            ? parsed.last_rendered_beats
            : {},
      };
    }
  } catch {
    // ignore missing/corrupt freshness file
  }
  return {
    project: proj.id,
    last_applied_modules_hash: null,
    last_baked_modules_hash: null,
    last_applied_module_hashes: {},
    last_baked_module_hashes: {},
    last_synced_beats_hash: null,
    last_rendered_hash: null,
    last_applied_at: null,
    last_baked_at: null,
    last_synced_at: null,
    last_rendered_at: null,
    last_renders: {},
    last_rendered_beats: {},
  };
}

function writeFreshnessAtomic(proj, data) {
  fs.mkdirSync(path.dirname(proj.freshnessPath), { recursive: true });
  const tmpPath = `${proj.freshnessPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, proj.freshnessPath);
  return data;
}

export function markApplied(proj, modulesDoc, appliedIds = null) {
  const cur = readFreshness(proj);
  const modules = Array.isArray(modulesDoc?.modules) ? modulesDoc.modules : [];
  const modulesHash = hashModulesConfig(modulesDoc);
  const appliedSet = Array.isArray(appliedIds) || appliedIds instanceof Set ? new Set(appliedIds) : null;
  const prevMap =
    cur.last_applied_module_hashes && typeof cur.last_applied_module_hashes === "object"
      ? cur.last_applied_module_hashes
      : {};
  const nextMap = {};
  for (const m of modules) {
    if (!appliedSet || appliedSet.has(m.id)) {
      nextMap[m.id] = hashSingleModule(m);
    } else if (prevMap[m.id] !== undefined) {
      nextMap[m.id] = prevMap[m.id];
    }
  }
  const enabledModules = modules.filter((m) => m.enabled !== false);
  const allEnabledApplied = enabledModules.every((m) => nextMap[m.id] === hashSingleModule(m));

  return writeFreshnessAtomic(proj, {
    ...cur,
    project: proj.id,
    last_applied_modules_hash: allEnabledApplied ? modulesHash : null,
    last_applied_module_hashes: nextMap,
    last_applied_at: new Date().toISOString(),
  });
}

export function markBaked(proj, modulesDoc, bakedIds = null) {
  const cur = readFreshness(proj);
  const modules = Array.isArray(modulesDoc?.modules) ? modulesDoc.modules : [];
  const modulesHash = hashModulesConfig(modulesDoc);
  const bakedSet = Array.isArray(bakedIds) || bakedIds instanceof Set ? new Set(bakedIds) : null;
  const prevMap =
    cur.last_baked_module_hashes && typeof cur.last_baked_module_hashes === "object"
      ? cur.last_baked_module_hashes
      : {};
  const nextMap = {};
  for (const m of modules) {
    if (!bakedSet || bakedSet.has(m.id)) {
      nextMap[m.id] = hashSingleModule(m);
    } else if (prevMap[m.id] !== undefined) {
      nextMap[m.id] = prevMap[m.id];
    }
  }
  const enabledBakeable = getEnabledBakeableModules(modules);
  const allBakeableFresh = enabledBakeable.every(
    (m) => m.bake_status === "baked" && nextMap[m.id] === hashSingleModule(m)
  );

  return writeFreshnessAtomic(proj, {
    ...cur,
    project: proj.id,
    last_baked_modules_hash: allBakeableFresh ? modulesHash : null,
    last_baked_module_hashes: nextMap,
    last_baked_at: new Date().toISOString(),
  });
}

export function markBeatsSynced(proj, beatsDoc) {
  const cur = readFreshness(proj);
  const beatsHash = sha256Json(beatsDoc || {});
  return writeFreshnessAtomic(proj, {
    ...cur,
    project: proj.id,
    last_synced_beats_hash: beatsHash,
    last_synced_at: new Date().toISOString(),
  });
}

export function isBeatRenderClean(
  proj,
  { beat, beatsDoc = null, modulesDoc = null, preset = {}, force = false } = {}
) {
  const presetKey = buildPresetKey(preset);
  if (force || !beat || !beat.id) {
    return {
      clean: false,
      reason: force ? "forced" : "no_beat",
      preset_key: presetKey,
      content_hash: null,
      state_hash: null,
      record: null,
    };
  }

  const fresh = readFreshness(proj);
  const contentHash = computeBeatContentHash(beat, { beatsDoc, modulesDoc, fresh });
  const expectedHash = computeBeatRenderHash(beat, { beatsDoc, modulesDoc, fresh, preset });
  const record = fresh.last_rendered_beats?.[beat.id]?.[presetKey] || null;

  if (!record) {
    return {
      clean: false,
      reason: "never_rendered",
      preset_key: presetKey,
      content_hash: contentHash,
      state_hash: expectedHash,
      record: null,
    };
  }
  if (record.state_hash !== expectedHash) {
    return {
      clean: false,
      reason: "hash_mismatch",
      preset_key: presetKey,
      content_hash: contentHash,
      state_hash: expectedHash,
      record,
    };
  }
  if (!fileExistsNonEmpty(record.out_path)) {
    return {
      clean: false,
      reason: "output_missing",
      preset_key: presetKey,
      content_hash: contentHash,
      state_hash: expectedHash,
      record,
    };
  }

  return {
    clean: true,
    reason: "cache_hit",
    preset_key: presetKey,
    content_hash: contentHash,
    state_hash: expectedHash,
    record,
  };
}

export function markBeatsRendered(
  proj,
  { modulesDoc, beatsDoc, entries = [], mode = null, outPath = null, url = null, updateGlobalRender = true } = {}
) {
  const cur = readFreshness(proj);
  const modulesHash = hashModulesConfig(modulesDoc);
  const beatsHash = sha256Json(beatsDoc || {});
  const combined = sha256Json({ modulesHash, beatsHash });
  const now = new Date().toISOString();

  const nextRenders = { ...(cur.last_renders || {}) };
  const nextBeats = { ...(cur.last_rendered_beats || {}) };

  for (const e of entries) {
    if (!e || !e.beat_id) continue;
    const presetKey = e.preset_key || buildPresetKey(e.preset || { mode: e.mode, quality: e.quality, engine: e.engine });
    const prevBeatMap =
      nextBeats[e.beat_id] && typeof nextBeats[e.beat_id] === "object" ? { ...nextBeats[e.beat_id] } : {};
    prevBeatMap[presetKey] = {
      beat_id: e.beat_id,
      preset_key: presetKey,
      mode: e.mode || mode || "beat_still",
      quality: e.quality || "draft",
      engine: e.engine || "auto",
      resolved_engine: e.resolved_engine || null,
      width: e.width ?? null,
      height: e.height ?? null,
      samples: e.samples ?? null,
      frame: e.frame ?? null,
      camera: e.camera ?? null,
      out_path: e.out_path || null,
      url: e.url || null,
      rendered_at: now,
      content_hash: e.content_hash || null,
      state_hash: e.state_hash || null,
    };
    nextBeats[e.beat_id] = prevBeatMap;

    const eMode = e.mode || mode;
    if (eMode && e.out_path) {
      nextRenders[eMode] = {
        out_path: e.out_path,
        url: e.url || null,
        rendered_at: now,
        state_hash: combined,
      };
    }
  }

  if (mode && outPath) {
    nextRenders[mode] = {
      out_path: outPath,
      url: url || null,
      rendered_at: now,
      state_hash: combined,
    };
  }

  return writeFreshnessAtomic(proj, {
    ...cur,
    project: proj.id,
    last_rendered_hash: updateGlobalRender ? combined : cur.last_rendered_hash,
    last_rendered_at: now,
    last_renders: nextRenders,
    last_rendered_beats: nextBeats,
  });
}

export function markRendered(
  proj,
  { modulesDoc, beatsDoc, mode, outPath, url, beat = null, preset = null, resolvedEngine = null } = {}
) {
  const cur = readFreshness(proj);
  const modulesHash = hashModulesConfig(modulesDoc);
  const beatsHash = sha256Json(beatsDoc || {});
  const combined = sha256Json({ modulesHash, beatsHash });
  const now = new Date().toISOString();
  const nextRenders = { ...(cur.last_renders || {}) };
  if (mode) {
    nextRenders[mode] = {
      out_path: outPath || null,
      url: url || null,
      rendered_at: now,
      state_hash: combined,
    };
  }

  const nextBeats = { ...(cur.last_rendered_beats || {}) };
  if (beat && beat.id) {
    const effPreset = preset || { mode: mode || "beat_still", quality: "lookdev", engine: "cycles" };
    const presetKey = buildPresetKey(effPreset);
    const contentHash = computeBeatContentHash(beat, { beatsDoc, modulesDoc, fresh: cur });
    const stateHash = computeBeatRenderHash(beat, { beatsDoc, modulesDoc, fresh: cur, preset: effPreset });
    const prevBeatMap =
      nextBeats[beat.id] && typeof nextBeats[beat.id] === "object" ? { ...nextBeats[beat.id] } : {};
    prevBeatMap[presetKey] = {
      beat_id: beat.id,
      preset_key: presetKey,
      mode: effPreset.mode || mode || "beat_still",
      quality: effPreset.quality || "lookdev",
      engine: effPreset.engine || "cycles",
      resolved_engine: resolvedEngine || null,
      width: effPreset.width ?? null,
      height: effPreset.height ?? null,
      samples: effPreset.samples ?? null,
      frame: effPreset.frame ?? null,
      camera: effPreset.camera ?? beat.camera ?? null,
      out_path: outPath || null,
      url: url || null,
      rendered_at: now,
      content_hash: contentHash,
      state_hash: stateHash,
    };
    nextBeats[beat.id] = prevBeatMap;
  }

  return writeFreshnessAtomic(proj, {
    ...cur,
    project: proj.id,
    last_rendered_hash: combined,
    last_rendered_at: now,
    last_renders: nextRenders,
    last_rendered_beats: nextBeats,
  });
}

function safeStat(filePath) {
  try {
    if (!filePath) return null;
    const st = fs.statSync(filePath);
    return { size: st.size, mtimeMs: st.mtimeMs, mtime: st.mtime.toISOString() };
  } catch {
    return null;
  }
}

export function listProjectArtifacts(proj) {
  const studioFiles = [];
  let latestStudioMtimeMs = 0;
  try {
    if (fs.existsSync(proj.renderDir)) {
      for (const name of fs.readdirSync(proj.renderDir).sort()) {
        const full = path.join(proj.renderDir, name);
        const st = safeStat(full);
        if (!st) continue;
        if (st.mtimeMs > latestStudioMtimeMs) latestStudioMtimeMs = st.mtimeMs;
        studioFiles.push({
          name,
          url: `${proj.renderUrlPrefix}/${encodeURIComponent(name)}`,
          size: st.size,
          mtime: st.mtime,
        });
      }
    }
  } catch {
    // ignore
  }

  const studioPreview = path.join(proj.renderDir, "preview_eevee.mp4");
  const studioFinal = path.join(proj.renderDir, "final_cycles.mp4");
  const studioSheet = path.join(proj.renderDir, "contact_sheet.png");

  const previewStat = safeStat(studioPreview) || safeStat(proj.previewMp4);
  const finalStat = safeStat(studioFinal) || safeStat(proj.finalMp4);
  const sheetStat = safeStat(studioSheet) || safeStat(proj.contactSheet);
  const workBlendStat = safeStat(proj.workingBlend);
  const legacyBlendStat = safeStat(proj.legacyFinalBlend);
  const baseBlendStat = safeStat(proj.baseBlend);

  return {
    preview_mp4: previewStat ? previewStat.size : 0,
    final_mp4: finalStat ? finalStat.size : 0,
    contact_sheet: sheetStat ? sheetStat.size : 0,
    blend_file: (workBlendStat || legacyBlendStat || baseBlendStat)?.size || 0,
    working_blend: workBlendStat,
    base_blend: baseBlendStat,
    studio_renders: studioFiles,
    latest_studio_mtime_ms: latestStudioMtimeMs,
  };
}

export function computeFreshness(proj, { modulesDoc, beatsDoc, catalogByType } = {}) {
  const fresh = readFreshness(proj);
  const artifacts = listProjectArtifacts(proj);
  const modules = Array.isArray(modulesDoc?.modules) ? modulesDoc.modules : [];
  const modulesHash = hashModulesConfig(modulesDoc);
  const beatsHash = sha256Json(beatsDoc || {});
  const combinedHash = sha256Json({ modulesHash, beatsHash });

  const hasWorkingBlend = Boolean(artifacts.working_blend);
  const enabledModules = modules.filter((m) => m.enabled !== false);
  const hasPerModuleApplied =
    fresh.last_applied_module_hashes && typeof fresh.last_applied_module_hashes === "object";
  const anyEnabledUnapplied = hasPerModuleApplied
    ? enabledModules.some((m) => fresh.last_applied_module_hashes[m.id] !== hashSingleModule(m))
    : false;

  const modulesDirty =
    modules.length > 0 &&
    (!hasWorkingBlend ||
      !fresh.last_applied_modules_hash ||
      fresh.last_applied_modules_hash !== modulesHash ||
      anyEnabledUnapplied);

  const enabledBakeable = getEnabledBakeableModules(modules, catalogByType);
  const unbakedExists = enabledBakeable.some((m) => m.bake_status !== "baked");
  const hasPerModuleBaked =
    fresh.last_baked_module_hashes && typeof fresh.last_baked_module_hashes === "object";
  const bakeHashMismatch = hasPerModuleBaked
    ? enabledBakeable.some((m) => fresh.last_baked_module_hashes[m.id] !== hashSingleModule(m))
    : !fresh.last_baked_modules_hash || fresh.last_baked_modules_hash !== modulesHash;
  const bakeDirty = enabledBakeable.length > 0 && (unbakedExists || bakeHashMismatch);

  const beatsDirty = !fresh.last_synced_beats_hash || fresh.last_synced_beats_hash !== beatsHash || !hasWorkingBlend;

  const workNewerThanRender =
    hasWorkingBlend &&
    artifacts.latest_studio_mtime_ms > 0 &&
    artifacts.working_blend.mtimeMs > artifacts.latest_studio_mtime_ms + 50;

  const rendersStale =
    !fresh.last_rendered_hash ||
    fresh.last_rendered_hash !== combinedHash ||
    workNewerThanRender ||
    modulesDirty ||
    bakeDirty ||
    beatsDirty;

  const reasons = [];
  if (!hasWorkingBlend) reasons.push("Working .blend copy not initialized yet");
  if (modulesDirty) reasons.push("Physics/behavior modules changed since last Apply to Scene");
  if (bakeDirty) reasons.push("Bakeable physics modules need Bake Physics in Blender");
  if (beatsDirty) reasons.push("Story beats changed since last Blender Sync");
  if (rendersStale && !modulesDirty && !bakeDirty && !beatsDirty) {
    reasons.push("Studio renders are out of date with latest scene/beats");
  }

  const beatsList = Array.isArray(beatsDoc?.beats) ? beatsDoc.beats : [];
  const beatsDirtyMap = {};
  const dirtyBeatIds = [];
  const beatsPerIdHashes = {};
  const lastRenderedBeats = fresh.last_rendered_beats || {};

  for (const beat of beatsList) {
    if (!beat || !beat.id) continue;
    const contentHash = computeBeatContentHash(beat, { beatsDoc, modulesDoc, fresh });
    beatsPerIdHashes[beat.id] = contentHash;
    const beatRecords = lastRenderedBeats[beat.id] && typeof lastRenderedBeats[beat.id] === "object"
      ? Object.values(lastRenderedBeats[beat.id])
      : [];
    const hasCleanRecord = beatRecords.some(
      (rec) => rec && rec.content_hash === contentHash && fileExistsNonEmpty(rec.out_path)
    );
    const isBeatDirty = !hasCleanRecord;
    beatsDirtyMap[beat.id] = isBeatDirty;
    if (isBeatDirty) {
      dirtyBeatIds.push(beat.id);
    }
  }

  return {
    stale: Boolean(modulesDirty || bakeDirty || beatsDirty || rendersStale),
    modules_dirty: modulesDirty,
    bake_dirty: bakeDirty,
    beats_dirty: beatsDirty,
    renders_stale: rendersStale,
    beats_dirty_map: beatsDirtyMap,
    dirty_beat_ids: dirtyBeatIds,
    last_rendered_beats: lastRenderedBeats,
    reasons,
    hashes: {
      modules: modulesHash,
      beats: beatsHash,
      beats_per_id: beatsPerIdHashes,
      applied_modules: fresh.last_applied_modules_hash,
      baked_modules: fresh.last_baked_modules_hash,
      synced_beats: fresh.last_synced_beats_hash,
      rendered: fresh.last_rendered_hash,
    },
    timestamps: {
      last_applied_at: fresh.last_applied_at,
      last_baked_at: fresh.last_baked_at,
      last_synced_at: fresh.last_synced_at,
      last_rendered_at: fresh.last_rendered_at,
    },
    artifacts,
  };
}
