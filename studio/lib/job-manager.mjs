import { spawn } from "node:child_process";
import { extractDelimitedJson } from "./blender-mcp.mjs";

const MAX_LOG_LINES = 500;
const LOG_TAIL_LIMIT = 60;

export function createJobManager({ onEvent = () => {}, maxHistory = 25, cancelGraceMs = 2500, spawnFn = spawn } = {}) {
  let activeJob = null;
  let activeChild = null;
  let activeKillTimer = null;
  let activeCleanup = null;
  const history = [];

  function snapshotJob(job) {
    if (!job) return null;
    return {
      id: job.id,
      kind: job.kind,
      type: job.type,
      project: job.project,
      stage: job.stage,
      status: job.status,
      running: job.status === "running",
      skipped: Boolean(job.skipped),
      cached: Boolean(job.cached),
      progress: { ...job.progress },
      pid: job.pid,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      exitCode: job.exitCode,
      error: job.error,
      result: job.result,
      logLines: [...job.logLines],
      logTail: job.logLines.slice(-LOG_TAIL_LIMIT),
    };
  }

  function getActiveJob() {
    return snapshotJob(activeJob);
  }

  function getLegacyJobView() {
    if (activeJob) return snapshotJob(activeJob);
    if (history.length > 0) return snapshotJob(history[0]);
    return {
      running: false,
      id: null,
      kind: null,
      type: null,
      project: null,
      stage: "idle",
      status: "idle",
      progress: { current: 0, total: 0, unit: "steps", percent: 0 },
      pid: null,
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      error: null,
      result: null,
      logLines: [],
      logTail: [],
    };
  }

  function getJobsState() {
    return {
      active_job: getActiveJob(),
      history: history.map(snapshotJob),
    };
  }

  function pushToHistory(job) {
    history.unshift(snapshotJob(job));
    if (history.length > maxHistory) {
      history.length = maxHistory;
    }
  }

  function startCommandJob({
    kind,
    project,
    stage = kind,
    command,
    args = [],
    cwd,
    env = process.env,
    total = 0,
    unit = "steps",
    onSuccess = null,
    onCleanup = null,
  }) {
    if (activeJob && activeJob.status === "running") {
      const err = new Error(`A job (${activeJob.kind} / ${activeJob.id}) is already running`);
      err.code = "JOB_ALREADY_RUNNING";
      err.statusCode = 409;
      err.details = { active_job_id: activeJob.id, active_kind: activeJob.kind, project: activeJob.project };
      throw err;
    }

    const job = {
      id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      kind,
      type: kind,
      project,
      stage,
      status: "running",
      running: true,
      progress: {
        current: 0,
        total: Number(total) || 0,
        unit,
        percent: 0,
      },
      pid: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      exitCode: null,
      error: null,
      result: null,
      logLines: [`Starting ${kind} [${project}]...`],
      cancelling: false,
    };

    activeJob = job;
    activeCleanup = onCleanup || null;

    const child = spawnFn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChild = child;
    job.pid = child.pid ?? null;

    onEvent("job_started", snapshotJob(job));

    let stdoutBuf = "";
    let stderrBuf = "";
    let jsonCaptureActive = false;
    let jsonCaptureLines = [];

    function appendLog(line) {
      const clean = String(line).replace(/\r+$/, "");
      if (!clean.trim()) return;
      job.logLines.push(clean);
      if (job.logLines.length > MAX_LOG_LINES) {
        job.logLines.splice(0, job.logLines.length - MAX_LOG_LINES);
      }
      onEvent("job_log", {
        id: job.id,
        kind: job.kind,
        project: job.project,
        line: clean,
        logTail: job.logLines.slice(-LOG_TAIL_LIMIT),
      });
    }

    function updateProgress(next) {
      const cur = next.current !== undefined ? Number(next.current) : job.progress.current;
      const tot = next.total !== undefined && Number(next.total) > 0 ? Number(next.total) : job.progress.total;
      const u = next.unit || job.progress.unit;
      let pct = next.percent;
      if (pct === undefined) {
        pct = tot > 0 ? Math.min(100, Math.max(0, Math.round((cur / tot) * 100))) : job.progress.percent;
      }
      job.progress = {
        current: cur,
        total: tot,
        unit: u,
        percent: Math.min(100, Math.max(0, Number(pct) || 0)),
      };
      if (next.stage) {
        job.stage = String(next.stage);
      }
      onEvent("job_progress", {
        id: job.id,
        kind: job.kind,
        project: job.project,
        stage: job.stage,
        progress: { ...job.progress },
      });
    }

    function processLine(rawLine) {
      const line = String(rawLine).trim();
      if (!line) return;

      if (line.includes("__STUDIO_JSON_BEGIN__")) {
        jsonCaptureActive = true;
        jsonCaptureLines = [];
        const after = line.split("__STUDIO_JSON_BEGIN__")[1];
        if (after && after.includes("__STUDIO_JSON_END__")) {
          const inner = after.split("__STUDIO_JSON_END__")[0].trim();
          jsonCaptureActive = false;
          try {
            job.result = JSON.parse(inner);
          } catch {
            // ignore malformed inline json
          }
        } else if (after && after.trim()) {
          jsonCaptureLines.push(after.trim());
        }
        return;
      }

      if (jsonCaptureActive) {
        if (line.includes("__STUDIO_JSON_END__")) {
          const before = line.split("__STUDIO_JSON_END__")[0].trim();
          if (before) jsonCaptureLines.push(before);
          jsonCaptureActive = false;
          try {
            job.result = JSON.parse(jsonCaptureLines.join("\n"));
          } catch {
            // ignore
          }
          jsonCaptureLines = [];
        } else {
          jsonCaptureLines.push(line);
        }
        return;
      }

      if (line.startsWith("__STUDIO_PROGRESS__")) {
        const jsonPart = line.slice("__STUDIO_PROGRESS__".length).trim();
        try {
          const p = JSON.parse(jsonPart);
          updateProgress(p);
        } catch {
          appendLog(line);
        }
        return;
      }

      const sampleMatch = /\bSample\s+(\d+)\s*\/\s*(\d+)/i.exec(line);
      if (sampleMatch) {
        updateProgress({
          current: Number(sampleMatch[1]),
          total: Number(sampleMatch[2]),
          unit: "samples",
        });
      }

      const fraMatch = /\bFra:(\d+)\b/.exec(line);
      if (fraMatch) {
        updateProgress({
          current: Number(fraMatch[1]),
          unit: "frames",
        });
      }

      appendLog(line);
    }

    function feedChunk(streamName, chunk) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (streamName === "stdout") {
        stdoutBuf += text;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const l of lines) processLine(l);
      } else {
        stderrBuf += text;
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? "";
        for (const l of lines) processLine(l);
      }
    }

    if (child.stdout) child.stdout.on("data", (d) => feedChunk("stdout", d));
    if (child.stderr) child.stderr.on("data", (d) => feedChunk("stderr", d));

    let finalized = false;
    async function finalize({ exitCode, errObj = null }) {
      if (finalized) return;
      finalized = true;
      if (activeKillTimer) {
        clearTimeout(activeKillTimer);
        activeKillTimer = null;
      }
      if (stdoutBuf.trim()) processLine(stdoutBuf);
      if (stderrBuf.trim()) processLine(stderrBuf);

      if (!job.result) {
        try {
          const joined = job.logLines.join("\n");
          if (joined.includes("__STUDIO_JSON_BEGIN__")) {
            job.result = extractDelimitedJson(joined);
          }
        } catch {
          // ignore
        }
      }

      job.finishedAt = new Date().toISOString();
      job.exitCode = exitCode;
      job.running = false;

      if (job.cancelling) {
        job.status = "cancelled";
        job.error = job.error || "Cancelled by user";
        appendLog("Job cancelled.");
      } else if (errObj || exitCode !== 0) {
        job.status = "failed";
        job.error =
          (errObj && errObj.message) ||
          (job.result && job.result.error) ||
          `Process exited with code ${exitCode}`;
        appendLog(`Failed: ${job.error}`);
      } else {
        job.status = "completed";
        if (job.progress.total > 0) {
          job.progress.current = job.progress.total;
          job.progress.percent = 100;
        } else {
          job.progress.percent = 100;
        }
        if (typeof onSuccess === "function") {
          try {
            await onSuccess(job);
          } catch (cbErr) {
            job.status = "failed";
            job.error = cbErr.message;
            appendLog(`Post-job hook error: ${cbErr.message}`);
          }
        }
        appendLog(`Finished (${job.status}, exit=${exitCode}).`);
      }

      if (typeof activeCleanup === "function") {
        try {
          activeCleanup();
        } catch {
          // ignore
        }
      }

      const snap = snapshotJob(job);
      pushToHistory(snap);
      activeJob = null;
      activeChild = null;
      activeCleanup = null;

      onEvent("job_finished", snap);
    }

    child.on("close", (code, signal) => {
      const exitCode = code !== null && code !== undefined ? code : signal ? -1 : 0;
      void finalize({ exitCode });
    });

    child.on("error", (err) => {
      void finalize({ exitCode: -1, errObj: err });
    });

    return snapshotJob(job);
  }

  function recordSkippedJob({ kind, project, stage = kind, result = null, logMessage = null, total = 1, unit = "beats" }) {
    const now = new Date().toISOString();
    const job = {
      id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      kind,
      type: kind,
      project,
      stage,
      status: "skipped",
      running: false,
      skipped: true,
      cached: true,
      progress: {
        current: total,
        total,
        unit,
        percent: 100,
      },
      pid: null,
      startedAt: now,
      finishedAt: now,
      exitCode: 0,
      error: null,
      result,
      logLines: [logMessage || `Skipped ${kind} [${project}]: all targets clean in cache.`],
    };
    const snap = snapshotJob(job);
    pushToHistory(snap);
    onEvent("job_skipped", snap);
    onEvent("job_finished", snap);
    return snap;
  }

  function cancelJob(id) {
    if (!activeJob) {
      const existing = history.find((h) => h.id === id);
      if (existing) {
        const err = new Error(`Job ${id} is already ${existing.status}`);
        err.code = "JOB_NOT_RUNNING";
        err.statusCode = 409;
        throw err;
      }
      const err = new Error(`Job not found: ${id}`);
      err.code = "JOB_NOT_FOUND";
      err.statusCode = 404;
      throw err;
    }
    if (id && activeJob.id !== id) {
      const existing = history.find((h) => h.id === id);
      if (existing) {
        const err = new Error(`Job ${id} is already ${existing.status}`);
        err.code = "JOB_NOT_RUNNING";
        err.statusCode = 409;
        throw err;
      }
      const err = new Error(`Job not found: ${id}`);
      err.code = "JOB_NOT_FOUND";
      err.statusCode = 404;
      throw err;
    }

    activeJob.cancelling = true;
    activeJob.stage = "cancelling";
    const pid = activeJob.pid;

    const killGroupOrChild = (sig) => {
      if (pid) {
        try {
          process.kill(-pid, sig);
          return;
        } catch {
          // fallback if process group doesn't exist
        }
      }
      if (activeChild) {
        try {
          activeChild.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    killGroupOrChild("SIGTERM");
    if (activeKillTimer) clearTimeout(activeKillTimer);
    activeKillTimer = setTimeout(() => {
      if (activeJob && activeJob.status === "running") {
        killGroupOrChild("SIGKILL");
      }
    }, cancelGraceMs);
    if (typeof activeKillTimer.unref === "function") activeKillTimer.unref();

    return snapshotJob(activeJob);
  }

  function shutdown() {
    if (activeJob && activeJob.status === "running") {
      try {
        cancelJob(activeJob.id);
      } catch {
        // ignore
      }
    }
    if (activeKillTimer) {
      clearTimeout(activeKillTimer);
      activeKillTimer = null;
    }
  }

  return {
    getActiveJob,
    getLegacyJobView,
    getJobsState,
    startCommandJob,
    recordSkippedJob,
    cancelJob,
    shutdown,
  };
}
