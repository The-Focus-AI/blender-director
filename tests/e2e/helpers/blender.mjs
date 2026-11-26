import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export function resolveBlenderBin() {
  const candidates = [
    process.env.E2E_BLENDER_BIN,
    "/Applications/Blender.app/Contents/MacOS/Blender",
    "/opt/homebrew/bin/blender",
    "/usr/local/bin/blender",
  ].filter(Boolean);

  for (const bin of candidates) {
    if (fs.existsSync(bin)) {
      return bin;
    }
  }

  try {
    const resolved = execFileSync("which", ["blender"], {
      encoding: "utf8",
      timeout: 3000,
    }).trim();
    if (resolved && fs.existsSync(resolved)) {
      return resolved;
    }
  } catch {
    // ignore
  }

  throw new Error(
    "Blender binary not found. Set E2E_BLENDER_BIN or install Blender at /Applications/Blender.app/Contents/MacOS/Blender",
  );
}

export async function runBlenderPython(
  blendPathOrNull,
  pythonCode,
  { timeoutMs = 60000, allowFailure = false, cwd } = {},
) {
  const bin = resolveBlenderBin();
  if (blendPathOrNull) {
    if (!fs.existsSync(blendPathOrNull)) {
      throw new Error(`Blend file does not exist: ${blendPathOrNull}`);
    }
  }

  const preamble = [
    "import json as _e2e_json",
    "def e2e_emit(obj):",
    '    print("E2E_JSON_BEGIN")',
    "    print(_e2e_json.dumps(obj))",
    '    print("E2E_JSON_END")',
    "",
  ].join("\n");

  const args = ["--background"];
  if (blendPathOrNull) {
    args.push(path.resolve(blendPathOrNull));
  } else {
    args.push("--factory-startup");
  }
  args.push("--python-expr", `${preamble}\n${pythonCode}`);

  return await new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: cwd || process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let killTimer = null;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 2000);
    }, timeoutMs);

    child.stdout.on("data", (d) => stdoutChunks.push(d));
    child.stderr.on("data", (d) => stderrChunks.push(d));

    child.on("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(new Error(`Failed to spawn Blender (${bin}): ${err.message}`));
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);

      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");

      if (timedOut) {
        reject(
          new Error(
            `Blender python timed out after ${timeoutMs}ms (signal=${signal}).\nSTDOUT tail:\n${stdout.slice(-1500)}\nSTDERR tail:\n${stderr.slice(-1500)}`,
          ),
        );
        return;
      }

      if (code !== 0 && !allowFailure) {
        reject(
          new Error(
            `Blender exited with code ${code} (signal=${signal}).\nSTDOUT tail:\n${stdout.slice(-2000)}\nSTDERR tail:\n${stderr.slice(-2000)}`,
          ),
        );
        return;
      }

      let parsedJson = null;
      const beginIdx = stdout.lastIndexOf("E2E_JSON_BEGIN");
      const endIdx = stdout.lastIndexOf("E2E_JSON_END");
      if (beginIdx !== -1 && endIdx > beginIdx) {
        const rawJson = stdout
          .slice(beginIdx + "E2E_JSON_BEGIN".length, endIdx)
          .trim();
        try {
          parsedJson = JSON.parse(rawJson);
        } catch (err) {
          if (!allowFailure) {
            reject(
              new Error(
                `Failed to parse E2E JSON output from Blender: ${err.message}\nRaw:\n${rawJson}`,
              ),
            );
            return;
          }
        }
      }

      resolve({
        exitCode: code,
        stdout,
        stderr,
        json: parsedJson,
      });
    });
  });
}

export async function getBlenderVersion({ timeoutMs = 20000 } = {}) {
  const res = await runBlenderPython(
    null,
    `
import bpy
e2e_emit({"version_string": bpy.app.version_string, "version": list(bpy.app.version)})
`,
    { timeoutMs },
  );
  return res.json?.version_string || "unknown";
}

export async function inspectBlend(blendPath, { timeoutMs = 60000 } = {}) {
  const py = `
import warnings as _e2e_warnings
import bpy

def _safe_prop(val):
    if isinstance(val, (int, float, str, bool)) or val is None:
        return val
    try:
        return list(val)
    except Exception:
        return str(val)

def _extract_action_fcurves(action):
    if not action:
        return []
    curves = []
    if hasattr(action, "layers"):
        for layer in action.layers:
            for strip in getattr(layer, "strips", []):
                for bag in getattr(strip, "channelbags", []):
                    curves.extend(list(getattr(bag, "fcurves", [])))
    if not curves and hasattr(action, "fcurves") and action.fcurves:
        curves = list(action.fcurves)
    return curves

scene = bpy.context.scene

cameras = []
objects = []
for obj in bpy.data.objects:
    mods = []
    for m in obj.modifiers:
        mod_info = {"name": m.name, "type": m.type}
        if m.type == "FLUID":
            mod_info["fluid_type"] = getattr(m, "fluid_type", None)
            ds = getattr(m, "domain_settings", None)
            if mod_info["fluid_type"] == "DOMAIN" and ds is not None:
                mod_info["domain_settings"] = {
                    "domain_type": getattr(ds, "domain_type", None),
                    "resolution_max": getattr(ds, "resolution_max", None),
                    "vorticity": getattr(ds, "vorticity", None),
                    "use_dissolve_smoke": getattr(ds, "use_dissolve_smoke", None),
                    "dissolve_speed": getattr(ds, "dissolve_speed", None),
                    "cache_directory": getattr(ds, "cache_directory", None),
                    "cache_frame_start": getattr(ds, "cache_frame_start", None),
                    "cache_frame_end": getattr(ds, "cache_frame_end", None),
                    "cache_type": getattr(ds, "cache_type", None),
                }
            fs = getattr(m, "flow_settings", None)
            if mod_info["fluid_type"] == "FLOW" and fs is not None:
                mod_info["flow_settings"] = {
                    "flow_type": getattr(fs, "flow_type", None),
                    "flow_behavior": getattr(fs, "flow_behavior", None),
                    "fuel_amount": getattr(fs, "fuel_amount", None),
                    "temperature": getattr(fs, "temperature", None),
                    "density": getattr(fs, "density", None),
                }
        mods.append(mod_info)

    custom_props = {}
    for k in obj.keys():
        if str(k).startswith("_"):
            continue
        custom_props[str(k)] = _safe_prop(obj[k])

    driver_paths = []
    if obj.animation_data and obj.animation_data.drivers:
        driver_paths = [d.data_path for d in obj.animation_data.drivers]

    obj_action = obj.animation_data.action.name if (obj.animation_data and obj.animation_data.action) else None

    data_driver_paths = []
    data_action = None
    obj_data = getattr(obj, "data", None)
    data_anim = getattr(obj_data, "animation_data", None) if obj_data is not None else None
    if data_anim is not None:
        if data_anim.drivers:
            data_driver_paths = [d.data_path for d in data_anim.drivers]
        if data_anim.action:
            data_action = data_anim.action.name

    collections = [c.name for c in obj.users_collection]

    objects.append({
        "name": obj.name,
        "type": obj.type,
        "collections": collections,
        "location": [round(float(x), 6) for x in obj.location],
        "rotation_euler": [round(float(x), 6) for x in obj.rotation_euler],
        "modifiers": mods,
        "custom_props": custom_props,
        "driver_data_paths": driver_paths,
        "action": obj_action,
        "data_driver_data_paths": data_driver_paths,
        "data_action": data_action,
    })

    if obj.type == "CAMERA" and obj.data is not None:
        cam = obj.data
        constraints = []
        for c in obj.constraints:
            tgt = getattr(c, "target", None)
            constraints.append({
                "name": c.name,
                "type": c.type,
                "target": tgt.name if tgt else None,
            })
        cam_driver_paths = []
        if cam.animation_data and cam.animation_data.drivers:
            cam_driver_paths = [d.data_path for d in cam.animation_data.drivers]
        cameras.append({
            "name": obj.name,
            "location": [round(float(x), 6) for x in obj.location],
            "lens_mm": float(cam.lens),
            "use_dof": bool(cam.dof.use_dof),
            "fstop": float(cam.dof.aperture_fstop),
            "focus_distance": float(cam.dof.focus_distance),
            "focus_object": cam.dof.focus_object.name if cam.dof.focus_object else None,
            "constraints": constraints,
            "action": cam.animation_data.action.name if (cam.animation_data and cam.animation_data.action) else None,
            "driver_data_paths": cam_driver_paths,
        })

materials = []
for mat in bpy.data.materials:
    nt = mat.node_tree if mat.use_nodes else None
    node_types = [n.bl_idname for n in nt.nodes] if nt else []
    node_names = [n.name for n in nt.nodes] if nt else []
    mat_drivers = []
    if nt and nt.animation_data and nt.animation_data.drivers:
        mat_drivers = [d.data_path for d in nt.animation_data.drivers]
    materials.append({
        "name": mat.name,
        "use_nodes": bool(mat.use_nodes),
        "node_types": node_types,
        "node_names": node_names,
        "driver_data_paths": mat_drivers,
    })

timeline_markers = [
    {
        "name": m.name,
        "frame": int(m.frame),
        "camera": m.camera.name if m.camera else None,
    }
    for m in scene.timeline_markers
]

actions = []
for act in bpy.data.actions:
    fcurves = _extract_action_fcurves(act)
    data_paths = []
    seen_dp = set()
    kf_count = 0
    for fc in fcurves:
        kf_count += len(fc.keyframe_points)
        if fc.data_path not in seen_dp:
            seen_dp.add(fc.data_path)
            data_paths.append(fc.data_path)
    actions.append({
        "name": act.name,
        "fcurve_count": len(fcurves),
        "keyframe_count": kf_count,
        "data_paths": data_paths,
        "is_layered": bool(hasattr(act, "layers") and len(act.layers) > 0),
    })

comp_effects = []
comp_node_types = []
seen_comp_types = set()

for eff in getattr(scene, "compositor_effects", []) or []:
    eff_ng = getattr(eff, "node_group", None)
    eff_node_types = [n.bl_idname for n in eff_ng.nodes] if eff_ng else []
    for nt_name in eff_node_types:
        if nt_name not in seen_comp_types:
            seen_comp_types.add(nt_name)
            comp_node_types.append(nt_name)
    comp_effects.append({
        "name": eff.name,
        "is_active": bool(getattr(eff, "is_active", True)),
        "enable_for_render": bool(getattr(eff, "enable_for_render", True)),
        "enable_for_preview": bool(getattr(eff, "enable_for_preview", True)),
        "node_group": eff_ng.name if eff_ng else None,
        "node_types": eff_node_types,
    })

comp_group = None
if hasattr(scene, "compositing_node_group"):
    with _e2e_warnings.catch_warnings():
        _e2e_warnings.simplefilter("ignore", DeprecationWarning)
        comp_group = getattr(scene, "compositing_node_group", None)

if comp_group is not None:
    for n in comp_group.nodes:
        if n.bl_idname not in seen_comp_types:
            seen_comp_types.add(n.bl_idname)
            comp_node_types.append(n.bl_idname)

compositor = {
    "use_compositing": bool(scene.render.use_compositing),
    "has_compositing_node_group": bool(
        comp_group is not None or any(e["node_group"] is not None for e in comp_effects)
    ),
    "has_legacy_compositing_node_group": bool(comp_group is not None),
    "effects": comp_effects,
    "node_types": comp_node_types,
}

e2e_emit({
    "filepath": bpy.data.filepath,
    "blender_version": bpy.app.version_string,
    "scene_name": scene.name,
    "fps": int(scene.render.fps),
    "frame_start": int(scene.frame_start),
    "frame_end": int(scene.frame_end),
    "frame_current": int(scene.frame_current),
    "render_engine": scene.render.engine,
    "active_camera": scene.camera.name if scene.camera else None,
    "cameras": cameras,
    "objects": objects,
    "materials": materials,
    "timeline_markers": timeline_markers,
    "actions": actions,
    "compositor": compositor,
})
`;
  const res = await runBlenderPython(blendPath, py, { timeoutMs });
  if (!res.json) {
    throw new Error(`inspectBlend did not receive JSON output for ${blendPath}`);
  }
  return res.json;
}

export async function sendMcpCommand(
  type,
  params = {},
  {
    host = "127.0.0.1",
    port = Number(process.env.BLENDER_MCP_PORT || 9876),
    timeoutMs = 2500,
  } = {},
) {
  return await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    const chunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`Blender MCP command '${type}' timed out after ${timeoutMs}ms (${host}:${port})`));
    }, timeoutMs);

    sock.on("connect", () => {
      const payload = JSON.stringify({ type, params });
      sock.write(payload, "utf8");
    });

    sock.on("data", (chunk) => {
      chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        const parsed = JSON.parse(raw);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          sock.end();
          sock.destroy();
          resolve(parsed);
        }
      } catch {
        // Incomplete UTF-8 / JSON chunk, wait for more data
      }
    });

    sock.on("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        reject(new Error(`Blender MCP closed connection with empty response (${host}:${port})`));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON from Blender MCP: ${err.message}; raw=${raw.slice(0, 300)}`));
      }
    });

    sock.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    });
  });
}

export async function probeMcp({
  host = "127.0.0.1",
  port = Number(process.env.BLENDER_MCP_PORT || 9876),
  timeoutMs = 1500,
} = {}) {
  try {
    const res = await sendMcpCommand("get_scene_info", {}, { host, port, timeoutMs });
    if (res && res.status === "success") {
      return { available: true, host, port, info: res.result ?? res };
    }
    return {
      available: false,
      host,
      port,
      error: res?.message || `Unexpected MCP response: ${JSON.stringify(res)}`,
    };
  } catch (err) {
    return {
      available: false,
      host,
      port,
      error: err.message,
    };
  }
}
