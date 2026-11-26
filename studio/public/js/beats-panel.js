import { api } from "./api.js";
import { escHtml, store } from "./store.js";

function numOr(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function intOr(val, fallback) {
  const n = Math.round(Number(val));
  return Number.isFinite(n) ? n : fallback;
}

function uniqueBeatId(baseId, existingBeats) {
  const used = new Set(existingBeats.map((b) => b.id));
  const stem = String(baseId || "beat").replace(/[^a-zA-Z0-9_.-]+/g, "_");
  if (!used.has(stem)) return stem;
  let i = 1;
  while (used.has(`${stem}_${i}`)) i += 1;
  return `${stem}_${i}`;
}

export function initBeatsPanel() {
  const elTimelineMeta = document.getElementById("timelineMeta");
  const elTimelineBeatsLane = document.getElementById("timelineBeatsLane");
  const elTimelineCuesLane = document.getElementById("timelineCuesLane");
  const elPlayheadLine = document.getElementById("timelinePlayhead");
  const elPlayheadScrubber = document.getElementById("playheadScrubber");
  const elPlayheadReadout = document.getElementById("playheadReadout");

  const elBeatList = document.getElementById("beatList");
  const elBeatEmptyState = document.getElementById("beatEmptyState");
  const elBeatForm = document.getElementById("beatEditorForm");
  const elBeatHeading = document.getElementById("beatEditorHeading");
  const elCuesContainer = document.getElementById("beatCuesContainer");
  const elCameraDatalist = document.getElementById("sceneCameraOptions");

  const btnAddBeat = document.getElementById("btnAddBeat");
  const btnSaveBeats = document.getElementById("btnSaveBeats");
  const btnSyncBeats = document.getElementById("btnSyncBeats");
  const btnAddCue = document.getElementById("btnAddCue");
  const btnJumpFrame = document.getElementById("btnJumpFrame");
  const btnPullCamera = document.getElementById("btnPullCamera");
  const btnPushCamera = document.getElementById("btnPushCamera");

  // Form inputs
  const inpTitle = document.getElementById("beatTitle");
  const inpNotes = document.getElementById("beatNotes");
  const inpFrameStart = document.getElementById("beatFrameStart");
  const inpFrameEnd = document.getElementById("beatFrameEnd");
  const inpPreviewFrame = document.getElementById("beatPreviewFrame");
  const inpCamera = document.getElementById("beatCamera");
  const inpLensStart = document.getElementById("beatLensStart");
  const inpLensEnd = document.getElementById("beatLensEnd");
  const inpFstop = document.getElementById("beatFstop");
  const selInterp = document.getElementById("beatInterpolation");
  const inpTargetObj = document.getElementById("beatTargetObject");
  const inpFocusObj = document.getElementById("beatFocusObject");

  const vecInputs = Array.from(elBeatForm.querySelectorAll("[data-vec]"));

  let loadedProject = null;
  let loadedBeatId = null;
  let formDirty = false;
  let draftCues = [];
  let beatListRenderedSig = "";
  let tlBeatsRenderedSig = "";
  let tlCuesRenderedSig = "";

  function setFormDirty(dirty) {
    formDirty = Boolean(dirty);
    store.state.beatsFormDirty = formDirty;
  }

  elBeatForm.addEventListener("input", () => {
    setFormDirty(true);
  });
  elBeatForm.addEventListener("change", () => {
    setFormDirty(true);
  });

  function currentBeats(state = store.state) {
    return Array.isArray(state.beatsDoc?.beats) ? state.beatsDoc.beats : [];
  }

  function currentBeat(state = store.state) {
    const beats = currentBeats(state);
    return beats.find((b) => b.id === state.selectedBeatId) || beats[0] || null;
  }

  function populateFormFromBeat(beat) {
    if (!beat) {
      elBeatForm.classList.add("hidden");
      elBeatEmptyState.classList.remove("hidden");
      btnSaveBeats.disabled = true;
      btnAddCue.disabled = true;
      elBeatHeading.textContent = "No Beat Selected";
      draftCues = [];
      renderCuesList();
      return;
    }

    const hydrated = store.isReady();
    elBeatEmptyState.classList.add("hidden");
    elBeatForm.classList.remove("hidden");
    btnSaveBeats.disabled = !hydrated;
    btnAddCue.disabled = !hydrated;
    elBeatHeading.textContent = `Beat: ${beat.title} (${beat.id})`;

    const cm = beat.camera_motion || {};
    inpTitle.value = beat.title || "";
    inpNotes.value = beat.notes || "";
    inpFrameStart.value = String(beat.frame_start ?? 1);
    inpFrameEnd.value = String(beat.frame_end ?? 24);
    inpPreviewFrame.value = String(beat.preview_frame ?? beat.frame_start ?? 1);
    inpCamera.value = beat.camera || "Cam_01";
    inpLensStart.value = String(cm.lens_start_mm ?? 42);
    inpLensEnd.value = String(cm.lens_end_mm ?? cm.lens_start_mm ?? 42);
    inpFstop.value = String(cm.fstop ?? 2.8);
    selInterp.value = beat.interpolation || "BEZIER";
    inpTargetObj.value = cm.target_object || `Tgt_${beat.camera || "Cam_01"}`;
    inpFocusObj.value = cm.focus_object || `Focus_${beat.camera || "Cam_01"}`;

    for (const el of vecInputs) {
      const [key, idxStr] = el.dataset.vec.split(".");
      const idx = Number(idxStr);
      const arr = Array.isArray(cm[key]) ? cm[key] : [0, 0, 0];
      el.value = String(arr[idx] ?? 0);
    }

    draftCues = structuredClone(Array.isArray(beat.physics_cues) ? beat.physics_cues : []);
    renderCuesList();
    setFormDirty(false);
  }

  function readVec(key, fallback = [0, 0, 0]) {
    const out = [...fallback];
    for (const el of vecInputs) {
      const [k, idxStr] = el.dataset.vec.split(".");
      if (k === key) {
        out[Number(idxStr)] = numOr(el.value, fallback[Number(idxStr)] ?? 0);
      }
    }
    return out;
  }

  function readCuesFromDom() {
    const loadedMods = store.state.modulesDoc?.modules;
    const knownModIds = Array.isArray(loadedMods) ? new Set(loadedMods.map((m) => m.id)) : null;
    const cards = Array.from(elCuesContainer.querySelectorAll("[data-cue-index]"));
    return cards.map((card, i) => {
      const existing = draftCues[i] || {};
      const modSel = card.querySelector("[data-cue-field='module_id']");
      const nameInp = card.querySelector("[data-cue-field='cue_name']");
      const startInp = card.querySelector("[data-cue-field='frame_start']");
      const endInp = card.querySelector("[data-cue-field='frame_end']");
      const intStartInp = card.querySelector("[data-cue-field='intensity_start']");
      const intEndInp = card.querySelector("[data-cue-field='intensity_end']");
      const easingSel = card.querySelector("[data-cue-field='easing']");

      const rawModId = (modSel ? modSel.value : existing.module_id || "").trim();
      const moduleId = knownModIds && rawModId && !knownModIds.has(rawModId) ? "" : rawModId;
      const cueName = (nameInp ? nameInp.value.trim() : existing.cue_name) || rawModId || "cue";

      return {
        module_id: moduleId,
        cue_name: cueName,
        frame_start: intOr(startInp?.value, existing.frame_start ?? 1),
        frame_end: intOr(endInp?.value, existing.frame_end ?? 12),
        intensity_start: numOr(intStartInp?.value, existing.intensity_start ?? 0),
        intensity_end: numOr(intEndInp?.value, existing.intensity_end ?? 1),
        easing: easingSel ? easingSel.value : existing.easing || "BEZIER",
      };
    });
  }

  function renderCuesList() {
    const mods = store.state.modulesDoc?.modules || [];
    if (draftCues.length === 0) {
      elCuesContainer.innerHTML = `<div class="mono-meta">No physics/behavior cues attached to this beat.</div>`;
      return;
    }

    elCuesContainer.innerHTML = draftCues
      .map((cue, idx) => {
        const modOptions = [
          `<option value="">(Custom cue)</option>`,
          ...mods.map(
            (m) =>
              `<option value="${escHtml(m.id)}" ${m.id === cue.module_id ? "selected" : ""}>${escHtml(m.label || m.id)} (${escHtml(m.id)})</option>`
          ),
        ].join("");

        return `<div class="cue-card" data-cue-index="${idx}">
          <div class="cue-card-grid">
            <label class="field">
              <span>Module</span>
              <select data-cue-field="module_id">${modOptions}</select>
            </label>
            <label class="field">
              <span>Cue Name</span>
              <input type="text" data-cue-field="cue_name" value="${escHtml(cue.cue_name || "")}" />
            </label>
            <label class="field">
              <span>Cue Start</span>
              <input type="number" min="1" step="1" data-cue-field="frame_start" value="${escHtml(cue.frame_start ?? 1)}" />
            </label>
            <label class="field">
              <span>Cue End</span>
              <input type="number" min="1" step="1" data-cue-field="frame_end" value="${escHtml(cue.frame_end ?? 12)}" />
            </label>
            <label class="field">
              <span>Intensity Start</span>
              <input type="number" min="0" max="100" step="0.1" data-cue-field="intensity_start" value="${escHtml(cue.intensity_start ?? 0)}" />
            </label>
            <label class="field">
              <span>Intensity End</span>
              <input type="number" min="0" max="100" step="0.1" data-cue-field="intensity_end" value="${escHtml(cue.intensity_end ?? 1)}" />
            </label>
            <label class="field">
              <span>Easing</span>
              <select data-cue-field="easing">
                ${["BEZIER", "LINEAR", "CONSTANT", "EASE_IN_OUT"]
                  .map((e) => `<option value="${e}" ${cue.easing === e ? "selected" : ""}>${e}</option>`)
                  .join("")}
              </select>
            </label>
            <div class="field" style="justify-content: flex-end;">
              <button type="button" class="btn btn-mini btn-danger" data-remove-cue="${idx}">Remove Cue</button>
            </div>
          </div>
        </div>`;
      })
      .join("");
  }

  elCuesContainer.addEventListener("click", (e) => {
    const rmBtn = e.target.closest("[data-remove-cue]");
    if (!rmBtn) return;
    const idx = Number(rmBtn.dataset.removeCue);
    draftCues = readCuesFromDom();
    draftCues.splice(idx, 1);
    setFormDirty(true);
    renderCuesList();
  });

  elCuesContainer.addEventListener("change", () => {
    draftCues = readCuesFromDom();
    setFormDirty(true);
  });

  btnAddCue.addEventListener("click", () => {
    if (!store.state.project || !store.state.beatsDoc) return;
    const beat = currentBeat();
    if (!beat) return;
    draftCues = readCuesFromDom();
    const mods = store.state.modulesDoc?.modules || [];
    const defaultMod = mods.find((m) => m.enabled !== false) || mods[0] || null;
    const fStart = intOr(inpFrameStart.value, beat.frame_start ?? 1);
    const fEnd = Math.max(fStart, intOr(inpFrameEnd.value, beat.frame_end ?? fStart + 12));
    draftCues.push({
      module_id: defaultMod ? defaultMod.id : "",
      cue_name: defaultMod ? `cue_${defaultMod.id}` : `cue_${beat.id}_${draftCues.length + 1}`,
      frame_start: fStart,
      frame_end: fEnd,
      intensity_start: 0,
      intensity_end: 1,
      easing: "BEZIER",
    });
    setFormDirty(true);
    renderCuesList();
  });

  async function persistBeatsDoc(nextDoc, { selectBeatId = null, resetForm = true } = {}) {
    const saved = await api.putBeats(store.state.activeProject, nextDoc);
    if (saved.beats_doc) store.state.beatsDoc = saved.beats_doc;
    if (saved.freshness) store.state.freshness = saved.freshness;
    if (selectBeatId) {
      if (store.state.selectedBeatId !== selectBeatId && store.state.latestStageAssetBeatId !== selectBeatId) {
        store.state.latestStageAssetUrl = null;
        store.state.latestStageAssetMode = null;
        store.state.latestStageAssetBeatId = null;
      }
      store.state.selectedBeatId = selectBeatId;
    }
    if (resetForm) {
      setFormDirty(false);
      loadedBeatId = null; // trigger reload from persisted beat
    }
    store.notify("beats_saved");
    return saved;
  }

  let beatMutationChain = Promise.resolve();

  function enqueueBeatMutation(taskFn) {
    const targetProject = store.state.activeProject;
    const run = beatMutationChain.then(
      async () => {
        if (store.state.activeProject !== targetProject) return;
        return taskFn();
      },
      async () => {
        if (store.state.activeProject !== targetProject) return;
        return taskFn();
      },
    );
    beatMutationChain = run.catch(() => {});
    return run;
  }

  btnAddBeat.addEventListener("click", () => {
    return enqueueBeatMutation(async () => {
      if (!store.state.project || !store.state.beatsDoc) return;
      store.clearError();
      const doc = structuredClone(store.state.beatsDoc);
      const beats = Array.isArray(doc.beats) ? doc.beats : [];
      const last = beats[beats.length - 1] || null;
      const nextStart = last ? (last.frame_end || 1) + 1 : 1;
      const nextEnd = nextStart + 23;
      const newId = uniqueBeatId(`beat_${String(beats.length + 1).padStart(2, "0")}`, beats);
      const camName = last?.camera || store.state.sceneInfo?.cameras?.[0]?.name || "Cam_01";
      const baseLoc = last?.camera_motion?.end_loc || [0, -2.2, 0.5];
      const baseTgt = last?.camera_motion?.target_end || [0, 0, 0.25];
      const newBeat = {
        id: newId,
        order: beats.length,
        title: `New Beat ${beats.length + 1}`,
        notes: "",
        frame_start: nextStart,
        frame_end: nextEnd,
        preview_frame: Math.round((nextStart + nextEnd) / 2),
        camera: camName,
        interpolation: "BEZIER",
        camera_motion: {
          start_loc: [...baseLoc],
          end_loc: [...baseLoc],
          target_start: [...baseTgt],
          target_end: [...baseTgt],
          focus_start: [...baseTgt],
          focus_end: [...baseTgt],
          lens_start_mm: last?.camera_motion?.lens_end_mm || 42,
          lens_end_mm: last?.camera_motion?.lens_end_mm || 42,
          fstop: last?.camera_motion?.fstop || 2.8,
          target_object: `Tgt_${camName}`,
          focus_object: `Focus_${camName}`,
          keyframes: [],
        },
        physics_cues: [],
      };
      beats.push(newBeat);
      beats.forEach((b, i) => {
        b.order = i;
      });
      doc.beats = beats;
      doc.frame_end = Math.max(doc.frame_end || 1, nextEnd);

      btnAddBeat.disabled = true;
      try {
        await persistBeatsDoc(doc, { selectBeatId: newBeat.id });
      } catch (err) {
        store.setError("Add Beat Failed", err.message);
      } finally {
        btnAddBeat.disabled = !store.isReady();
      }
    });
  });

  function duplicateBeat(beatId) {
    return enqueueBeatMutation(async () => {
      if (!store.state.project || !store.state.beatsDoc) return;
      store.clearError();
      const doc = structuredClone(store.state.beatsDoc);
      if (!doc) return;
      const idx = doc.beats.findIndex((b) => b.id === beatId);
      if (idx < 0) return;
      const src = doc.beats[idx];
      const clone = structuredClone(src);
      clone.id = uniqueBeatId(`${src.id}_copy`, doc.beats);
      clone.title = `${src.title} (Copy)`;
      doc.beats.splice(idx + 1, 0, clone);
      doc.beats.forEach((b, i) => {
        b.order = i;
      });
      try {
        await persistBeatsDoc(doc, { selectBeatId: clone.id });
      } catch (err) {
        store.setError("Duplicate Beat Failed", err.message);
      }
    });
  }

  function moveBeat(beatId, delta) {
    return enqueueBeatMutation(async () => {
      if (!store.state.project || !store.state.beatsDoc) return;
      store.clearError();
      const doc = structuredClone(store.state.beatsDoc);
      if (!doc) return;
      const idx = doc.beats.findIndex((b) => b.id === beatId);
      const targetIdx = idx + delta;
      if (idx < 0 || targetIdx < 0 || targetIdx >= doc.beats.length) return;
      const [moved] = doc.beats.splice(idx, 1);
      doc.beats.splice(targetIdx, 0, moved);
      doc.beats.forEach((b, i) => {
        b.order = i;
      });
      try {
        await persistBeatsDoc(doc, { selectBeatId: moved.id });
      } catch (err) {
        store.setError("Reorder Beat Failed", err.message);
      }
    });
  }

  function deleteBeat(beatId) {
    return enqueueBeatMutation(async () => {
      if (!store.state.project || !store.state.beatsDoc) return;
      store.clearError();
      const doc = structuredClone(store.state.beatsDoc);
      if (!doc) return;
      const idx = doc.beats.findIndex((b) => b.id === beatId);
      if (idx < 0) return;
      doc.beats.splice(idx, 1);
      doc.beats.forEach((b, i) => {
        b.order = i;
      });
      const nextSelected = doc.beats[Math.min(idx, doc.beats.length - 1)]?.id || null;
      try {
        await persistBeatsDoc(doc, { selectBeatId: nextSelected });
      } catch (err) {
        store.setError("Delete Beat Failed", err.message);
      }
    });
  }

  elBeatList.addEventListener("click", (e) => {
    const item = e.target.closest("[data-beat-id]");
    if (!item) return;
    const beatId = item.dataset.beatId;

    const actionBtn = e.target.closest("[data-beat-action]");
    if (actionBtn) {
      e.stopPropagation();
      const act = actionBtn.dataset.beatAction;
      if (act === "up") moveBeat(beatId, -1);
      else if (act === "down") moveBeat(beatId, 1);
      else if (act === "duplicate") duplicateBeat(beatId);
      else if (act === "delete") deleteBeat(beatId);
      return;
    }

    if (store.state.selectedBeatId !== beatId) {
      store.state.selectedBeatId = beatId;
      if (store.state.latestStageAssetBeatId !== beatId) {
        store.state.latestStageAssetUrl = null;
        store.state.latestStageAssetMode = null;
        store.state.latestStageAssetBeatId = null;
      }
      const beat = currentBeats().find((b) => b.id === beatId);
      if (beat) store.state.playheadFrame = beat.preview_frame || beat.frame_start || 1;
      setFormDirty(false);
      store.notify("beat_selected");
    }
  });

  btnSaveBeats.addEventListener("click", async () => {
    if (!store.state.project || !store.state.beatsDoc) return;
    store.clearError();
    const beat = currentBeat();
    if (!beat) return;

    const title = inpTitle.value.trim();
    const camera = inpCamera.value.trim();
    const frameStart = Number(inpFrameStart.value);
    const frameEnd = Number(inpFrameEnd.value);
    const rawPreview = Number(inpPreviewFrame.value);
    const lensStart = Number(inpLensStart.value);
    const lensEnd = Number(inpLensEnd.value);
    const fstop = Number(inpFstop.value);

    // Client-side validation preserves all DOM form inputs intact on failure
    if (!title) {
      store.setError("Validation Error", "Beat title cannot be empty.");
      return;
    }
    if (!camera) {
      store.setError("Validation Error", "Camera name cannot be empty.");
      return;
    }
    if (!Number.isInteger(frameStart) || frameStart < 1) {
      store.setError("Validation Error", "frame_start must be an integer >= 1.");
      return;
    }
    if (!Number.isInteger(frameEnd) || frameEnd < frameStart) {
      store.setError("Validation Error", `Invalid frame range: frame_end (${frameEnd}) must be >= frame_start (${frameStart}).`);
      return;
    }
    if (!Number.isFinite(lensStart) || lensStart < 8 || lensStart > 300 || !Number.isFinite(lensEnd) || lensEnd < 8 || lensEnd > 300) {
      store.setError("Validation Error", "Lens focal length must be between 8mm and 300mm.");
      return;
    }
    if (!Number.isFinite(fstop) || fstop < 0.7 || fstop > 32) {
      store.setError("Validation Error", "Aperture f-stop must be between 0.7 and 32.");
      return;
    }

    const previewFrame =
      Number.isInteger(rawPreview) && rawPreview >= frameStart && rawPreview <= frameEnd
        ? rawPreview
        : Math.round((frameStart + frameEnd) / 2);
    inpPreviewFrame.value = String(previewFrame);

    const cues = readCuesFromDom();
    const doc = structuredClone(store.state.beatsDoc);
    const idx = doc.beats.findIndex((b) => b.id === beat.id);
    if (idx < 0) return;

    const prevCm = doc.beats[idx].camera_motion || {};
    const startLoc = readVec("start_loc", prevCm.start_loc || [0, -2, 0.5]);
    const endLoc = readVec("end_loc", prevCm.end_loc || startLoc);
    const targetStart = readVec("target_start", prevCm.target_start || [0, 0, 0.2]);
    const targetEnd = readVec("target_end", prevCm.target_end || targetStart);
    const focusStart = readVec("focus_start", prevCm.focus_start || targetStart);
    const focusEnd = readVec("focus_end", prevCm.focus_end || targetEnd);

    doc.beats[idx] = {
      ...doc.beats[idx],
      title,
      notes: inpNotes.value,
      frame_start: frameStart,
      frame_end: frameEnd,
      preview_frame: previewFrame,
      camera,
      interpolation: selInterp.value || "BEZIER",
      camera_motion: {
        ...prevCm,
        start_loc: startLoc,
        end_loc: endLoc,
        target_start: targetStart,
        target_end: targetEnd,
        focus_start: focusStart,
        focus_end: focusEnd,
        lens_start_mm: lensStart,
        lens_end_mm: lensEnd,
        fstop,
        target_object: inpTargetObj.value.trim() || `Tgt_${camera}`,
        focus_object: inpFocusObj.value.trim() || `Focus_${camera}`,
        keyframes: [],
      },
      physics_cues: cues,
    };
    doc.frame_end = Math.max(doc.frame_end || 1, frameEnd);

    btnSaveBeats.disabled = true;
    try {
      await persistBeatsDoc(doc, { selectBeatId: beat.id });
    } catch (err) {
      store.setError("Save Beats Failed", err.message);
    } finally {
      btnSaveBeats.disabled = !(store.isReady() && currentBeat());
    }
  });

  btnSyncBeats.addEventListener("click", async () => {
    if (!store.state.project || !store.state.beatsDoc) return;
    store.clearError();
    try {
      const res = await api.syncBeats(store.state.activeProject);
      if (res.job) store.state.activeJob = res.job;
      store.notify("sync_started");
    } catch (err) {
      store.setError("Sync to Blender Failed", err.message);
    }
  });

  btnJumpFrame.addEventListener("click", async () => {
    store.clearError();
    const beat = currentBeat();
    const frame = store.state.playheadFrame || beat?.preview_frame || beat?.frame_start || 1;
    try {
      await api.jumpBlender({
        project: store.state.activeProject,
        frame,
        camera: inpCamera.value.trim() || beat?.camera || null,
        beat_id: beat?.id || null,
      });
    } catch (err) {
      store.setError("Jump Frame Failed", err.message);
    }
  });

  btnPullCamera.addEventListener("click", async () => {
    store.clearError();
    const beat = currentBeat();
    try {
      const cam = await api.pullCamera({
        project: store.state.activeProject,
        camera: inpCamera.value.trim() || beat?.camera || null,
      });
      if (cam.camera) inpCamera.value = cam.camera;
      if (cam.lens_mm) inpLensStart.value = String(cam.lens_mm);
      if (cam.fstop) inpFstop.value = String(cam.fstop);
      if (cam.target_object) inpTargetObj.value = cam.target_object;
      if (cam.focus_object) inpFocusObj.value = cam.focus_object;
      const setVec = (prefix, vec) => {
        if (!Array.isArray(vec)) return;
        for (let i = 0; i < 3; i += 1) {
          const el = elBeatForm.querySelector(`[data-vec='${prefix}.${i}']`);
          if (el) el.value = String(Number(vec[i] ?? 0).toFixed(3));
        }
      };
      setVec("start_loc", cam.location || cam.camera_loc);
      setVec("target_start", cam.target_loc);
      setVec("focus_start", cam.focus_loc);
      setFormDirty(true);
    } catch (err) {
      store.setError("Pull Camera Failed", err.message);
    }
  });

  btnPushCamera.addEventListener("click", async () => {
    store.clearError();
    const beat = currentBeat();
    try {
      await api.pushCamera({
        project: store.state.activeProject,
        camera: inpCamera.value.trim() || beat?.camera || "Cam_01",
        frame: intOr(inpFrameStart.value, store.state.playheadFrame || 1),
        location: readVec("start_loc"),
        target_loc: readVec("target_start"),
        focus_loc: readVec("focus_start"),
        lens_mm: numOr(inpLensStart.value, 42),
        fstop: numOr(inpFstop.value, 2.8),
        target_object: inpTargetObj.value.trim() || undefined,
        focus_object: inpFocusObj.value.trim() || undefined,
      });
    } catch (err) {
      store.setError("Push Camera Failed", err.message);
    }
  });

  elPlayheadScrubber.addEventListener("input", () => {
    store.state.playheadFrame = intOr(elPlayheadScrubber.value, 1);
    store.notify("playhead");
  });

  elTimelineBeatsLane.addEventListener("click", (e) => {
    const blk = e.target.closest("[data-tl-beat-id]");
    if (blk) {
      const id = blk.dataset.tlBeatId;
      const beat = currentBeats().find((b) => b.id === id);
      if (store.state.selectedBeatId !== id) {
        if (store.state.latestStageAssetBeatId !== id) {
          store.state.latestStageAssetUrl = null;
          store.state.latestStageAssetMode = null;
          store.state.latestStageAssetBeatId = null;
        }
      }
      store.state.selectedBeatId = id;
      if (beat) store.state.playheadFrame = beat.preview_frame || beat.frame_start || 1;
      setFormDirty(false);
      store.notify("beat_selected");
      return;
    }
    const rect = elTimelineBeatsLane.getBoundingClientRect();
    if (rect.width > 0) {
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const doc = store.state.beatsDoc || { frame_start: 1, frame_end: 240 };
      const fStart = doc.frame_start || 1;
      const fEnd = Math.max(fStart, doc.frame_end || 240);
      store.state.playheadFrame = Math.round(fStart + ratio * (fEnd - fStart));
      store.notify("playhead");
    }
  });

  function render(state) {
    const doc = state.beatsDoc;
    const beats = currentBeats(state);
    const fps = doc?.fps || 24;
    const fStart = doc?.frame_start || 1;
    const maxBeatEnd = beats.reduce((acc, b) => Math.max(acc, b.frame_end || 1), 1);
    const fEnd = Math.max(fStart, doc?.frame_end || 240, maxBeatEnd);
    const span = Math.max(1, fEnd - fStart + 1);

    elTimelineMeta.textContent = `${fEnd} frames @ ${fps} fps (${beats.length} beat${beats.length === 1 ? "" : "s"})`;

    // Playhead
    const ph = Math.max(fStart, Math.min(fEnd, state.playheadFrame || 1));
    elPlayheadScrubber.min = String(fStart);
    elPlayheadScrubber.max = String(fEnd);
    elPlayheadScrubber.value = String(ph);
    elPlayheadReadout.textContent = `f${ph} (${(ph / fps).toFixed(2)}s)`;

    const laneRect = elTimelineBeatsLane.getBoundingClientRect();
    const phRatio = (ph - fStart) / Math.max(1, fEnd - fStart);
    if (laneRect.width > 0) {
      elPlayheadLine.style.left = `${66 + phRatio * laneRect.width}px`;
    } else {
      elPlayheadLine.style.left = `calc(66px + ${(phRatio * 80).toFixed(2)}%)`;
    }

    // Timeline Beats Lane (update .active in-place when beat layout unchanged)
    const tlBeatsSig = JSON.stringify({
      fStart,
      span,
      items: beats.map((b) => ({
        id: b.id,
        title: b.title || "",
        frame_start: b.frame_start,
        frame_end: b.frame_end,
      })),
    });
    if (tlBeatsRenderedSig !== tlBeatsSig || elTimelineBeatsLane.querySelectorAll("[data-tl-beat-id]").length !== beats.length) {
      tlBeatsRenderedSig = tlBeatsSig;
      elTimelineBeatsLane.innerHTML = beats
        .map((b) => {
          const leftPct = ((Math.max(fStart, b.frame_start) - fStart) / span) * 100;
          const widthPct = Math.max(2, ((b.frame_end - b.frame_start + 1) / span) * 100);
          const activeCls = b.id === state.selectedBeatId ? "active" : "";
          return `<button type="button" class="tl-beat-block ${activeCls}" data-tl-beat-id="${escHtml(b.id)}" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%" title="${escHtml(b.title)} (f${escHtml(String(b.frame_start))}-f${escHtml(String(b.frame_end))})">${escHtml(b.title)}</button>`;
        })
        .join("");
    } else {
      for (const blk of elTimelineBeatsLane.querySelectorAll("[data-tl-beat-id]")) {
        blk.classList.toggle("active", blk.dataset.tlBeatId === state.selectedBeatId);
      }
    }

    // Timeline Cues Lane
    const allCues = [];
    for (const b of beats) {
      for (const cue of b.physics_cues || []) {
        allCues.push({ ...cue, beatId: b.id });
      }
    }
    const tlCuesSig = JSON.stringify({
      fStart,
      span,
      items: allCues.map((c) => ({
        beatId: c.beatId,
        cue_name: c.cue_name || "",
        module_id: c.module_id || "",
        frame_start: c.frame_start,
        frame_end: c.frame_end,
      })),
    });
    if (tlCuesRenderedSig !== tlCuesSig) {
      tlCuesRenderedSig = tlCuesSig;
      elTimelineCuesLane.innerHTML = allCues
        .map((c) => {
          const leftPct = ((Math.max(fStart, c.frame_start) - fStart) / span) * 100;
          const widthPct = Math.max(1.8, ((c.frame_end - c.frame_start + 1) / span) * 100);
          return `<div class="tl-cue-block" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%" title="${escHtml(c.cue_name)} (${escHtml(c.module_id || "custom")}, f${escHtml(String(c.frame_start))}-f${escHtml(String(c.frame_end))})">${escHtml(c.cue_name)}</div>`;
        })
        .join("");
    }

    // Beat List (update .active & aria-selected in-place when structure unchanged)
    const dirtyMap = state.freshness?.beats_dirty_map || {};
    if (beats.length === 0) {
      if (beatListRenderedSig !== "empty") {
        beatListRenderedSig = "empty";
        elBeatList.innerHTML = `<div class="empty-note">No beats defined. Click Add Beat.</div>`;
      }
    } else {
      const beatListSig = JSON.stringify(
        beats.map((b, idx) => ({
          id: b.id,
          order: b.order ?? idx,
          title: b.title || "",
          frame_start: b.frame_start,
          frame_end: b.frame_end,
          camera: b.camera || "",
          cueCount: (b.physics_cues || []).length,
          clean: dirtyMap[b.id] === false,
        }))
      );
      if (
        beatListRenderedSig !== beatListSig ||
        elBeatList.querySelectorAll("[data-beat-id]").length !== beats.length
      ) {
        beatListRenderedSig = beatListSig;
        elBeatList.innerHTML = beats
          .map((b, idx) => {
            const isSel = b.id === state.selectedBeatId;
            const isClean = dirtyMap[b.id] === false;
            const statusCls = isClean ? "pill pill-ok" : "pill pill-warn";
            const statusText = isClean ? "Clean" : "Dirty";
            const cueCount = (b.physics_cues || []).length;
            return `<div class="beat-item ${isSel ? "active" : ""}" data-beat-id="${escHtml(b.id)}" role="option" aria-selected="${isSel ? "true" : "false"}">
              <div class="beat-item-top">
                <span class="beat-item-title">#${escHtml(String(b.order ?? idx))} · ${escHtml(b.title)}</span>
                <span class="${statusCls}">${statusText}</span>
              </div>
              <div class="beat-item-meta">f${escHtml(String(b.frame_start))}–f${escHtml(String(b.frame_end))} · ${escHtml(b.camera)} · ${escHtml(String(cueCount))} cue${cueCount === 1 ? "" : "s"}</div>
              <div class="beat-item-actions">
                <button type="button" class="btn btn-mini" data-beat-action="up" ${idx === 0 ? "disabled" : ""}>Move Up</button>
                <button type="button" class="btn btn-mini" data-beat-action="down" ${idx === beats.length - 1 ? "disabled" : ""}>Move Down</button>
                <button type="button" class="btn btn-mini" data-beat-action="duplicate">Duplicate Beat</button>
                <button type="button" class="btn btn-mini btn-danger" data-beat-action="delete">Delete Beat</button>
              </div>
            </div>`;
          })
          .join("");
      } else {
        for (const item of elBeatList.querySelectorAll("[data-beat-id]")) {
          const isSel = item.dataset.beatId === state.selectedBeatId;
          item.classList.toggle("active", isSel);
          item.setAttribute("aria-selected", String(isSel));
        }
      }
    }

    // Camera suggestions from scene_info
    const cams = state.sceneInfo?.cameras || [];
    elCameraDatalist.innerHTML = cams.map((c) => `<option value="${escHtml(c.name)}"></option>`).join("");

    // Hydration gating for beat controls
    const hydrated = store.isReady();
    const selBeat = currentBeat(state);
    btnAddBeat.disabled = !hydrated;
    btnSyncBeats.disabled = !hydrated;
    btnSaveBeats.disabled = !(hydrated && selBeat);
    btnAddCue.disabled = !(hydrated && selBeat);

    // Live Blender camera buttons
    const mcpOnline = hydrated && Boolean(state.blender?.connected);
    const offlineTip = "Connect Blender MCP (:9876) to enable live viewport camera sync";
    btnJumpFrame.disabled = !mcpOnline;
    btnPullCamera.disabled = !mcpOnline;
    btnPushCamera.disabled = !mcpOnline;
    btnJumpFrame.title = mcpOnline ? "Jump live Blender playhead to frame" : offlineTip;
    btnPullCamera.title = mcpOnline ? "Pull active camera coordinates from live Blender" : offlineTip;
    btnPushCamera.title = mcpOnline ? "Push editor camera coordinates to live Blender" : offlineTip;

    // Populate editor ONLY when beat/project selection changed or form is not dirty
    const nextBeatId = selBeat?.id || null;
    if (!formDirty || loadedProject !== state.activeProject || loadedBeatId !== nextBeatId) {
      loadedProject = state.activeProject;
      loadedBeatId = nextBeatId;
      populateFormFromBeat(selBeat);
    }
  }

  store.subscribe(render);
  return { render };
}
