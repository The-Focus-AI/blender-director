import fs from "node:fs";
import path from "node:path";
import { assertWritablePath } from "./projects.mjs";

const BEHAVIOR_BASE_PARAMS = (overrides = {}) => [
  { key: "target_object", label: "Target Object", type: "string", default: overrides.target_object ?? "", description: "Blender object name to drive" },
  { key: "target_material", label: "Target Material", type: "string", default: overrides.target_material ?? "", description: "Optional material name" },
  { key: "target_property", label: "Target Property", type: "string", default: overrides.target_property ?? "EmissionPower", description: "RNA property or shader value node name" },
  { key: "frame_start", label: "Frame Start", type: "integer", default: overrides.frame_start ?? 1, min: 1, max: 10000, step: 1, description: "Activation start frame" },
  { key: "frame_end", label: "Frame End", type: "integer", default: overrides.frame_end ?? 672, min: 1, max: 10000, step: 1, description: "Activation end frame" },
  { key: "amplitude", label: "Amplitude", type: "number", default: overrides.amplitude ?? 1.0, min: 0, max: 1000, step: 0.05, description: "Peak modulation amplitude" },
  { key: "frequency", label: "Frequency", type: "number", default: overrides.frequency ?? 1.0, min: 0.001, max: 50, step: 0.05, description: "Oscillation / modulation rate" },
  { key: "easing", label: "Easing", type: "enum", default: overrides.easing ?? "BEZIER", options: ["BEZIER", "LINEAR", "CONSTANT"], description: "F-curve interpolation mode" },
  { key: "seed", label: "Random Seed", type: "integer", default: overrides.seed ?? 1, min: 0, max: 999999, step: 1, description: "Deterministic RNG seed" },
];

export const MODULE_CATALOG = [
  {
    type: "mantaflow_domain",
    label: "Mantaflow Smoke/Fire Domain",
    category: "physics",
    target_types: ["object"],
    default_target_type: "object",
    bakeable: true,
    description: "3D Mantaflow gas/liquid fluid simulation domain with OpenVDB caching",
    params: [
      { key: "resolution_max", label: "Max Resolution", type: "integer", default: 72, min: 24, max: 256, step: 8, description: "Domain voxel resolution divisions" },
      { key: "vorticity", label: "Vorticity", type: "number", default: 1.35, min: 0, max: 4, step: 0.05, description: "Curl turbulence strength" },
      { key: "burning_rate", label: "Burning Rate", type: "number", default: 1.22, min: 0.1, max: 5, step: 0.05, description: "Fuel combustion speed" },
      { key: "dissolve_speed", label: "Dissolve Speed", type: "integer", default: 24, min: 1, max: 200, step: 1, description: "Frames for smoke dissipation" },
      { key: "beta_buoyancy", label: "Heat Buoyancy (Beta)", type: "number", default: 0.95, min: -5, max: 10, step: 0.05, description: "Thermal upward lift" },
      { key: "frame_start", label: "Cache Start Frame", type: "integer", default: 1, min: 1, max: 10000, step: 1, description: "Simulation cache start frame" },
      { key: "frame_end", label: "Cache End Frame", type: "integer", default: 245, min: 1, max: 10000, step: 1, description: "Simulation cache end frame" },
      { key: "cache_dir", label: "Cache Subdir", type: "string", default: "", description: "Relative or auto-resolved OpenVDB cache directory" },
      { key: "domain_type", label: "Domain Type", type: "enum", default: "GAS", options: ["GAS", "LIQUID"], description: "Mantaflow solver domain type" },
    ],
  },
  {
    type: "mantaflow_emitter",
    label: "Mantaflow Fluid Emitter",
    category: "physics",
    target_types: ["object"],
    default_target_type: "object",
    bakeable: true,
    description: "Fluid flow inflow/outflow emitter feeding a Mantaflow domain",
    params: [
      { key: "flow_type", label: "Flow Type", type: "enum", default: "FIRE", options: ["SMOKE", "BOTH", "FIRE", "LIQUID"], description: "Emission substance type" },
      { key: "flow_behavior", label: "Flow Behavior", type: "enum", default: "INFLOW", options: ["INFLOW", "OUTFLOW", "GEOMETRY"], description: "Flow source behavior" },
      { key: "fuel_amount", label: "Fuel Amount", type: "number", default: 1.22, min: 0, max: 10, step: 0.05, description: "Fuel injection rate for fire" },
      { key: "temperature", label: "Temperature", type: "number", default: 2.5, min: -5, max: 10, step: 0.1, description: "Differential temperature" },
      { key: "velocity_z", label: "Initial Velocity Z", type: "number", default: 1.08, min: -10, max: 10, step: 0.05, description: "Upward emission velocity" },
      { key: "density", label: "Smoke Density", type: "number", default: 1.0, min: 0, max: 10, step: 0.1, description: "Smoke density multiplier" },
      { key: "sway_amp", label: "Plume Sway Amplitude", type: "number", default: 0.14, min: 0, max: 2, step: 0.01, description: "Lateral emitter oscillation amplitude" },
      { key: "sway_freq", label: "Plume Sway Frequency", type: "number", default: 0.45, min: 0, max: 5, step: 0.05, description: "Lateral emitter oscillation frequency" },
    ],
  },
  {
    type: "volumetric_plasma",
    label: "Volumetric Gas Plasma",
    category: "physics",
    target_types: ["material", "object"],
    default_target_type: "material",
    bakeable: false,
    description: "Principled Volume / radial Gaussian plasma discharge shader with striations",
    params: [
      { key: "emission_power", label: "Emission Power", type: "number", default: 92.0, min: 0, max: 500, step: 1, description: "Peak volumetric emission strength" },
      { key: "core_color", label: "Core Color", type: "color", default: [0.64, 0.62, 1.0], description: "Inner plasma RGB color" },
      { key: "outer_color", label: "Outer Color", type: "color", default: [0.24, 0.1, 1.0], description: "Outer halo RGB color" },
      { key: "falloff", label: "Radial Falloff", type: "number", default: 0.18, min: 0.02, max: 1.0, step: 0.01, description: "Gaussian radial falloff width" },
      { key: "striation_freq", label: "Striation Frequency", type: "number", default: 44.0, min: 0, max: 120, step: 1, description: "Axial standing-wave frequency" },
      { key: "striation_speed", label: "Striation Drift Speed", type: "number", default: 0.14, min: -2, max: 2, step: 0.01, description: "Phase advance per frame" },
      { key: "density", label: "Volume Density", type: "number", default: 0.09, min: 0, max: 2, step: 0.01, description: "Principled volume scatter density" },
    ],
  },
  {
    type: "rigid_body",
    label: "Rigid Body Physics",
    category: "physics",
    target_types: ["object"],
    default_target_type: "object",
    bakeable: true,
    description: "Blender Bullet rigid body dynamics modifier on mesh object",
    params: [
      { key: "body_type", label: "Body Type", type: "enum", default: "ACTIVE", options: ["ACTIVE", "PASSIVE"], description: "Dynamic active or static passive collider" },
      { key: "mass", label: "Mass (kg)", type: "number", default: 1.0, min: 0.001, max: 1000, step: 0.1, description: "Object mass" },
      { key: "friction", label: "Friction", type: "number", default: 0.5, min: 0, max: 1, step: 0.05, description: "Surface friction coefficient" },
      { key: "restitution", label: "Restitution (Bounce)", type: "number", default: 0.0, min: 0, max: 1, step: 0.05, description: "Elasticity / bounciness" },
      { key: "collision_shape", label: "Collision Shape", type: "enum", default: "CONVEX_HULL", options: ["BOX", "SPHERE", "CAPSULE", "CYLINDER", "CONE", "CONVEX_HULL", "MESH", "COMPOUND"], description: "Collision bounds shape" },
    ],
  },
  {
    type: "force_field",
    label: "Physics Force Field",
    category: "physics",
    target_types: ["object"],
    default_target_type: "object",
    bakeable: true,
    description: "Aerodynamic / turbulence / vortex effector influencing fluid & rigid bodies",
    params: [
      { key: "field_type", label: "Field Type", type: "enum", default: "TURBULENCE", options: ["FORCE", "WIND", "VORTEX", "TURBULENCE", "MAGNET", "HARMONIC", "DRAG", "CHARGE", "BOID", "GUIDE", "FLUID_FLOW", "LENNARDJ", "TEXTURE"], description: "Blender effector field type" },
      { key: "strength", label: "Strength", type: "number", default: 1.0, min: -100, max: 100, step: 0.1, description: "Force magnitude" },
      { key: "flow", label: "Air Flow", type: "number", default: 0.0, min: 0, max: 10, step: 0.1, description: "Fluid drag coupling" },
      { key: "noise_amount", label: "Noise Amount", type: "number", default: 0.0, min: 0, max: 10, step: 0.1, description: "Field spatial noise (RNA field.noise)" },
      { key: "falloff_type", label: "Falloff Shape", type: "enum", default: "SPHERE", options: ["SPHERE", "TUBE", "CONE"], description: "Distance falloff geometry" },
    ],
  },
  {
    type: "behavior_flicker",
    label: "Flicker Behavior",
    category: "behavior",
    target_types: ["object", "material"],
    default_target_type: "material",
    bakeable: false,
    description: "Organic high-frequency arc / candle / burner flicker driver",
    params: BEHAVIOR_BASE_PARAMS({ target_property: "EmissionPower", amplitude: 0.25, frequency: 2.3 }),
  },
  {
    type: "behavior_oscillate",
    label: "Oscillate Behavior",
    category: "behavior",
    target_types: ["object", "material"],
    default_target_type: "object",
    bakeable: false,
    description: "Sinusoidal spatial sway or intensity breathing driver",
    params: BEHAVIOR_BASE_PARAMS({ target_property: "location.x", amplitude: 0.014, frequency: 0.16 }),
  },
  {
    type: "behavior_spark_burst",
    label: "Spark Burst Behavior",
    category: "behavior",
    target_types: ["object", "material"],
    default_target_type: "material",
    bakeable: false,
    description: "Ballistic / electrical discharge transient pulse & spark trajectories",
    params: BEHAVIOR_BASE_PARAMS({ target_property: "EmissionPower", frame_start: 140, frame_end: 152, amplitude: 24.0, frequency: 2.1, seed: 1894 }),
  },
  {
    type: "behavior_plume_scroll",
    label: "Plume Scroll Behavior",
    category: "behavior",
    target_types: ["material", "object"],
    default_target_type: "material",
    bakeable: false,
    description: "Continuous UV / shader phase scrolling for convection plumes and striations",
    params: BEHAVIOR_BASE_PARAMS({ target_property: "PlumePhase", amplitude: 0.016, frequency: 1.0, easing: "LINEAR" }),
  },
  {
    type: "behavior_pivot",
    label: "Mechanical Pivot Behavior",
    category: "behavior",
    target_types: ["object"],
    default_target_type: "object",
    bakeable: false,
    description: "Driven mechanical rotation or translation with damped overshoot",
    params: BEHAVIOR_BASE_PARAMS({ target_property: "rotation_euler.z", frame_start: 174, frame_end: 204, amplitude: 3.14159, frequency: 1.022 }),
  },
  {
    type: "behavior_power_ramp",
    label: "Cue Power Ramp Behavior",
    category: "behavior",
    target_types: ["object", "material"],
    default_target_type: "material",
    bakeable: false,
    description: "Studio_Cue_Rig envelope ramp driving ignition/burnout intensity",
    params: BEHAVIOR_BASE_PARAMS({ target_property: "EmissionPower", frame_start: 84, frame_end: 98, amplitude: 1.0, frequency: 1.0 }),
  },
  {
    type: "optics_borosilicate",
    label: "Borosilicate Glass Optics",
    category: "optics",
    target_types: ["object", "material"],
    default_target_type: "material",
    bakeable: false,
    description: "Double-walled borosilicate glass (IOR 1.47, shadow bypass, clearcoat specular)",
    params: [
      { key: "outer_radius", label: "Outer Radius (m)", type: "number", default: 0.0225, min: 0.002, max: 0.5, step: 0.0005, description: "Tube outer wall radius" },
      { key: "wall_thickness", label: "Wall Thickness (m)", type: "number", default: 0.0034, min: 0.0002, max: 0.05, step: 0.0002, description: "Solidify glass wall thickness" },
      { key: "ior", label: "Refractive Index (IOR)", type: "number", default: 1.47, min: 1.0, max: 2.5, step: 0.01, description: "Glass index of refraction" },
      { key: "coat_weight", label: "Clearcoat Weight", type: "number", default: 0.35, min: 0, max: 1, step: 0.05, description: "Outer specular highlight weight" },
      { key: "shadow_bypass", label: "Shadow Ray Bypass", type: "boolean", default: true, description: "Mix transparent shader on shadow rays for crisp plasma transmission" },
    ],
  },
  {
    type: "optics_glare",
    label: "Compositor Fog Glow / Glare",
    category: "optics",
    target_types: ["scene"],
    default_target_type: "scene",
    bakeable: false,
    description: "Blender 5.3 compositor Glare node (maps mix -> Strength socket)",
    params: [
      { key: "threshold", label: "Luminance Threshold", type: "number", default: 3.0, min: 0, max: 20, step: 0.1, description: "Minimum emission brightness for glow" },
      { key: "mix", label: "Mix / Strength", type: "number", default: 0.18, min: 0, max: 1, step: 0.02, description: "Glare blend strength (Blender 5.3 Strength socket)" },
      { key: "size", label: "Kernel Size", type: "number", default: 7.0, min: 0.05, max: 9.0, step: 0.05, description: "Fog glow kernel radius" },
      { key: "glare_type", label: "Glare Type", type: "enum", default: "Fog Glow", options: ["Fog Glow", "Bloom", "Ghosts", "Streaks", "Simple Star", "Sun Beams"], description: "Compositor glare algorithm" },
      { key: "quality", label: "Quality", type: "enum", default: "High", options: ["High", "Medium", "Low"], description: "Glare sampling quality" },
    ],
  },
];

export const MODULE_CATALOG_BY_TYPE = Object.fromEntries(MODULE_CATALOG.map((m) => [m.type, m]));

export function getModuleCatalog() {
  return {
    ok: true,
    modules: MODULE_CATALOG,
    by_type: MODULE_CATALOG_BY_TYPE,
  };
}

function defaultParamsForDef(def) {
  const out = {};
  for (const p of def.params) {
    out[p.key] = Array.isArray(p.default) ? [...p.default] : p.default;
  }
  return out;
}

export function validateModulesDoc(doc, expectedProjectId = null) {
  const details = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      error: "Modules payload must be a JSON object",
      details: [{ path: "$", message: "Expected object" }],
    };
  }

  const project = doc.project ?? expectedProjectId;
  if (typeof project !== "string" || !project.trim()) {
    details.push({ path: "$.project", message: "project must be a non-empty string" });
  }

  if (!Array.isArray(doc.modules)) {
    details.push({ path: "$.modules", message: "modules must be an array" });
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      error: "Invalid modules document: modules[] is required",
      details,
    };
  }

  const seenIds = new Set();
  const normalizedModules = [];

  doc.modules.forEach((mod, idx) => {
    const base = `$.modules[${idx}]`;
    if (!mod || typeof mod !== "object" || Array.isArray(mod)) {
      details.push({ path: base, message: "Module entry must be an object" });
      return;
    }

    const id = typeof mod.id === "string" ? mod.id.trim() : "";
    if (!id || !/^[a-zA-Z0-9_.-]+$/.test(id)) {
      details.push({ path: `${base}.id`, message: "id must be a non-empty alphanumeric/underscore/dash string" });
    } else if (seenIds.has(id)) {
      details.push({ path: `${base}.id`, message: `Duplicate module id: ${id}` });
    } else {
      seenIds.add(id);
    }

    const type = typeof mod.type === "string" ? mod.type.trim() : "";
    const def = MODULE_CATALOG_BY_TYPE[type];
    if (!def) {
      details.push({ path: `${base}.type`, message: `Unknown module type: ${type || "<empty>"}` });
      return;
    }

    const label = mod.label !== undefined ? String(mod.label).trim() : def.label;
    if (!label) {
      details.push({ path: `${base}.label`, message: "label cannot be empty" });
    }

    const targetType = mod.target_type ?? def.default_target_type;
    if (!def.target_types.includes(targetType)) {
      details.push({
        path: `${base}.target_type`,
        message: `target_type '${targetType}' not allowed for ${type} (expected: ${def.target_types.join(", ")})`,
      });
    }

    const targetName = mod.target_name !== undefined ? String(mod.target_name).trim() : targetType === "scene" ? "Scene" : "";
    if (targetType !== "scene" && !targetName) {
      details.push({ path: `${base}.target_name`, message: `target_name is required when target_type is '${targetType}'` });
    }

    if (mod.enabled !== undefined && typeof mod.enabled !== "boolean") {
      details.push({ path: `${base}.enabled`, message: "enabled must be a boolean" });
    }
    const enabled = mod.enabled !== undefined ? mod.enabled : true;

    const rawParams = mod.params === undefined ? {} : mod.params;
    if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
      details.push({ path: `${base}.params`, message: "params must be an object" });
      return;
    }

    const inputParams = { ...rawParams };
    if (type === "optics_glare" && inputParams.mix === undefined && inputParams.strength !== undefined) {
      inputParams.mix = inputParams.strength;
      delete inputParams.strength;
    }

    const normParams = defaultParamsForDef(def);
    for (const pDef of def.params) {
      const pPath = `${base}.params.${pDef.key}`;
      if (inputParams[pDef.key] === undefined) continue;
      const val = inputParams[pDef.key];

      if (pDef.type === "integer") {
        if (typeof val !== "number" || !Number.isInteger(val)) {
          details.push({ path: pPath, message: `${pDef.key} must be an integer` });
          continue;
        }
        if ((pDef.min !== undefined && val < pDef.min) || (pDef.max !== undefined && val > pDef.max)) {
          details.push({ path: pPath, message: `${pDef.key} must be between ${pDef.min} and ${pDef.max}` });
          continue;
        }
        normParams[pDef.key] = val;
      } else if (pDef.type === "number") {
        if (typeof val !== "number" || !Number.isFinite(val)) {
          details.push({ path: pPath, message: `${pDef.key} must be a finite number` });
          continue;
        }
        if ((pDef.min !== undefined && val < pDef.min) || (pDef.max !== undefined && val > pDef.max)) {
          details.push({ path: pPath, message: `${pDef.key} must be between ${pDef.min} and ${pDef.max}` });
          continue;
        }
        normParams[pDef.key] = val;
      } else if (pDef.type === "boolean") {
        if (typeof val !== "boolean") {
          details.push({ path: pPath, message: `${pDef.key} must be a boolean` });
          continue;
        }
        normParams[pDef.key] = val;
      } else if (pDef.type === "string") {
        if (typeof val !== "string") {
          details.push({ path: pPath, message: `${pDef.key} must be a string` });
          continue;
        }
        normParams[pDef.key] = val;
      } else if (pDef.type === "enum") {
        if (typeof val !== "string" || !pDef.options.includes(val)) {
          details.push({ path: pPath, message: `${pDef.key} must be one of [${pDef.options.join(", ")}]` });
          continue;
        }
        normParams[pDef.key] = val;
      } else if (pDef.type === "color") {
        if (
          !Array.isArray(val) ||
          val.length < 3 ||
          val.length > 4 ||
          val.some((c) => typeof c !== "number" || !Number.isFinite(c) || c < 0 || c > 10)
        ) {
          details.push({ path: pPath, message: `${pDef.key} must be an RGB/RGBA numeric array [r, g, b]` });
          continue;
        }
        normParams[pDef.key] = val.slice(0, 3);
      }
    }

    if (
      normParams.frame_start !== undefined &&
      normParams.frame_end !== undefined &&
      normParams.frame_end < normParams.frame_start
    ) {
      details.push({
        path: `${base}.params.frame_end`,
        message: "frame_end must be >= frame_start",
      });
    }

    const validBakeStatuses = ["unbaked", "baking", "baked", "n/a"];
    const defaultBakeStatus = def.bakeable ? "unbaked" : "n/a";
    const bakeStatus = mod.bake_status ?? defaultBakeStatus;
    if (!validBakeStatuses.includes(bakeStatus)) {
      details.push({ path: `${base}.bake_status`, message: `Invalid bake_status: ${bakeStatus}` });
    }

    normalizedModules.push({
      id,
      type,
      label,
      target_type: targetType,
      target_name: targetName,
      enabled,
      params: normParams,
      bake_status: bakeStatus,
      last_baked_at: mod.last_baked_at || null,
      cache_dir: mod.cache_dir || null,
    });
  });

  if (details.length > 0) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      error: `Module validation failed (${details.length} issue${details.length === 1 ? "" : "s"})`,
      details,
    };
  }

  return {
    ok: true,
    value: {
      project: String(project).trim(),
      modules: normalizedModules,
    },
  };
}

export function seedProjectModules(projectId) {
  if (projectId === "gemini_study_v2") {
    return {
      project: "gemini_study_v2",
      modules: [
        {
          id: "mod_argon_smoke_domain",
          type: "mantaflow_domain",
          label: "Argon Burnout Smoke Domain",
          target_type: "object",
          target_name: "S1_Argon_SmokeDomain",
          enabled: true,
          params: {
            resolution_max: 72,
            vorticity: 1.35,
            burning_rate: 1.22,
            dissolve_speed: 24,
            beta_buoyancy: 0.95,
            frame_start: 138,
            frame_end: 245,
            cache_dir: "cache_argon_smoke",
            domain_type: "GAS",
          },
          bake_status: "unbaked",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_argon_smoke_emitter",
          type: "mantaflow_emitter",
          label: "Argon Burnout Smoke Inflow",
          target_type: "object",
          target_name: "S1_Argon_SmokeEmitter",
          enabled: true,
          params: {
            flow_type: "SMOKE",
            flow_behavior: "INFLOW",
            fuel_amount: 0.0,
            temperature: 1.6,
            velocity_z: 0.2,
            density: 2.2,
            sway_amp: 0.04,
            sway_freq: 0.35,
          },
          bake_status: "unbaked",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_argon_plasma",
          type: "volumetric_plasma",
          label: "Argon Volumetric Plasma",
          target_type: "material",
          target_name: "Mat_V2_ArgonVol",
          enabled: true,
          params: {
            emission_power: 135.0,
            core_color: [0.64, 0.62, 1.0],
            outer_color: [0.24, 0.1, 1.0],
            falloff: 0.18,
            striation_freq: 0.0,
            striation_speed: 0.0,
            density: 0.12,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_hydrogen_plasma",
          type: "volumetric_plasma",
          label: "Hydrogen Balmer Plasma",
          target_type: "material",
          target_name: "Mat_V2_HydrogenVol",
          enabled: true,
          params: {
            emission_power: 92.0,
            core_color: [0.95, 0.45, 0.72],
            outer_color: [0.22, 0.78, 0.98],
            falloff: 0.22,
            striation_freq: 0.0,
            striation_speed: 0.0,
            density: 0.1,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_neon_plasma",
          type: "volumetric_plasma",
          label: "Neon Striated Plasma",
          target_type: "material",
          target_name: "Mat_V2_NeonVol",
          enabled: true,
          params: {
            emission_power: 115.0,
            core_color: [1.0, 0.28, 0.08],
            outer_color: [0.92, 0.08, 0.04],
            falloff: 0.16,
            striation_freq: 52.0,
            striation_speed: 0.14,
            density: 0.11,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_turret_pivot",
          type: "behavior_pivot",
          label: "Station I Turret Swap Pivot",
          target_type: "object",
          target_name: "S1_Turret_Pivot",
          enabled: true,
          params: {
            target_object: "S1_Turret_Pivot",
            target_material: "",
            target_property: "rotation_euler.z",
            frame_start: 174,
            frame_end: 204,
            amplitude: 3.14159,
            frequency: 1.022,
            easing: "BEZIER",
            seed: 1,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_carbon_plume_scroll",
          type: "behavior_plume_scroll",
          label: "Carbon Plume Convection Scroll",
          target_type: "material",
          target_name: "Mat_V2_CarbonPlume",
          enabled: true,
          params: {
            target_object: "",
            target_material: "Mat_V2_CarbonPlume",
            target_property: "PlumePhase",
            frame_start: 204,
            frame_end: 672,
            amplitude: 0.016,
            frequency: 1.0,
            easing: "LINEAR",
            seed: 2,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_candle_flicker",
          type: "behavior_flicker",
          label: "Candle Key Light Flicker",
          target_type: "object",
          target_name: "Candle_Key_Light",
          enabled: true,
          params: {
            target_object: "Candle_Key_Light",
            target_material: "",
            target_property: "energy",
            frame_start: 1,
            frame_end: 672,
            amplitude: 1.6,
            frequency: 0.37,
            easing: "BEZIER",
            seed: 18,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_borosilicate_optics",
          type: "optics_borosilicate",
          label: "Borosilicate Tube Optics",
          target_type: "material",
          target_name: "Mat_BorosilicateGlass_V2",
          enabled: true,
          params: {
            outer_radius: 0.0225,
            wall_thickness: 0.0034,
            ior: 1.47,
            coat_weight: 0.35,
            shadow_bypass: true,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_scene_glare",
          type: "optics_glare",
          label: "Compositor Fog Glow",
          target_type: "scene",
          target_name: "Scene",
          enabled: true,
          params: {
            threshold: 3.0,
            mix: 0.18,
            size: 7.0,
            glare_type: "Fog Glow",
            quality: "High",
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
      ],
    };
  }

  if (projectId === "gemini_study") {
    return {
      project: "gemini_study",
      modules: [
        {
          id: "mod_v1_argon_flicker",
          type: "behavior_flicker",
          label: "Argon Tube Flicker",
          target_type: "object",
          target_name: "Argon_Light",
          enabled: true,
          params: {
            target_object: "Argon_Light",
            target_material: "",
            target_property: "energy",
            frame_start: 84,
            frame_end: 145,
            amplitude: 12.0,
            frequency: 2.3,
            easing: "BEZIER",
            seed: 101,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_v1_turret_pivot",
          type: "behavior_pivot",
          label: "Turret Swap Pivot",
          target_type: "object",
          target_name: "S1_Turret_Pivot",
          enabled: true,
          params: {
            target_object: "S1_Turret_Pivot",
            target_material: "",
            target_property: "rotation_euler.z",
            frame_start: 174,
            frame_end: 204,
            amplitude: 3.14159,
            frequency: 1.022,
            easing: "BEZIER",
            seed: 1,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_v1_candle_flicker",
          type: "behavior_flicker",
          label: "Candle Key Flicker",
          target_type: "object",
          target_name: "Candle_Key_Light",
          enabled: true,
          params: {
            target_object: "Candle_Key_Light",
            target_material: "",
            target_property: "energy",
            frame_start: 1,
            frame_end: 672,
            amplitude: 1.6,
            frequency: 0.37,
            easing: "BEZIER",
            seed: 7,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_v1_glare",
          type: "optics_glare",
          label: "Compositor Fog Glow",
          target_type: "scene",
          target_name: "Scene",
          enabled: true,
          params: {
            threshold: 0.95,
            mix: 0.58,
            size: 7.0,
            glare_type: "Fog Glow",
            quality: "High",
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
      ],
    };
  }

  if (projectId === "dark_lab") {
    return {
      project: "dark_lab",
      modules: [
        {
          id: "mod_methane_flicker",
          type: "behavior_flicker",
          label: "Methane Burner Flame Flicker",
          target_type: "object",
          target_name: "Burner_Methane_FlameOuter",
          enabled: true,
          params: {
            target_object: "Burner_Methane_FlameOuter",
            target_material: "Mat_Burner_Methane_FlameOuter",
            target_property: "Strength",
            frame_start: 104,
            frame_end: 720,
            amplitude: 0.14,
            frequency: 0.85,
            easing: "BEZIER",
            seed: 202,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_argon_power_ramp",
          type: "behavior_power_ramp",
          label: "Argon Tube Ignition Ramp",
          target_type: "object",
          target_name: "Tube_Argon",
          enabled: true,
          params: {
            target_object: "Tube_Argon",
            target_material: "",
            target_property: "EmissionPower",
            frame_start: 192,
            frame_end: 224,
            amplitude: 1.0,
            frequency: 1.0,
            easing: "LINEAR",
            seed: 203,
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
        {
          id: "mod_darklab_glare",
          type: "optics_glare",
          label: "Dark Lab Fog Glow",
          target_type: "scene",
          target_name: "Scene",
          enabled: true,
          params: {
            threshold: 1.8,
            mix: 0.28,
            size: 7.0,
            glare_type: "Fog Glow",
            quality: "High",
          },
          bake_status: "n/a",
          last_baked_at: null,
          cache_dir: null,
        },
      ],
    };
  }

  return {
    project: projectId,
    modules: [
      {
        id: "mod_scene_glare",
        type: "optics_glare",
        label: "Compositor Fog Glow",
        target_type: "scene",
        target_name: "Scene",
        enabled: true,
        params: {
          threshold: 2.5,
          mix: 0.2,
          size: 7.0,
          glare_type: "Fog Glow",
          quality: "High",
        },
        bake_status: "n/a",
        last_baked_at: null,
        cache_dir: null,
      },
    ],
  };
}

export function loadStudioConfig(proj) {
  try {
    if (fs.existsSync(proj.configPath)) {
      const parsed = JSON.parse(fs.readFileSync(proj.configPath, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch {
    // fall through to defaults
  }
  return null;
}

export function saveStudioConfig(proj, configData, { rootDir }) {
  assertWritablePath(rootDir, proj.configPath, "studio config");
  fs.mkdirSync(path.dirname(proj.configPath), { recursive: true });
  const payload = {
    schema_version: 1,
    project: proj.id,
    ...configData,
    updated_at: new Date().toISOString(),
  };
  const tmpPath = `${proj.configPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, proj.configPath);
  return payload;
}

export function loadProjectModules(proj) {
  const cfg = loadStudioConfig(proj);
  if (cfg && Array.isArray(cfg.modules)) {
    const res = validateModulesDoc({ project: proj.id, modules: cfg.modules }, proj.id);
    if (res.ok) return res.value;
  }
  return seedProjectModules(proj.id);
}

export function saveProjectModules(proj, modulesDoc, { rootDir }) {
  const res = validateModulesDoc({ ...modulesDoc, project: proj.id }, proj.id);
  if (!res.ok) {
    const err = new Error(res.error);
    err.code = res.code;
    err.statusCode = 400;
    err.details = res.details;
    throw err;
  }
  const existing = loadStudioConfig(proj) || {};
  const nextModuleIds = new Set(res.value.modules.map((m) => m.id));
  let reconciledBeatsDoc = existing.beats_doc;
  if (existing.beats_doc && Array.isArray(existing.beats_doc.beats)) {
    const nextBeats = existing.beats_doc.beats.map((beat) => {
      if (!beat || !Array.isArray(beat.physics_cues)) return beat;
      let changed = false;
      const nextCues = beat.physics_cues.map((cue) => {
        if (!cue || typeof cue !== "object") return cue;
        const modId = typeof cue.module_id === "string" ? cue.module_id.trim() : "";
        if (modId && !nextModuleIds.has(modId)) {
          changed = true;
          const cueName = typeof cue.cue_name === "string" ? cue.cue_name.trim() : "";
          return {
            ...cue,
            module_id: "",
            cue_name: cueName || modId,
          };
        }
        return cue;
      });
      return changed ? { ...beat, physics_cues: nextCues } : beat;
    });
    reconciledBeatsDoc = {
      ...existing.beats_doc,
      beats: nextBeats,
    };
  }
  const nextConfig = {
    ...existing,
    project: proj.id,
    modules: res.value.modules,
  };
  if (reconciledBeatsDoc !== undefined) {
    nextConfig.beats_doc = reconciledBeatsDoc;
  }
  saveStudioConfig(proj, nextConfig, { rootDir });
  return res.value;
}

function normalizeRequestedModuleIds(moduleIds, modules) {
  if (moduleIds === undefined || moduleIds === null) return null;
  if (!Array.isArray(moduleIds)) {
    const err = new Error("module_ids must be an array of module IDs");
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = [{ path: "$.module_ids", message: "Expected an array of strings" }];
    throw err;
  }

  const normalizedIds = moduleIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean);
  if (normalizedIds.length !== moduleIds.length || normalizedIds.length === 0) {
    const err = new Error("module_ids must be a non-empty array of valid module ID strings");
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = [{ path: "$.module_ids", message: "Expected non-empty module ID strings" }];
    throw err;
  }

  const knownIds = new Set((modules || []).map((m) => m.id));
  const unknownIds = [...new Set(normalizedIds.filter((id) => !knownIds.has(id)))];
  if (unknownIds.length > 0) {
    const err = new Error(`Unknown module ID(s): ${unknownIds.join(", ")}`);
    err.code = "MODULE_NOT_FOUND";
    err.statusCode = 404;
    err.details = [
      {
        path: "$.module_ids",
        message: `Unknown module ID(s): ${unknownIds.join(", ")}`,
        unknown_ids: unknownIds,
      },
    ];
    throw err;
  }

  return new Set(normalizedIds);
}

export function buildApplyModulesPayload(proj, modulesDoc, moduleIds = null) {
  const modules = Array.isArray(modulesDoc?.modules) ? modulesDoc.modules : [];
  const filterSet = normalizeRequestedModuleIds(moduleIds, modules);
  const selected = modules.filter((m) => (!filterSet || filterSet.has(m.id)) && m.enabled !== false);
  if (selected.length === 0) {
    const err = new Error(
      filterSet
        ? "No enabled modules matched the requested module_ids"
        : "No enabled modules found to apply"
    );
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = [
      {
        path: "$.module_ids",
        message: filterSet
          ? "All requested modules are disabled"
          : "Project has no enabled modules",
      },
    ];
    throw err;
  }
  return {
    project: proj.id,
    work_blend: proj.workingBlend,
    base_blend: proj.baseBlend,
    cache_root: proj.cacheRoot,
    modules: selected,
  };
}

export function buildBakeModulesPayload(proj, modulesDoc, moduleIds = null) {
  const modules = Array.isArray(modulesDoc?.modules) ? modulesDoc.modules : [];
  const filterSet = normalizeRequestedModuleIds(moduleIds, modules);
  const hasEnabledDomain = modules.some((m) => m.type === "mantaflow_domain" && m.enabled !== false);

  const bakeableIds = modules
    .filter((m) => {
      const def = MODULE_CATALOG_BY_TYPE[m.type];
      if (!def?.bakeable || m.enabled === false) return false;
      if (filterSet && !filterSet.has(m.id)) return false;
      if (m.type === "mantaflow_emitter" && !hasEnabledDomain) return false;
      return true;
    })
    .map((m) => m.id);

  if (bakeableIds.length === 0) {
    const hasBlockedEmitter = modules.some(
      (m) => m.type === "mantaflow_emitter" && m.enabled !== false && (!filterSet || filterSet.has(m.id))
    );
    const err = new Error(
      hasBlockedEmitter && !hasEnabledDomain
        ? "Baking mantaflow_emitter requires an enabled mantaflow_domain module"
        : filterSet
        ? "No enabled bakeable modules matched the requested module_ids"
        : "No enabled bakeable modules found to bake"
    );
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = [
      {
        path: "$.module_ids",
        message:
          hasBlockedEmitter && !hasEnabledDomain
            ? "mantaflow_domain is disabled or missing; enable a mantaflow_domain before baking emitters"
            : filterSet
            ? "Requested module_ids are disabled or not bakeable"
            : "Project has no enabled bakeable modules",
      },
    ];
    throw err;
  }

  return {
    project: proj.id,
    work_blend: proj.workingBlend,
    base_blend: proj.baseBlend,
    cache_root: proj.cacheRoot,
    module_ids: bakeableIds,
  };
}
