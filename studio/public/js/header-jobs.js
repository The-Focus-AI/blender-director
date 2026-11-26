import { api } from "./api.js";
import { escHtml, store } from "./store.js";

function formatProjectStatus(status) {
  if (status === "working_copy_ready") return { text: "Working Copy Ready", cls: "pill pill-ok" };
  if (status === "base_only") return { text: "Base Blend Ready", cls: "pill pill-cyan" };
  if (status === "missing_blend") return { text: "Missing .blend", cls: "pill pill-err" };
  return { text: String(status || "Unknown"), cls: "pill pill-dim" };
}

function formatJobStatus(job) {
  if (!job) {
    return { label: "Idle", cls: "pill pill-idle", running: false };
  }
  if (job.running || job.status === "running") {
    return { label: "Running", cls: "pill pill-cyan", running: true };
  }
  const st = String(job.status || "").toLowerCase();
  if (st === "skipped" || job.skipped || job.cached) {
    return { label: "Cached (Skipped)", cls: "pill pill-ok", running: false };
  }
  if (st === "completed" || st === "success" || st === "done") {
    return { label: "Completed", cls: "pill pill-ok", running: false };
  }
  if (st === "cancelled" || st === "canceled") {
    return { label: "Cancelled", cls: "pill pill-warn", running: false };
  }
  if (st === "failed" || st === "error") {
    return { label: "Error", cls: "pill pill-err", running: false };
  }
  return { label: "Idle", cls: "pill pill-idle", running: false };
}

export function initHeaderJobs({ onSelectProject }) {
  const projectSelect = document.getElementById("projectSelect");
  const btnDiscover = document.getElementById("btnDiscoverProjects");
  const btnRefresh = document.getElementById("btnRefreshState");
  const btnCancelJob = document.getElementById("btnCancelJob");
  const btnDismissError = document.getElementById("btnDismissError");

  const elBlendPath = document.getElementById("projectBlendPath");
  const elBlendStatus = document.getElementById("projectBlendStatus");
  const elBlenderPill = document.getElementById("blenderStatusPill");
  const elBlenderText = document.getElementById("blenderStatusText");
  const elBlenderMeta = document.getElementById("blenderContextMeta");

  const elJobStatePill = document.getElementById("jobStatePill");
  const elJobMetaText = document.getElementById("jobMetaText");
  const elJobPercentText = document.getElementById("jobPercentText");
  const elJobProgressTrack = document.getElementById("jobProgressTrack");
  const elJobProgressFill = document.getElementById("jobProgressFill");
  const elJobLogCount = document.getElementById("jobLogCount");
  const elJobLogTail = document.getElementById("jobLogTail");
  const elJobHistoryCount = document.getElementById("jobHistoryCount");
  const elJobHistoryList = document.getElementById("jobHistoryList");

  const elErrorBanner = document.getElementById("errorBanner");
  const elErrorTitle = document.getElementById("errorBannerTitle");
  const elErrorMsg = document.getElementById("errorBannerMessage");

  projectSelect.addEventListener("change", () => {
    const pid = projectSelect.value;
    if (pid && typeof onSelectProject === "function") {
      store.clearError();
      onSelectProject(pid);
    }
  });

  btnDiscover.addEventListener("click", async () => {
    btnDiscover.disabled = true;
    try {
      store.clearError();
      const res = await api.discoverProjects();
      if (Array.isArray(res.projects)) {
        store.state.projects = res.projects;
        store.notify("projects");
      }
    } catch (err) {
      store.setError("Project Discovery Failed", err.message);
    } finally {
      btnDiscover.disabled = false;
    }
  });

  btnRefresh.addEventListener("click", async () => {
    btnRefresh.disabled = true;
    try {
      store.clearError();
      const full = await api.getState(store.state.activeProject);
      store.applyFullState(full);
    } catch (err) {
      store.setError("Refresh Failed", err.message);
    } finally {
      btnRefresh.disabled = false;
    }
  });

  btnCancelJob.addEventListener("click", async () => {
    const job = store.state.activeJob;
    if (!job?.id) return;
    btnCancelJob.disabled = true;
    try {
      await api.cancelJob(job.id);
    } catch (err) {
      store.setError("Cancel Job Failed", err.message);
      btnCancelJob.disabled = false;
    }
  });

  btnDismissError.addEventListener("click", () => {
    store.clearError();
  });

  function render(state) {
    // Projects dropdown
    const projects = state.projects || [];
    const optionsHtml = projects
      .map((p) => {
        const selected = p.id === state.activeProject ? "selected" : "";
        const label = p.label || p.name || p.id;
        return `<option value="${escHtml(p.id)}" ${selected}>${escHtml(label)} (${escHtml(p.id)})</option>`;
      })
      .join("");
    if (projectSelect.innerHTML !== optionsHtml) {
      projectSelect.innerHTML = optionsHtml;
    }
    if (state.activeProject && projectSelect.value !== state.activeProject) {
      projectSelect.value = state.activeProject;
    }

    // Active project & working .blend
    const proj = state.project;
    if (proj) {
      const workPath = proj.workingBlend || proj.working_blend || proj.baseBlend || "No .blend path";
      elBlendPath.textContent = `${proj.id} · ${workPath}`;
      const stInfo = formatProjectStatus(proj.status);
      elBlendStatus.textContent = stInfo.text;
      elBlendStatus.className = stInfo.cls;
    } else {
      elBlendPath.textContent = "Loading project state...";
      elBlendStatus.textContent = "Checking scene";
      elBlendStatus.className = "pill pill-dim";
    }

    // Blender MCP connection pill
    const b = state.blender || {};
    const hostPort = `${b.host || "127.0.0.1"}:${b.port || 9876}`;
    if (b.connected) {
      elBlenderPill.className = "pill pill-ok";
      elBlenderText.textContent = `Connected :${b.port || 9876}`;
      elBlenderMeta.textContent = `Scene: ${b.active_scene || "Scene"} · Frame: ${b.current_frame ?? "—"} · Cam: ${b.active_camera || "—"}`;
    } else {
      elBlenderPill.className = "pill pill-warn";
      elBlenderText.textContent = `Offline :${b.port || 9876}`;
      elBlenderMeta.textContent = `MCP offline (${hostPort}) · Headless CLI ready`;
    }

    // Job Telemetry
    const displayJob = state.activeJob || state.lastFinishedJob || null;
    const jobInfo = formatJobStatus(displayJob);

    elJobStatePill.textContent = jobInfo.label;
    elJobStatePill.className = jobInfo.cls;

    if (jobInfo.running) {
      btnCancelJob.classList.remove("hidden");
      btnCancelJob.disabled = false;
    } else {
      btnCancelJob.classList.add("hidden");
      btnCancelJob.disabled = true;
    }

    if (displayJob) {
      const prog = displayJob.progress || {};
      const pct = Math.max(0, Math.min(100, Number(prog.percent || (jobInfo.running ? 0 : 100))));
      const cur = prog.current ?? 0;
      const tot = prog.total ?? 0;
      const unit = prog.unit || "steps";
      const pidPart = displayJob.pid ? ` · PID ${displayJob.pid}` : "";
      const errPart = displayJob.error ? ` · ${displayJob.error}` : "";
      elJobMetaText.textContent = `${displayJob.kind || "job"} · ${displayJob.stage || jobInfo.label} · ${cur}/${tot} ${unit}${pidPart}${errPart}`;
      elJobPercentText.textContent = `${pct}%`;
      elJobProgressFill.style.width = `${pct}%`;
      elJobProgressTrack.setAttribute("aria-valuenow", String(pct));

      const lines = Array.isArray(displayJob.logTail) && displayJob.logTail.length > 0
        ? displayJob.logTail
        : Array.isArray(displayJob.logLines)
        ? displayJob.logLines.slice(-40)
        : [];
      elJobLogCount.textContent = String(lines.length);
      elJobLogTail.textContent = lines.length > 0 ? lines.join("\n") : "No log output yet.";
    } else {
      elJobMetaText.textContent = "No active Blender subprocess";
      elJobPercentText.textContent = "0%";
      elJobProgressFill.style.width = "0%";
      elJobProgressTrack.setAttribute("aria-valuenow", "0");
      elJobLogCount.textContent = "0";
      elJobLogTail.textContent = "Waiting for job output...";
    }

    // Job History
    const history = Array.isArray(state.jobHistory) ? state.jobHistory : [];
    elJobHistoryCount.textContent = String(history.length);
    if (history.length === 0) {
      elJobHistoryList.innerHTML = `<div class="mono-meta">No completed jobs in this session.</div>`;
    } else {
      elJobHistoryList.innerHTML = history
        .slice(0, 8)
        .map((h) => {
          const info = formatJobStatus(h);
          return `<div class="history-row">
            <span><strong>${escHtml(h.kind || "job")}</strong> (${escHtml(h.project || "")})</span>
            <span class="${escHtml(info.cls)}">${escHtml(info.label)}</span>
          </div>`;
        })
        .join("");
    }

    // Global Inline Error Banner
    if (state.errorBanner) {
      elErrorTitle.textContent = state.errorBanner.title;
      elErrorMsg.textContent = state.errorBanner.message;
      elErrorBanner.classList.remove("hidden");
    } else {
      elErrorBanner.classList.add("hidden");
    }
  }

  store.subscribe(render);
  return { render };
}
