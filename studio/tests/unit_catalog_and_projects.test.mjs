import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_PROJECT_ID,
  PRESERVED_V1_REL_PATHS,
  assertWritablePath,
  discoverProjects,
  ensureWorkingCopy,
  getProjectById,
  isPreservedPath,
  listProjects,
  sanitizeProjectId,
} from "../lib/projects.mjs";
import {
  MODULE_CATALOG,
  MODULE_CATALOG_BY_TYPE,
  buildApplyModulesPayload,
  buildBakeModulesPayload,
  getModuleCatalog,
  loadProjectModules,
  saveProjectModules,
  validateModulesDoc,
} from "../lib/module-catalog.mjs";
import { REPO_ROOT, createIsolatedWorkspace, sha256File } from "./helpers/test-env.mjs";

const ALL_13_TYPES = [
  "mantaflow_domain",
  "mantaflow_emitter",
  "volumetric_plasma",
  "rigid_body",
  "force_field",
  "behavior_flicker",
  "behavior_oscillate",
  "behavior_spark_burst",
  "behavior_plume_scroll",
  "behavior_pivot",
  "behavior_power_ramp",
  "optics_borosilicate",
  "optics_glare",
];

test("projects.mjs: BUILTIN_SPECS, discoverProjects, .blend1/working.blend exclusion, and 404 unknown", () => {
  const ws = createIsolatedWorkspace({ copyConfigs: false, symlinkBlends: false, symlinkShots: true });
  try {
    // Create synthetic .blend files + .blend1 backup
    fs.writeFileSync(path.join(ws.tmpRoot, "gemini_study_v2_base.blend"), "BLENDER-V2");
    fs.writeFileSync(path.join(ws.tmpRoot, "gemini_study_base.blend"), "BLENDER-V1");
    fs.writeFileSync(path.join(ws.tmpRoot, "emission_spectra_lab.blend"), "BLENDER-DARK");
    fs.writeFileSync(path.join(ws.tmpRoot, "emission_spectra_multicam.blend"), "BLENDER-MC");
    fs.writeFileSync(path.join(ws.tmpRoot, "custom_demo.blend"), "BLENDER-CUSTOM");
    fs.writeFileSync(path.join(ws.tmpRoot, "custom_demo.blend1"), "BACKUP-IGNORE");
    fs.writeFileSync(path.join(ws.tmpRoot, "working.blend"), "WORKING-IGNORE");

    const projects = discoverProjects(ws.tmpRoot);
    const ids = projects.map((p) => p.id);

    assert.ok(ids.includes(DEFAULT_PROJECT_ID));
    assert.ok(ids.includes("gemini_study"));
    assert.ok(ids.includes("dark_lab"));
    assert.ok(ids.includes("emission_spectra_multicam"));
    assert.ok(ids.includes("custom_demo"));

    // .blend1 should not be discovered as a separate project
    assert.equal(ids.filter((id) => id.includes("blend1")).length, 0);

    const mc = getProjectById(ws.tmpRoot, "emission_spectra_multicam");
    assert.equal(mc.discovered, true);
    assert.equal(path.basename(mc.seqPath), "shot_list.json");
    assert.equal(mc.status, "base_only");

    const custom = getProjectById(ws.tmpRoot, "custom_demo");
    assert.equal(custom.discovered, true);
    assert.equal(custom.seqPath, null);

    // listProjects API summary shape
    const summaries = listProjects(ws.tmpRoot);
    assert.ok(summaries.some((s) => s.id === "gemini_study_v2" && s.workingBlend && s.baseBlend));

    // Unknown project -> 404 PROJECT_NOT_FOUND
    assert.throws(
      () => getProjectById(ws.tmpRoot, "does_not_exist_xyz"),
      (err) => err.statusCode === 404 && err.code === "PROJECT_NOT_FOUND"
    );

    // sanitizeProjectId
    assert.equal(sanitizeProjectId("  My Scene (v2)! "), "my_scene_v2");
  } finally {
    ws.cleanup();
  }
});

test("projects.mjs: PRESERVED_V1_REL_PATHS guard (403) and ensureWorkingCopy isolation", () => {
  const ws = createIsolatedWorkspace({ copyConfigs: false, symlinkBlends: false, symlinkShots: false });
  try {
    for (const rel of PRESERVED_V1_REL_PATHS) {
      const abs = path.join(ws.tmpRoot, rel);
      assert.equal(isPreservedPath(ws.tmpRoot, abs), true, `Expected ${rel} to be preserved`);
      assert.throws(
        () => assertWritablePath(ws.tmpRoot, abs, rel),
        (err) => err.statusCode === 403 && err.code === "PRESERVED_ASSET_GUARD"
      );
    }

    // Nested file inside preserved directory is also guarded
    const nestedStill = path.join(ws.tmpRoot, "renders", "gemini_stills", "still_01.png");
    assert.equal(isPreservedPath(ws.tmpRoot, nestedStill), true);
    assert.throws(
      () => assertWritablePath(ws.tmpRoot, nestedStill),
      (err) => err.statusCode === 403 && err.code === "PRESERVED_ASSET_GUARD"
    );

    // ensureWorkingCopy copies baseBlend to studio/work/<id>/working.blend without mutating baseBlend
    const v1Base = path.join(ws.tmpRoot, "gemini_study_base.blend");
    fs.writeFileSync(v1Base, "PRESERVED-V1-BYTES");
    const v1HashBefore = sha256File(v1Base);

    const proj = getProjectById(ws.tmpRoot, "gemini_study");
    const first = ensureWorkingCopy(proj, { rootDir: ws.tmpRoot });
    assert.equal(first.created, true);
    assert.ok(fs.existsSync(proj.workingBlend));
    assert.equal(fs.readFileSync(proj.workingBlend, "utf8"), "PRESERVED-V1-BYTES");
    assert.equal(sha256File(v1Base), v1HashBefore);

    // Idempotent second call does not overwrite existing working copy
    fs.writeFileSync(proj.workingBlend, "MODIFIED-WORK-BYTES");
    const second = ensureWorkingCopy(proj, { rootDir: ws.tmpRoot });
    assert.equal(second.created, false);
    assert.equal(fs.readFileSync(proj.workingBlend, "utf8"), "MODIFIED-WORK-BYTES");
  } finally {
    ws.cleanup();
  }
});

test("module-catalog.mjs: all 13 module types, valid round-trip, optics_glare normalization, and negative validation", () => {
  const catalog = getModuleCatalog();
  assert.equal(catalog.ok, true);
  assert.equal(MODULE_CATALOG.length, 13);
  for (const type of ALL_13_TYPES) {
    assert.ok(MODULE_CATALOG_BY_TYPE[type], `Missing catalog type ${type}`);
  }

  // Valid round-trip containing all 13 module types
  const allModules = ALL_13_TYPES.map((type, idx) => {
    const def = MODULE_CATALOG_BY_TYPE[type];
    const targetType = def.default_target_type;
    const params = {};
    if (type === "optics_glare") {
      params.strength = 0.42; // legacy alias -> mix
    }
    return {
      id: `mod_${idx}_${type}`,
      type,
      target_type: targetType,
      target_name: targetType === "scene" ? "Scene" : `Target_${idx}`,
      enabled: true,
      params,
    };
  });

  const validRes = validateModulesDoc({ project: "test_proj", modules: allModules }, "test_proj");
  assert.equal(validRes.ok, true, validRes.error || "");
  assert.equal(validRes.value.modules.length, 13);

  const glareMod = validRes.value.modules.find((m) => m.type === "optics_glare");
  assert.equal(glareMod.params.mix, 0.42);
  assert.equal("strength" in glareMod.params, false);

  // Negative validations
  const badCases = [
    { name: "non-object root", doc: ["bad"] },
    { name: "missing modules array", doc: { project: "p" } },
    {
      name: "duplicate module ids",
      doc: {
        project: "p",
        modules: [
          { id: "dup", type: "optics_glare", target_type: "scene", target_name: "Scene", params: {} },
          { id: "dup", type: "optics_glare", target_type: "scene", target_name: "Scene", params: {} },
        ],
      },
    },
    {
      name: "unknown module type",
      doc: {
        project: "p",
        modules: [{ id: "m1", type: "nonexistent_physics", target_type: "scene", params: {} }],
      },
    },
    {
      name: "bad enum value",
      doc: {
        project: "p",
        modules: [
          {
            id: "m1",
            type: "mantaflow_domain",
            target_type: "object",
            target_name: "Dom",
            params: { domain_type: "PLASMA_INVALID" },
          },
        ],
      },
    },
    {
      name: "out-of-range integer",
      doc: {
        project: "p",
        modules: [
          {
            id: "m1",
            type: "mantaflow_domain",
            target_type: "object",
            target_name: "Dom",
            params: { resolution_max: 9999 },
          },
        ],
      },
    },
    {
      name: "bad color array",
      doc: {
        project: "p",
        modules: [
          {
            id: "m1",
            type: "volumetric_plasma",
            target_type: "material",
            target_name: "Mat",
            params: { core_color: [0.5, 99] },
          },
        ],
      },
    },
    {
      name: "frame_end < frame_start",
      doc: {
        project: "p",
        modules: [
          {
            id: "m1",
            type: "behavior_flicker",
            target_type: "material",
            target_name: "Mat",
            params: { frame_start: 100, frame_end: 20 },
          },
        ],
      },
    },
    {
      name: "missing target_name for object target",
      doc: {
        project: "p",
        modules: [
          {
            id: "m1",
            type: "rigid_body",
            target_type: "object",
            target_name: "",
            params: {},
          },
        ],
      },
    },
  ];

  for (const tc of badCases) {
    const res = validateModulesDoc(tc.doc, "p");
    assert.equal(res.ok, false, `Expected validation failure for ${tc.name}`);
    assert.equal(res.code, "VALIDATION_ERROR");
  }
});

test("module-catalog.mjs: buildApplyModulesPayload, buildBakeModulesPayload & emitter-without-domain check", () => {
  const ws = createIsolatedWorkspace({ copyConfigs: true });
  try {
    const proj = getProjectById(ws.tmpRoot, "gemini_study_v2");
    const modulesDoc = loadProjectModules(proj);
    assert.ok(modulesDoc.modules.length >= 8);

    const applyAll = buildApplyModulesPayload(proj, modulesDoc);
    assert.ok(applyAll.modules.length > 0);
    assert.equal(applyAll.work_blend, proj.workingBlend);

    assert.throws(
      () => buildApplyModulesPayload(proj, modulesDoc, ["missing_mod_id"]),
      (err) => err.statusCode === 404 && err.code === "MODULE_NOT_FOUND"
    );

    const bakeAll = buildBakeModulesPayload(proj, modulesDoc);
    assert.ok(bakeAll.module_ids.includes("mod_argon_smoke_domain"));

    // Emitter without active domain must fail 400 VALIDATION_ERROR
    const emitterOnlyDoc = {
      project: "gemini_study_v2",
      modules: [
        {
          id: "mod_emit_only",
          type: "mantaflow_emitter",
          target_type: "object",
          target_name: "EmitterObj",
          enabled: true,
          params: {},
        },
      ],
    };
    assert.throws(
      () => buildBakeModulesPayload(proj, emitterOnlyDoc),
      (err) => err.statusCode === 400 && err.code === "VALIDATION_ERROR"
    );

    // saveProjectModules persists cleanly in isolated workspace
    const saved = saveProjectModules(proj, { project: proj.id, modules: modulesDoc.modules }, { rootDir: ws.tmpRoot });
    assert.equal(saved.modules.length, modulesDoc.modules.length);
  } finally {
    ws.cleanup();
  }
});

test("module-catalog.mjs: on-disk studio/configs/*.studio.json pass validateModulesDoc", () => {
  for (const id of ["gemini_study_v2", "gemini_study", "dark_lab"]) {
    const cfgPath = path.join(REPO_ROOT, "studio", "configs", `${id}.studio.json`);
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const res = validateModulesDoc({ project: id, modules: cfg.modules }, id);
    assert.equal(res.ok, true, `${id}.studio.json modules invalid: ${res.error}`);
  }
});
