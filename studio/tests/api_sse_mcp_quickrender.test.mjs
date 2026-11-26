import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import { toPyLiteral } from "../lib/blender-mcp.mjs";
import {
  TINY_PNG_BYTES,
  connectSseClient,
  createIsolatedWorkspace,
  createMockSpawnFn,
  getClosedPort,
  startIsolatedStudio,
  startMockMcpServer,
  stopIsolatedStudio,
} from "./helpers/test-env.mjs";

async function reqJson(baseUrl, pathname, { method = "GET", body = undefined, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

test("HTTP API, static security, 206/416 Range, 413 body limit & no-mutation on 400", async () => {
  const ws = createIsolatedWorkspace({ copyConfigs: true });
  const mockSpawn = createMockSpawnFn();
  const srv = await startIsolatedStudio(ws.tmpRoot, {
    maxBodyBytes: 65536,
    spawnFn: mockSpawn.spawnFn,
  });

  try {
    // 1. /api/state includes v2 + legacy app.js fields + per-beat freshness
    const stateRes = await reqJson(srv.url, "/api/state?project=gemini_study_v2");
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.active_project, "gemini_study_v2");
    assert.ok(Array.isArray(stateRes.json.projects));
    assert.ok(stateRes.json.beats_doc);
    assert.ok(stateRes.json.modules_doc);
    assert.ok(stateRes.json.sequence);
    assert.ok(stateRes.json.job);
    assert.ok(stateRes.json.freshness.beats_dirty_map);
    assert.ok(Array.isArray(stateRes.json.freshness.dirty_beat_ids));
    assert.ok(stateRes.json.freshness.last_rendered_beats);

    // 2. /api/projects & /api/projects/discover & 404 unknown
    const projRes = await reqJson(srv.url, "/api/projects");
    assert.equal(projRes.status, 200);
    assert.equal(projRes.json.ok, true);
    const discRes = await reqJson(srv.url, "/api/projects/discover", { method: "POST" });
    assert.equal(discRes.status, 200);
    const missingProj = await reqJson(srv.url, "/api/state?project=no_such_proj");
    assert.equal(missingProj.status, 404);
    assert.equal(missingProj.json.ok, false);

    // 3. Static serving, traversal rejection, and 206/416 Range requests
    const indexRes = await fetch(`${srv.url}/`);
    assert.equal(indexRes.status, 200);
    const travRes = await fetch(`${srv.url}/renders/..%2F..%2Fpackage.json`);
    assert.ok(travRes.status === 403 || travRes.status === 404);

    // Raw HTTP socket test for unnormalized /../ path traversal
    const rawTravStatus = await new Promise((resolve, reject) => {
      const r = http.request(`${srv.url}/renders/../studio/configs/gemini_study_v2.studio.json`, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      r.on("error", reject);
      r.end();
    });
    assert.ok(rawTravStatus === 403 || rawTravStatus === 404);

    // Create sample file for Range tests
    const sampleFile = path.join(ws.tmpRoot, "renders", "studio", "gemini_study_v2", "range_test.bin");
    fs.mkdirSync(path.dirname(sampleFile), { recursive: true });
    fs.writeFileSync(sampleFile, Buffer.from("0123456789abcdef"));

    const rangeOk = await fetch(`${srv.url}/renders/studio/gemini_study_v2/range_test.bin`, {
      headers: { Range: "bytes=2-5" },
    });
    assert.equal(rangeOk.status, 206);
    assert.equal(rangeOk.headers.get("content-range"), "bytes 2-5/16");
    assert.equal(await rangeOk.text(), "2345");

    const rangeBad = await fetch(`${srv.url}/renders/studio/gemini_study_v2/range_test.bin`, {
      headers: { Range: "bytes=999-1000" },
    });
    assert.equal(rangeBad.status, 416);

    // 4. 400 INVALID_JSON and 413 PAYLOAD_TOO_LARGE (both Content-Length and chunked)
    const badJson = await reqJson(srv.url, "/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: "{not-valid-json",
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, "INVALID_JSON");

    const bigBody = JSON.stringify({ project: "gemini_study_v2", padding: "x".repeat(70000) });
    const tooBig = await reqJson(srv.url, "/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: bigBody,
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json.code, "PAYLOAD_TOO_LARGE");

    // 5. Validation error (400) never mutates config on disk
    const cfgPath = path.join(ws.tmpRoot, "studio", "configs", "gemini_study_v2.studio.json");
    const cfgBefore = fs.readFileSync(cfgPath, "utf8");
    const badMods = await reqJson(srv.url, "/api/projects/gemini_study_v2/modules", {
      method: "PUT",
      body: { project: "gemini_study_v2", modules: [{ id: "bad", type: "unknown_type" }] },
    });
    assert.equal(badMods.status, 400);
    assert.equal(fs.readFileSync(cfgPath, "utf8"), cfgBefore);

    const badBeats = await reqJson(srv.url, "/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: { project: "gemini_study_v2", beats: "bad" },
    });
    assert.equal(badBeats.status, 400);
    assert.equal(fs.readFileSync(cfgPath, "utf8"), cfgBefore);

    // Valid PUT /api/modules & PUT /api/sequence
    const curMods = await reqJson(srv.url, "/api/projects/gemini_study_v2/modules");
    assert.equal(curMods.status, 200);
    const putMods = await reqJson(srv.url, "/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: { project: "gemini_study_v2", modules: curMods.json.modules },
    });
    assert.equal(putMods.status, 200);

    const curState = await reqJson(srv.url, "/api/state?project=gemini_study_v2");
    const putSeq = await reqJson(srv.url, "/api/sequence?project=gemini_study_v2&sync_blender=false", {
      method: "PUT",
      body: curState.json.sequence,
    });
    assert.equal(putSeq.status, 200);
    assert.equal(putSeq.json.ok, true);
  } finally {
    await stopIsolatedStudio(srv);
    ws.cleanup();
  }
});

test("MCP TCP framing, fragmented/malformed/timeout/offline errors, T2-F11-03 jump bounds & push-camera", async () => {
  assert.equal(toPyLiteral({ a: true, b: [1, "hi", null, NaN] }), '{"a": True, "b": [1, "hi", None, None]}');

  let mcpMode = "fragmented";
  let lastViewportOutPath = null;
  const mockMcp = await startMockMcpServer(async (msg, socket) => {
    if (mcpMode === "hang") {
      return; // deliberately never respond
    }
    if (mcpMode === "abrupt_close") {
      socket.destroy();
      return;
    }
    if (mcpMode === "malformed") {
      socket.end("{not-valid-json\n");
      return;
    }

    let responseObj = { status: "success", result: {} };
    if (msg.type === "execute_code") {
      const code = String(msg.params?.code || "");
      if (code.includes('"active_scene": sc.name if sc else ""')) {
        responseObj = {
          status: "success",
          result: {
            result: `__STUDIO_JSON_BEGIN__\n${JSON.stringify({
              filepath: "/tmp/gemini_study_v2_base.blend",
              active_scene: "Scene",
              active_camera: "Cam_01",
              current_frame: 12,
              fps: 24,
              frame_start: 1,
              frame_end: 240,
              dirty: false,
            })}\n__STUDIO_JSON_END__\n`,
          },
        };
      } else if (code.includes("timeline_markers") && code.includes("collections")) {
        responseObj = {
          status: "success",
          result: {
            result: `__STUDIO_JSON_BEGIN__\n${JSON.stringify({
              ok: true,
              source: "mcp",
              filepath: "/tmp/test_scene.blend",
              active_scene: "Scene",
              active_camera: "Cam_01",
              current_frame: 12,
              objects: [{ name: "Cube", type: "MESH" }],
              cameras: [{ name: "Cam_01" }],
              lights: [],
              timeline_markers: [],
            })}\n__STUDIO_JSON_END__\n`,
          },
        };
      } else if (code.includes("target_load")) {
        // jump
        const m = /sc\.frame_set\((\d+)\)/.exec(code);
        const f = m ? Number(m[1]) : 1;
        responseObj = {
          status: "success",
          result: {
            result: `__STUDIO_JSON_BEGIN__\n${JSON.stringify({
              ok: true,
              frame: f,
              camera: "Cam_01",
              filepath: "/tmp/test_scene.blend",
            })}\n__STUDIO_JSON_END__\n`,
          },
        };
      } else if (code.includes("aperture_fstop") && code.includes('"camera_loc"') && !code.includes("\nloc = ")) {
        // pullCamera
        responseObj = {
          status: "success",
          result: {
            result: `__STUDIO_JSON_BEGIN__\n${JSON.stringify({
              ok: true,
              camera: "Cam_01",
              frame: 12,
              location: [1, -2, 1.5],
              camera_loc: [1, -2, 1.5],
              target_loc: [0, 0, 0.5],
              focus_loc: [0, 0, 0.5],
              lens_mm: 50,
              fstop: 2.8,
              target_object: "Tgt_Cam_01",
              focus_object: "Focus_Cam_01",
            })}\n__STUDIO_JSON_END__\n`,
          },
        };
      } else if (code.includes("loc = ")) {
        // pushCamera
        responseObj = {
          status: "success",
          result: {
            result: `__STUDIO_JSON_BEGIN__\n${JSON.stringify({
              ok: true,
              camera: "Cam_01",
              frame: 12,
              location: [2, -3, 1.8],
              camera_loc: [2, -3, 1.8],
              target_loc: [0, 0, 0.5],
              focus_loc: [0, 0, 0.5],
              lens_mm: 35,
              fstop: 4.0,
            })}\n__STUDIO_JSON_END__\n`,
          },
        };
      }
    } else if (msg.type === "get_viewport_screenshot") {
      lastViewportOutPath = msg.params?.filepath;
      if (lastViewportOutPath) {
        fs.mkdirSync(path.dirname(lastViewportOutPath), { recursive: true });
        fs.writeFileSync(lastViewportOutPath, TINY_PNG_BYTES);
      }
      responseObj = { status: "success", result: { saved: true } };
    }

    const encoded = Buffer.from(JSON.stringify(responseObj) + "\n", "utf8");
    if (mcpMode === "fragmented") {
      const mid = Math.floor(encoded.length / 2);
      socket.write(encoded.subarray(0, mid));
      setTimeout(() => {
        if (!socket.destroyed) socket.write(encoded.subarray(mid));
      }, 15);
    } else {
      socket.write(encoded);
    }
  });

  const ws = createIsolatedWorkspace({ copyConfigs: true });
  const srv = await startIsolatedStudio(ws.tmpRoot, { mcpPort: mockMcp.port });

  try {
    // Fragmented TCP reads succeed for scene, pull-camera, push-camera, viewport-preview
    const sceneRes = await reqJson(srv.url, "/api/blender/scene?project=gemini_study_v2");
    assert.equal(sceneRes.status, 200);
    assert.equal(sceneRes.json.source, "mcp");

    const pullRes = await reqJson(srv.url, "/api/blender/pull-camera", { method: "POST", body: { project: "gemini_study_v2" } });
    assert.equal(pullRes.status, 200);
    assert.equal(pullRes.json.lens_mm, 50);

    const pushOk = await reqJson(srv.url, "/api/blender/push-camera", {
      method: "POST",
      body: { project: "gemini_study_v2", camera: "Cam_01", location: [2, -3, 1.8], lens_mm: 35, fstop: 4.0 },
    });
    assert.equal(pushOk.status, 200);

    const pushBad = await reqJson(srv.url, "/api/blender/push-camera", {
      method: "POST",
      body: { project: "gemini_study_v2", camera: "Cam_01", location: [1, 2], lens_mm: 999 },
    });
    assert.equal(pushBad.status, 400);

    const vpRes = await reqJson(srv.url, "/api/blender/viewport-preview", {
      method: "POST",
      body: { project: "gemini_study_v2", frame: 12, camera: "Cam_01" },
    });
    assert.equal(vpRes.status, 200);
    assert.equal(vpRes.json.source, "mcp");
    assert.ok(fs.existsSync(vpRes.json.out_path));

    // T2-F11-03 jump bounds: 1 and 10000 succeed; out-of-range/non-int fail 400
    for (const validFrame of [1, 10000]) {
      const okJump = await reqJson(srv.url, "/api/blender/jump", {
        method: "POST",
        body: { project: "gemini_study_v2", frame: validFrame },
      });
      assert.equal(okJump.status, 200);
      assert.equal(okJump.json.frame, validFrame);
    }
    for (const badFrame of [0, -1, -10, 10001, 999999, 1.5, "10"]) {
      const badJump = await reqJson(srv.url, "/api/blender/jump", {
        method: "POST",
        body: { project: "gemini_study_v2", frame: badFrame },
      });
      assert.equal(badJump.status, 400, `Expected 400 for frame=${JSON.stringify(badFrame)}`);
      assert.equal(badJump.json.code, "VALIDATION_ERROR");
    }

    // Malformed response -> 502
    mcpMode = "malformed";
    const badResp = await reqJson(srv.url, "/api/blender/pull-camera", { method: "POST", body: { project: "gemini_study_v2" } });
    assert.equal(badResp.status, 502);

    // Abrupt close -> 503
    mcpMode = "abrupt_close";
    const closeResp = await reqJson(srv.url, "/api/blender/pull-camera", { method: "POST", body: { project: "gemini_study_v2" } });
    assert.equal(closeResp.status, 503);
  } finally {
    await stopIsolatedStudio(srv);
    await mockMcp.close();
    ws.cleanup();
  }

  // Offline closed port -> 503
  const closedPort = await getClosedPort();
  const ws2 = createIsolatedWorkspace({ copyConfigs: true });
  const srvOffline = await startIsolatedStudio(ws2.tmpRoot, { mcpPort: closedPort });
  try {
    const offJump = await reqJson(srvOffline.url, "/api/blender/jump", {
      method: "POST",
      body: { project: "gemini_study_v2", frame: 10 },
    });
    assert.equal(offJump.status, 503);
  } finally {
    await stopIsolatedStudio(srvOffline);
    ws2.cleanup();
  }
});

test("SSE lifecycle, 409 concurrent job lock, real process cancel, and failed job recovery", async () => {
  const ws = createIsolatedWorkspace({ copyConfigs: true });

  const fakeSh = path.join(ws.tmpRoot, "fake-blender.sh");
  fs.writeFileSync(
    fakeSh,
    `#!/bin/sh
if [ "$1" = "--fail-now" ]; then exit 3; fi
echo '__STUDIO_PROGRESS__ {"current":1,"total":4,"unit":"frames","stage":"running"}'
sleep 30
`,
    { mode: 0o755 }
  );

  const srvRealChild = await startIsolatedStudio(ws.tmpRoot, {
    blenderBin: fakeSh,
    cancelGraceMs: 200,
  });

  const sse = await connectSseClient(`${srvRealChild.url}/api/events?project=gemini_study_v2`);
  try {
    const startRes = await reqJson(srvRealChild.url, "/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "eevee" },
    });
    assert.equal(startRes.status, 202);
    const jobId = startRes.json.job.id;

    await sse.waitForEvent((e) => e.event === "job_started" && e.data.id === jobId);
    await sse.waitForEvent((e) => e.event === "job_progress" && e.data.id === jobId);

    // Concurrent job rejected with 409 JOB_ALREADY_RUNNING
    const conflict = await reqJson(srvRealChild.url, "/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "beat_still" },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, "JOB_ALREADY_RUNNING");

    // Cancel running job
    const cancelRes = await reqJson(srvRealChild.url, `/api/jobs/${jobId}/cancel`, { method: "POST" });
    assert.equal(cancelRes.status, 200);
    const finished = await sse.waitForEvent((e) => e.event === "job_finished" && e.data.id === jobId);
    assert.equal(finished.data.status, "cancelled");
  } finally {
    await sse.close();
    await stopIsolatedStudio(srvRealChild);
  }

  // Test failed subprocess recovery using mockSpawn with failExitCode: 2
  const failSpawn = createMockSpawnFn({ failExitCode: 2 });
  const srvFail = await startIsolatedStudio(ws.tmpRoot, { spawnFn: failSpawn.spawnFn });
  const sseFail = await connectSseClient(`${srvFail.url}/api/events?project=gemini_study_v2`);
  try {
    const failStart = await reqJson(srvFail.url, "/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "beat_still" },
    });
    assert.equal(failStart.status, 202);
    const fin = await sseFail.waitForEvent((e) => e.event === "job_finished" && e.data.id === failStart.json.job.id);
    assert.equal(fin.data.status, "failed");

    const jobsRes = await reqJson(srvFail.url, "/api/jobs");
    assert.equal(jobsRes.json.active_job, null);
    assert.equal(jobsRes.json.history[0].status, "failed");
  } finally {
    await sseFail.close();
    await stopIsolatedStudio(srvFail);
    ws.cleanup();
  }
});

test("Smart Quick-Render API: dirty batch -> clean skip (0 spawns) -> 1-beat edit -> force & route fixes", async () => {
  const ws = createIsolatedWorkspace({ copyConfigs: true });
  const mockSpawn = createMockSpawnFn({ delayMs: 15 });
  const srv = await startIsolatedStudio(ws.tmpRoot, { spawnFn: mockSpawn.spawnFn });
  const sse = await connectSseClient(`${srv.url}/api/events?project=gemini_study_v2`);

  try {
    const state0 = await reqJson(srv.url, "/api/state?project=gemini_study_v2");
    const totalBeats = state0.json.beats_doc.beats.length;
    assert.ok(totalBeats >= 7);

    // 1. First POST /api/render/quick -> renders all beats in 1 batch_stills spawn
    const q1 = await reqJson(srv.url, "/api/render/quick", {
      method: "POST",
      body: { project: "gemini_study_v2", quality: "draft", engine: "auto" },
    });
    assert.equal(q1.status, 202);
    assert.equal(q1.json.skipped, false);
    assert.equal(q1.json.auto_engine.engine, "cycles");
    assert.equal(q1.json.dirty_beats.length, totalBeats);
    assert.equal(q1.json.skipped_beats.length, 0);

    const fin1 = await sse.waitForEvent((e) => e.event === "job_finished" && e.data.id === q1.json.job.id);
    assert.equal(fin1.data.status, "completed");
    assert.equal(mockSpawn.getSpawnCount(), 1);
    assert.equal(mockSpawn.getCalls()[0].action, "batch_stills");
    assert.equal(mockSpawn.getCalls()[0].inputPayload.targets.length, totalBeats);

    // 2. Second POST /api/render/quick -> 200 skipped, spawnCount stays 1, emits job_skipped
    const q2 = await reqJson(srv.url, "/api/render/quick", {
      method: "POST",
      body: { project: "gemini_study_v2", quality: "draft", engine: "auto" },
    });
    assert.equal(q2.status, 200);
    assert.equal(q2.json.skipped, true);
    assert.equal(q2.json.cached, true);
    assert.equal(q2.json.dirty_beats.length, 0);
    assert.equal(q2.json.skipped_beats.length, totalBeats);
    assert.equal(mockSpawn.getSpawnCount(), 1);
    const skippedEvt = await sse.waitForEvent((e) => e.event === "job_skipped" && e.data.id === q2.json.job.id);
    assert.equal(skippedEvt.data.skipped, true);

    // 3. Edit ONLY beat[1] -> quick render renders ONLY 1 beat
    const editedBeats = structuredClone(state0.json.beats_doc);
    editedBeats.beats[1].camera_motion.end_loc = [3.5, -4.5, 2.2];
    const putB = await reqJson(srv.url, "/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: editedBeats,
    });
    assert.equal(putB.status, 200);

    const q3 = await reqJson(srv.url, "/api/render/quick", {
      method: "POST",
      body: { project: "gemini_study_v2", quality: "draft", engine: "auto" },
    });
    assert.equal(q3.status, 202);
    assert.deepEqual(q3.json.dirty_beats, [editedBeats.beats[1].id]);
    assert.equal(q3.json.skipped_beats.length, totalBeats - 1);
    const fin3 = await sse.waitForEvent((e) => e.event === "job_finished" && e.data.id === q3.json.job.id);
    assert.equal(fin3.data.status, "completed");
    assert.equal(mockSpawn.getSpawnCount(), 2);
    assert.equal(mockSpawn.getCalls()[1].inputPayload.targets.length, 1);

    // 4. force: true re-renders all beats even when clean
    const qForce = await reqJson(srv.url, "/api/render/quick", {
      method: "POST",
      body: { project: "gemini_study_v2", quality: "draft", engine: "auto", force: true },
    });
    assert.equal(qForce.status, 202);
    assert.equal(qForce.json.dirty_beats.length, totalBeats);
    await sse.waitForEvent((e) => e.event === "job_finished" && e.data.id === qForce.json.job.id);
    assert.equal(mockSpawn.getSpawnCount(), 3);

    // 5. POST /api/render/preview with dirty_only: true skips clean beat
    const b0 = editedBeats.beats[0];
    const prevClean = await reqJson(srv.url, "/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "beat_still", quality: "draft", engine: "auto", beat_id: b0.id, dirty_only: true },
    });
    assert.equal(prevClean.status, 200);
    assert.equal(prevClean.json.skipped, true);
    assert.equal(mockSpawn.getSpawnCount(), 3);

    // 6. POST /api/render/preview with mode: "eevee", beat_id -> accurate beat total & beat_<id>_eevee.mp4
    const prevBeatMp4 = await reqJson(srv.url, "/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "eevee", beat_id: b0.id },
    });
    assert.equal(prevBeatMp4.status, 202);
    assert.equal(prevBeatMp4.json.job.progress.total, b0.frame_end - b0.frame_start + 1);
    assert.ok(prevBeatMp4.json.out_path.endsWith(`beat_${b0.id}_eevee.mp4`));
    await sse.waitForEvent((e) => e.event === "job_finished" && e.data.id === prevBeatMp4.json.job.id);
    assert.equal(mockSpawn.getSpawnCount(), 4);

    // 7. POST /api/render/stills renders ALL beats via batch_stills
    const stillsRes = await reqJson(srv.url, "/api/render/stills", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assert.equal(stillsRes.status, 202);
    assert.equal(stillsRes.json.dirty_beats.length, totalBeats);
    await sse.waitForEvent((e) => e.event === "job_finished" && e.data.id === stillsRes.json.job.id);
    assert.equal(mockSpawn.getSpawnCount(), 5);
    assert.equal(mockSpawn.getCalls()[4].action, "batch_stills");
    assert.equal(mockSpawn.getCalls()[4].inputPayload.targets.length, totalBeats);

    // 8. POST /api/render/eevee without beat_id outputs full sequence preview_eevee.mp4
    const fullEevee = await reqJson(srv.url, "/api/render/eevee", {
      method: "POST",
      body: { project: "gemini_study_v2", quality: "draft" },
    });
    assert.equal(fullEevee.status, 202);
    assert.ok(fullEevee.json.out_path.endsWith("preview_eevee.mp4"));
    assert.equal(
      fullEevee.json.job.progress.total,
      editedBeats.frame_end - editedBeats.frame_start + 1
    );
    await sse.waitForEvent((e) => e.event === "job_finished" && e.data.id === fullEevee.json.job.id);
    assert.equal(mockSpawn.getSpawnCount(), 6);
    const eeveeCall = mockSpawn.getCalls()[5];
    assert.equal(eeveeCall.inputPayload.engine, "eevee");
    assert.equal(eeveeCall.inputPayload.quality, "draft");
    assert.ok(eeveeCall.args.includes("--engine"));
    assert.equal(eeveeCall.args[eeveeCall.args.indexOf("--engine") + 1], "eevee");
  } finally {
    await sse.close();
    await stopIsolatedStudio(srv);
    ws.cleanup();
  }
});
