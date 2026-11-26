import { api } from "./api.js";
import { escHtml, inferBeatIdFromAssetUrl, store } from "./store.js";

const TAB_LABELS = {
  viewport: "Viewport View",
  beat_still: "Still View",
  eevee: "EEVEE View",
  cycles_final: "Final View",
  contact_sheet: "Contact Sheet",
};

function findBestRenderAsset(state, tab, beat) {
  const assets = state.assets || {};
  const studioRenders = Array.isArray(assets.studio_renders) ? assets.studio_renders : [];
  const project = state.project || {};
  const freshness = state.freshness || {};
  const lastRenderedBeats = freshness.last_rendered_beats || {};

  const latestMatchesBeat =
    !state.latestStageAssetBeatId || !beat || state.latestStageAssetBeatId === beat.id;

  if (tab === "viewport") {
    if (state.latestStageAssetMode === "viewport" && state.latestStageAssetUrl && latestMatchesBeat) {
      return { kind: "image", url: state.latestStageAssetUrl, label: state.latestStageAssetUrl };
    }
    if (beat) {
      const beatViewport = studioRenders.find((r) => r.name === `viewport_${beat.id}.png`);
      if (beatViewport) return { kind: "image", url: beatViewport.url, label: beatViewport.name };
      return null;
    }
    const anyViewport = studioRenders.find((r) => r.name.startsWith("viewport_") && r.name.endsWith(".png"));
    if (anyViewport) return { kind: "image", url: anyViewport.url, label: anyViewport.name };
    return null;
  }

  if (tab === "beat_still") {
    if (state.latestStageAssetMode === "beat_still" && state.latestStageAssetUrl && latestMatchesBeat) {
      return { kind: "image", url: state.latestStageAssetUrl, label: state.latestStageAssetUrl };
    }
    if (beat) {
      if (lastRenderedBeats[beat.id]) {
        const entries = Object.values(lastRenderedBeats[beat.id]).sort((a, b) =>
          String(b?.rendered_at || "").localeCompare(String(a?.rendered_at || ""))
        );
        const match = entries.find(
          (e) =>
            e?.mode === "beat_still" &&
            e?.url &&
            studioRenders.some((r) => r.url === e.url || e.url.endsWith(`/${r.name}`))
        );
        if (match) {
          return { kind: "image", url: match.url, label: match.url.split("/").pop() };
        }
      }
      const beatMatch = studioRenders.find(
        (r) =>
          (r.name.startsWith(`beat_${beat.id}_`) || r.name === `beat_${beat.id}.png`) &&
          r.name.endsWith(".png")
      );
      if (beatMatch) return { kind: "image", url: beatMatch.url, label: beatMatch.name };
      return null;
    }
    const anyBeatStill = studioRenders.find((r) => r.name.startsWith("beat_") && r.name.endsWith(".png"));
    if (anyBeatStill) return { kind: "image", url: anyBeatStill.url, label: anyBeatStill.name };
    const anyPng = studioRenders.find((r) => r.name.endsWith(".png"));
    if (anyPng) return { kind: "image", url: anyPng.url, label: anyPng.name };
    return null;
  }

  if (tab === "eevee") {
    if (state.latestStageAssetMode === "eevee" && state.latestStageAssetUrl && latestMatchesBeat) {
      return { kind: "video", url: state.latestStageAssetUrl, label: state.latestStageAssetUrl };
    }
    if (beat) {
      const beatEevee = studioRenders.find((r) => r.name === `beat_${beat.id}_eevee.mp4`);
      if (beatEevee) return { kind: "video", url: beatEevee.url, label: beatEevee.name };
    }
    const studioEevee = studioRenders.find(
      (r) =>
        r.name === "preview_eevee.mp4" ||
        ((!beat || !r.name.startsWith("beat_")) && r.name.endsWith("_eevee.mp4"))
    );
    if (studioEevee) return { kind: "video", url: studioEevee.url, label: studioEevee.name };
    if (assets.preview_mp4 > 0 && project.preview_mp4_url) {
      return { kind: "video", url: project.preview_mp4_url, label: project.preview_mp4_url.split("/").pop() };
    }
    return null;
  }

  if (tab === "cycles_final") {
    if (state.latestStageAssetMode === "cycles_final" && state.latestStageAssetUrl && latestMatchesBeat) {
      return { kind: "video", url: state.latestStageAssetUrl, label: state.latestStageAssetUrl };
    }
    if (beat) {
      const beatFinal = studioRenders.find((r) => r.name === `beat_${beat.id}_cycles_final.mp4`);
      if (beatFinal) return { kind: "video", url: beatFinal.url, label: beatFinal.name };
    }
    const studioFinal = studioRenders.find(
      (r) =>
        r.name === "final_cycles.mp4" ||
        ((!beat || !r.name.startsWith("beat_")) && r.name.endsWith("_cycles_final.mp4"))
    );
    if (studioFinal) return { kind: "video", url: studioFinal.url, label: studioFinal.name };
    if (assets.final_mp4 > 0 && project.final_mp4_url) {
      return { kind: "video", url: project.final_mp4_url, label: project.final_mp4_url.split("/").pop() };
    }
    return null;
  }

  if (tab === "contact_sheet") {
    const studioSheet = studioRenders.find((r) => r.name.includes("contact_sheet") && r.name.endsWith(".png"));
    if (studioSheet) return { kind: "image", url: studioSheet.url, label: studioSheet.name };
    if (assets.contact_sheet > 0 && project.contact_sheet_url) {
      return { kind: "image", url: project.contact_sheet_url, label: project.contact_sheet_url.split("/").pop() };
    }
    return null;
  }

  return null;
}

export function initStagePanel() {
  const tabBtns = Array.from(document.querySelectorAll("[data-stage-tab]"));
  const elMediaHost = document.getElementById("stageMediaHost");
  const elCtxMode = document.getElementById("ctxMode");
  const elCtxBeat = document.getElementById("ctxBeat");
  const elCtxFrame = document.getElementById("ctxFrame");
  const elCtxCamera = document.getElementById("ctxCamera");
  const elCtxArtifact = document.getElementById("ctxArtifact");
  const elStalenessBadge = document.getElementById("stalenessBadge");
  const elStalenessReasons = document.getElementById("stalenessReasons");

  const elOverlayLeft = document.getElementById("stageOverlayLeft");
  const elOverlayRight = document.getElementById("stageOverlayRight");

  const selQuality = document.getElementById("quickQuality");
  const selEngine = document.getElementById("quickEngine");
  const chkForce = document.getElementById("quickForce");

  const btnQuickRender = document.getElementById("btnQuickRender");
  const btnBeatStill = document.getElementById("btnRenderBeatStill");
  const btnViewportSnapshot = document.getElementById("btnViewportSnapshot");
  const btnAllStills = document.getElementById("btnRenderAllStills");
  const btnEevee = document.getElementById("btnRenderEevee");
  const btnFinal = document.getElementById("btnRenderFinal");

  const elQuickEngineReason = document.getElementById("quickEngineReason");
  const elCleanDirtySummary = document.getElementById("cleanDirtySummary");

  let renderedMediaKey = "";

  tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      store.state.activeStageTab = btn.dataset.stageTab;
      store.notify("stage_tab");
    });
  });

  function currentBeat(state) {
    const beats = state.beatsDoc?.beats || [];
    return beats.find((b) => b.id === state.selectedBeatId) || beats[0] || null;
  }

  btnQuickRender.addEventListener("click", async () => {
    if (!store.isReady()) return;
    store.clearError();
    const beat = currentBeat(store.state);
    try {
      const res = await api.renderQuick({
        project: store.state.activeProject,
        beat_id: beat ? beat.id : undefined,
        quality: selQuality.value,
        engine: selEngine.value,
        force: chkForce.checked,
      });
      store.state.quickRenderResult = res;
      if (res.skipped || res.cached) {
        store.state.lastFinishedJob = res.job || {
          id: "cached",
          kind: "render_quick",
          status: "skipped",
          skipped: true,
          cached: true,
          stage: "Quick render cached",
          progress: { current: 1, total: 1, unit: "beats", percent: 100 },
          logTail: [`Cached: skipped ${(res.skipped_beats || []).join(", ")}`],
        };
        store.state.activeJob = null;
        if (res.results?.[0]?.url) {
          store.state.activeStageTab = res.mode === "viewport" ? "viewport" : "beat_still";
          store.state.latestStageAssetMode = store.state.activeStageTab;
          store.state.latestStageAssetUrl = res.results[0].url;
          store.state.latestStageAssetBeatId =
            res.results[0].beat_id ||
            beat?.id ||
            inferBeatIdFromAssetUrl(res.results[0].url, store.state.beatsDoc?.beats) ||
            null;
          store.state.stageCacheBust = Date.now();
        }
      } else if (res.job) {
        store.state.activeJob = res.job;
      }
      store.notify("quick_render");
    } catch (err) {
      store.setError("Smart Quick Render Failed", err.message);
    }
  });

  btnBeatStill.addEventListener("click", async () => {
    if (!store.isReady()) return;
    store.clearError();
    const beat = currentBeat(store.state);
    const frame = beat?.preview_frame ?? beat?.frame_start ?? store.state.playheadFrame ?? 1;
    try {
      const res = await api.renderPreview({
        project: store.state.activeProject,
        mode: "beat_still",
        beat_id: beat ? beat.id : undefined,
        frame,
        camera: beat?.camera || undefined,
        quality: selQuality.value,
        engine: selEngine.value,
      });
      if (res.job) store.state.activeJob = res.job;
      store.notify("render_started");
    } catch (err) {
      store.setError("Beat Still Render Failed", err.message);
    }
  });

  btnViewportSnapshot.addEventListener("click", async () => {
    if (!store.isReady()) return;
    store.clearError();
    const beat = currentBeat(store.state);
    const frame = store.state.playheadFrame || beat?.preview_frame || beat?.frame_start || 1;
    btnViewportSnapshot.disabled = true;
    try {
      const res = await api.viewportPreview({
        project: store.state.activeProject,
        beat_id: beat ? beat.id : null,
        frame,
        camera: beat?.camera || null,
      });
      if (res.image_url) {
        store.state.activeStageTab = "viewport";
        store.state.latestStageAssetMode = "viewport";
        store.state.latestStageAssetUrl = res.image_url;
        store.state.latestStageAssetBeatId =
          beat?.id || inferBeatIdFromAssetUrl(res.image_url, store.state.beatsDoc?.beats) || null;
        store.state.stageCacheBust = Date.now();
      }
      const full = await api.getState(store.state.activeProject);
      store.applyFullState(full);
    } catch (err) {
      store.setError("Viewport Snapshot Failed", err.message);
    } finally {
      btnViewportSnapshot.disabled = !store.isReady();
    }
  });

  btnAllStills.addEventListener("click", async () => {
    if (!store.isReady()) return;
    store.clearError();
    try {
      const res = await api.renderStills({
        project: store.state.activeProject,
        quality: selQuality.value === "viewport" ? "lookdev" : selQuality.value,
        engine: selEngine.value === "auto" ? "cycles" : selEngine.value,
        force: chkForce.checked,
      });
      if (res.job) {
        if (res.skipped || res.cached) {
          store.state.lastFinishedJob = res.job;
          store.state.activeJob = null;
        } else {
          store.state.activeJob = res.job;
        }
      }
      store.notify("render_started");
    } catch (err) {
      store.setError("All Stills Render Failed", err.message);
    }
  });

  btnEevee.addEventListener("click", async () => {
    if (!store.isReady()) return;
    store.clearError();
    const beat = currentBeat(store.state);
    try {
      const res = await api.renderEevee({
        project: store.state.activeProject,
        beat_id: beat ? beat.id : undefined,
      });
      if (res.job) store.state.activeJob = res.job;
      store.notify("render_started");
    } catch (err) {
      store.setError("EEVEE Preview Failed", err.message);
    }
  });

  btnFinal.addEventListener("click", async () => {
    if (!store.isReady()) return;
    store.clearError();
    const beat = currentBeat(store.state);
    try {
      const res = await api.renderFinal({
        project: store.state.activeProject,
        beat_id: beat ? beat.id : undefined,
      });
      if (res.job) store.state.activeJob = res.job;
      store.notify("render_started");
    } catch (err) {
      store.setError("Cycles Final Render Failed", err.message);
    }
  });

  function render(state) {
    const hydrated = store.isReady();
    btnQuickRender.disabled = !hydrated;
    btnBeatStill.disabled = !hydrated;
    btnViewportSnapshot.disabled = !hydrated;
    btnAllStills.disabled = !hydrated;
    btnEevee.disabled = !hydrated;
    btnFinal.disabled = !hydrated;

    const tab = state.activeStageTab || "beat_still";
    tabBtns.forEach((btn) => {
      const isActive = btn.dataset.stageTab === tab;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-selected", String(isActive));
    });

    const beat = currentBeat(state);
    const fps = state.beatsDoc?.fps || 24;
    const frame = state.playheadFrame || beat?.preview_frame || beat?.frame_start || 1;
    const sec = (frame / fps).toFixed(2);

    elCtxMode.textContent = TAB_LABELS[tab] || tab;
    elCtxBeat.textContent = beat ? `${beat.title} (${beat.id})` : "None";
    elCtxFrame.textContent = `f${frame}`;
    elCtxCamera.textContent = beat?.camera || state.blender?.active_camera || "—";

    const activeCuesCount = (beat?.physics_cues || []).length;
    elOverlayLeft.textContent = `f${frame} · ${sec}s${beat ? ` · ${beat.id}` : ""}`;
    elOverlayRight.textContent = `${activeCuesCount} active cue${activeCuesCount === 1 ? "" : "s"}`;

    // Staleness Badge (NEVER contain the word "stale" anywhere when freshness.stale === false!)
    const fresh = state.freshness || {};
    if (fresh.stale) {
      elStalenessBadge.textContent = "Stale — Needs Sync/Render";
      elStalenessBadge.className = "pill staleness-badge is-stale";
      const reasons = Array.isArray(fresh.reasons) ? fresh.reasons : [];
      if (reasons.length > 0) {
        elStalenessReasons.textContent = `Pending reasons: ${reasons.join(" · ")}`;
        elStalenessReasons.classList.remove("hidden");
      } else {
        elStalenessReasons.classList.add("hidden");
      }
    } else {
      elStalenessBadge.textContent = "Fresh · Up to date";
      elStalenessBadge.className = "pill staleness-badge is-fresh";
      elStalenessReasons.classList.add("hidden");
      elStalenessReasons.textContent = "";
    }

    // Clean/Dirty summary
    const beats = state.beatsDoc?.beats || [];
    const dirtyMap = fresh.beats_dirty_map || {};
    const dirtyCount = beats.filter((b) => dirtyMap[b.id] !== false).length;
    const cleanCount = beats.length - dirtyCount;
    elCleanDirtySummary.textContent = `${cleanCount} clean · ${dirtyCount} dirty`;

    if (state.quickRenderResult?.auto_engine) {
      const ae = state.quickRenderResult.auto_engine;
      const skippedCount = (state.quickRenderResult.skipped_beats || []).length;
      const dirtyUsed = (state.quickRenderResult.dirty_beats || []).length;
      elQuickEngineReason.textContent = `${ae.blender_engine}: ${ae.reason} (${dirtyUsed} rendered, ${skippedCount} cached)`;
    } else {
      elQuickEngineReason.textContent = "Smart engine ready (auto selects EEVEE vs Cycles Metal GPU)";
    }

    // Verified Stage Media (never emit <img src=""> or unverified URLs)
    const asset = findBestRenderAsset(state, tab, beat);
    if (!asset) {
      elCtxArtifact.textContent = "None rendered";
      if (renderedMediaKey !== "placeholder") {
        renderedMediaKey = "placeholder";
        elMediaHost.innerHTML = `<div id="stagePlaceholder" class="stage-placeholder">
          <div class="placeholder-title">No artifact rendered for ${escHtml(TAB_LABELS[tab] || tab)} yet</div>
          <div class="placeholder-sub">Use Smart Quick Render, Render Beat Still, or Viewport Snapshot below to generate an image.</div>
        </div>`;
      }
      return;
    }

    elCtxArtifact.textContent = asset.label;
    const bustUrl = `${asset.url}${asset.url.includes("?") ? "&" : "?"}t=${state.stageCacheBust || 1}`;
    const key = `${asset.kind}:${bustUrl}`;
    if (renderedMediaKey !== key) {
      renderedMediaKey = key;
      if (asset.kind === "video") {
        elMediaHost.innerHTML = `<video id="stageVideo" controls playsinline preload="metadata" src="${escHtml(bustUrl)}"></video>`;
      } else {
        elMediaHost.innerHTML = `<img id="stageImage" src="${escHtml(bustUrl)}" alt="${escHtml(TAB_LABELS[tab] || "Stage Render")}" />`;
      }
    }
  }

  store.subscribe(render);
  return { render };
}
