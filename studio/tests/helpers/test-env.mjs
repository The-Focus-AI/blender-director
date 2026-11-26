import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { startServer, stopServer } from "../../server.mjs";
import { PRESERVED_V1_REL_PATHS } from "../../lib/projects.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "../../..");
export const PUBLIC_DIR = path.join(REPO_ROOT, "studio", "public");
export const BRIDGE_SCRIPT = path.join(REPO_ROOT, "studio", "blender", "studio_bridge.py");
export const BLENDER_BIN = process.env.BLENDER_BIN || "/Applications/Blender.app/Contents/MacOS/Blender";

// Minimal valid 1x1 transparent PNG bytes
export const TINY_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex"
);

export function createIsolatedWorkspace({
  prefix = "thefocus-studio-test-",
  copyConfigs = true,
  symlinkShots = true,
  symlinkBlends = true,
} = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(tmpRoot, "studio", "configs"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "studio", "work"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "renders", "studio"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "storyboard"), { recursive: true });

  if (copyConfigs) {
    const srcConfigsDir = path.join(REPO_ROOT, "studio", "configs");
    if (fs.existsSync(srcConfigsDir)) {
      for (const name of fs.readdirSync(srcConfigsDir)) {
        if (name.endsWith(".studio.json")) {
          fs.copyFileSync(
            path.join(srcConfigsDir, name),
            path.join(tmpRoot, "studio", "configs", name)
          );
        }
      }
    }
  }

  if (symlinkShots) {
    const srcShots = path.join(REPO_ROOT, "shots");
    if (fs.existsSync(srcShots)) {
      fs.symlinkSync(srcShots, path.join(tmpRoot, "shots"), "dir");
    }
  }

  if (symlinkBlends) {
    for (const entry of fs.readdirSync(REPO_ROOT, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".blend")) {
        fs.symlinkSync(path.join(REPO_ROOT, entry.name), path.join(tmpRoot, entry.name), "file");
      }
    }
  }

  return {
    tmpRoot,
    cleanup() {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

export async function getClosedPort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export async function startIsolatedStudio(tmpRoot, options = {}) {
  const mcpPort = options.mcpPort ?? (await getClosedPort());
  const handle = await startServer({
    rootDir: tmpRoot,
    publicDir: PUBLIC_DIR,
    bridgeScript: BRIDGE_SCRIPT,
    port: 0,
    mcpPort,
    pollIntervalMs: 0,
    ...options,
  });
  return handle;
}

export async function stopIsolatedStudio(handle) {
  await stopServer(handle);
}

export async function startMockMcpServer(handler) {
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", async (chunk) => {
      buf += chunk.toString("utf8");
      try {
        // Attempt JSON parse when newline or complete JSON object arrives
        const trimmed = buf.trim();
        if (!trimmed) return;
        const msg = JSON.parse(trimmed);
        buf = "";
        await handler(msg, socket);
      } catch {
        // wait for more chunks unless handler expects raw handling
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    host: "127.0.0.1",
    port,
    server,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function createMockSpawnFn({
  onSpawn = null,
  delayMs = 15,
  hang = false,
  failExitCode = null,
  resultOverrides = {},
} = {}) {
  let spawnCount = 0;
  const calls = [];
  let pidSeq = 42000;

  function spawnFn(command, args = [], _opts = {}) {
    spawnCount += 1;
    const child = new EventEmitter();
    child.pid = pidSeq++;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;

    const getArg = (flag) => {
      const idx = args.indexOf(flag);
      return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
    };
    const action = getArg("--action");
    const inputPath = getArg("--input");
    const outputPath = getArg("--output");
    let inputPayload = null;
    if (inputPath && fs.existsSync(inputPath)) {
      try {
        inputPayload = JSON.parse(fs.readFileSync(inputPath, "utf8"));
      } catch {
        inputPayload = null;
      }
    }

    const callInfo = {
      index: spawnCount,
      command,
      args: [...args],
      action,
      inputPath,
      outputPath,
      inputPayload,
    };
    calls.push(callInfo);
    if (typeof onSpawn === "function") onSpawn(callInfo);

    let timer = null;
    child.kill = (sig = "SIGTERM") => {
      child.killed = true;
      if (timer) clearTimeout(timer);
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit("close", null, sig);
      });
      return true;
    };

    if (!hang) {
      timer = setTimeout(() => {
        if (child.killed) return;

        if (failExitCode !== null) {
          child.stderr.write(`Mock bridge failure (exit ${failExitCode})\n`);
          child.stdout.end();
          child.stderr.end();
          child.emit("close", failExitCode, null);
          return;
        }

        let resultPayload = { ok: true, action, ...resultOverrides };
        if (action === "render_preview" && inputPayload?.out_path) {
          fs.mkdirSync(path.dirname(inputPayload.out_path), { recursive: true });
          const isVideo = inputPayload.out_path.endsWith(".mp4");
          fs.writeFileSync(
            inputPayload.out_path,
            isVideo ? Buffer.from("00000018667479706d703432", "hex") : TINY_PNG_BYTES
          );
          child.stdout.write("Fra:1 Mem:10.0M | Sample 1/4\n");
          child.stdout.write(
            `__STUDIO_PROGRESS__ ${JSON.stringify({ current: 1, total: 1, unit: isVideo ? "frames" : "samples", stage: `render_${inputPayload.mode}` })}\n`
          );
          resultPayload = {
            ok: true,
            mode: inputPayload.mode,
            quality: inputPayload.quality || null,
            engine: inputPayload.engine || "cycles",
            auto_selected_engine: inputPayload.engine === "auto" ? "eevee" : null,
            auto_reason: "Mock spawn engine selection",
            out_path: inputPayload.out_path,
            frame: inputPayload.frame || 1,
            width: inputPayload.width || 960,
            height: inputPayload.height || 540,
            samples: inputPayload.samples || 8,
            ...resultOverrides,
          };
        } else if ((action === "batch_stills" || action === "render_beats_batch") && Array.isArray(inputPayload?.targets)) {
          const rendered = [];
          const total = inputPayload.targets.length;
          inputPayload.targets.forEach((t, idx) => {
            fs.mkdirSync(path.dirname(t.out_path), { recursive: true });
            fs.writeFileSync(t.out_path, TINY_PNG_BYTES);
            child.stdout.write(
              `__STUDIO_PROGRESS__ ${JSON.stringify({ current: idx + 1, total, unit: "beats", stage: `batch_stills:${t.beat_id}` })}\n`
            );
            rendered.push({
              beat_id: t.beat_id,
              frame: t.frame,
              camera: t.camera,
              out_path: t.out_path,
              width: inputPayload.width || 960,
              height: inputPayload.height || 540,
              samples: inputPayload.samples || 10,
              engine: inputPayload.engine === "auto" ? "eevee" : inputPayload.engine || "eevee",
            });
          });
          resultPayload = {
            ok: true,
            action: "batch_stills",
            quality: inputPayload.quality || "draft",
            engine: inputPayload.engine === "auto" ? "eevee" : inputPayload.engine || "eevee",
            auto_selected_engine: inputPayload.engine === "auto" ? "eevee" : null,
            auto_reason: "Mock batch selection",
            width: inputPayload.width || 960,
            height: inputPayload.height || 540,
            samples: inputPayload.samples || 10,
            rendered_count: rendered.length,
            rendered,
            ...resultOverrides,
          };
        } else if (action === "apply_modules") {
          if (inputPayload?.work_blend) {
            fs.mkdirSync(path.dirname(inputPayload.work_blend), { recursive: true });
            fs.writeFileSync(inputPayload.work_blend, Buffer.from("BLENDER-MOCK"));
          }
          resultPayload = { ok: true, action: "apply_modules", applied_count: inputPayload?.modules?.length || 0, ...resultOverrides };
        } else if (action === "bake_modules") {
          const baked = (inputPayload?.module_ids || []).map((id) => ({
            id,
            cache_dir: path.join(inputPayload.cache_root || "", `cache_${id}`),
            baked: true,
          }));
          resultPayload = { ok: true, action: "bake_modules", baked_modules: baked, ...resultOverrides };
        } else if (action === "sync_beats") {
          if (inputPayload?.work_blend) {
            fs.mkdirSync(path.dirname(inputPayload.work_blend), { recursive: true });
            fs.writeFileSync(inputPayload.work_blend, Buffer.from("BLENDER-MOCK-SYNCED"));
          }
          resultPayload = { ok: true, action: "sync_beats", synced_beats: inputPayload?.beats_doc?.beats?.length || 0, ...resultOverrides };
        }

        if (outputPath) {
          fs.mkdirSync(path.dirname(outputPath), { recursive: true });
          fs.writeFileSync(outputPath, JSON.stringify(resultPayload), "utf8");
        }
        child.stdout.write("__STUDIO_JSON_BEGIN__\n");
        child.stdout.write(JSON.stringify(resultPayload) + "\n");
        child.stdout.write("__STUDIO_JSON_END__\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0, null);
      }, delayMs);
    }

    return child;
  }

  return {
    spawnFn,
    getSpawnCount: () => spawnCount,
    getCalls: () => calls,
  };
}

export async function connectSseClient(url, timeoutMs = 4000) {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: { Accept: "text/event-stream" },
    signal: controller.signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`SSE connect failed: HTTP ${res.status}`);
  }

  const events = [];
  const waiters = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let closed = false;

  const dispatchEvent = (evt) => {
    events.push(evt);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.predicate(evt)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(evt);
      }
    }
  };

  const pump = (async () => {
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const blocks = buf.split("\n\n");
        buf = blocks.pop() ?? "";
        for (const block of blocks) {
          if (!block.trim()) continue;
          let eventName = "message";
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("event:")) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trim());
            }
          }
          const rawData = dataLines.join("\n");
          let parsed = rawData;
          try {
            parsed = JSON.parse(rawData);
          } catch {
            // keep raw
          }
          dispatchEvent({ event: eventName, data: parsed });
        }
      }
    } catch {
      // aborted/closed
    }
  })();

  const waitForEvent = (predicate, waitTimeoutMs = timeoutMs) => {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for SSE event (${waitTimeoutMs}ms). Seen: ${events.map((e) => e.event).join(", ")}`));
      }, waitTimeoutMs);
      waiters.push({ predicate, resolve, reject, timer });
    });
  };

  // Ensure initial state_init arrives
  await waitForEvent((e) => e.event === "state_init", timeoutMs);

  return {
    events,
    waitForEvent,
    async close() {
      closed = true;
      controller.abort();
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      await pump.catch(() => {});
    },
  };
}

export function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function snapshotRepoGuardrails() {
  const preserved = {};
  for (const rel of PRESERVED_V1_REL_PATHS) {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const st = fs.statSync(abs);
    preserved[rel] = { isDir: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
  }
  const listDir = (rel) => {
    const abs = path.join(REPO_ROOT, rel);
    return fs.existsSync(abs) ? fs.readdirSync(abs).sort() : [];
  };
  return {
    preserved,
    studioWork: listDir("studio/work"),
    rendersStudio: listDir("renders/studio"),
    studioConfigs: listDir("studio/configs"),
  };
}
