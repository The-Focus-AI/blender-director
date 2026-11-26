import fs from "node:fs";
import path from "node:path";

export const DEFAULT_PROJECT_ID = "gemini_study_v2";

export const PRESERVED_V1_REL_PATHS = [
  "gemini_study_base.blend",
  "gemini_study_promo.blend",
  "shots/gemini_promo_sequence.json",
  "scripts/build_gemini_study.py",
  "scripts/gemini_study_animator.py",
  "renders/gemini_stills",
  "renders/gemini_preview.mp4",
  "renders/gemini_final.mp4",
  "storyboard/contact_sheet_gemini.png",
];

const BUILTIN_SPECS = [
  {
    id: "gemini_study_v2",
    label: "Google Gemini — Royal Study v2 (Volumetric Physics)",
    subtitle: "3 Volumetric Stations + Mantaflow Smoke + Chiaroscuro Oak · 7 Shots · 28s",
    baseBlendRel: "gemini_study_v2_base.blend",
    legacyFinalBlendRel: "gemini_study_v2_promo.blend",
    seqRel: "shots/gemini_promo_v2_sequence.json",
    manifestRel: "renders/gemini_v2_stills/manifest.json",
    stillsDirRel: "renders/gemini_v2_stills",
    stillsUrlPrefix: "/renders/gemini_v2_stills",
    previewMp4Rel: "renders/gemini_v2_preview.mp4",
    previewMp4Url: "/renders/gemini_v2_preview.mp4",
    finalMp4Rel: "renders/gemini_v2_final.mp4",
    finalMp4Url: "/renders/gemini_v2_final.mp4",
    contactSheetRel: "storyboard/contact_sheet_gemini_v2.png",
    contactSheetUrl: "/storyboard/contact_sheet_gemini_v2.png",
    rigName: "Gemini_Study_Rig",
    preservedV1: false,
  },
  {
    id: "gemini_study",
    label: "Google Gemini — 18th c. Royal Study (v1 Master)",
    subtitle: "3 Stations (Argon->Carbon, Hydrogen Balmer, Neon) · 7 Shots · 28s",
    baseBlendRel: "gemini_study_base.blend",
    legacyFinalBlendRel: "gemini_study_promo.blend",
    seqRel: "shots/gemini_promo_sequence.json",
    manifestRel: "renders/gemini_stills/manifest.json",
    stillsDirRel: "renders/gemini_stills",
    stillsUrlPrefix: "/renders/gemini_stills",
    previewMp4Rel: "renders/gemini_preview.mp4",
    previewMp4Url: "/renders/gemini_preview.mp4",
    finalMp4Rel: "renders/gemini_final.mp4",
    finalMp4Url: "/renders/gemini_final.mp4",
    contactSheetRel: "storyboard/contact_sheet_gemini.png",
    contactSheetUrl: "/storyboard/contact_sheet_gemini.png",
    rigName: "Gemini_Study_Rig",
    preservedV1: true,
  },
  {
    id: "dark_lab",
    label: "Dark Bench — Emission Spectra (9 Tubes)",
    subtitle: "9 Tubes · 9 Shots · 30s Legacy Prototype",
    baseBlendRel: "emission_spectra_lab.blend",
    legacyFinalBlendRel: "emission_spectra_ignition.blend",
    seqRel: "shots/ignition_sequence.json",
    manifestRel: "renders/ignition_stills/manifest.json",
    stillsDirRel: "renders/ignition_stills",
    stillsUrlPrefix: "/renders/ignition_stills",
    previewMp4Rel: "renders/ignition_preview.mp4",
    previewMp4Url: "/renders/ignition_preview.mp4",
    finalMp4Rel: "renders/ignition_final.mp4",
    finalMp4Url: "/renders/ignition_final.mp4",
    contactSheetRel: "storyboard/contact_sheet_ignition.png",
    contactSheetUrl: "/storyboard/contact_sheet_ignition.png",
    rigName: "Lab_Ignition_Rig",
    preservedV1: false,
  },
];

const KNOWN_BLEND_TO_PROJECT = new Map([
  ["gemini_study_v2_base.blend", "gemini_study_v2"],
  ["gemini_study_v2_promo.blend", "gemini_study_v2"],
  ["gemini_study_base.blend", "gemini_study"],
  ["gemini_study_promo.blend", "gemini_study"],
  ["emission_spectra_lab.blend", "dark_lab"],
  ["emission_spectra_ignition.blend", "dark_lab"],
]);

const DISCOVERED_EXTRA_SPECS = new Map([
  [
    "emission_spectra_multicam.blend",
    {
      id: "emission_spectra_multicam",
      label: "Emission Spectra Lab — Multicam (6 Shots)",
      subtitle: "Discovered .blend · Paired with shots/shot_list.json · 168 frames",
      seqRel: "shots/shot_list.json",
      manifestRel: "renders/multicam_stills/manifest.json",
      stillsDirRel: "renders/multicam_stills",
      stillsUrlPrefix: "/renders/multicam_stills",
      previewMp4Rel: "renders/multicam_eevee.mp4",
      previewMp4Url: "/renders/multicam_eevee.mp4",
      finalMp4Rel: "renders/studio/emission_spectra_multicam/final_cycles.mp4",
      finalMp4Url: "/renders/studio/emission_spectra_multicam/final_cycles.mp4",
      contactSheetRel: "storyboard/contact_sheet_multicam.png",
      contactSheetUrl: "/storyboard/contact_sheet_multicam.png",
      rigName: "Studio_Cue_Rig",
    },
  ],
]);

export function sanitizeProjectId(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function isPreservedPath(rootDir, targetPath) {
  if (!targetPath) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  for (const rel of PRESERVED_V1_REL_PATHS) {
    const absPreserved = path.resolve(resolvedRoot, rel);
    if (resolvedTarget === absPreserved || resolvedTarget.startsWith(absPreserved + path.sep)) {
      return true;
    }
  }
  return false;
}

export function assertWritablePath(rootDir, targetPath, description = "target path") {
  if (isPreservedPath(rootDir, targetPath)) {
    const err = new Error(`Refusing to mutate preserved v1 asset (${description}): ${targetPath}`);
    err.code = "PRESERVED_ASSET_GUARD";
    err.statusCode = 403;
    throw err;
  }
}

function hydrateProject(rootDir, spec, discovered = false) {
  const id = spec.id;
  const workDir = path.join(rootDir, "studio", "work", id);
  const workingBlend = path.join(workDir, "working.blend");
  const cacheRoot = path.join(workDir, "caches");
  const renderDir = path.join(rootDir, "renders", "studio", id);
  const configPath = path.join(rootDir, "studio", "configs", `${id}.studio.json`);
  const sequenceOverridePath = path.join(workDir, "sequence.json");
  const freshnessPath = path.join(workDir, "freshness.json");

  const baseBlend = spec.baseBlendRel ? path.join(rootDir, spec.baseBlendRel) : null;
  const legacyFinalBlend = spec.legacyFinalBlendRel ? path.join(rootDir, spec.legacyFinalBlendRel) : null;
  const seqPath = spec.seqRel ? path.join(rootDir, spec.seqRel) : null;
  const manifestPath = spec.manifestRel ? path.join(rootDir, spec.manifestRel) : null;
  const stillsDir = spec.stillsDirRel ? path.join(rootDir, spec.stillsDirRel) : renderDir;
  const previewMp4 = spec.previewMp4Rel ? path.join(rootDir, spec.previewMp4Rel) : path.join(renderDir, "preview_eevee.mp4");
  const finalMp4 = spec.finalMp4Rel ? path.join(rootDir, spec.finalMp4Rel) : path.join(renderDir, "final_cycles.mp4");
  const contactSheet = spec.contactSheetRel ? path.join(rootDir, spec.contactSheetRel) : path.join(renderDir, "contact_sheet.png");

  const hasWorking = fs.existsSync(workingBlend);
  const hasBase = Boolean(baseBlend && fs.existsSync(baseBlend));
  const status = hasWorking ? "working_copy_ready" : hasBase ? "base_only" : "missing_blend";

  return {
    id,
    label: spec.label,
    name: spec.label,
    subtitle: spec.subtitle,
    discovered,
    preservedV1: Boolean(spec.preservedV1),
    rigName: spec.rigName || "Studio_Cue_Rig",
    baseBlend,
    legacyFinalBlend,
    workDir,
    workingBlend,
    workBlend: workingBlend,
    cacheRoot,
    renderDir,
    renderUrlPrefix: `/renders/studio/${id}`,
    configPath,
    sequenceOverridePath,
    freshnessPath,
    seqPath,
    manifestPath,
    stillsDir,
    stillsUrlPrefix: spec.stillsUrlPrefix || `/renders/studio/${id}`,
    previewMp4,
    previewMp4Url: spec.previewMp4Url || `/renders/studio/${id}/preview_eevee.mp4`,
    finalMp4,
    finalMp4Url: spec.finalMp4Url || `/renders/studio/${id}/final_cycles.mp4`,
    contactSheet,
    contactSheetUrl: spec.contactSheetUrl || `/renders/studio/${id}/contact_sheet.png`,
    status,
  };
}

export function discoverProjects(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const registry = new Map();

  for (const spec of BUILTIN_SPECS) {
    registry.set(spec.id, hydrateProject(resolvedRoot, spec, false));
  }

  let entries = [];
  try {
    entries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fname = entry.name;
    if (!fname.endsWith(".blend") || fname.endsWith(".blend1")) continue;
    if (KNOWN_BLEND_TO_PROJECT.has(fname)) continue;

    const extra = DISCOVERED_EXTRA_SPECS.get(fname);
    if (extra) {
      registry.set(
        extra.id,
        hydrateProject(
          resolvedRoot,
          {
            ...extra,
            baseBlendRel: fname,
            preservedV1: false,
          },
          true
        )
      );
      continue;
    }

    const stem = fname.slice(0, -".blend".length);
    const id = sanitizeProjectId(stem);
    if (!id || registry.has(id)) continue;

    const candidateSeqs = [
      path.join("shots", `${stem}_sequence.json`),
      path.join("shots", `${stem}.json`),
    ];
    const seqRel = candidateSeqs.find((rel) => fs.existsSync(path.join(resolvedRoot, rel))) || null;

    registry.set(
      id,
      hydrateProject(
        resolvedRoot,
        {
          id,
          label: `${stem} (Discovered .blend)`,
          subtitle: seqRel ? `Discovered .blend · Paired with ${seqRel}` : `Discovered workspace scene (${fname})`,
          baseBlendRel: fname,
          seqRel,
          stillsDirRel: path.join("renders", "studio", id),
          stillsUrlPrefix: `/renders/studio/${id}`,
          previewMp4Rel: path.join("renders", "studio", id, "preview_eevee.mp4"),
          previewMp4Url: `/renders/studio/${id}/preview_eevee.mp4`,
          finalMp4Rel: path.join("renders", "studio", id, "final_cycles.mp4"),
          finalMp4Url: `/renders/studio/${id}/final_cycles.mp4`,
          contactSheetRel: path.join("renders", "studio", id, "contact_sheet.png"),
          contactSheetUrl: `/renders/studio/${id}/contact_sheet.png`,
          rigName: "Studio_Cue_Rig",
          preservedV1: false,
        },
        true
      )
    );
  }

  return Array.from(registry.values());
}

export function getProjectById(rootDir, projectId) {
  const all = discoverProjects(rootDir);
  const targetId = projectId || DEFAULT_PROJECT_ID;
  const found = all.find((p) => p.id === targetId);
  if (!found) {
    const err = new Error(`Unknown project: ${targetId}`);
    err.code = "PROJECT_NOT_FOUND";
    err.statusCode = 404;
    throw err;
  }
  return found;
}

export function listProjects(rootDir) {
  return discoverProjects(rootDir).map((p) => ({
    id: p.id,
    label: p.label,
    name: p.name,
    subtitle: p.subtitle,
    workingBlend: p.workingBlend,
    baseBlend: p.baseBlend,
    status: p.status,
    discovered: p.discovered,
    preserved_v1: p.preservedV1,
  }));
}

export function ensureWorkingCopy(proj, { rootDir }) {
  assertWritablePath(rootDir, proj.workingBlend, "workingBlend");
  assertWritablePath(rootDir, proj.workDir, "workDir");
  assertWritablePath(rootDir, proj.renderDir, "renderDir");
  assertWritablePath(rootDir, proj.configPath, "configPath");

  fs.mkdirSync(proj.workDir, { recursive: true });
  fs.mkdirSync(proj.cacheRoot, { recursive: true });
  fs.mkdirSync(proj.renderDir, { recursive: true });
  fs.mkdirSync(path.dirname(proj.configPath), { recursive: true });

  if (fs.existsSync(proj.workingBlend)) {
    return { workingBlend: proj.workingBlend, created: false };
  }

  const source =
    proj.baseBlend && fs.existsSync(proj.baseBlend)
      ? proj.baseBlend
      : proj.legacyFinalBlend && fs.existsSync(proj.legacyFinalBlend)
      ? proj.legacyFinalBlend
      : null;

  if (!source) {
    const err = new Error(`Base blend file not found for project ${proj.id}: ${proj.baseBlend}`);
    err.code = "BASE_BLEND_MISSING";
    err.statusCode = 404;
    throw err;
  }

  const tmpDest = `${proj.workingBlend}.tmp.${process.pid}`;
  fs.copyFileSync(source, tmpDest);
  fs.renameSync(tmpDest, proj.workingBlend);
  proj.status = "working_copy_ready";
  return { workingBlend: proj.workingBlend, created: true, source };
}

export function toProjectApiSummary(proj) {
  const studioPreview = path.join(proj.renderDir, "preview_eevee.mp4");
  const studioFinal = path.join(proj.renderDir, "final_cycles.mp4");
  const studioSheet = path.join(proj.renderDir, "contact_sheet.png");

  const previewUrl = fs.existsSync(studioPreview) ? `${proj.renderUrlPrefix}/preview_eevee.mp4` : proj.previewMp4Url;
  const finalUrl = fs.existsSync(studioFinal) ? `${proj.renderUrlPrefix}/final_cycles.mp4` : proj.finalMp4Url;
  const sheetUrl = fs.existsSync(studioSheet) ? `${proj.renderUrlPrefix}/contact_sheet.png` : proj.contactSheetUrl;

  return {
    id: proj.id,
    label: proj.label,
    name: proj.name,
    subtitle: proj.subtitle,
    discovered: proj.discovered,
    preserved_v1: proj.preservedV1,
    status: proj.status,
    base_blend: proj.baseBlend,
    baseBlend: proj.baseBlend,
    working_blend: proj.workingBlend,
    workingBlend: proj.workingBlend,
    work_dir: proj.workDir,
    cache_root: proj.cacheRoot,
    render_dir: proj.renderDir,
    render_url_prefix: proj.renderUrlPrefix,
    config_path: proj.configPath,
    stills_url_prefix: proj.stillsUrlPrefix,
    preview_mp4_url: previewUrl,
    final_mp4_url: finalUrl,
    contact_sheet_url: sheetUrl,
    rig_name: proj.rigName,
    final_blend: path.basename(fs.existsSync(proj.workingBlend) ? proj.workingBlend : proj.legacyFinalBlend || proj.baseBlend || "working.blend"),
  };
}
