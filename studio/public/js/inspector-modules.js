import { api } from "./api.js";
import { escHtml, hexToRgbArray, normalizeSceneInfo, rgbArrayToHex, store } from "./store.js";

function uniqueModuleId(type, existing) {
  const used = new Set((existing || []).map((m) => m.id));
  const stem = `mod_${String(type || "custom").replace(/[^a-zA-Z0-9_]+/g, "_")}`;
  let idx = 1;
  while (used.has(`${stem}_${idx}`)) idx += 1;
  return `${stem}_${idx}`;
}

function defaultParamsFromDef(def) {
  const out = {};
  for (const p of def?.params || []) {
    out[p.key] = Array.isArray(p.default) ? [...p.default] : p.default;
  }
  return out;
}

export function initInspectorModules() {
  const btnInspectScene = document.getElementById("btnInspectScene");
  const inpSceneFilter = document.getElementById("sceneFilterInput");
  const elSceneMeta = document.getElementById("sceneInspectorMeta");
  const elSceneStats = document.getElementById("sceneInspectorStats");
  const elSceneTree = document.getElementById("sceneInspectorTree");
  const elSelectedTargetPill = document.getElementById("selectedSceneTargetPill");
  const elTargetSuggestions = document.getElementById("sceneTargetSuggestions");

  const elModulesSummary = document.getElementById("modulesSummaryMeta");
  const btnToggleCatalog = document.getElementById("btnToggleCatalog");
  const btnCloseCatalog = document.getElementById("btnCloseCatalog");
  const btnSaveModules = document.getElementById("btnSaveModules");
  const btnApplyModules = document.getElementById("btnApplyModules");
  const btnBakeModules = document.getElementById("btnBakeModules");

  const elCatalogStrip = document.getElementById("catalogQuickStrip");
  const elCatalogDrawer = document.getElementById("catalogDrawer");
  const selAddType = document.getElementById("modAddType");
  const inpAddLabel = document.getElementById("modAddLabel");
  const selAddTargetType = document.getElementById("modAddTargetType");
  const inpAddTargetName = document.getElementById("modAddTargetName");
  const btnConfirmAdd = document.getElementById("btnConfirmAddModule");

  const elModuleRack = document.getElementById("moduleRackList");
  const elParamsSummary = document.getElementById("moduleParamsSummary");
  const elParamsEditor = document.getElementById("moduleParamsEditor");

  let sceneFilter = "";
  let catalogLoadedProject = null;
  let paramsRenderedKey = "";
  let modRackRenderedSig = "";

  btnInspectScene.addEventListener("click", async () => {
    store.clearError();
    btnInspectScene.disabled = true;
    btnInspectScene.textContent = "Inspecting...";
    try {
      const res = await api.inspectScene(store.state.activeProject);
      store.state.sceneInfo = normalizeSceneInfo(res);
      store.notify("scene_inspected");
    } catch (err) {
      store.setError("Scene Inspection Failed", err.message);
    } finally {
      btnInspectScene.disabled = false;
      btnInspectScene.textContent = "Inspect Scene";
    }
  });

  inpSceneFilter.addEventListener("input", () => {
    sceneFilter = inpSceneFilter.value.trim().toLowerCase();
    renderScene(store.state);
  });

  elSceneTree.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-scene-target-type]");
    if (!btn) return;
    const target_type = btn.dataset.sceneTargetType;
    const target_name = btn.dataset.sceneTargetName;
    store.state.selectedSceneTarget = { target_type, target_name };
    if (!elCatalogDrawer.classList.contains("hidden")) {
      if (Array.from(selAddTargetType.options).some((o) => o.value === target_type)) {
        selAddTargetType.value = target_type;
      }
      inpAddTargetName.value = target_name;
    }
    store.notify("scene_target_selected");
  });

  function openCatalogWithType(type = null) {
    elCatalogDrawer.classList.remove("hidden");
    if (type && selAddType.value !== type) {
      selAddType.value = type;
    }
    syncAddFormForSelectedType();
  }

  function syncAddFormForSelectedType() {
    const type = selAddType.value;
    const def = store.state.catalogByType[type];
    if (!def) return;
    inpAddLabel.value = def.label;
    selAddTargetType.innerHTML = def.target_types
      .map((tt) => `<option value="${escHtml(tt)}" ${tt === def.default_target_type ? "selected" : ""}>${escHtml(tt)}</option>`)
      .join("");
    const selTarget = store.state.selectedSceneTarget;
    if (def.default_target_type === "scene") {
      inpAddTargetName.value = "Scene";
    } else if (selTarget && def.target_types.includes(selTarget.target_type)) {
      selAddTargetType.value = selTarget.target_type;
      inpAddTargetName.value = selTarget.target_name;
    } else {
      inpAddTargetName.value = "";
    }
  }

  btnToggleCatalog.addEventListener("click", () => {
    if (elCatalogDrawer.classList.contains("hidden")) {
      openCatalogWithType(selAddType.value || store.state.catalog[0]?.type);
    } else {
      elCatalogDrawer.classList.add("hidden");
    }
  });

  btnCloseCatalog.addEventListener("click", () => {
    elCatalogDrawer.classList.add("hidden");
  });

  selAddType.addEventListener("change", syncAddFormForSelectedType);

  selAddTargetType.addEventListener("change", () => {
    if (selAddTargetType.value === "scene" && !inpAddTargetName.value.trim()) {
      inpAddTargetName.value = "Scene";
    }
  });

  elCatalogStrip.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-catalog-type]");
    if (!chip) return;
    openCatalogWithType(chip.dataset.catalogType);
  });

  btnConfirmAdd.addEventListener("click", async () => {
    if (!store.state.project || !store.state.modulesDoc) return;
    store.clearError();
    const type = selAddType.value;
    const def = store.state.catalogByType[type];
    if (!def) return;
    const targetType = selAddTargetType.value || def.default_target_type;
    const targetName = targetType === "scene"
      ? inpAddTargetName.value.trim() || "Scene"
      : inpAddTargetName.value.trim();

    if (targetType !== "scene" && !targetName) {
      store.setError("Module Target Required", `Please specify a target ${targetType} name (or click one in Scene Inspector).`);
      return;
    }

    syncEditorDomToModules();
    const curMods = structuredClone(store.state.modulesDoc?.modules || []);
    const newMod = {
      id: uniqueModuleId(type, curMods),
      type,
      label: inpAddLabel.value.trim() || def.label,
      target_type: targetType,
      target_name: targetName,
      enabled: true,
      params: defaultParamsFromDef(def),
      bake_status: def.bakeable ? "unbaked" : "n/a",
      last_baked_at: null,
      cache_dir: null,
    };
    if (type.startsWith("behavior_")) {
      if (targetType === "object") newMod.params.target_object = targetName;
      if (targetType === "material") newMod.params.target_material = targetName;
    }
    curMods.push(newMod);

    btnConfirmAdd.disabled = true;
    try {
      const res = await api.putModules(store.state.activeProject, curMods);
      store.state.modulesDoc = { project: store.state.activeProject, modules: res.modules };
      if (res.beats_doc) store.state.beatsDoc = res.beats_doc;
      if (res.freshness) store.state.freshness = res.freshness;
      store.state.selectedModuleId = newMod.id;
      store.state.modulesFormDirty = false;
      elCatalogDrawer.classList.add("hidden");
      paramsRenderedKey = "";
      modRackRenderedSig = "";
      store.notify("module_added");
    } catch (err) {
      store.setError("Attach Module Failed", err.message);
    } finally {
      btnConfirmAdd.disabled = !store.isReady();
    }
  });

  elModuleRack.addEventListener("click", async (e) => {
    const rmBtn = e.target.closest("[data-remove-module]");
    if (rmBtn) {
      e.stopPropagation();
      const id = rmBtn.dataset.removeModule;
      syncEditorDomToModules();
      const nextMods = structuredClone(store.state.modulesDoc?.modules || []).filter((m) => m.id !== id);
      try {
        const res = await api.putModules(store.state.activeProject, nextMods);
        store.state.modulesDoc = { project: store.state.activeProject, modules: res.modules };
        if (res.beats_doc) store.state.beatsDoc = res.beats_doc;
        if (res.freshness) store.state.freshness = res.freshness;
        if (store.state.selectedModuleId === id) {
          store.state.selectedModuleId = nextMods[0]?.id || null;
        }
        store.state.modulesFormDirty = false;
        paramsRenderedKey = "";
        modRackRenderedSig = "";
        store.notify("module_removed");
      } catch (err) {
        store.setError("Remove Module Failed", err.message);
      }
      return;
    }

    const chk = e.target.closest("[data-toggle-module]");
    if (chk) {
      e.stopPropagation();
      const id = chk.dataset.toggleModule;
      const mods = store.state.modulesDoc?.modules || [];
      const mod = mods.find((m) => m.id === id);
      if (mod) {
        mod.enabled = Boolean(chk.checked);
        store.state.modulesFormDirty = true;
        store.notify("module_toggled");
      }
      return;
    }

    // Clicking the <label> wrapper around the checkbox should toggle the checkbox natively without selecting the card
    if (e.target.closest("label.checkbox-field")) {
      return;
    }

    const card = e.target.closest("[data-module-id]");
    if (card) {
      store.state.selectedModuleId = card.dataset.moduleId;
      paramsRenderedKey = "";
      store.notify("module_selected");
    }
  });

  elModuleRack.addEventListener("change", (e) => {
    const chk = e.target.closest("[data-toggle-module]");
    if (!chk) return;
    const id = chk.dataset.toggleModule;
    const mods = store.state.modulesDoc?.modules || [];
    const mod = mods.find((m) => m.id === id);
    if (mod) {
      mod.enabled = Boolean(chk.checked);
      store.state.modulesFormDirty = true;
      store.notify("module_toggled");
    }
  });

  function applyParamInputToModule(target, mod) {
    if (!target || !mod) return false;
    const paramKey = target.dataset.paramKey;
    const modField = target.dataset.modField;

    if (modField === "label") {
      mod.label = target.value;
      return true;
    }
    if (modField === "target_name") {
      mod.target_name = target.value;
      return true;
    }
    if (!paramKey) return false;

    const def = store.state.catalogByType[mod.type];
    const pDef = def?.params?.find((p) => p.key === paramKey);
    if (!pDef) return false;

    mod.params = mod.params || {};
    if (pDef.type === "integer") {
      const v = Math.round(Number(target.value));
      if (Number.isFinite(v)) {
        mod.params[paramKey] = v;
        const siblings = elParamsEditor.querySelectorAll(`[data-param-key="${CSS.escape(paramKey)}"]`);
        siblings.forEach((s) => {
          if (s !== target) s.value = String(v);
        });
        return true;
      }
    } else if (pDef.type === "number") {
      const v = Number(target.value);
      if (Number.isFinite(v)) {
        mod.params[paramKey] = v;
        const siblings = elParamsEditor.querySelectorAll(`[data-param-key="${CSS.escape(paramKey)}"]`);
        siblings.forEach((s) => {
          if (s !== target) s.value = String(v);
        });
        return true;
      }
    } else if (pDef.type === "boolean") {
      mod.params[paramKey] = Boolean(target.checked);
      return true;
    } else if (pDef.type === "color") {
      const rgb = hexToRgbArray(target.value);
      mod.params[paramKey] = rgb;
      const readout = elParamsEditor.querySelector(`[data-color-readout="${CSS.escape(paramKey)}"]`);
      if (readout) readout.textContent = `[${rgb.join(", ")}]`;
      return true;
    } else {
      mod.params[paramKey] = target.value;
      return true;
    }
    return false;
  }

  function syncEditorDomToModules() {
    const mods = store.state.modulesDoc?.modules || [];
    for (const chk of elModuleRack.querySelectorAll("[data-toggle-module]")) {
      const mod = mods.find((m) => m.id === chk.dataset.toggleModule);
      if (mod) mod.enabled = Boolean(chk.checked);
    }
    const selMod = currentSelectedModule();
    if (!selMod) return;
    for (const el of elParamsEditor.querySelectorAll("[data-mod-field]")) {
      applyParamInputToModule(el, selMod);
    }
    // Prefer authoritative non-range inputs, then any remaining param inputs
    const paramInputs = Array.from(elParamsEditor.querySelectorAll("[data-param-key]"));
    for (const el of paramInputs) {
      if (el.type === "range") continue;
      applyParamInputToModule(el, selMod);
    }
  }

  elParamsEditor.addEventListener("input", (e) => {
    const mod = currentSelectedModule();
    if (!mod) return;
    if (applyParamInputToModule(e.target, mod)) {
      store.state.modulesFormDirty = true;
    }
  });

  elParamsEditor.addEventListener("change", (e) => {
    const mod = currentSelectedModule();
    if (!mod) return;
    if (applyParamInputToModule(e.target, mod)) {
      store.state.modulesFormDirty = true;
    }
  });

  async function saveCurrentModules() {
    if (!store.state.project || !store.state.modulesDoc) return null;
    syncEditorDomToModules();
    const mods = store.state.modulesDoc.modules || [];
    const res = await api.putModules(store.state.activeProject, mods);
    store.state.modulesDoc = { project: store.state.activeProject, modules: res.modules };
    if (res.beats_doc) store.state.beatsDoc = res.beats_doc;
    if (res.freshness) store.state.freshness = res.freshness;
    store.state.modulesFormDirty = false;
    paramsRenderedKey = "";
    modRackRenderedSig = "";
    store.notify("modules_saved");
    return res;
  }

  btnSaveModules.addEventListener("click", async () => {
    if (!store.state.project || !store.state.modulesDoc) return;
    store.clearError();
    btnSaveModules.disabled = true;
    try {
      await saveCurrentModules();
    } catch (err) {
      store.setError("Save Modules Failed", err.message);
    } finally {
      btnSaveModules.disabled = !store.isReady();
    }
  });

  btnApplyModules.addEventListener("click", async () => {
    if (!store.state.project || !store.state.modulesDoc) return;
    store.clearError();
    try {
      const saved = await saveCurrentModules();
      if (!saved) return;
      const res = await api.applyModules({ project: store.state.activeProject });
      if (res.job) store.state.activeJob = res.job;
      store.notify("apply_started");
    } catch (err) {
      store.setError("Apply Modules Failed", err.message);
    }
  });

  btnBakeModules.addEventListener("click", async () => {
    if (!store.state.project || !store.state.modulesDoc) return;
    store.clearError();
    try {
      const saved = await saveCurrentModules();
      if (!saved) return;
      const res = await api.bakeModules({ project: store.state.activeProject });
      if (res.job) store.state.activeJob = res.job;
      store.notify("bake_started");
    } catch (err) {
      store.setError("Bake Physics Failed", err.message);
    }
  });

  function currentSelectedModule(state = store.state) {
    const mods = state.modulesDoc?.modules || [];
    return mods.find((m) => m.id === state.selectedModuleId) || mods[0] || null;
  }

  function renderScene(state) {
    const selTarget = state.selectedSceneTarget;
    elSelectedTargetPill.textContent = selTarget
      ? `Target: ${selTarget.target_type}:${selTarget.target_name}`
      : "Target: None";

    const scene = state.sceneInfo;
    if (!scene) {
      const mods = state.modulesDoc?.modules || [];
      const beats = state.beatsDoc?.beats || [];
      elSceneMeta.textContent = state.blender?.connected
        ? "Connected — click Inspect Scene to refresh tree"
        : "MCP offline — click Inspect Scene for CLI .blend inspection";
      elSceneStats.innerHTML = `<span class="pill pill-dim">${mods.length} configured targets</span>`;

      const targetItems = [
        ...beats.map((b) => ({ type: "CAMERA", name: b.camera, targetType: "object" })),
        ...mods
          .filter((m) => m.target_name)
          .map((m) => ({ type: m.target_type.toUpperCase(), name: m.target_name, targetType: m.target_type })),
      ];
      const seen = new Set();
      const uniqueTargets = targetItems.filter((t) => {
        const k = `${t.targetType}:${t.name}`;
        if (!t.name || seen.has(k)) return false;
        seen.add(k);
        return !sceneFilter || t.name.toLowerCase().includes(sceneFilter);
      });

      elSceneTree.innerHTML = uniqueTargets.length > 0
        ? `<details class="scene-group" open>
            <summary>Known Scene Targets (${uniqueTargets.length})</summary>
            <div class="scene-items">
              ${uniqueTargets
                .map(
                  (t) => `<button type="button" class="scene-node-btn" data-scene-target-type="${escHtml(t.targetType)}" data-scene-target-name="${escHtml(t.name)}">
                    <span>${escHtml(t.name)}</span>
                    <span class="mono-meta">${escHtml(t.type)}</span>
                  </button>`
                )
                .join("")}
            </div>
          </details>`
        : `<div class="empty-note">Click <strong>Inspect Scene</strong> to inspect objects, cameras, lights, and materials.</div>`;
      return;
    }

    elSceneMeta.textContent = `${scene.active_scene || "Scene"} · Source: ${scene.source || "scene"} · Frame ${scene.current_frame ?? 1}`;
    const objs = scene.objects || [];
    const cams = scene.cameras || [];
    const lights = scene.lights || [];
    const mats = scene.materials || [];
    const colls = scene.collections || [];

    elSceneStats.innerHTML = [
      `<span class="pill">${objs.length} objects</span>`,
      `<span class="pill">${cams.length} cameras</span>`,
      `<span class="pill">${lights.length} lights</span>`,
      `<span class="pill">${mats.length} materials</span>`,
      `<span class="pill">${colls.length} collections</span>`,
    ].join("");

    // Target suggestions datalist
    const suggestions = [
      ...objs.map((o) => o.name),
      ...mats.map((m) => m.name),
    ];
    elTargetSuggestions.innerHTML = Array.from(new Set(suggestions))
      .map((s) => `<option value="${escHtml(s)}"></option>`)
      .join("");

    const matches = (txt) => !sceneFilter || String(txt || "").toLowerCase().includes(sceneFilter);

    const filteredObjs = objs.filter((o) => matches(o.name) || matches(o.type));
    const filteredCams = cams.filter((c) => matches(c.name));
    const filteredLights = lights.filter((l) => matches(l.name));
    const filteredMats = mats.filter((m) => matches(m.name));
    const filteredColls = colls.filter((c) => matches(c.name));

    const groups = [];

    if (filteredMats.length > 0) {
      groups.push(`<details class="scene-group" open>
        <summary>Materials &amp; Shader Value Nodes (${filteredMats.length})</summary>
        <div class="scene-items">
          ${filteredMats
            .slice(0, 40)
            .map((m) => {
              const isSel = selTarget?.target_type === "material" && selTarget?.target_name === m.name;
              const nodeCount = (m.value_nodes || []).length;
              return `<button type="button" class="scene-node-btn ${isSel ? "selected" : ""}" data-scene-target-type="material" data-scene-target-name="${escHtml(m.name)}">
                <span>${escHtml(m.name)}</span>
                <span class="mono-meta">${escHtml(String(nodeCount))} val node${nodeCount === 1 ? "" : "s"}</span>
              </button>`;
            })
            .join("")}
        </div>
      </details>`);
    }

    if (filteredObjs.length > 0) {
      groups.push(`<details class="scene-group" open>
        <summary>Objects (${filteredObjs.length})</summary>
        <div class="scene-items">
          ${filteredObjs
            .slice(0, 50)
            .map((o) => {
              const isSel = selTarget?.target_type === "object" && selTarget?.target_name === o.name;
              const modsText = (o.modifiers || []).map((m) => m.type).join(",");
              const badge = modsText ? `${o.type} · ${modsText}` : o.type;
              return `<button type="button" class="scene-node-btn ${isSel ? "selected" : ""}" data-scene-target-type="object" data-scene-target-name="${escHtml(o.name)}">
                <span>${escHtml(o.name)}</span>
                <span class="mono-meta">${escHtml(badge)}</span>
              </button>`;
            })
            .join("")}
        </div>
      </details>`);
    }

    if (filteredCams.length > 0) {
      groups.push(`<details class="scene-group">
        <summary>Cameras (${filteredCams.length})</summary>
        <div class="scene-items">
          ${filteredCams
            .map(
              (c) => `<button type="button" class="scene-node-btn" data-scene-target-type="object" data-scene-target-name="${escHtml(c.name)}">
                <span>${escHtml(c.name)}</span>
                <span class="mono-meta">${escHtml(c.lens_mm ?? 50)}mm</span>
              </button>`
            )
            .join("")}
        </div>
      </details>`);
    }

    if (filteredLights.length > 0) {
      groups.push(`<details class="scene-group">
        <summary>Lights (${filteredLights.length})</summary>
        <div class="scene-items">
          ${filteredLights
            .map(
              (l) => `<button type="button" class="scene-node-btn" data-scene-target-type="object" data-scene-target-name="${escHtml(l.name)}">
                <span>${escHtml(l.name)}</span>
                <span class="mono-meta">${escHtml(l.light_type || l.type || "LIGHT")}</span>
              </button>`
            )
            .join("")}
        </div>
      </details>`);
    }

    if (filteredColls.length > 0) {
      groups.push(`<details class="scene-group">
        <summary>Collections (${filteredColls.length})</summary>
        <div class="scene-items">
          ${filteredColls
            .map(
              (c) => `<div class="history-row"><span>${escHtml(c.name)}</span><span class="mono-meta">${escHtml(String(c.object_count ?? ""))}</span></div>`
            )
            .join("")}
        </div>
      </details>`);
    }

    elSceneTree.innerHTML = groups.length > 0
      ? groups.join("")
      : `<div class="empty-note">No scene items match filter "${escHtml(sceneFilter)}".</div>`;
  }

  function renderModuleParams(state) {
    const mod = currentSelectedModule(state);
    if (!mod) {
      elParamsSummary.textContent = "Selected Module Parameters (None)";
      elParamsEditor.innerHTML = `<div class="mono-meta">Select or attach a physics/behavior module to configure parameters.</div>`;
      paramsRenderedKey = "none";
      return;
    }

    const renderKey = `${state.activeProject}:${mod.id}:${mod.type}`;
    if (paramsRenderedKey === renderKey) return;
    paramsRenderedKey = renderKey;

    const def = state.catalogByType[mod.type];
    elParamsSummary.textContent = `Parameters: ${mod.label || mod.id} (${mod.type})`;

    const headerHtml = `
      <div class="param-row">
        <div class="param-row-head"><span>Label</span><span class="mono-meta">${escHtml(mod.id)}</span></div>
        <input type="text" name="mod_label" data-mod-field="label" value="${escHtml(mod.label || "")}" />
      </div>
      <div class="param-row">
        <div class="param-row-head"><span>Target (${escHtml(mod.target_type)})</span></div>
        <input type="text" name="mod_target_name" data-mod-field="target_name" value="${escHtml(mod.target_name || "")}" ${mod.target_type === "scene" ? "readonly" : ""} />
      </div>
    `;

    const paramsHtml = (def?.params || [])
      .map((p) => {
        const val = mod.params?.[p.key] ?? p.default;
        const inputName = `mod_${p.key}`;
        let ctrl = "";

        if (p.type === "integer" || p.type === "number") {
          const min = p.min ?? 0;
          const max = p.max ?? 100;
          const step = p.step ?? (p.type === "integer" ? 1 : 0.05);
          ctrl = `<div class="param-range-pair">
            <input type="range" name="${escHtml(inputName)}_range" data-param-key="${escHtml(p.key)}" min="${escHtml(String(min))}" max="${escHtml(String(max))}" step="${escHtml(String(step))}" value="${escHtml(val)}" />
            <input type="number" name="${escHtml(inputName)}" data-param="${escHtml(inputName)}" data-param-key="${escHtml(p.key)}" min="${escHtml(String(min))}" max="${escHtml(String(max))}" step="${escHtml(String(step))}" value="${escHtml(val)}" />
          </div>`;
        } else if (p.type === "boolean") {
          ctrl = `<label class="checkbox-field">
            <input type="checkbox" name="${escHtml(inputName)}" data-param="${escHtml(inputName)}" data-param-key="${escHtml(p.key)}" ${val ? "checked" : ""} />
            <span>${escHtml(p.description || p.label)}</span>
          </label>`;
        } else if (p.type === "enum") {
          ctrl = `<select name="${escHtml(inputName)}" data-param="${escHtml(inputName)}" data-param-key="${escHtml(p.key)}">
            ${(p.options || [])
              .map((opt) => `<option value="${escHtml(opt)}" ${opt === val ? "selected" : ""}>${escHtml(opt)}</option>`)
              .join("")}
          </select>`;
        } else if (p.type === "color") {
          const hex = rgbArrayToHex(val);
          const rgbArr = Array.isArray(val) ? val : [1, 1, 1];
          ctrl = `<div class="param-color-pair">
            <input type="color" name="${escHtml(inputName)}" data-param="${escHtml(inputName)}" data-param-key="${escHtml(p.key)}" value="${escHtml(hex)}" />
            <span class="mono-meta" data-color-readout="${escHtml(p.key)}">[${escHtml(rgbArr.join(", "))}]</span>
          </div>`;
        } else {
          ctrl = `<input type="text" name="${escHtml(inputName)}" data-param="${escHtml(inputName)}" data-param-key="${escHtml(p.key)}" value="${escHtml(val ?? "")}" />`;
        }

        return `<div class="param-row">
          <div class="param-row-head">
            <label>${escHtml(p.label || p.key)}</label>
            <span class="mono-meta">${escHtml(p.type)}</span>
          </div>
          ${ctrl}
        </div>`;
      })
      .join("");

    elParamsEditor.innerHTML = headerHtml + paramsHtml;
  }

  function render(state) {
    const hydrated = store.isReady();
    btnToggleCatalog.disabled = !hydrated;
    btnSaveModules.disabled = !hydrated;
    btnApplyModules.disabled = !hydrated;
    btnBakeModules.disabled = !hydrated;
    btnConfirmAdd.disabled = !hydrated;

    renderScene(state);

    // Populate catalog select & quick strip
    const catalog = state.catalog || [];
    if (catalog.length > 0 && (selAddType.options.length !== catalog.length || catalogLoadedProject !== state.activeProject)) {
      catalogLoadedProject = state.activeProject;
      selAddType.innerHTML = catalog
        .map((c) => `<option value="${escHtml(c.type)}">${escHtml(c.label)} (${escHtml(c.type)})</option>`)
        .join("");
      syncAddFormForSelectedType();
    }

    elCatalogStrip.innerHTML = catalog
      .map(
        (c) => `<button type="button" class="catalog-chip" data-catalog-type="${escHtml(c.type)}" title="${escHtml(c.description || c.label)}">+ ${escHtml(c.type)}</button>`
      )
      .join("");

    // Module Rack (update .active, aria-selected, and checkbox state in-place when structure unchanged)
    const mods = state.modulesDoc?.modules || [];
    const modsDirty = Boolean(state.freshness?.modules_dirty);
    elModulesSummary.textContent = `${mods.length} module${mods.length === 1 ? "" : "s"} · ${modsDirty ? "Pending Apply" : "Synced"}`;

    if (mods.length === 0) {
      if (modRackRenderedSig !== "empty") {
        modRackRenderedSig = "empty";
        elModuleRack.innerHTML = `<div class="empty-note">No physics or behavior modules attached. Click + Add Module or any catalog chip above.</div>`;
      }
    } else {
      const modRackSig = JSON.stringify({
        modsDirty,
        items: mods.map((m) => ({
          id: m.id,
          label: m.label || m.id,
          type: m.type,
          target_type: m.target_type,
          target_name: m.target_name,
          bake_status: m.bake_status,
          bakeable: Boolean(state.catalogByType[m.type]?.bakeable),
        })),
      });
      if (
        modRackRenderedSig !== modRackSig ||
        elModuleRack.querySelectorAll("[data-module-id]").length !== mods.length
      ) {
        modRackRenderedSig = modRackSig;
        elModuleRack.innerHTML = mods
          .map((m) => {
            const isSel = m.id === state.selectedModuleId;
            const def = state.catalogByType[m.type];
            const bakeBadge = !def?.bakeable
              ? `<span class="pill pill-dim">N/A</span>`
              : m.bake_status === "baked"
              ? `<span class="pill pill-ok">Baked</span>`
              : `<span class="pill pill-warn">Needs Bake</span>`;
            const syncBadge = modsDirty
              ? `<span class="pill pill-warn">Pending Apply</span>`
              : `<span class="pill pill-ok">Synced</span>`;
            return `<div class="module-card ${isSel ? "active" : ""}" data-module-id="${escHtml(m.id)}" role="option" aria-selected="${isSel ? "true" : "false"}">
              <div class="module-card-top">
                <strong>${escHtml(m.label || m.id)}</strong>
                <label class="checkbox-field">
                  <input type="checkbox" name="mod_enabled_${escHtml(m.id)}" data-toggle-module="${escHtml(m.id)}" ${m.enabled !== false ? "checked" : ""} />
                  <span>Enabled</span>
                </label>
              </div>
              <div class="module-card-badges">
                <span class="pill">${escHtml(m.type)}</span>
                <span class="pill pill-cyan">${escHtml(m.target_type)}:${escHtml(m.target_name)}</span>
                ${syncBadge}
                ${bakeBadge}
                <button type="button" class="btn btn-mini btn-danger" data-remove-module="${escHtml(m.id)}">Remove</button>
              </div>
            </div>`;
          })
          .join("");
      } else {
        for (const card of elModuleRack.querySelectorAll("[data-module-id]")) {
          const id = card.dataset.moduleId;
          const isSel = id === state.selectedModuleId;
          card.classList.toggle("active", isSel);
          card.setAttribute("aria-selected", String(isSel));
          const mod = mods.find((m) => m.id === id);
          const chk = card.querySelector("[data-toggle-module]");
          if (mod && chk && chk.checked !== (mod.enabled !== false)) {
            chk.checked = mod.enabled !== false;
          }
        }
      }
    }

    renderModuleParams(state);
  }

  store.subscribe(render);
  return { render };
}
