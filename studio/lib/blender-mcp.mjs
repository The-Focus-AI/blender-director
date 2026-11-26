import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

export const DEFAULT_BLENDER_BIN = "/Applications/Blender.app/Contents/MacOS/Blender";
export const DEFAULT_MCP_HOST = "127.0.0.1";
export const DEFAULT_MCP_PORT = 9876;

const OFFLINE_ERR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "ECONNABORTED",
  "BLENDER_MCP_TIMEOUT",
  "BLENDER_MCP_UNAVAILABLE",
]);

export function toPyLiteral(value) {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "None";
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => toPyLiteral(v)).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value).map(([k, v]) => `${JSON.stringify(String(k))}: ${toPyLiteral(v)}`);
    return `{${entries.join(", ")}}`;
  }
  return "None";
}

function isFiniteVec3(val) {
  return Array.isArray(val) && val.length === 3 && val.every((n) => typeof n === "number" && Number.isFinite(n));
}

export function validateJumpInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const err = new Error("jump payload must be a JSON object");
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = [{ path: "$", message: "Expected JSON object" }];
    throw err;
  }

  const details = [];
  if (body.frame !== undefined) {
    if (
      typeof body.frame !== "number" ||
      !Number.isFinite(body.frame) ||
      !Number.isInteger(body.frame) ||
      body.frame < 1 ||
      body.frame > 10000
    ) {
      details.push({
        path: "$.frame",
        message: "frame must be an integer between 1 and 10000",
      });
    }
  }

  if (body.camera !== undefined && body.camera !== null) {
    if (typeof body.camera !== "string" || !body.camera.trim()) {
      details.push({ path: "$.camera", message: "camera must be a non-empty string" });
    }
  }

  if (body.beat_id !== undefined && body.beat_id !== null) {
    if (typeof body.beat_id !== "string" || !body.beat_id.trim()) {
      details.push({ path: "$.beat_id", message: "beat_id must be a non-empty string" });
    }
  }

  if (details.length > 0) {
    const err = new Error(
      details.length === 1 ? details[0].message : `Invalid jump payload (${details.length} issues)`
    );
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = details;
    throw err;
  }
}

export function validatePushCameraInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const err = new Error("push-camera payload must be a JSON object");
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = [{ path: "$", message: "Expected JSON object" }];
    throw err;
  }

  const details = [];
  let hasCamera = false;
  if (body.camera !== undefined && body.camera !== null) {
    if (typeof body.camera !== "string" || !body.camera.trim()) {
      details.push({ path: "$.camera", message: "camera must be a non-empty string" });
    } else {
      hasCamera = true;
    }
  }

  const hasLocation = body.location !== undefined && body.location !== null;
  const hasCameraLoc = body.camera_loc !== undefined && body.camera_loc !== null;
  if (!hasCamera && !hasLocation && !hasCameraLoc) {
    details.push({ path: "$", message: "camera or location required" });
  }

  for (const vecField of ["location", "camera_loc", "target_loc", "focus_loc"]) {
    const v = body[vecField];
    if (v !== undefined && v !== null && !isFiniteVec3(v)) {
      details.push({ path: `$.${vecField}`, message: `${vecField} must be a 3-element array of finite numbers [x, y, z]` });
    }
  }

  if (body.frame !== undefined && body.frame !== null) {
    if (typeof body.frame !== "number" || !Number.isFinite(body.frame) || !Number.isInteger(body.frame) || body.frame < 1) {
      details.push({ path: "$.frame", message: "frame must be a finite integer >= 1" });
    }
  }

  if (body.lens_mm !== undefined && body.lens_mm !== null) {
    if (typeof body.lens_mm !== "number" || !Number.isFinite(body.lens_mm) || body.lens_mm < 8 || body.lens_mm > 300) {
      details.push({ path: "$.lens_mm", message: "lens_mm must be a finite number in [8, 300]" });
    }
  }

  if (body.fstop !== undefined && body.fstop !== null) {
    if (typeof body.fstop !== "number" || !Number.isFinite(body.fstop) || body.fstop < 0.7 || body.fstop > 32) {
      details.push({ path: "$.fstop", message: "fstop must be a finite number in [0.7, 32]" });
    }
  }

  for (const objField of ["target_object", "focus_object"]) {
    const v = body[objField];
    if (v !== undefined && v !== null && (typeof v !== "string" || !v.trim())) {
      details.push({ path: `$.${objField}`, message: `${objField} must be a non-empty string` });
    }
  }

  if (details.length > 0) {
    const err = new Error(
      details.length === 1 && details[0].path === "$"
        ? details[0].message
        : `Invalid push-camera payload (${details.length} issue${details.length === 1 ? "" : "s"})`
    );
    err.code = "VALIDATION_ERROR";
    err.statusCode = 400;
    err.details = details;
    throw err;
  }
}

export function extractDelimitedJson(text) {
  const str = String(text || "");
  const beginMarker = "__STUDIO_JSON_BEGIN__";
  const endMarker = "__STUDIO_JSON_END__";
  const bIdx = str.lastIndexOf(beginMarker);
  if (bIdx !== -1) {
    const afterBegin = str.slice(bIdx + beginMarker.length);
    const eIdx = afterBegin.indexOf(endMarker);
    const jsonSlice = (eIdx !== -1 ? afterBegin.slice(0, eIdx) : afterBegin).trim();
    if (jsonSlice) {
      try {
        return JSON.parse(jsonSlice);
      } catch (e) {
        const err = new Error(`Invalid JSON output from Blender: ${e.message}`);
        err.code = "BLENDER_MCP_BAD_RESPONSE";
        err.statusCode = 502;
        throw err;
      }
    }
  }
  const trimmed = str.trim();
  if (!trimmed) {
    const err = new Error("Empty JSON output from Blender");
    err.code = "BLENDER_MCP_BAD_RESPONSE";
    err.statusCode = 502;
    throw err;
  }
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    const err = new Error(`Invalid JSON output from Blender: ${e.message}`);
    err.code = "BLENDER_MCP_BAD_RESPONSE";
    err.statusCode = 502;
    throw err;
  }
}

export function sendTcpCommand({ host = DEFAULT_MCP_HOST, port = DEFAULT_MCP_PORT, command, timeoutMs = 6000 }) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    const chunks = [];
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      sock.removeAllListeners();
      sock.on("error", () => {});
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      reject(err);
    };

    const succeed = (parsed) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        sock.end();
      } catch {
        // ignore
      }
      resolve(parsed);
    };

    const timer = setTimeout(() => {
      const err = new Error(`Blender MCP socket timeout after ${timeoutMs}ms (${host}:${port})`);
      err.code = "BLENDER_MCP_TIMEOUT";
      err.statusCode = 503;
      fail(err);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    sock.on("connect", () => {
      try {
        sock.write(JSON.stringify(command));
      } catch (err) {
        if (!err.statusCode) err.statusCode = 503;
        fail(err);
      }
    });

    sock.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const fullText = Buffer.concat(chunks).toString("utf8");
      try {
        const parsed = JSON.parse(fullText);
        succeed(parsed);
      } catch {
        // Incomplete JSON or split multi-byte UTF-8 sequence — wait for more chunks
      }
    });

    sock.on("end", () => {
      if (settled) return;
      const fullText = Buffer.concat(chunks).toString("utf8").trim();
      if (!fullText) {
        const err = new Error("Blender MCP closed connection with empty response");
        err.code = "BLENDER_MCP_UNAVAILABLE";
        err.statusCode = 503;
        return fail(err);
      }
      try {
        succeed(JSON.parse(fullText));
      } catch (err) {
        const outErr = new Error(`Blender MCP connection closed with incomplete JSON: ${err.message}`);
        outErr.code = "BLENDER_MCP_BAD_RESPONSE";
        outErr.statusCode = 502;
        fail(outErr);
      }
    });

    sock.on("close", (hadError) => {
      if (settled) return;
      if (hadError) return;
      const fullText = Buffer.concat(chunks).toString("utf8").trim();
      if (!fullText) {
        const err = new Error("Blender MCP closed connection before response");
        err.code = "BLENDER_MCP_UNAVAILABLE";
        err.statusCode = 503;
        return fail(err);
      }
      try {
        succeed(JSON.parse(fullText));
      } catch (err) {
        const outErr = new Error(`Blender MCP socket closed with invalid JSON: ${err.message}`);
        outErr.code = "BLENDER_MCP_BAD_RESPONSE";
        outErr.statusCode = 502;
        fail(outErr);
      }
    });

    sock.on("error", (err) => {
      if (!err.statusCode) {
        err.statusCode = OFFLINE_ERR_CODES.has(err.code) || !err.code ? 503 : 502;
      }
      fail(err);
    });
  });
}

function parseMcpErrorMessage(resp) {
  if (!resp) return "No response from Blender MCP";
  if (resp.status === "error") {
    const rawMsg = resp.message || "Blender MCP error";
    try {
      const parsed = JSON.parse(rawMsg);
      return parsed.message ? `${parsed.exception_type || "Error"}: ${parsed.message}` : rawMsg;
    } catch {
      return rawMsg;
    }
  }
  if (resp.result && typeof resp.result === "object" && resp.result.error) {
    return String(resp.result.error);
  }
  return null;
}

export function createBlenderBridge(options = {}) {
  const host = options.host || process.env.BLENDER_MCP_HOST || DEFAULT_MCP_HOST;
  const port = Number(options.port || process.env.BLENDER_MCP_PORT || DEFAULT_MCP_PORT);
  const blenderBin = options.blenderBin || process.env.BLENDER_BIN || DEFAULT_BLENDER_BIN;
  const rootDir = options.rootDir || process.cwd();
  const bridgeScript = options.bridgeScript || path.join(rootDir, "studio", "blender", "studio_bridge.py");
  const transport = options.transport || sendTcpCommand;

  async function callMcp(type, params = {}, timeoutMs = 6000) {
    let resp;
    try {
      resp = await transport({ host, port, command: { type, params }, timeoutMs });
    } catch (err) {
      if (!err.statusCode) {
        err.statusCode = OFFLINE_ERR_CODES.has(err.code) ? 503 : 502;
      }
      throw err;
    }
    const errMsg = parseMcpErrorMessage(resp);
    if (errMsg) {
      const err = new Error(errMsg);
      err.code = "BLENDER_MCP_ERROR";
      err.statusCode = 502;
      err.mcpResponse = resp;
      throw err;
    }
    return resp.result;
  }

  async function executeCode(code, timeoutMs = 8000) {
    const result = await callMcp("execute_code", { code }, timeoutMs);
    return (result && result.result) || "";
  }

  async function runCliBridge({ action, args = [], inputPayload = null, timeoutMs = 60000 }) {
    if (!fs.existsSync(bridgeScript)) {
      const err = new Error(`Blender bridge script not found: ${bridgeScript}`);
      err.code = "BRIDGE_SCRIPT_MISSING";
      err.statusCode = 501;
      throw err;
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-bridge-"));
    const inputPath = path.join(tmpDir, "input.json");
    const outputPath = path.join(tmpDir, "output.json");

    try {
      const cliArgs = ["--background"];
      if (inputPayload?.work_blend && fs.existsSync(inputPayload.work_blend)) {
        cliArgs.push(inputPayload.work_blend);
      } else if (inputPayload?.base_blend && fs.existsSync(inputPayload.base_blend)) {
        cliArgs.push(inputPayload.base_blend);
      }
      cliArgs.push("--python", bridgeScript, "--", "--action", action, "--output", outputPath);
      if (inputPayload !== null) {
        fs.writeFileSync(inputPath, JSON.stringify(inputPayload, null, 2), "utf8");
        cliArgs.push("--input", inputPath);
      }
      cliArgs.push(...args);

      const stdout = await new Promise((resolve, reject) => {
        let child;
        try {
          child = spawn(blenderBin, cliArgs, {
            cwd: rootDir,
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch (spawnErr) {
          const e = new Error(`Failed to spawn Blender CLI (${blenderBin}): ${spawnErr.message}`);
          e.code = "BLENDER_UNAVAILABLE";
          e.statusCode = 503;
          return reject(e);
        }
        const outChunks = [];
        const errChunks = [];
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          const e = new Error(`Blender CLI bridge timeout (${action})`);
          e.code = "BLENDER_CLI_TIMEOUT";
          e.statusCode = 503;
          reject(e);
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();

        child.stdout.on("data", (d) => outChunks.push(d));
        child.stderr.on("data", (d) => errChunks.push(d));
        child.on("error", (err) => {
          clearTimeout(timer);
          const e = new Error(`Blender CLI unavailable (${blenderBin}): ${err.message}`);
          e.code = "BLENDER_UNAVAILABLE";
          e.statusCode = 503;
          e.details = { errno: err.code || null, bin: blenderBin };
          reject(e);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          const outText = Buffer.concat(outChunks).toString("utf8");
          const errText = Buffer.concat(errChunks).toString("utf8");
          if (code !== 0) {
            try {
              const parsedErr = fs.existsSync(outputPath)
                ? JSON.parse(fs.readFileSync(outputPath, "utf8"))
                : extractDelimitedJson(outText);
              const e = new Error(parsedErr.error || `Blender CLI exited with ${code}`);
              e.code = parsedErr.code || "BLENDER_CLI_ERROR";
              e.statusCode = 502;
              e.details = parsedErr.details || errText.slice(-1000);
              return reject(e);
            } catch {
              const e = new Error(`Blender CLI (${action}) failed with exit code ${code}: ${errText.slice(-600) || outText.slice(-600)}`);
              e.code = "BLENDER_CLI_ERROR";
              e.statusCode = 502;
              return reject(e);
            }
          }
          resolve(outText);
        });
      });

      if (fs.existsSync(outputPath)) {
        return JSON.parse(fs.readFileSync(outputPath, "utf8"));
      }
      return extractDelimitedJson(stdout);
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  async function probeStatus({ timeoutMs = 1800 } = {}) {
    const base = {
      connected: false,
      host,
      port,
      filepath: "",
      active_scene: "",
      active_camera: null,
      current_frame: null,
      fps: null,
      frame_start: null,
      frame_end: null,
      dirty: false,
      error: null,
    };

    const pyCode = `
import json, bpy
sc = bpy.context.scene
cam = sc.camera
payload = {
    "filepath": bpy.data.filepath or "",
    "active_scene": sc.name if sc else "",
    "active_camera": cam.name if cam else None,
    "current_frame": int(sc.frame_current) if sc else None,
    "fps": int(sc.render.fps) if sc else None,
    "frame_start": int(sc.frame_start) if sc else None,
    "frame_end": int(sc.frame_end) if sc else None,
    "dirty": bool(bpy.data.is_dirty),
}
print("__STUDIO_JSON_BEGIN__")
print(json.dumps(payload))
print("__STUDIO_JSON_END__")
`;
    try {
      const raw = await executeCode(pyCode, timeoutMs);
      const parsed = extractDelimitedJson(raw);
      return {
        ...base,
        ...parsed,
        connected: true,
        error: null,
      };
    } catch (err) {
      try {
        const pong = await callMcp("ping", {}, Math.min(1000, timeoutMs));
        if (pong && pong.pong) {
          return {
            ...base,
            connected: true,
            error: err.message,
          };
        }
      } catch {
        // offline
      }
      return {
        ...base,
        connected: false,
        error: err.message,
      };
    }
  }

  async function inspectScene({ workBlend = null, baseBlend = null, preferMcp = true } = {}) {
    const pyInspect = `
import json, bpy
sc = bpy.context.scene
cam = sc.camera
def vec(v):
    return [round(float(x), 4) for x in v]

collections = []
for c in bpy.data.collections:
    collections.append({
        "name": c.name,
        "object_count": len(c.objects),
        "hide_render": bool(c.hide_render),
        "hide_viewport": bool(c.hide_viewport),
    })

objects = []
cameras = []
lights = []
for obj in bpy.data.objects:
    mods = []
    for m in obj.modifiers:
        minfo = {"name": m.name, "type": m.type}
        if m.type == "FLUID":
            minfo["fluid_type"] = m.fluid_type
            if m.fluid_type == "DOMAIN" and m.domain_settings:
                ds = m.domain_settings
                minfo["domain_settings"] = {
                    "domain_type": ds.domain_type,
                    "resolution_max": int(ds.resolution_max),
                    "vorticity": round(float(ds.vorticity), 4),
                    "cache_type": ds.cache_type,
                    "cache_directory": ds.cache_directory,
                    "cache_frame_start": int(ds.cache_frame_start),
                    "cache_frame_end": int(ds.cache_frame_end),
                }
            elif m.fluid_type == "FLOW" and m.flow_settings:
                fs = m.flow_settings
                minfo["flow_settings"] = {
                    "flow_type": fs.flow_type,
                    "flow_behavior": fs.flow_behavior,
                    "fuel_amount": round(float(fs.fuel_amount), 4),
                    "temperature": round(float(fs.temperature), 4),
                    "density": round(float(fs.density), 4),
                }
        mods.append(minfo)

    mats = []
    for slot in getattr(obj, "material_slots", []):
        mat = slot.material
        if not mat:
            continue
        vnodes = []
        if mat.use_nodes and mat.node_tree:
            for nd in mat.node_tree.nodes:
                if nd.type == "VALUE":
                    vnodes.append({
                        "node_name": nd.name,
                        "label": nd.label or nd.name,
                        "value": round(float(nd.outputs[0].default_value), 4),
                    })
        mats.append({"name": mat.name, "value_nodes": vnodes})

    drivers = []
    if obj.animation_data and obj.animation_data.drivers:
        for d in obj.animation_data.drivers:
            drivers.append({
                "data_path": d.data_path,
                "array_index": int(d.array_index),
                "expression": d.driver.expression,
            })

    rb = None
    if getattr(obj, "rigid_body", None):
        rb = {
            "type": obj.rigid_body.type,
            "mass": round(float(obj.rigid_body.mass), 4),
            "friction": round(float(obj.rigid_body.friction), 4),
            "restitution": round(float(obj.rigid_body.restitution), 4),
            "collision_shape": obj.rigid_body.collision_shape,
        }

    fld = None
    if getattr(obj, "field", None) and obj.field.type != "NONE":
        fld = {
            "type": obj.field.type,
            "strength": round(float(obj.field.strength), 4),
            "flow": round(float(obj.field.flow), 4),
            "noise": round(float(obj.field.noise), 4),
            "falloff_type": obj.field.falloff_type,
        }

    objects.append({
        "name": obj.name,
        "type": obj.type,
        "collections": [c.name for c in obj.users_collection],
        "parent": obj.parent.name if obj.parent else None,
        "location": vec(obj.location),
        "rotation_euler": vec(obj.rotation_euler),
        "scale": vec(obj.scale),
        "modifiers": mods,
        "rigid_body": rb,
        "field": fld,
        "materials": mats,
        "drivers": drivers,
    })

    if obj.type == "CAMERA" and obj.data:
        track_tgt = None
        for con in obj.constraints:
            if con.type == "TRACK_TO" and con.target:
                track_tgt = con.target.name
                break
        cameras.append({
            "name": obj.name,
            "location": vec(obj.location),
            "rotation_euler": vec(obj.rotation_euler),
            "lens_mm": round(float(obj.data.lens), 2),
            "fstop": round(float(obj.data.dof.aperture_fstop), 2),
            "focus_distance": round(float(obj.data.dof.focus_distance), 4),
            "focus_object": obj.data.dof.focus_object.name if obj.data.dof.focus_object else None,
            "track_target": track_tgt,
        })
    elif obj.type == "LIGHT" and obj.data:
        lights.append({
            "name": obj.name,
            "light_type": obj.data.type,
            "energy": round(float(obj.data.energy), 4),
            "color": vec(obj.data.color),
            "location": vec(obj.location),
        })

markers = [
    {"name": m.name, "frame": int(m.frame), "camera": m.camera.name if m.camera else None}
    for m in sorted(sc.timeline_markers, key=lambda x: x.frame)
]

payload = {
    "ok": True,
    "source": "mcp",
    "filepath": bpy.data.filepath or "",
    "active_scene": sc.name,
    "active_camera": cam.name if cam else None,
    "current_frame": int(sc.frame_current),
    "fps": int(sc.render.fps),
    "frame_start": int(sc.frame_start),
    "frame_end": int(sc.frame_end),
    "dirty": bool(bpy.data.is_dirty),
    "collections": collections,
    "objects": objects,
    "cameras": cameras,
    "lights": lights,
    "timeline_markers": markers,
}
print("__STUDIO_JSON_BEGIN__")
print(json.dumps(payload))
print("__STUDIO_JSON_END__")
`;

    if (preferMcp) {
      const status = await probeStatus({ timeoutMs: 1800 });
      if (status.connected) {
        const activeBase = path.basename(status.filepath || "");
        const targetNames = [workBlend, baseBlend].filter(Boolean).map((p) => path.basename(p));
        const matchesOrUnspecified =
          targetNames.length === 0 || !activeBase || targetNames.includes(activeBase) || !fs.existsSync(bridgeScript);
        if (matchesOrUnspecified) {
          const raw = await executeCode(pyInspect, 10000);
          return extractDelimitedJson(raw);
        }
      }
    }

    const args = [];
    if (workBlend) args.push("--work-blend", workBlend);
    if (baseBlend) args.push("--base-blend", baseBlend);
    return await runCliBridge({
      action: "inspect_scene",
      args,
      inputPayload: { work_blend: workBlend, base_blend: baseBlend },
    });
  }

  async function jump({ workBlend = null, baseBlend = null, frame = 1, camera = null, beat_id = null } = {}) {
    const rawFrame = Number(frame ?? 1);
    const targetFrame = Number.isFinite(rawFrame) ? Math.min(10000, Math.max(1, Math.round(rawFrame))) : 1;
    const targetLoad = workBlend && fs.existsSync(workBlend) ? workBlend : baseBlend;
    const pyCode = `
import json, bpy
target_load = ${toPyLiteral(targetLoad || "")}
cur = bpy.data.filepath or ""
if target_load and not cur:
    bpy.ops.wm.open_mainfile(filepath=target_load)
sc = bpy.context.scene
sc.frame_set(${targetFrame})
cam_name = ${toPyLiteral(camera || null)}
beat_id = ${toPyLiteral(beat_id || null)}
if cam_name and cam_name in bpy.data.objects:
    sc.camera = bpy.data.objects[cam_name]
elif beat_id:
    for m in sc.timeline_markers:
        if m.name == beat_id and m.camera:
            sc.camera = m.camera
            sc.frame_set(m.frame)
            break
else:
    best = None
    for m in sorted(sc.timeline_markers, key=lambda x: x.frame):
        if m.frame <= sc.frame_current and m.camera:
            best = m.camera
    if best:
        sc.camera = best
bpy.context.view_layer.update()
out = {
    "ok": True,
    "frame": int(sc.frame_current),
    "camera": sc.camera.name if sc.camera else None,
    "filepath": bpy.data.filepath or "",
}
print("__STUDIO_JSON_BEGIN__")
print(json.dumps(out))
print("__STUDIO_JSON_END__")
`;
    const raw = await executeCode(pyCode, 8000);
    const parsed = extractDelimitedJson(raw);
    return { ...parsed, result: raw };
  }

  async function pullCamera({ camera = null } = {}) {
    const pyCode = `
import json, bpy
from mathutils import Vector
sc = bpy.context.scene
cam_name = ${toPyLiteral(camera || null)}
cam = bpy.data.objects.get(cam_name) if cam_name else sc.camera
if not cam or cam.type != "CAMERA":
    raise RuntimeError("No active camera found in Blender")

target_obj = None
for con in cam.constraints:
    if con.type == "TRACK_TO" and con.target:
        target_obj = con.target
        break

dist = cam.data.dof.focus_distance if (cam.data.dof.use_dof and cam.data.dof.focus_distance > 0.05) else 1.2
if target_obj is not None:
    tloc = target_obj.matrix_world.translation
else:
    tloc = cam.matrix_world @ Vector((0.0, 0.0, -dist))

focus_obj = cam.data.dof.focus_object
if focus_obj is not None:
    floc = focus_obj.matrix_world.translation
else:
    floc = cam.matrix_world @ Vector((0.0, 0.0, -dist))

loc_list = [round(float(x), 4) for x in cam.matrix_world.translation]
tgt_list = [round(float(x), 4) for x in tloc]
foc_list = [round(float(x), 4) for x in floc]

payload = {
    "ok": True,
    "camera": cam.name,
    "frame": int(sc.frame_current),
    "location": loc_list,
    "camera_loc": loc_list,
    "target_loc": tgt_list,
    "focus_loc": foc_list,
    "lens_mm": round(float(cam.data.lens), 2),
    "fstop": round(float(cam.data.dof.aperture_fstop), 2),
    "target_object": target_obj.name if target_obj else None,
    "focus_object": focus_obj.name if focus_obj else None,
}
print("__STUDIO_JSON_BEGIN__")
print(json.dumps(payload))
print("__STUDIO_JSON_END__")
`;
    const raw = await executeCode(pyCode, 6000);
    return extractDelimitedJson(raw);
  }

  async function pushCamera(params = {}) {
    validatePushCameraInput(params);
    const {
      camera = null,
      frame = null,
      location = null,
      camera_loc = null,
      target_loc = null,
      focus_loc = null,
      lens_mm = null,
      fstop = null,
      target_object = null,
      focus_object = null,
    } = params;
    const loc = location ?? camera_loc ?? null;
    const pyCode = `
import json, bpy
from mathutils import Vector
sc = bpy.context.scene
frame_val = ${toPyLiteral(frame ?? null)}
if frame_val is not None:
    sc.frame_set(int(frame_val))
cam_name = ${toPyLiteral(camera ? camera.trim() : null)}
cam = bpy.data.objects.get(cam_name) if cam_name else sc.camera
if not cam or cam.type != "CAMERA":
    raise RuntimeError(f"Camera not found: {cam_name}")
sc.camera = cam

loc = ${toPyLiteral(loc)}
if loc and len(loc) == 3:
    cam.location = tuple(float(v) for v in loc)

tgt_name = ${toPyLiteral(target_object ? target_object.trim() : null)}
tloc = ${toPyLiteral(target_loc ?? null)}
target_obj = bpy.data.objects.get(tgt_name) if tgt_name else None
if target_obj is None:
    for con in cam.constraints:
        if con.type == "TRACK_TO" and con.target:
            target_obj = con.target
            break

if tloc and len(tloc) == 3:
    if target_obj is not None:
        target_obj.location = tuple(float(v) for v in tloc)
    else:
        direction = Vector(tuple(float(v) for v in tloc)) - cam.location
        if direction.length > 1e-6:
            cam.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

foc_name = ${toPyLiteral(focus_object ? focus_object.trim() : null)}
floc = ${toPyLiteral(focus_loc ?? null)}
focus_obj = bpy.data.objects.get(foc_name) if foc_name else cam.data.dof.focus_object
if floc and len(floc) == 3:
    if focus_obj is not None:
        focus_obj.location = tuple(float(v) for v in floc)
    else:
        cam.data.dof.use_dof = True
        cam.data.dof.focus_distance = max(0.05, (Vector(tuple(float(v) for v in floc)) - cam.location).length)

lens_val = ${toPyLiteral(lens_mm ?? null)}
if lens_val is not None:
    cam.data.lens = float(lens_val)
fstop_val = ${toPyLiteral(fstop ?? null)}
if fstop_val is not None:
    cam.data.dof.use_dof = True
    cam.data.dof.aperture_fstop = float(fstop_val)

bpy.context.view_layer.update()
out = {
    "ok": True,
    "camera": cam.name,
    "frame": int(sc.frame_current),
    "location": [round(float(x), 4) for x in cam.location],
    "camera_loc": [round(float(x), 4) for x in cam.location],
    "target_loc": tloc,
    "focus_loc": floc,
    "lens_mm": round(float(cam.data.lens), 2),
    "fstop": round(float(cam.data.dof.aperture_fstop), 2),
}
print("__STUDIO_JSON_BEGIN__")
print(json.dumps(out))
print("__STUDIO_JSON_END__")
`;
    const raw = await executeCode(pyCode, 6000);
    return extractDelimitedJson(raw);
  }

  async function viewportPreview({
    project,
    workBlend = null,
    baseBlend = null,
    outPath,
    beat_id = null,
    frame = null,
    camera = null,
    maxSize = 1280,
    beatsDoc = null,
  }) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });

    try {
      const status = await probeStatus({ timeoutMs: 1500 });
      if (status.connected) {
        if (frame !== null || camera !== null || beat_id !== null) {
          await jump({ workBlend, baseBlend, frame: frame ?? status.current_frame ?? 1, camera, beat_id });
        }
        const shotRes = await callMcp(
          "get_viewport_screenshot",
          { max_size: maxSize, filepath: outPath, format: "png" },
          10000
        );
        if (shotRes && !shotRes.error && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
          const postStatus = await probeStatus({ timeoutMs: 1200 });
          return {
            ok: true,
            source: "mcp",
            out_path: outPath,
            frame: frame ?? postStatus.current_frame ?? 1,
            camera: camera ?? postStatus.active_camera ?? null,
          };
        }
      }
    } catch {
      // Fall back to CLI studio_bridge.py viewport mode
    }

    const args = ["--mode", "viewport", "--out-path", outPath];
    if (workBlend) args.push("--work-blend", workBlend);
    if (baseBlend) args.push("--base-blend", baseBlend);
    if (beat_id) args.push("--beat-id", String(beat_id));
    if (frame !== null && frame !== undefined) args.push("--frame", String(Math.round(Number(frame))));
    if (camera) args.push("--camera", String(camera));

    const cliRes = await runCliBridge({
      action: "render_preview",
      args,
      inputPayload: {
        project,
        work_blend: workBlend,
        base_blend: baseBlend,
        mode: "viewport",
        beat_id,
        frame,
        camera,
        out_path: outPath,
        beats_doc: beatsDoc,
      },
      timeoutMs: 90000,
    });
    return {
      ok: true,
      source: "cli",
      out_path: cliRes.out_path || outPath,
      frame: cliRes.frame ?? frame ?? 1,
      camera: cliRes.camera ?? camera ?? null,
      width: cliRes.width,
      height: cliRes.height,
    };
  }

  return {
    host,
    port,
    callMcp,
    executeCode,
    runCliBridge,
    probeStatus,
    inspectScene,
    jump,
    pullCamera,
    pushCamera,
    viewportPreview,
  };
}
