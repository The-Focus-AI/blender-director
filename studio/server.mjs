#!/usr/bin/env node
/**
 * TheFocus.AI — Modular Blender Studio Server (HTTP + SSE + MCP/CLI Bridge)
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  DEFAULT_PROJECT_ID,
  assertWritablePath,
  ensureWorkingCopy,
  getProjectById,
  listProjects,
  toProjectApiSummary,
} from "./lib/projects.mjs";
import { DEFAULT_BLENDER_BIN, createBlenderBridge, validateJumpInput, validatePushCameraInput } from "./lib/blender-mcp.mjs";
import { createJobManager } from "./lib/job-manager.mjs";
import {
  MODULE_CATALOG_BY_TYPE,
  buildApplyModulesPayload,
  buildBakeModulesPayload,
  getModuleCatalog,
  loadProjectModules,
  saveProjectModules,
} from "./lib/module-catalog.mjs";
import {
  applyLegacySequencePut,
  buildQuickRenderPayload,
  buildRenderPreviewPayload,
  buildSyncBeatsPayload,
  loadProjectBeats,
  saveProjectBeats,
  toLegacySequenceView,
} from "./lib/beat-schema.mjs";
import {
  buildPresetKey,
  computeBeatContentHash,
  computeBeatRenderHash,
  computeFreshness,
  isBeatRenderClean,
  markApplied,
  markBaked,
  markBeatsRendered,
  markBeatsSynced,
  markRendered,
  readFreshness,
} from "./lib/staleness.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".svg": "image/svg+xml",
};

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

function sendJson(res, status, data) {
  const payload = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function sendError(res, status, error, code = "INTERNAL_ERROR", details = undefined) {
  const body = { ok: false, error: String(error || "Error"), code };
  if (details !== undefined) body.details = details;
  return sendJson(res, status, body);
}

function readBody(req, maxBodyBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const limit =
      Number.isFinite(Number(maxBodyBytes)) && Number(maxBodyBytes) > 0
        ? Number(maxBodyBytes)
        : DEFAULT_MAX_BODY_BYTES;
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("aborted", onAborted);
      req.off("error", onError);
      req.on("error", () => {});
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(err);
    };

    const tooLargeError = () => {
      const err = new Error("Request payload too large");
      err.code = "PAYLOAD_TOO_LARGE";
      err.statusCode = 413;
      err.details = { max_body_bytes: limit };
      return err;
    };

    const onData = (c) => {
      if (settled) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      totalBytes += buf.length;
      if (totalBytes > limit) {
        chunks.length = 0;
        req.resume();
        fail(tooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      chunks.length = 0;
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        const err = new Error(`Invalid JSON body: ${e.message}`);
        err.code = "INVALID_JSON";
        err.statusCode = 400;
        reject(err);
      }
    };

    const onAborted = () => {
      const err = new Error("Request aborted");
      err.code = "REQUEST_ABORTED";
      err.statusCode = 400;
      fail(err);
    };

    const onError = (err) => {
      fail(err);
    };

    const declaredLen = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLen) && declaredLen > limit) {
      req.resume();
      fail(tooLargeError());
      return;
    }

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("aborted", onAborted);
    req.on("error", onError);
  });
}

function serveStaticFile(req, res, allowedRoot, relPath) {
  const resolvedRoot = path.resolve(allowedRoot);
  const safeRel = String(relPath || "").replace(/^\/+/, "");
  const absPath = path.resolve(resolvedRoot, safeRel);

  if (absPath !== resolvedRoot && !absPath.startsWith(resolvedRoot + path.sep)) {
    return sendError(res, 403, "Forbidden path", "FORBIDDEN");
  }
  if (!fs.existsSync(absPath)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  const stat = fs.statSync(absPath);
  if (stat.isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  const ext = path.extname(absPath).toLowerCase();
  const contentType = MIME[ext] || "application/octet-stream";

  if (req.headers.range) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(String(req.headers.range).trim());
    if (!match || (match[1] === "" && match[2] === "")) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      res.end();
      return;
    }

    let start;
    let end;
    if (match[1] === "") {
      const suffix = Number(match[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        res.end();
        return;
      }
      start = Math.max(0, stat.size - suffix);
      end = stat.size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Number(match[2]) : stat.size - 1;
    }

    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= stat.size || end < start) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      res.end();
      return;
    }
    end = Math.min(end, stat.size - 1);

    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Content-Type": contentType,
      "Cache-Control": "no-store",
    });
    fs.createReadStream(absPath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    "Content-Length": stat.size,
    "Accept-Ranges": "bytes",
    "Content-Type": contentType,
    "Cache-Control": "no-store",
  });
  fs.createReadStream(absPath).pipe(res);
}

export function createStudioServer(options = {}) {
  const rootDir = path.resolve(options.rootDir || DEFAULT_ROOT);
  const publicDir = path.resolve(options.publicDir || path.join(rootDir, "studio", "public"));
  const host = options.host || process.env.HOST || "127.0.0.1";
  const port = options.port !== undefined ? Number(options.port) : Number(process.env.STUDIO_PORT || 4173);
  const blenderBin = options.blenderBin || process.env.BLENDER_BIN || DEFAULT_BLENDER_BIN;
  const bridgeScript = options.bridgeScript || path.join(rootDir, "studio", "blender", "studio_bridge.py");
  const pollIntervalMs = options.pollIntervalMs !== undefined ? Number(options.pollIntervalMs) : 4000;
  const maxBodyBytes =
    options.maxBodyBytes !== undefined && Number.isFinite(Number(options.maxBodyBytes)) && Number(options.maxBodyBytes) > 0
      ? Number(options.maxBodyBytes)
      : DEFAULT_MAX_BODY_BYTES;

  const sseClients = new Set();
  const sceneInfoCache = new Map();
  let lastBlenderStatus = null;
  let pollTimer = null;

  function emitSse(eventName, data) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const blenderBridge =
    options.blenderBridge ||
    createBlenderBridge({
      rootDir,
      host: options.mcpHost,
      port: options.mcpPort,
      blenderBin,
      bridgeScript,
      transport: options.mcpTransport,
    });

  const jobManager =
    options.jobManager ||
    createJobManager({
      onEvent: (eventName, payload) => emitSse(eventName, payload),
      maxHistory: options.maxJobHistory ?? 25,
      cancelGraceMs: options.cancelGraceMs ?? 2500,
      spawnFn: options.spawnFn,
    });

  function resolveReqProject(urlObj, body = null) {
    const explicitId = (body && body.project) || urlObj.searchParams.get("project") || null;
    return getProjectById(rootDir, explicitId || DEFAULT_PROJECT_ID);
  }

  function createJobTempDir(proj) {
    assertWritablePath(rootDir, proj.workDir, "workDir");
    fs.mkdirSync(proj.workDir, { recursive: true });
    return fs.mkdtempSync(path.join(proj.workDir, ".job-"));
  }

  function startBridgeJob({ proj, kind, stage, action, inputPayload, extraArgs = [], total = 0, unit = "steps", onSuccess = null }) {
    ensureWorkingCopy(proj, { rootDir });
    const jobTmpDir = createJobTempDir(proj);
    const inputPath = path.join(jobTmpDir, "input.json");
    const outputPath = path.join(jobTmpDir, "output.json");
    fs.writeFileSync(inputPath, JSON.stringify(inputPayload, null, 2), "utf8");

    const blendTarget = fs.existsSync(proj.workingBlend) ? proj.workingBlend : proj.baseBlend;
    const args = ["--background"];
    if (blendTarget && fs.existsSync(blendTarget)) args.push(blendTarget);
    args.push(
      "--python",
      bridgeScript,
      "--",
      "--action",
      action,
      "--input",
      inputPath,
      "--output",
      outputPath,
      "--work-blend",
      proj.workingBlend
    );
    if (proj.baseBlend) args.push("--base-blend", proj.baseBlend);
    args.push(...extraArgs);

    return jobManager.startCommandJob({
      kind,
      project: proj.id,
      stage,
      command: blenderBin,
      args,
      cwd: rootDir,
      total,
      unit,
      onSuccess: async (job) => {
        if (!job.result && fs.existsSync(outputPath)) {
          try {
            job.result = JSON.parse(fs.readFileSync(outputPath, "utf8"));
          } catch {
            // ignore
          }
        }
        if (typeof onSuccess === "function") {
          await onSuccess(job);
        }
      },
      onCleanup: () => {
        try {
          fs.rmSync(jobTmpDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      },
    });
  }

  async function buildFullState(proj, { includeScene = false } = {}) {
    const blender = await blenderBridge.probeStatus({ timeoutMs: 1500 });
    lastBlenderStatus = blender;

    const projects = listProjects(rootDir);
    const modulesDoc = loadProjectModules(proj);
    const beatsDoc = loadProjectBeats(proj);
    const catalog = getModuleCatalog();
    const freshness = computeFreshness(proj, {
      modulesDoc,
      beatsDoc,
      catalogByType: MODULE_CATALOG_BY_TYPE,
    });
    const jobsState = jobManager.getJobsState();

    let sceneInfo = sceneInfoCache.get(proj.id) || null;
    if ((includeScene || (!sceneInfo && blender.connected)) && blender.connected) {
      try {
        sceneInfo = await blenderBridge.inspectScene({
          workBlend: proj.workingBlend,
          baseBlend: proj.baseBlend,
          preferMcp: true,
        });
        sceneInfoCache.set(proj.id, sceneInfo);
      } catch {
        // keep cached or null
      }
    }

    const sequence = toLegacySequenceView(beatsDoc);
    const manifest = readJsonSafe(proj.manifestPath, {});

    return {
      active_project: proj.id,
      projects,
      project: toProjectApiSummary(proj),
      blender,
      scene_info: sceneInfo,
      beats_doc: beatsDoc,
      modules_doc: modulesDoc,
      catalog: catalog.modules,
      assets: {
        preview_mp4: freshness.artifacts.preview_mp4,
        final_mp4: freshness.artifacts.final_mp4,
        contact_sheet: freshness.artifacts.contact_sheet,
        blend_file: freshness.artifacts.blend_file,
        studio_renders: freshness.artifacts.studio_renders,
      },
      freshness,
      active_job: jobsState.active_job,
      job_history: jobsState.history,
      // Backward-compatible aliases for legacy studio/public/app.js
      sequence,
      manifest,
      job: jobManager.getLegacyJobView(),
    };
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", `http://${host}:${port || 4173}`);
    let pathname;
    try {
      pathname = decodeURIComponent(urlObj.pathname);
    } catch {
      return sendError(res, 400, "Malformed URL path", "BAD_REQUEST");
    }

    try {
      // SSE Events Stream
      if (pathname === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        if (typeof res.flushHeaders === "function") res.flushHeaders();
        sseClients.add(res);

        req.on("close", () => {
          sseClients.delete(res);
        });

        try {
          const proj = resolveReqProject(urlObj);
          const initState = await buildFullState(proj);
          res.write(`event: state_init\ndata: ${JSON.stringify(initState)}\n\n`);
        } catch (err) {
          res.write(`event: error\ndata: ${JSON.stringify({ ok: false, error: err.message, code: err.code || "STATE_INIT_ERROR" })}\n\n`);
        }
        return;
      }

      // State & Projects
      if (pathname === "/api/state" && req.method === "GET") {
        const proj = resolveReqProject(urlObj);
        const includeScene = urlObj.searchParams.get("include_scene") === "1" || urlObj.searchParams.get("scene") === "1";
        const statePayload = await buildFullState(proj, { includeScene });
        return sendJson(res, 200, statePayload);
      }

      if (pathname === "/api/projects" && req.method === "GET") {
        const projects = listProjects(rootDir);
        return sendJson(res, 200, {
          ok: true,
          active_project: DEFAULT_PROJECT_ID,
          projects,
        });
      }

      if (pathname === "/api/projects/discover" && req.method === "POST") {
        const projects = listProjects(rootDir);
        return sendJson(res, 200, {
          ok: true,
          projects,
        });
      }

      // Jobs
      if (pathname === "/api/jobs" && req.method === "GET") {
        return sendJson(res, 200, {
          ok: true,
          ...jobManager.getJobsState(),
        });
      }

      if (pathname === "/api/job" && req.method === "GET") {
        return sendJson(res, 200, jobManager.getLegacyJobView());
      }

      const cancelMatch = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(pathname);
      if (cancelMatch && req.method === "POST") {
        const jobId = cancelMatch[1];
        const cancelled = jobManager.cancelJob(jobId);
        return sendJson(res, 200, { ok: true, job: cancelled });
      }

      // Blender Live Bridge & Introspection
      if (pathname === "/api/blender/scene" && req.method === "GET") {
        const proj = resolveReqProject(urlObj);
        const preferMcp = urlObj.searchParams.get("source") !== "cli";
        const scene = await blenderBridge.inspectScene({
          workBlend: fs.existsSync(proj.workingBlend) ? proj.workingBlend : null,
          baseBlend: proj.baseBlend,
          preferMcp,
        });
        sceneInfoCache.set(proj.id, scene);
        return sendJson(res, 200, { ok: true, project: proj.id, ...scene });
      }

      if (pathname === "/api/blender/jump" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        validateJumpInput(body);
        const proj = resolveReqProject(urlObj, body);
        const frame = body.frame ?? 1;
        const result = await blenderBridge.jump({
          workBlend: fs.existsSync(proj.workingBlend) ? proj.workingBlend : null,
          baseBlend: proj.baseBlend,
          frame,
          camera: body.camera ? body.camera.trim() : null,
          beat_id: body.beat_id ? body.beat_id.trim() : null,
        });
        return sendJson(res, 200, { ok: true, project: proj.id, frame: result.frame, camera: result.camera, result });
      }

      if (pathname === "/api/blender/pull-camera" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const camData = await blenderBridge.pullCamera({
          camera: body.camera ? String(body.camera) : null,
        });
        return sendJson(res, 200, { ok: true, project: proj.id, ...camData });
      }

      if (pathname === "/api/blender/push-camera" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        validatePushCameraInput(body);
        const camData = await blenderBridge.pushCamera(body);
        return sendJson(res, 200, { ok: true, project: proj.id, ...camData });
      }

      if (pathname === "/api/blender/viewport-preview" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const beatsDoc = loadProjectBeats(proj);
        const previewPlan = buildRenderPreviewPayload(proj, { ...body, mode: "viewport" }, beatsDoc);
        fs.mkdirSync(proj.renderDir, { recursive: true });
        const result = await blenderBridge.viewportPreview({
          project: proj.id,
          workBlend: fs.existsSync(proj.workingBlend) ? proj.workingBlend : null,
          baseBlend: proj.baseBlend,
          outPath: previewPlan.outPath,
          beat_id: previewPlan.beat?.id || body.beat_id || null,
          frame: previewPlan.frame,
          camera: previewPlan.camera,
          beatsDoc,
        });
        const modulesDoc = loadProjectModules(proj);
        markRendered(proj, {
          modulesDoc,
          beatsDoc,
          mode: "viewport",
          outPath: previewPlan.outPath,
          url: previewPlan.url,
        });
        emitSse("assets_updated", { project: proj.id, mode: "viewport", image_url: previewPlan.url });
        return sendJson(res, 200, {
          ok: true,
          project: proj.id,
          image_url: previewPlan.url,
          out_path: previewPlan.outPath,
          frame: result.frame,
          camera: result.camera,
          source: result.source,
        });
      }

      // Physics & Behavior Modules (R3)
      if (pathname === "/api/modules/catalog" && req.method === "GET") {
        return sendJson(res, 200, getModuleCatalog());
      }

      const projectModulesMatch = /^\/api\/projects\/([^/]+)\/modules$/.exec(pathname);
      if ((pathname === "/api/modules" || projectModulesMatch) && req.method === "GET") {
        const proj = projectModulesMatch
          ? getProjectById(rootDir, projectModulesMatch[1])
          : resolveReqProject(urlObj);
        const modulesDoc = loadProjectModules(proj);
        return sendJson(res, 200, { ok: true, ...modulesDoc });
      }

      if ((pathname === "/api/modules" || projectModulesMatch) && req.method === "PUT") {
        const body = await readBody(req, maxBodyBytes);
        const proj = projectModulesMatch
          ? getProjectById(rootDir, projectModulesMatch[1])
          : resolveReqProject(urlObj, body);
        const saved = saveProjectModules(proj, body, { rootDir });
        const beatsDoc = loadProjectBeats(proj);
        const sequence = toLegacySequenceView(beatsDoc);
        const freshness = computeFreshness(proj, {
          modulesDoc: saved,
          beatsDoc,
          catalogByType: MODULE_CATALOG_BY_TYPE,
        });
        emitSse("modules_updated", { project: proj.id, modules_doc: saved, freshness });
        emitSse("sequence_updated", { project: proj.id, beats_doc: beatsDoc, sequence, freshness });
        return sendJson(res, 200, {
          ok: true,
          project: proj.id,
          modules: saved.modules,
          beats_doc: beatsDoc,
          freshness,
        });
      }

      if (pathname === "/api/modules/apply" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const modulesDoc = loadProjectModules(proj);
        const payload = buildApplyModulesPayload(proj, modulesDoc, body.module_ids);

        const appliedIds = payload.modules.map((m) => m.id);
        const job = startBridgeJob({
          proj,
          kind: "apply_modules",
          stage: "Applying physics & behavior modules",
          action: "apply_modules",
          inputPayload: payload,
          total: payload.modules.length || 1,
          unit: "steps",
          onSuccess: () => {
            markApplied(proj, modulesDoc, appliedIds);
            const beatsDoc = loadProjectBeats(proj);
            const freshness = computeFreshness(proj, {
              modulesDoc,
              beatsDoc,
              catalogByType: MODULE_CATALOG_BY_TYPE,
            });
            emitSse("modules_updated", { project: proj.id, modules_doc: modulesDoc, freshness });
            emitSse("assets_updated", { project: proj.id, freshness });
          },
        });
        return sendJson(res, 202, { ok: true, project: proj.id, job });
      }

      if (pathname === "/api/modules/bake" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const modulesDoc = loadProjectModules(proj);
        const payload = buildBakeModulesPayload(proj, modulesDoc, body.module_ids);

        const job = startBridgeJob({
          proj,
          kind: "bake_modules",
          stage: "Baking physics caches in Blender",
          action: "bake_modules",
          inputPayload: payload,
          total: 100,
          unit: "frames",
          onSuccess: (finishedJob) => {
            const now = new Date().toISOString();
            const bakedIds = new Set(payload.module_ids);
            const bakedMap = new Map(
              (finishedJob.result?.baked_modules || []).map((bm) => [bm.id, bm])
            );
            const nextModules = modulesDoc.modules.map((m) => {
              if (!bakedIds.has(m.id)) return m;
              const info = bakedMap.get(m.id);
              return {
                ...m,
                bake_status: "baked",
                last_baked_at: now,
                cache_dir: info?.cache_dir || m.cache_dir || path.join(proj.cacheRoot, `cache_${m.id}`),
              };
            });
            const updatedDoc = saveProjectModules(proj, { project: proj.id, modules: nextModules }, { rootDir });
            markBaked(proj, updatedDoc, payload.module_ids);
            const beatsDoc = loadProjectBeats(proj);
            const freshness = computeFreshness(proj, {
              modulesDoc: updatedDoc,
              beatsDoc,
              catalogByType: MODULE_CATALOG_BY_TYPE,
            });
            emitSse("modules_updated", { project: proj.id, modules_doc: updatedDoc, freshness });
            emitSse("assets_updated", { project: proj.id, freshness });
          },
        });
        return sendJson(res, 202, { ok: true, project: proj.id, job });
      }

      // Story Beats & Sequences (R4)
      if (pathname === "/api/beats" && req.method === "GET") {
        const proj = resolveReqProject(urlObj);
        const beatsDoc = loadProjectBeats(proj);
        return sendJson(res, 200, { ok: true, ...beatsDoc });
      }

      if (pathname === "/api/beats" && req.method === "PUT") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const modulesDoc = loadProjectModules(proj);
        const knownModuleIds = new Set(modulesDoc.modules.map((m) => m.id));
        const saved = saveProjectBeats(proj, body, { rootDir, knownModuleIds });
        const freshness = computeFreshness(proj, {
          modulesDoc,
          beatsDoc: saved,
          catalogByType: MODULE_CATALOG_BY_TYPE,
        });
        const sequence = toLegacySequenceView(saved);
        emitSse("sequence_updated", { project: proj.id, beats_doc: saved, sequence, freshness });
        return sendJson(res, 200, { ok: true, project: proj.id, beats_doc: saved, sequence, freshness });
      }

      if (pathname === "/api/sequence" && req.method === "PUT") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const modulesDoc = loadProjectModules(proj);
        const knownModuleIds = new Set(modulesDoc.modules.map((m) => m.id));
        const currentBeats = loadProjectBeats(proj);
        const nextBeats = applyLegacySequencePut(body, currentBeats, proj.id, knownModuleIds);
        const saved = saveProjectBeats(proj, nextBeats, { rootDir, knownModuleIds });
        const sequence = toLegacySequenceView(saved);

        let syncedBlender = false;
        const syncFlag = urlObj.searchParams.get("sync_blender") !== "false";
        if (syncFlag) {
          try {
            const bStatus = await blenderBridge.probeStatus({ timeoutMs: 1200 });
            if (bStatus.connected && fs.existsSync(bridgeScript)) {
              // Optional live sync check without touching preserved v1 files
              syncedBlender = false;
            }
          } catch {
            // ignore offline
          }
        }

        const freshness = computeFreshness(proj, {
          modulesDoc,
          beatsDoc: saved,
          catalogByType: MODULE_CATALOG_BY_TYPE,
        });
        emitSse("sequence_updated", { project: proj.id, beats_doc: saved, sequence, freshness });
        return sendJson(res, 200, {
          ok: true,
          project: proj.id,
          synced_blender: syncedBlender,
          sequence,
          beats_doc: saved,
          freshness,
        });
      }

      if (pathname === "/api/beats/sync" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const beatsDoc = loadProjectBeats(proj);
        const modulesDoc = loadProjectModules(proj);
        const payload = buildSyncBeatsPayload(proj, beatsDoc, modulesDoc);

        const job = startBridgeJob({
          proj,
          kind: "sync_beats",
          stage: "Syncing story beats & camera actions to Blender",
          action: "sync_beats",
          inputPayload: payload,
          total: beatsDoc.beats.length || 1,
          unit: "steps",
          onSuccess: () => {
            markBeatsSynced(proj, beatsDoc);
            const freshness = computeFreshness(proj, {
              modulesDoc,
              beatsDoc,
              catalogByType: MODULE_CATALOG_BY_TYPE,
            });
            emitSse("sequence_updated", { project: proj.id, beats_doc: beatsDoc, freshness });
            emitSse("assets_updated", { project: proj.id, freshness });
          },
        });
        return sendJson(res, 202, { ok: true, project: proj.id, job });
      }

      // Unified Preview & Render API
      if (pathname === "/api/render/preview" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const beatsDoc = loadProjectBeats(proj);
        const modulesDoc = loadProjectModules(proj);
        const plan = buildRenderPreviewPayload(proj, body, beatsDoc, modulesDoc);

        if (plan.dirty_only && !plan.force && plan.beat) {
          const cleanCheck = isBeatRenderClean(proj, {
            beat: plan.beat,
            beatsDoc,
            modulesDoc,
            preset: plan.preset,
          });
          if (cleanCheck.clean) {
            const skippedJob = jobManager.recordSkippedJob({
              kind: `render_${plan.mode}`,
              project: proj.id,
              stage: `Skipped clean ${plan.mode} (${plan.beat.id})`,
              total: 1,
              unit: "beats",
              result: {
                ok: true,
                skipped: true,
                cached: true,
                beat_id: plan.beat.id,
                out_path: plan.outPath,
                url: plan.url,
              },
            });
            return sendJson(res, 200, {
              ok: true,
              skipped: true,
              cached: true,
              project: proj.id,
              mode: plan.mode,
              quality: plan.quality,
              engine: plan.engine,
              out_path: plan.outPath,
              url: plan.url,
              dirty_beats: [],
              skipped_beats: [plan.beat.id],
              rendered_beats: [],
              job: skippedJob,
            });
          }
        }

        const extraArgs = ["--mode", plan.mode, "--out-path", plan.outPath];
        if (plan.explicitQuality) extraArgs.push("--quality", plan.explicitQuality);
        if (plan.explicitQuality || plan.explicitEngine) extraArgs.push("--engine", plan.engine);
        if (plan.beat?.id || body.beat_id) extraArgs.push("--beat-id", String(plan.beat?.id || body.beat_id));
        if (plan.frame) extraArgs.push("--frame", String(plan.frame));
        if (plan.camera) extraArgs.push("--camera", String(plan.camera));
        if (plan.payload.width) extraArgs.push("--width", String(plan.payload.width));
        if (plan.payload.height) extraArgs.push("--height", String(plan.payload.height));
        if (plan.payload.samples) extraArgs.push("--samples", String(plan.payload.samples));
        if (plan.payload.frame_start && (plan.mode === "eevee" || plan.mode === "cycles_final")) {
          extraArgs.push("--frame-start", String(plan.payload.frame_start));
        }
        if (plan.payload.frame_end && (plan.mode === "eevee" || plan.mode === "cycles_final")) {
          extraArgs.push("--frame-end", String(plan.payload.frame_end));
        }

        const total =
          plan.mode === "eevee" || plan.mode === "cycles_final"
            ? Math.max(
                1,
                (plan.payload.frame_end ?? beatsDoc.frame_end ?? 240) -
                  (plan.payload.frame_start ?? beatsDoc.frame_start ?? 1) +
                  1
              )
            : 1;

        const job = startBridgeJob({
          proj,
          kind: `render_${plan.mode}`,
          stage: `Rendering ${plan.mode}`,
          action: "render_preview",
          inputPayload: plan.payload,
          extraArgs,
          total,
          unit: plan.mode === "eevee" || plan.mode === "cycles_final" ? "frames" : "samples",
          onSuccess: (finishedJob) => {
            markRendered(proj, {
              modulesDoc,
              beatsDoc,
              mode: plan.mode,
              outPath: plan.outPath,
              url: plan.url,
              beat: plan.beat,
              preset: plan.preset,
              resolvedEngine: finishedJob.result?.engine || null,
            });
            const freshness = computeFreshness(proj, {
              modulesDoc,
              beatsDoc,
              catalogByType: MODULE_CATALOG_BY_TYPE,
            });
            emitSse("assets_updated", { project: proj.id, mode: plan.mode, url: plan.url, freshness });
          },
        });
        return sendJson(res, 202, {
          ok: true,
          skipped: false,
          cached: false,
          project: proj.id,
          mode: plan.mode,
          quality: plan.quality,
          engine: plan.engine,
          out_path: plan.outPath,
          url: plan.url,
          job,
        });
      }

      if (pathname === "/api/render/quick" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const beatsDoc = loadProjectBeats(proj);
        const modulesDoc = loadProjectModules(proj);
        const quickPlan = buildQuickRenderPayload(proj, body, beatsDoc, modulesDoc);

        const dirtyTargets = [];
        const skippedTargets = [];
        for (const target of quickPlan.targets) {
          const check = isBeatRenderClean(proj, {
            beat: target.beat,
            beatsDoc,
            modulesDoc,
            preset: target.preset,
            force: quickPlan.force,
          });
          if (check.clean) {
            skippedTargets.push(target);
          } else {
            dirtyTargets.push(target);
          }
        }

        if (dirtyTargets.length === 0) {
          const skippedJob = jobManager.recordSkippedJob({
            kind: "render_quick",
            project: proj.id,
            stage: `Quick render cached (${skippedTargets.length} beats skipped)`,
            total: skippedTargets.length || 1,
            unit: "beats",
            result: {
              ok: true,
              skipped: true,
              cached: true,
              quality: quickPlan.quality,
              engine: quickPlan.engine,
              auto_engine: quickPlan.autoEngine,
              skipped_beats: skippedTargets.map((t) => t.beat_id),
              rendered_beats: [],
            },
          });
          return sendJson(res, 200, {
            ok: true,
            skipped: true,
            cached: true,
            project: proj.id,
            mode: quickPlan.mode,
            quality: quickPlan.quality,
            engine: quickPlan.engine,
            auto_engine: quickPlan.autoEngine,
            dirty_beats: [],
            skipped_beats: skippedTargets.map((t) => t.beat_id),
            rendered_beats: [],
            results: skippedTargets.map((t) => ({
              beat_id: t.beat_id,
              frame: t.frame,
              camera: t.camera,
              out_path: t.out_path,
              url: t.url,
              cached: true,
            })),
            job: skippedJob,
          });
        }

        const extraArgs = [
          "--mode",
          quickPlan.mode,
          "--quality",
          quickPlan.quality,
          "--engine",
          quickPlan.engine,
        ];
        if (quickPlan.width) extraArgs.push("--width", String(quickPlan.width));
        if (quickPlan.height) extraArgs.push("--height", String(quickPlan.height));
        if (quickPlan.samples) extraArgs.push("--samples", String(quickPlan.samples));

        const job = startBridgeJob({
          proj,
          kind: "render_quick",
          stage: `Quick rendering ${dirtyTargets.length} beat${dirtyTargets.length === 1 ? "" : "s"} (${quickPlan.quality}/${quickPlan.autoEngine.engine})`,
          action: "batch_stills",
          inputPayload: {
            project: proj.id,
            work_blend: proj.workingBlend,
            base_blend: proj.baseBlend,
            mode: quickPlan.mode,
            quality: quickPlan.quality,
            engine: quickPlan.engine,
            width: quickPlan.width,
            height: quickPlan.height,
            samples: quickPlan.samples,
            beats_doc: beatsDoc,
            modules_doc: modulesDoc,
            targets: dirtyTargets.map((t) => ({
              beat_id: t.beat_id,
              frame: t.frame,
              camera: t.camera,
              out_path: t.out_path,
            })),
          },
          extraArgs,
          total: dirtyTargets.length,
          unit: "beats",
          onSuccess: (finishedJob) => {
            const freshNow = readFreshness(proj);
            const resObj = finishedJob.result || {};
            const resolvedEng = resObj.engine || quickPlan.autoEngine.engine;
            const entries = dirtyTargets.map((t) => ({
              beat_id: t.beat_id,
              preset_key: buildPresetKey(t.preset),
              mode: quickPlan.mode,
              quality: quickPlan.quality,
              engine: quickPlan.engine,
              resolved_engine: resolvedEng,
              width: resObj.width ?? quickPlan.width ?? null,
              height: resObj.height ?? quickPlan.height ?? null,
              samples: resObj.samples ?? quickPlan.samples ?? null,
              frame: t.frame,
              camera: t.camera,
              out_path: t.out_path,
              url: t.url,
              content_hash: computeBeatContentHash(t.beat, { beatsDoc, modulesDoc, fresh: freshNow }),
              state_hash: computeBeatRenderHash(t.beat, {
                beatsDoc,
                modulesDoc,
                fresh: freshNow,
                preset: t.preset,
              }),
            }));
            markBeatsRendered(proj, {
              modulesDoc,
              beatsDoc,
              entries,
              mode: quickPlan.mode,
              updateGlobalRender:
                dirtyTargets.length === quickPlan.targets.length &&
                quickPlan.targets.length === beatsDoc.beats.length,
            });
            const freshness = computeFreshness(proj, {
              modulesDoc,
              beatsDoc,
              catalogByType: MODULE_CATALOG_BY_TYPE,
            });
            emitSse("assets_updated", {
              project: proj.id,
              mode: quickPlan.mode,
              quality: quickPlan.quality,
              rendered_beats: dirtyTargets.map((t) => t.beat_id),
              freshness,
            });
          },
        });

        return sendJson(res, 202, {
          ok: true,
          skipped: false,
          cached: false,
          project: proj.id,
          mode: quickPlan.mode,
          quality: quickPlan.quality,
          engine: quickPlan.engine,
          auto_engine: quickPlan.autoEngine,
          dirty_beats: dirtyTargets.map((t) => t.beat_id),
          skipped_beats: skippedTargets.map((t) => t.beat_id),
          job,
        });
      }

      // Non-destructive legacy render routes (output strictly to renders/studio/<project>/)
      if (pathname === "/api/render/shot" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const shotNum = Number(body.shot);
        if (!Number.isInteger(shotNum) || shotNum < 1) {
          return sendError(res, 400, "Valid positive integer shot required", "VALIDATION_ERROR");
        }
        const beatsDoc = loadProjectBeats(proj);
        const modulesDoc = loadProjectModules(proj);
        const beat = beatsDoc.beats[shotNum - 1] || beatsDoc.beats[0];
        if (!beat) {
          return sendError(res, 404, `Shot ${shotNum} not found`, "BEAT_NOT_FOUND");
        }
        const slot = body.slot ? String(body.slot) : "peak";
        const pv = Array.isArray(beat.previews) ? beat.previews.find((p) => p.slot === slot) : null;
        const frame = pv?.frame ?? beat.preview_frame ?? beat.frame_start;
        const plan = buildRenderPreviewPayload(proj, { mode: "beat_still", beat_id: beat.id, frame, camera: beat.camera }, beatsDoc);
        const job = startBridgeJob({
          proj,
          kind: `shot_${shotNum}_${slot}`,
          stage: `Rendering shot ${shotNum} (${slot})`,
          action: "render_preview",
          inputPayload: plan.payload,
          extraArgs: ["--mode", "beat_still", "--beat-id", beat.id, "--frame", String(frame), "--camera", beat.camera, "--out-path", plan.outPath],
          total: 1,
          unit: "samples",
          onSuccess: () => {
            markRendered(proj, { modulesDoc, beatsDoc, mode: "beat_still", outPath: plan.outPath, url: plan.url });
            emitSse("assets_updated", { project: proj.id, url: plan.url });
          },
        });
        return sendJson(res, 202, { ok: true, project: proj.id, job });
      }

      if (pathname === "/api/render/beat" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const beatNum = Number(body.beat);
        if (!Number.isInteger(beatNum) || beatNum < 1) {
          return sendError(res, 400, "Valid positive integer beat required", "VALIDATION_ERROR");
        }
        const beatsDoc = loadProjectBeats(proj);
        const modulesDoc = loadProjectModules(proj);
        const beat = beatsDoc.beats[beatNum - 1] || beatsDoc.beats[0];
        if (!beat) {
          return sendError(res, 404, `Beat ${beatNum} not found`, "BEAT_NOT_FOUND");
        }
        const plan = buildRenderPreviewPayload(proj, { mode: "beat_still", beat_id: beat.id }, beatsDoc);
        const job = startBridgeJob({
          proj,
          kind: `beat_${beatNum}`,
          stage: `Rendering beat ${beatNum}`,
          action: "render_preview",
          inputPayload: plan.payload,
          extraArgs: ["--mode", "beat_still", "--beat-id", beat.id, "--frame", String(plan.frame), "--camera", plan.camera || "", "--out-path", plan.outPath],
          total: 1,
          unit: "samples",
          onSuccess: () => {
            markRendered(proj, { modulesDoc, beatsDoc, mode: "beat_still", outPath: plan.outPath, url: plan.url });
            emitSse("assets_updated", { project: proj.id, url: plan.url });
          },
        });
        return sendJson(res, 202, { ok: true, project: proj.id, job });
      }

      if (pathname === "/api/render/stills" && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const beatsDoc = loadProjectBeats(proj);
        const modulesDoc = loadProjectModules(proj);
        const quickPlan = buildQuickRenderPayload(
          proj,
          {
            ...body,
            mode: body.mode || "beat_still",
            quality: body.quality || "lookdev",
            engine: body.engine || "cycles",
          },
          beatsDoc,
          modulesDoc
        );

        const dirtyOnly = Boolean(body.dirty_only) && !quickPlan.force;
        const dirtyTargets = [];
        const skippedTargets = [];
        for (const target of quickPlan.targets) {
          if (dirtyOnly) {
            const check = isBeatRenderClean(proj, {
              beat: target.beat,
              beatsDoc,
              modulesDoc,
              preset: target.preset,
              force: quickPlan.force,
            });
            if (check.clean) {
              skippedTargets.push(target);
              continue;
            }
          }
          dirtyTargets.push(target);
        }

        if (dirtyTargets.length === 0) {
          const skippedJob = jobManager.recordSkippedJob({
            kind: "stills_and_sheet",
            project: proj.id,
            stage: "Stills cached (all beats clean)",
            total: skippedTargets.length || 1,
            unit: "beats",
            result: {
              ok: true,
              skipped: true,
              cached: true,
              skipped_beats: skippedTargets.map((t) => t.beat_id),
            },
          });
          return sendJson(res, 200, {
            ok: true,
            skipped: true,
            cached: true,
            project: proj.id,
            quality: quickPlan.quality,
            engine: quickPlan.engine,
            dirty_beats: [],
            skipped_beats: skippedTargets.map((t) => t.beat_id),
            rendered_beats: [],
            job: skippedJob,
          });
        }

        const extraArgs = [
          "--mode",
          quickPlan.mode,
          "--quality",
          quickPlan.quality,
          "--engine",
          quickPlan.engine,
        ];
        if (quickPlan.width) extraArgs.push("--width", String(quickPlan.width));
        if (quickPlan.height) extraArgs.push("--height", String(quickPlan.height));
        if (quickPlan.samples) extraArgs.push("--samples", String(quickPlan.samples));

        const job = startBridgeJob({
          proj,
          kind: "stills_and_sheet",
          stage: `Rendering ${dirtyTargets.length} beat stills`,
          action: "batch_stills",
          inputPayload: {
            project: proj.id,
            work_blend: proj.workingBlend,
            base_blend: proj.baseBlend,
            mode: quickPlan.mode,
            quality: quickPlan.quality,
            engine: quickPlan.engine,
            width: quickPlan.width,
            height: quickPlan.height,
            samples: quickPlan.samples,
            beats_doc: beatsDoc,
            modules_doc: modulesDoc,
            targets: dirtyTargets.map((t) => ({
              beat_id: t.beat_id,
              frame: t.frame,
              camera: t.camera,
              out_path: t.out_path,
            })),
          },
          extraArgs,
          total: dirtyTargets.length,
          unit: "beats",
          onSuccess: (finishedJob) => {
            const freshNow = readFreshness(proj);
            const resObj = finishedJob.result || {};
            const resolvedEng = resObj.engine || quickPlan.autoEngine.engine;
            const entries = dirtyTargets.map((t) => ({
              beat_id: t.beat_id,
              preset_key: buildPresetKey(t.preset),
              mode: quickPlan.mode,
              quality: quickPlan.quality,
              engine: quickPlan.engine,
              resolved_engine: resolvedEng,
              width: resObj.width ?? quickPlan.width ?? null,
              height: resObj.height ?? quickPlan.height ?? null,
              samples: resObj.samples ?? quickPlan.samples ?? null,
              frame: t.frame,
              camera: t.camera,
              out_path: t.out_path,
              url: t.url,
              content_hash: computeBeatContentHash(t.beat, { beatsDoc, modulesDoc, fresh: freshNow }),
              state_hash: computeBeatRenderHash(t.beat, {
                beatsDoc,
                modulesDoc,
                fresh: freshNow,
                preset: t.preset,
              }),
            }));
            markBeatsRendered(proj, {
              modulesDoc,
              beatsDoc,
              entries,
              mode: quickPlan.mode,
              updateGlobalRender:
                dirtyTargets.length === quickPlan.targets.length &&
                quickPlan.targets.length === beatsDoc.beats.length,
            });
            const freshness = computeFreshness(proj, {
              modulesDoc,
              beatsDoc,
              catalogByType: MODULE_CATALOG_BY_TYPE,
            });
            emitSse("assets_updated", {
              project: proj.id,
              mode: quickPlan.mode,
              rendered_beats: dirtyTargets.map((t) => t.beat_id),
              freshness,
            });
          },
        });
        return sendJson(res, 202, {
          ok: true,
          skipped: false,
          cached: false,
          project: proj.id,
          quality: quickPlan.quality,
          engine: quickPlan.engine,
          dirty_beats: dirtyTargets.map((t) => t.beat_id),
          skipped_beats: skippedTargets.map((t) => t.beat_id),
          job,
        });
      }

      if ((pathname === "/api/render/eevee" || pathname === "/api/render/final") && req.method === "POST") {
        const body = await readBody(req, maxBodyBytes);
        const proj = resolveReqProject(urlObj, body);
        const beatsDoc = loadProjectBeats(proj);
        const modulesDoc = loadProjectModules(proj);
        const mode = pathname.endsWith("/eevee") ? "eevee" : "cycles_final";
        const kind = pathname.endsWith("/eevee") ? "eevee_preview" : "cycles_final";
        const plan = buildRenderPreviewPayload(
          proj,
          {
            ...body,
            mode,
            beat_id: body.beat_id || undefined,
          },
          beatsDoc,
          modulesDoc
        );
        const total = Math.max(
          1,
          (plan.payload.frame_end ?? beatsDoc.frame_end ?? 240) -
            (plan.payload.frame_start ?? beatsDoc.frame_start ?? 1) +
            1
        );
        const extraArgs = ["--mode", mode, "--out-path", plan.outPath];
        if (plan.explicitQuality) extraArgs.push("--quality", plan.explicitQuality);
        if (plan.explicitQuality || plan.explicitEngine) extraArgs.push("--engine", plan.engine);
        if (plan.beat?.id || body.beat_id) extraArgs.push("--beat-id", String(plan.beat?.id || body.beat_id));
        if (plan.payload.width) extraArgs.push("--width", String(plan.payload.width));
        if (plan.payload.height) extraArgs.push("--height", String(plan.payload.height));
        if (plan.payload.samples) extraArgs.push("--samples", String(plan.payload.samples));
        if (plan.payload.frame_start) extraArgs.push("--frame-start", String(plan.payload.frame_start));
        if (plan.payload.frame_end) extraArgs.push("--frame-end", String(plan.payload.frame_end));

        const job = startBridgeJob({
          proj,
          kind,
          stage: `Rendering ${kind}`,
          action: "render_preview",
          inputPayload: plan.payload,
          extraArgs,
          total,
          unit: "frames",
          onSuccess: (finishedJob) => {
            markRendered(proj, {
              modulesDoc,
              beatsDoc,
              mode,
              outPath: plan.outPath,
              url: plan.url,
              beat: plan.beat,
              preset: plan.preset,
              resolvedEngine: finishedJob.result?.engine || null,
            });
            const freshness = computeFreshness(proj, {
              modulesDoc,
              beatsDoc,
              catalogByType: MODULE_CATALOG_BY_TYPE,
            });
            emitSse("assets_updated", { project: proj.id, mode, url: plan.url, freshness });
          },
        });
        return sendJson(res, 202, { ok: true, project: proj.id, mode, out_path: plan.outPath, url: plan.url, job });
      }

      if (pathname.startsWith("/api/")) {
        return sendError(res, 404, `API endpoint not found: ${req.method} ${pathname}`, "NOT_FOUND");
      }

      // Static routes with strict path containment
      if (pathname === "/" || pathname === "/index.html") {
        return serveStaticFile(req, res, publicDir, "index.html");
      }
      for (const prefix of ["renders", "storyboard", "shots", "studies", "textures"]) {
        const prefixSlash = `/${prefix}/`;
        if (pathname.startsWith(prefixSlash)) {
          return serveStaticFile(req, res, path.join(rootDir, prefix), pathname.slice(prefixSlash.length));
        }
      }
      return serveStaticFile(req, res, publicDir, pathname.slice(1));
    } catch (err) {
      let status = err.statusCode;
      if (!status) {
        const unavailableCodes = new Set([
          "ECONNREFUSED",
          "ECONNRESET",
          "ETIMEDOUT",
          "EPIPE",
          "EHOSTUNREACH",
          "ENETUNREACH",
          "ENOTFOUND",
          "ENOENT",
          "BLENDER_MCP_TIMEOUT",
          "BLENDER_MCP_UNAVAILABLE",
          "BLENDER_UNAVAILABLE",
          "BLENDER_CLI_TIMEOUT",
        ]);
        if (unavailableCodes.has(err.code)) {
          status = 503;
        } else if (err.code === "BLENDER_MCP_ERROR" || err.code === "BLENDER_CLI_ERROR" || err.code === "BLENDER_MCP_BAD_RESPONSE") {
          status = 502;
        } else {
          status = 500;
        }
      }
      const code = err.code || (status >= 500 ? "INTERNAL_ERROR" : "REQUEST_ERROR");
      return sendError(res, status, err.message, code, err.details);
    }
  });

  function startHeartbeat() {
    if (pollIntervalMs <= 0 || pollTimer) return;
    pollTimer = setInterval(async () => {
      if (sseClients.size === 0) return;
      try {
        const nextStatus = await blenderBridge.probeStatus({ timeoutMs: 1200 });
        const prevSig = JSON.stringify(lastBlenderStatus);
        const nextSig = JSON.stringify(nextStatus);
        if (prevSig !== nextSig) {
          lastBlenderStatus = nextStatus;
          emitSse("blender_status", nextStatus);
        }
      } catch {
        // ignore poll failure
      }
    }, pollIntervalMs);
    if (typeof pollTimer.unref === "function") pollTimer.unref();
  }

  return {
    server,
    host,
    port,
    rootDir,
    publicDir,
    blenderBridge,
    jobManager,
    sseClients,
    emitSse,
    startHeartbeat,
    stopHeartbeat() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    },
  };
}

export async function startServer(options = {}) {
  const handle = createStudioServer(options);
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      handle.server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      handle.server.off("error", onError);
      resolve();
    };
    handle.server.once("error", onError);
    handle.server.once("listening", onListening);
    handle.server.listen(handle.port, handle.host);
  });
  const addr = handle.server.address();
  handle.port = typeof addr === "object" && addr ? addr.port : handle.port;
  handle.url = `http://${handle.host}:${handle.port}`;
  handle.startHeartbeat();
  return handle;
}

export async function stopServer(handle) {
  if (!handle) return;
  handle.stopHeartbeat?.();
  handle.jobManager?.shutdown?.();
  if (handle.sseClients) {
    for (const client of handle.sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    handle.sseClients.clear();
  }
  if (handle.server) {
    if (typeof handle.server.closeAllConnections === "function") {
      handle.server.closeAllConnections();
    }
    if (handle.server.listening) {
      await new Promise((resolve) => handle.server.close(() => resolve()));
    }
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  startServer()
    .then((handle) => {
      console.log(`TheFocus.AI Storyboard Studio listening at ${handle.url} (default: ${DEFAULT_PROJECT_ID})`);
    })
    .catch((err) => {
      console.error("Failed to start Studio server:", err);
      process.exit(1);
    });
}
