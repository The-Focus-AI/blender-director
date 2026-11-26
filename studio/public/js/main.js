import { api } from "./api.js";
import { initBeatsPanel } from "./beats-panel.js";
import { initHeaderJobs } from "./header-jobs.js";
import { initInspectorModules } from "./inspector-modules.js";
import { SseConnection } from "./sse.js";
import { initStagePanel } from "./stage-panel.js";
import { inferBeatIdFromAssetUrl, store } from "./store.js";

const sse = new SseConnection({
  state_init(payload) {
    store.state.sseConnected = true;
    if (payload?.project?.id && store.state.project && payload.project.id !== store.state.activeProject) {
      store.notify("sse_ready");
      return;
    }
    store.applyFullState(payload, { preserveSelection: true });
  },

  blender_status(status) {
    store.state.blender = status;
    store.notify("blender_status");
  },

  job_started(job) {
    store.state.activeJob = job;
    store.notify("job_started");
  },

  job_progress(evt) {
    if (!store.state.activeJob || store.state.activeJob.id === evt.id) {
      store.state.activeJob = {
        ...(store.state.activeJob || {}),
        id: evt.id,
        kind: evt.kind,
        project: evt.project,
        stage: evt.stage,
        status: "running",
        running: true,
        progress: evt.progress,
      };
      store.notify("job_progress");
    }
  },

  job_log(evt) {
    if (!store.state.activeJob || store.state.activeJob.id === evt.id) {
      store.state.activeJob = {
        ...(store.state.activeJob || {}),
        id: evt.id,
        kind: evt.kind,
        project: evt.project,
        status: "running",
        running: true,
        logTail: Array.isArray(evt.logTail) ? evt.logTail : [],
      };
      store.notify("job_log");
    }
  },

  job_skipped(job) {
    store.state.activeJob = null;
    store.state.lastFinishedJob = job;
    store.notify("job_skipped");
  },

  async job_finished(job) {
    store.state.activeJob = null;
    store.state.lastFinishedJob = job;
    if (job && !store.state.jobHistory.some((h) => h.id === job.id)) {
      store.state.jobHistory = [job, ...store.state.jobHistory].slice(0, 12);
    }
    store.notify("job_finished");

    if (job?.project === store.state.activeProject) {
      try {
        const freshState = await api.getState(store.state.activeProject);
        store.applyFullState(freshState, { preserveSelection: true });
      } catch {
        // Ignore transient refresh error on job finish
      }
    }
  },

  modules_updated(evt) {
    if (evt.project && evt.project !== store.state.activeProject) return;
    if (evt.modules_doc && !store.state.modulesFormDirty) store.state.modulesDoc = evt.modules_doc;
    if (evt.freshness) store.state.freshness = evt.freshness;
    store.notify("modules_updated");
  },

  sequence_updated(evt) {
    if (evt.project && evt.project !== store.state.activeProject) return;
    if (evt.beats_doc) store.state.beatsDoc = evt.beats_doc;
    if (evt.freshness) store.state.freshness = evt.freshness;
    store.notify("sequence_updated");
  },

  async assets_updated(evt) {
    if (evt.project && evt.project !== store.state.activeProject) return;
    if (evt.freshness) store.state.freshness = evt.freshness;
    const assetUrl = evt.url || evt.image_url || null;
    if (assetUrl) {
      if (evt.mode === "viewport") store.state.activeStageTab = "viewport";
      else if (evt.mode === "eevee") store.state.activeStageTab = "eevee";
      else if (evt.mode === "cycles_final") store.state.activeStageTab = "cycles_final";
      else store.state.activeStageTab = "beat_still";

      const beats = store.state.beatsDoc?.beats || [];
      const renderedBeatId =
        evt.beat_id ||
        (Array.isArray(evt.rendered_beats) && evt.rendered_beats.length === 1 ? evt.rendered_beats[0] : null) ||
        inferBeatIdFromAssetUrl(assetUrl, beats) ||
        null;

      store.state.latestStageAssetMode = store.state.activeStageTab;
      store.state.latestStageAssetUrl = assetUrl;
      store.state.latestStageAssetBeatId = renderedBeatId;
      store.state.stageCacheBust = Date.now();

      if (
        renderedBeatId &&
        beats.some((b) => b.id === renderedBeatId) &&
        !store.state.beatsFormDirty
      ) {
        store.state.selectedBeatId = renderedBeatId;
        const renderedBeat = beats.find((b) => b.id === renderedBeatId);
        if (renderedBeat) {
          store.state.playheadFrame = renderedBeat.preview_frame || renderedBeat.frame_start || 1;
        }
      }
      store.notify("assets_updated");
    }
    try {
      const freshState = await api.getState(store.state.activeProject);
      store.applyFullState(freshState, { preserveSelection: true });
    } catch {
      store.notify("assets_updated");
    }
  },

  error(evt) {
    if (evt?.error) {
      store.setError("Server Event Error", evt.error);
    }
  },
});

async function loadProject(projectId) {
  store.clearError();
  store.state.activeProject = projectId;
  store.state.project = null;
  store.state.beatsDoc = null;
  store.state.modulesDoc = null;
  store.state.sceneInfo = null;
  store.state.selectedBeatId = null;
  store.state.selectedModuleId = null;
  store.state.modulesFormDirty = false;
  store.state.beatsFormDirty = false;
  store.state.latestStageAssetUrl = null;
  store.state.latestStageAssetMode = null;
  store.state.latestStageAssetBeatId = null;
  store.state.quickRenderResult = null;
  store.state.selectedSceneTarget = null;
  store.notify("project_loading");
  try {
    const fullState = await api.getState(projectId);
    if (store.state.activeProject !== projectId) return;
    store.applyFullState(fullState, { preserveSelection: false });
    if (!sse.es) {
      sse.connect(store.state.activeProject);
    }
  } catch (err) {
    store.setError("Failed to Load Project", err.message);
  }
}

function bootstrap() {
  initHeaderJobs({ onSelectProject: loadProject });
  initStagePanel();
  initBeatsPanel();
  initInspectorModules();

  const urlParams = new URLSearchParams(window.location.search);
  const initialProject = urlParams.get("project") || "gemini_study_v2";
  loadProject(initialProject);
}

bootstrap();
