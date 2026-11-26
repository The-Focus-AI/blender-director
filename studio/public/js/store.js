export function escHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function inferBeatIdFromAssetUrl(url, beats = []) {
  if (!url || !Array.isArray(beats) || beats.length === 0) return null;
  const fname = String(url).split("?")[0].split("/").pop() || "";
  const sorted = [...beats].sort((a, b) => String(b.id).length - String(a.id).length);
  for (const b of sorted) {
    if (
      fname === `viewport_${b.id}.png` ||
      fname.startsWith(`beat_${b.id}_`) ||
      fname.startsWith(`beat_${b.id}.`)
    ) {
      return b.id;
    }
  }
  return null;
}

export function rgbArrayToHex(rgb) {
  const arr = Array.isArray(rgb) ? rgb : [1, 1, 1];
  const clampByte = (v) => Math.max(0, Math.min(255, Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 255)));
  const hex = (n) => clampByte(n).toString(16).padStart(2, "0");
  return `#${hex(arr[0])}${hex(arr[1])}${hex(arr[2])}`;
}

export function hexToRgbArray(hexStr) {
  const clean = String(hexStr || "#ffffff").replace("#", "");
  if (clean.length !== 6) return [1, 1, 1];
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [
    Number(r.toFixed(3)),
    Number(g.toFixed(3)),
    Number(b.toFixed(3)),
  ];
}

export function normalizeSceneInfo(rawScene) {
  if (!rawScene || typeof rawScene !== "object") return null;

  const collections = (Array.isArray(rawScene.collections) ? rawScene.collections : []).map((c) =>
    typeof c === "string" ? { name: c } : c
  );

  const objects = Array.isArray(rawScene.objects) ? rawScene.objects : [];
  const cameras = Array.isArray(rawScene.cameras) ? rawScene.cameras : [];
  const lights = Array.isArray(rawScene.lights) ? rawScene.lights : [];
  const markers = Array.isArray(rawScene.timeline_markers) ? rawScene.timeline_markers : [];

  const materialMap = new Map();
  for (const obj of objects) {
    for (const mat of obj.materials || []) {
      if (!mat || !mat.name) continue;
      if (!materialMap.has(mat.name)) {
        materialMap.set(mat.name, {
          name: mat.name,
          value_nodes: Array.isArray(mat.value_nodes) ? mat.value_nodes : [],
          owners: [obj.name],
        });
      } else {
        const entry = materialMap.get(mat.name);
        if (!entry.owners.includes(obj.name)) entry.owners.push(obj.name);
        if (entry.value_nodes.length === 0 && Array.isArray(mat.value_nodes)) {
          entry.value_nodes = mat.value_nodes;
        }
      }
    }
  }

  return {
    ...rawScene,
    collections,
    objects,
    cameras,
    lights,
    timeline_markers: markers,
    materials: Array.from(materialMap.values()),
  };
}

class StudioStore {
  constructor() {
    this.listeners = new Set();
    this.state = {
      activeProject: "gemini_study_v2",
      projects: [],
      project: null,
      blender: {
        connected: false,
        host: "127.0.0.1",
        port: 9876,
        filepath: "",
        active_scene: "",
        active_camera: null,
        current_frame: null,
        dirty: false,
        error: "Not connected",
      },
      sceneInfo: null,
      beatsDoc: null,
      modulesDoc: null,
      catalog: [],
      catalogByType: {},
      assets: {
        preview_mp4: 0,
        final_mp4: 0,
        contact_sheet: 0,
        blend_file: 0,
        studio_renders: [],
      },
      freshness: {
        stale: false,
        reasons: [],
        beats_dirty_map: {},
        last_rendered_beats: {},
      },
      activeJob: null,
      lastFinishedJob: null,
      jobHistory: [],
      selectedBeatId: null,
      selectedModuleId: null,
      selectedSceneTarget: null,
      modulesFormDirty: false,
      beatsFormDirty: false,
      activeStageTab: "beat_still",
      latestStageAssetUrl: null,
      latestStageAssetMode: null,
      latestStageAssetBeatId: null,
      stageCacheBust: Date.now(),
      playheadFrame: 1,
      quickRenderResult: null,
      errorBanner: null,
      sseConnected: false,
    };
  }

  isReady() {
    return Boolean(this.state.project && this.state.modulesDoc && this.state.beatsDoc);
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify(reason = "update") {
    if (typeof document !== "undefined" && document.body) {
      document.body.dataset.studioReady = this.isReady() ? "true" : "false";
      document.body.dataset.studioSse = this.state.sseConnected ? "connected" : "connecting";
    }
    for (const fn of this.listeners) {
      fn(this.state, reason);
    }
  }

  setError(title, message) {
    this.state.errorBanner = { title: title || "Error", message: String(message || "Unknown error") };
    this.notify("error");
  }

  clearError() {
    if (!this.state.errorBanner) return;
    this.state.errorBanner = null;
    this.notify("error");
  }

  applyFullState(payload, { preserveSelection = true } = {}) {
    if (!payload || typeof payload !== "object") return;
    const s = this.state;

    const incomingProject = payload.project?.id || payload.active_project || s.activeProject;
    const sameProject = incomingProject === s.activeProject;

    if (payload.project?.id) s.activeProject = payload.project.id;
    else if (payload.active_project) s.activeProject = payload.active_project;

    if (Array.isArray(payload.projects)) s.projects = payload.projects;
    if (payload.project) s.project = payload.project;
    if (payload.blender) s.blender = payload.blender;
    if (payload.scene_info !== undefined) {
      s.sceneInfo = normalizeSceneInfo(payload.scene_info);
    }
    if (payload.beats_doc) s.beatsDoc = payload.beats_doc;
    if (payload.modules_doc && (!s.modulesFormDirty || !sameProject || !s.modulesDoc)) {
      s.modulesDoc = payload.modules_doc;
    }
    if (Array.isArray(payload.catalog)) {
      s.catalog = payload.catalog;
      s.catalogByType = Object.fromEntries(payload.catalog.map((c) => [c.type, c]));
    }
    if (payload.assets) s.assets = payload.assets;
    if (payload.freshness) s.freshness = payload.freshness;

    if (payload.active_job !== undefined) {
      s.activeJob = payload.active_job;
    } else if (payload.job && payload.job.running) {
      s.activeJob = payload.job;
    }

    if (Array.isArray(payload.job_history)) {
      s.jobHistory = payload.job_history;
      if (!s.activeJob && !s.lastFinishedJob && s.jobHistory.length > 0) {
        s.lastFinishedJob = null; // On clean idle page load, show Idle unless job finished in session
      }
    }

    // Reconcile selected beat
    const beats = s.beatsDoc?.beats || [];
    if (!preserveSelection || !beats.some((b) => b.id === s.selectedBeatId)) {
      s.selectedBeatId = beats[0]?.id || null;
      if (beats[0]) s.playheadFrame = beats[0].preview_frame || beats[0].frame_start || 1;
    }
    if (s.latestStageAssetBeatId && s.selectedBeatId && s.latestStageAssetBeatId !== s.selectedBeatId) {
      s.latestStageAssetUrl = null;
      s.latestStageAssetMode = null;
      s.latestStageAssetBeatId = null;
    }

    // Reconcile selected module
    const mods = s.modulesDoc?.modules || [];
    if (!preserveSelection || !mods.some((m) => m.id === s.selectedModuleId)) {
      s.selectedModuleId = mods[0]?.id || null;
    }

    this.notify("state");
  }
}

export const store = new StudioStore();
