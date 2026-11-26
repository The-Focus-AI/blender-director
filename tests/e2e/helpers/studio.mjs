import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

const activeStudios = new Set();
const activeServers = new Set();

export async function allocateFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export async function createTarpitServer({
  mode = "hang",
  response = "",
  delayMs = 0,
} = {}) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});

    socket.on("data", () => {
      if (mode === "hang") {
        // Intentionally never respond
        return;
      }
      if (mode === "malformed") {
        const payload = response || "NOT_JSON{{{broken_mcp_stream\n";
        socket.write(payload);
        socket.end();
        return;
      }
      if (mode === "slow_valid") {
        setTimeout(() => {
          if (!socket.destroyed) {
            const payload =
              response || JSON.stringify({ status: "success", result: {} });
            socket.write(payload);
            socket.end();
          }
        }, delayMs);
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const handle = {
    host: "127.0.0.1",
    port,
    async close() {
      activeServers.delete(handle);
      for (const sock of sockets) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };

  activeServers.add(handle);
  return handle;
}

export async function startStudio({
  port,
  env = {},
  readyTimeoutMs = 15000,
} = {}) {
  const resolvedPort = port ?? (await allocateFreePort());
  const baseUrl = `http://127.0.0.1:${resolvedPort}`;
  const logs = [];
  const sseConnections = new Set();

  const child = spawn(process.execPath, ["studio/server.mjs"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ...env,
      STUDIO_PORT: String(resolvedPort),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let exited = false;
  let exitInfo = null;

  const appendLines = (streamName, chunk) => {
    const text = chunk.toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      if (line.length > 0) {
        logs.push(`[${streamName}] ${line}`);
        if (logs.length > 500) logs.shift();
      }
    }
  };

  child.stdout.on("data", (d) => appendLines("stdout", d));
  child.stderr.on("data", (d) => appendLines("stderr", d));

  const exitPromise = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      activeStudios.delete(studioHandle);
      resolve(exitInfo);
    });
    child.on("error", (err) => {
      exited = true;
      exitInfo = { code: -1, signal: null, error: err.message };
      logs.push(`[error] ${err.message}`);
      activeStudios.delete(studioHandle);
      resolve(exitInfo);
    });
  });

  const studioHandle = {
    port: resolvedPort,
    baseUrl,
    pid: child.pid,
    logs,

    async fetchJson(
      urlPath,
      { method = "GET", body, rawBody, headers = {}, timeoutMs = 15000 } = {},
    ) {
      const targetUrl = urlPath.startsWith("http")
        ? urlPath
        : `${baseUrl}${urlPath.startsWith("/") ? "" : "/"}${urlPath}`;
      const reqHeaders = { ...headers };
      let payload;
      if (rawBody !== undefined) {
        payload = rawBody;
        if (!reqHeaders["content-type"] && !reqHeaders["Content-Type"]) {
          reqHeaders["Content-Type"] = "application/json";
        }
      } else if (body !== undefined) {
        payload = typeof body === "string" ? body : JSON.stringify(body);
        if (!reqHeaders["content-type"] && !reqHeaders["Content-Type"]) {
          reqHeaders["Content-Type"] = "application/json";
        }
      }

      const res = await fetch(targetUrl, {
        method,
        headers: reqHeaders,
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const rawText = await res.text();
      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        data,
        rawText,
      };
    },

    async fetchRaw(urlPath, { method = "GET", headers = {}, timeoutMs = 15000 } = {}) {
      const targetUrl = urlPath.startsWith("http")
        ? urlPath
        : `${baseUrl}${urlPath.startsWith("/") ? "" : "/"}${urlPath}`;
      const res = await fetch(targetUrl, {
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const ab = await res.arrayBuffer();
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        buffer: Buffer.from(ab),
      };
    },

    async connectSSE(urlPath = "/api/events", { timeoutMs = 5000 } = {}) {
      const targetUrl = urlPath.startsWith("http")
        ? urlPath
        : `${baseUrl}${urlPath.startsWith("/") ? "" : "/"}${urlPath}`;
      const abortCtrl = new AbortController();
      const connectTimer = setTimeout(() => abortCtrl.abort(), timeoutMs);

      let res;
      try {
        res = await fetch(targetUrl, {
          headers: { Accept: "text/event-stream" },
          signal: abortCtrl.signal,
        });
      } finally {
        clearTimeout(connectTimer);
      }

      if (res.status !== 200) {
        abortCtrl.abort();
        throw new Error(`SSE connect failed with HTTP ${res.status} on ${targetUrl}`);
      }
      const ct = res.headers.get("content-type") || "";
      if (!ct.includes("text/event-stream")) {
        abortCtrl.abort();
        throw new Error(`SSE endpoint did not return text/event-stream (got '${ct}')`);
      }

      const events = [];
      const waiters = new Set();
      let closed = false;

      const dispatchEvent = (evt) => {
        events.push(evt);
        for (const w of [...waiters]) {
          try {
            if (w.matches(evt)) {
              waiters.delete(w);
              w.resolve(evt);
            }
          } catch (err) {
            waiters.delete(w);
            w.reject(err);
          }
        }
      };

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");

      const pumpPromise = (async () => {
        let buffer = "";
        let curEvent = "message";
        let curId = null;
        let curDataLines = [];

        const flushFrame = () => {
          if (curDataLines.length === 0 && curEvent === "message" && curId === null) {
            return;
          }
          const rawData = curDataLines.join("\n");
          let parsed = rawData;
          try {
            parsed = JSON.parse(rawData);
          } catch {
            // keep string
          }
          dispatchEvent({
            event: curEvent,
            id: curId,
            data: parsed,
            rawData,
            receivedAt: Date.now(),
          });
          curEvent = "message";
          curId = null;
          curDataLines = [];
        };

        try {
          while (!closed) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nlIdx;
            while ((nlIdx = buffer.indexOf("\n")) !== -1) {
              let line = buffer.slice(0, nlIdx);
              buffer = buffer.slice(nlIdx + 1);
              if (line.endsWith("\r")) line = line.slice(0, -1);

              if (line === "") {
                flushFrame();
                continue;
              }
              if (line.startsWith(":")) continue;

              const colonIdx = line.indexOf(":");
              const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
              let val = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
              if (val.startsWith(" ")) val = val.slice(1);

              if (field === "event") curEvent = val || "message";
              else if (field === "data") curDataLines.push(val);
              else if (field === "id") curId = val;
            }
          }
        } catch (err) {
          if (!closed && err?.name !== "AbortError") {
            for (const w of [...waiters]) {
              waiters.delete(w);
              w.reject(err);
            }
          }
        }
      })();

      const sseHandle = {
        events,
        waitForEvent(eventName, predicateOrOpts = null, maybeTimeoutMs = 15000) {
          let predicate = null;
          let waitTimeout = maybeTimeoutMs;
          let fromIndex = 0;

          if (typeof predicateOrOpts === "function") {
            predicate = predicateOrOpts;
          } else if (typeof predicateOrOpts === "number") {
            waitTimeout = predicateOrOpts;
          } else if (predicateOrOpts && typeof predicateOrOpts === "object") {
            predicate = predicateOrOpts.predicate || null;
            waitTimeout = predicateOrOpts.timeoutMs ?? maybeTimeoutMs;
            fromIndex = predicateOrOpts.fromIndex ?? 0;
          }

          const matches = (evt) => {
            if (eventName && evt.event !== eventName) return false;
            return predicate ? Boolean(predicate(evt)) : true;
          };

          for (let i = fromIndex; i < events.length; i++) {
            if (matches(events[i])) {
              return Promise.resolve(events[i]);
            }
          }

          return new Promise((resolve, reject) => {
            const entry = {
              matches,
              resolve: (evt) => {
                clearTimeout(timer);
                resolve(evt);
              },
              reject: (err) => {
                clearTimeout(timer);
                reject(err);
              },
            };
            const timer = setTimeout(() => {
              waiters.delete(entry);
              reject(
                new Error(
                  `Timed out after ${waitTimeout}ms waiting for SSE event '${eventName}'. Received so far: ${events
                    .map((e) => e.event)
                    .join(", ")}`,
                ),
              );
            }, waitTimeout);
            waiters.add(entry);
          });
        },
        async close() {
          if (closed) return;
          closed = true;
          sseConnections.delete(sseHandle);
          try {
            abortCtrl.abort();
          } catch {
            // ignore
          }
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          await pumpPromise.catch(() => {});
        },
      };

      sseConnections.add(sseHandle);
      return sseHandle;
    },

    async waitForJobFinish(
      jobId,
      { timeoutMs = 120000, pollIntervalMs = 250 } = {},
    ) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const { status, data } = await studioHandle.fetchJson("/api/jobs");
        if (status === 200 && data) {
          const hist = Array.isArray(data.history) ? data.history : [];
          const found = hist.find((j) => j.id === jobId);
          const isActive = data.active_job && data.active_job.id === jobId;
          if (!isActive && found) {
            return found;
          }
          if (
            isActive &&
            data.active_job.status &&
            ["completed", "succeeded", "success", "failed", "error", "cancelled", "canceled"].includes(
              String(data.active_job.status).toLowerCase(),
            )
          ) {
            return data.active_job;
          }
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for job '${jobId}' to finish.\nRecent Studio logs:\n${logs
          .slice(-25)
          .join("\n")}`,
      );
    },

    async stop() {
      for (const sse of [...sseConnections]) {
        await sse.close().catch(() => {});
      }
      if (!exited) {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        const killTimer = setTimeout(() => {
          if (!exited) {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }, 3000);
        await exitPromise;
        clearTimeout(killTimer);
      }
      activeStudios.delete(studioHandle);
    },
  };

  activeStudios.add(studioHandle);

  // Wait until server responds on /api/state (or /api/projects or /)
  const deadline = Date.now() + readyTimeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(
        `Studio process exited prematurely (${JSON.stringify(exitInfo)}).\nLogs:\n${logs.join("\n")}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/state`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.status === 200) {
        return studioHandle;
      }
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err.message;
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  await studioHandle.stop();
  throw new Error(
    `Studio failed to become ready within ${readyTimeoutMs}ms on ${baseUrl} (${lastErr}).\nLogs:\n${logs.join("\n")}`,
  );
}

export async function cleanupAllStudios() {
  const stops = [...activeStudios].map((s) => s.stop().catch(() => {}));
  const closes = [...activeServers].map((s) => s.close().catch(() => {}));
  await Promise.allSettled([...stops, ...closes]);
}
