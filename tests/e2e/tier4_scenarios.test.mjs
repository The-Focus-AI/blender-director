import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  REPO_ROOT,
  assertPreservedIntact,
  capturePreservedSnapshot,
  restoreStudioRuntimeState,
  snapshotStudioRuntimeState,
  verifyHtmlLocalAssets,
  verifyMp4,
  verifyPng,
} from "./helpers/assets.mjs";
import { inspectBlend } from "./helpers/blender.mjs";
import {
  cleanupAllBrowsers,
  createPage,
  launchBrowser,
} from "./helpers/browser.mjs";
import {
  allocateFreePort,
  cleanupAllStudios,
  startStudio,
} from "./helpers/studio.mjs";

const execFileAsync = promisify(execFile);

const SCREENSHOTS_DIR = path.join(REPO_ROOT, "tests", "e2e", "screenshots");
const GEN_SCRIPT = path.join(
  REPO_ROOT,
  ".agents",
  "skills",
  "study-inspector",
  "scripts",
  "generate_study_report.py",
);
const VERIFY_SCRIPT = path.join(
  REPO_ROOT,
  ".agents",
  "skills",
  "study-inspector",
  "scripts",
  "verify_report.py",
);

let preservedSnapshot = null;
let fileRuntimeSnapshot = null;
let testRuntimeSnapshot = null;

async function selectStudioProject(page, projectId) {
  await page.waitForFunction(
    (pid) => {
      const selects = Array.from(document.querySelectorAll("select"));
      return selects.some((sel) => Array.from(sel.options).some((o) => o.value === pid));
    },
    projectId,
    { timeoutMs: 15000 },
  );
  const ok = await page.evaluate((pid) => {
    const selects = Array.from(document.querySelectorAll("select"));
    const target = selects.find((sel) =>
      Array.from(sel.options).some((o) => o.value === pid),
    );
    if (!target) return false;
    target.value = pid;
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }, projectId);
  assert.ok(ok, `Studio UI project switcher missing option '${projectId}'`);
  await page.waitForFunction(
    (pid) => {
      const selects = Array.from(document.querySelectorAll("select"));
      const sel = selects.find((s) => Array.from(s.options).some((o) => o.value === pid));
      const ready = document.body?.dataset?.studioReady === "true";
      const blendPath = document.getElementById("projectBlendPath")?.textContent || "";
      return Boolean(
        sel &&
          sel.value === pid &&
          ready &&
          blendPath.includes(pid) &&
          !blendPath.includes("Loading"),
      );
    },
    projectId,
    { timeoutMs: 15000 },
  );
}

async function clickVisibleControl(page, regex, { selector = "button, [role='button'], [role='tab'], a" } = {}) {
  const clicked = await page.evaluate(
    ({ sel, pattern, flags }) => {
      const re = new RegExp(pattern, flags);
      const els = Array.from(document.querySelectorAll(sel));
      for (const el of els) {
        const st = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (st.display === "none" || st.visibility === "hidden" || rect.width === 0 || rect.height === 0) {
          continue;
        }
        if (el.disabled) continue;
        const label = [
          el.textContent || "",
          el.getAttribute("aria-label") || "",
          el.getAttribute("title") || "",
          el.getAttribute("data-testid") || "",
        ].join(" ");
        if (re.test(label)) {
          el.scrollIntoView({ block: "center", inline: "center" });
          el.click();
          return label.trim();
        }
      }
      return null;
    },
    { sel: selector, pattern: regex.source, flags: regex.flags },
  );
  assert.ok(clicked, `Expected visible clickable UI control matching ${regex}`);
  return clicked;
}

async function tryClickVisibleControl(page, regex, opts = {}) {
  try {
    return await clickVisibleControl(page, regex, opts);
  } catch {
    return null;
  }
}

async function setInputBySemantics(page, { keyPatterns = [], labelPattern = null, value }) {
  return await page.evaluate(
    ({ keys, lPat, lFlags, val }) => {
      const labelRe = lPat ? new RegExp(lPat, lFlags) : null;
      const inputs = Array.from(document.querySelectorAll("input, textarea, select"));

      const isVisible = (el) => {
        const st = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
      };

      let target = null;
      for (const el of inputs) {
        if (!isVisible(el) || el.readOnly || el.disabled) continue;
        const meta = [
          el.getAttribute("data-testid") || "",
          el.getAttribute("data-field") || "",
          el.getAttribute("name") || "",
          el.id || "",
          el.getAttribute("aria-label") || "",
          el.getAttribute("placeholder") || "",
        ].join(" ");
        if (keys.some((k) => new RegExp(k, "i").test(meta))) {
          target = el;
          break;
        }
      }

      if (!target && labelRe) {
        for (const el of inputs) {
          if (!isVisible(el) || el.readOnly || el.disabled) continue;
          const labels = [];
          if (el.id) {
            for (const lbl of document.querySelectorAll(`label[for="${CSS.escape(el.id)}"]`)) {
              labels.push(lbl.textContent || "");
            }
          }
          const wrapLbl = el.closest("label");
          if (wrapLbl) labels.push(wrapLbl.textContent || "");
          const fieldContainer = el.closest(".field, .form-group, .control, [data-field-row]");
          if (fieldContainer) {
            const lbl = fieldContainer.querySelector("label, .label, .field-label");
            if (lbl) labels.push(lbl.textContent || "");
          }
          if (labels.some((t) => labelRe.test(t))) {
            target = el;
            break;
          }
        }
      }

      if (!target) return { ok: false };

      target.focus();
      if (target.tagName === "SELECT") {
        target.value = String(val);
      } else {
        const proto =
          target.tagName === "TEXTAREA"
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(target, String(val));
        else target.value = String(val);
      }
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, id: target.id || target.name || target.tagName };
    },
    {
      keys: keyPatterns,
      lPat: labelPattern ? labelPattern.source : null,
      lFlags: labelPattern ? labelPattern.flags : "",
      val: value,
    },
  );
}

async function clickBeatsSaveControl(page) {
  const clicked = await page.evaluate(() => {
    const isVisibleEnabled = (el) => {
      const st = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return (
        st.display !== "none" &&
        st.visibility !== "hidden" &&
        rect.width > 0 &&
        rect.height > 0 &&
        !el.disabled
      );
    };
    const labelOf = (el) =>
      [
        el.textContent || "",
        el.getAttribute("aria-label") || "",
        el.getAttribute("title") || "",
        el.getAttribute("data-testid") || "",
      ]
        .join(" ")
        .trim();

    const buttons = Array.from(document.querySelectorAll("button, [role='button']")).filter(isVisibleEnabled);
    const explicit = buttons.find((el) =>
      /save\s*(beat|beats|story|sequence|config|changes)|save\s*&?\s*sync/i.test(labelOf(el)),
    );
    if (explicit) {
      explicit.scrollIntoView({ block: "center", inline: "center" });
      explicit.click();
      return labelOf(explicit);
    }

    const panels = Array.from(
      document.querySelectorAll(
        "[data-testid*='beat' i], [data-panel*='beat' i], #beatsPanel, #sequencerPanel, .beats-panel, .sequencer-panel, section, .panel, .card",
      ),
    );
    for (const panel of panels) {
      const pText = panel.textContent || "";
      if (!/add\s*beat|story\s*beat|sequencer/i.test(pText)) continue;
      if (/physics\s*&?\s*behavior\s*modules/i.test(pText) && !/add\s*beat/i.test(pText)) continue;
      const panelBtns = Array.from(panel.querySelectorAll("button, [role='button']")).filter(isVisibleEnabled);
      const saveBtn = panelBtns.find((el) => /\bsave\b/i.test(labelOf(el)) && !/module/i.test(labelOf(el)));
      if (saveBtn) {
        saveBtn.scrollIntoView({ block: "center", inline: "center" });
        saveBtn.click();
        return labelOf(saveBtn);
      }
    }

    return null;
  });
  assert.ok(clicked, "Expected visible clickable Beats Save control in Studio UI");
  return clicked;
}

before(() => {
  preservedSnapshot = capturePreservedSnapshot();
  fileRuntimeSnapshot = snapshotStudioRuntimeState();
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
});

beforeEach(() => {
  testRuntimeSnapshot = snapshotStudioRuntimeState();
});

afterEach(async () => {
  await Promise.allSettled([cleanupAllStudios(), cleanupAllBrowsers()]);
  if (testRuntimeSnapshot) {
    restoreStudioRuntimeState(testRuntimeSnapshot);
    testRuntimeSnapshot = null;
  }
});

after(async () => {
  await Promise.allSettled([cleanupAllStudios(), cleanupAllBrowsers()]);
  if (fileRuntimeSnapshot) {
    restoreStudioRuntimeState(fileRuntimeSnapshot);
  }
  if (preservedSnapshot) {
    assertPreservedIntact(preservedSnapshot);
  }
});

// ---------------------------------------------------------------------------
// S1 (F1, F2): End-to-End Study Inspector on studies/ + desktop & mobile screenshots
// ---------------------------------------------------------------------------
test("S1 (F1, F2): End-to-end Study Inspector on studies/ -> studies/report/, verify_report.py, Chromium 1440x900 & 390x844, screenshots", async () => {
  const studiesDir = path.join(REPO_ROOT, "studies");
  const reportDir = path.join(studiesDir, "report");

  await execFileAsync(
    "python3",
    [GEN_SCRIPT, "--input", studiesDir, "--output", reportDir],
    { cwd: REPO_ROOT, timeout: 60000 },
  );

  const verOut = await execFileAsync(
    "python3",
    [VERIFY_SCRIPT, "--report", reportDir, "--json"],
    { cwd: REPO_ROOT, timeout: 30000 },
  );
  const verJson = JSON.parse(verOut.stdout);
  assert.equal(verJson.ok, true, `verify_report.py failed: ${verOut.stdout}`);
  assert.equal(verJson.errors?.length || 0, 0);
  assert.equal(verJson.external_urls?.length || 0, 0);

  // Verify staged MP4s with ffprobe
  await verifyMp4(path.join(reportDir, "assets", "study_01", "study_01_plasma_volume.mp4"));
  await verifyMp4(path.join(reportDir, "assets", "study_02", "study_02_mantaflow_flames.mp4"));

  const reportUrl = pathToFileURL(path.join(reportDir, "index.html")).href;
  const browser = await launchBrowser({ headless: true });
  try {
    // Desktop 1440x900
    const page = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const assetCheck = await verifyHtmlLocalAssets(reportUrl, {
        browserPage: page,
        allowExternal: false,
      });
      assert.ok(assetCheck.imageCount >= 10, `Expected >=10 images in studies report, got ${assetCheck.imageCount}`);
      assert.ok(assetCheck.videoCount >= 2, `Expected >=2 videos in studies report, got ${assetCheck.videoCount}`);

      const domCheck = await page.evaluate(() => {
        const text = document.body.innerText || "";
        return {
          hasStudy01: /study\s*0?1|volumetric\s*plasma/i.test(text),
          hasStudy02: /study\s*0?2|mantaflow/i.test(text),
          hasStudy03: /study\s*0?3|macro\s*optics/i.test(text),
          hasStudy04: /study\s*0?4|royal/i.test(text),
          hasStudyUtils: text.includes("study_utils.py"),
          hasCacheCarbon: text.includes("cache_flame_carbon"),
          hasCacheHydrogen: text.includes("cache_flame_hydrogen"),
          hasFrames01: text.includes("frames_study_01") || /48\s*frames/i.test(text),
          hasFrames02: text.includes("frames_study_02") || /40\s*frames/i.test(text),
          hasTextures: text.includes("tape_argon.png") || text.includes("tape_carbon.png"),
          hasBeforeAfter: /before|after/i.test(text),
        };
      });
      assert.ok(domCheck.hasStudy01, "Missing Study 01 in rendered report");
      assert.ok(domCheck.hasStudy02, "Missing Study 02 in rendered report");
      assert.ok(domCheck.hasStudy03, "Missing Study 03 in rendered report");
      assert.ok(domCheck.hasStudy04, "Missing Study 04 in rendered report");
      assert.ok(domCheck.hasStudyUtils, "Missing study_utils.py in rendered report");
      assert.ok(domCheck.hasCacheCarbon && domCheck.hasCacheHydrogen, "Missing OpenVDB cache stats");
      assert.ok(domCheck.hasFrames01 && domCheck.hasFrames02, "Missing frame strip sections");
      assert.ok(domCheck.hasTextures, "Missing texture cards");
      assert.ok(domCheck.hasBeforeAfter, "Missing Before/After comparison labels");

      const desktopPng = path.join(SCREENSHOTS_DIR, "s1_studies_report_desktop.png");
      await page.screenshot({ path: desktopPng, fullPage: true });
      verifyPng(desktopPng);
      page.assertNoRuntimeErrors("S1 desktop");

      // Mobile 390x844
      await page.setViewportSize({ width: 390, height: 844 });
      await new Promise((r) => setTimeout(r, 300));
      const mobileOverflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      assert.ok(
        mobileOverflow.scrollWidth <= mobileOverflow.innerWidth + 2,
        `Mobile report horizontal overflow: scrollWidth=${mobileOverflow.scrollWidth} > innerWidth=${mobileOverflow.innerWidth}`,
      );

      const mobilePng = path.join(SCREENSHOTS_DIR, "s1_studies_report_mobile.png");
      await page.screenshot({ path: mobilePng, fullPage: true });
      verifyPng(mobilePng);
      page.assertNoRuntimeErrors("S1 mobile");
    } finally {
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

// ---------------------------------------------------------------------------
// S2 (F3, F4, F5, F6): Studio Running State & SSE Lifecycle
// ---------------------------------------------------------------------------
test("S2 (F3, F4, F5, F6): Studio Idle -> Running -> Completed SSE lifecycle and s2_studio_{idle,running,completed}.png captures", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const sse = await studio.connectSSE("/api/events");
  try {
    const initEvt = await sse.waitForEvent("state_init", 5000);
    assert.ok(initEvt.data, "Expected state_init SSE payload");

    const page = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(studio.baseUrl, { waitUntil: "networkidle" });
      await selectStudioProject(page, "gemini_study_v2");

      await page.waitForFunction(
        () => {
          const text = document.body.innerText || "";
          return (
            /gemini_study_v2|Royal Study v2/i.test(text) &&
            /working\.blend/i.test(text) &&
            /idle/i.test(text) &&
            /9876|connected|offline|disconnected/i.test(text)
          );
        },
        undefined,
        { timeoutMs: 15000 },
      );
      page.assertNoRuntimeErrors("S2 idle");

      const idlePng = path.join(SCREENSHOTS_DIR, "s2_studio_idle.png");
      await page.screenshot({ path: idlePng, fullPage: true });
      verifyPng(idlePng);

      const fromIdx = sse.events.length;
      await clickVisibleControl(page, /beat\s*still|render\s*still|cycles\s*still/i);

      const started = await sse.waitForEvent("job_started", { fromIndex: fromIdx, timeoutMs: 15000 });
      await page.waitForFunction(
        () => /running|rendering|in progress/i.test(document.body.innerText || ""),
        undefined,
        { timeoutMs: 10000 },
      );

      const runningPng = path.join(SCREENSHOTS_DIR, "s2_studio_running.png");
      await page.screenshot({ path: runningPng, fullPage: true });
      verifyPng(runningPng);

      const finished = await sse.waitForEvent("job_finished", {
        fromIndex: fromIdx,
        predicate: (e) => e.data?.id === started.data?.id,
        timeoutMs: 120000,
      });
      assert.equal(finished.data?.status, "completed");

      const progressOrLog = sse.events
        .slice(fromIdx)
        .filter((e) => e.event === "job_progress" || e.event === "job_log");
      assert.ok(progressOrLog.length > 0, "Expected SSE job_progress/job_log events");

      await page.waitForFunction(
        () => !/\bRunning\b/.test(document.body.innerText || "") && /completed|idle|finished|ready/i.test(document.body.innerText || ""),
        undefined,
        { timeoutMs: 15000 },
      );

      const completedPng = path.join(SCREENSHOTS_DIR, "s2_studio_completed.png");
      await page.screenshot({ path: completedPng, fullPage: true });
      verifyPng(completedPng);
      page.assertNoRuntimeErrors("S2 completed");
    } finally {
      await page.close();
    }
  } finally {
    await sse.close();
    await browser.close();
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// S3 (F3, F4, F5, F7, F8): Physics & Behavior Attach, Configure, Apply & Bake
// ---------------------------------------------------------------------------
test("S3 (F3, F4, F5, F7, F8): Configure volumetric_plasma, behavior_flicker, and small-domain mantaflow_domain, Apply to Scene, inspectBlend(), Bake Physics in Blender, and capture s3_physics_inspector.png", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const sse = await studio.connectSSE("/api/events");
  try {
    await sse.waitForEvent("state_init", 5000);

    // Prepare fast small-domain Mantaflow + volumetric_plasma + behavior_flicker config
    const curMods = (await studio.fetchJson("/api/modules?project=gemini_study_v2")).data?.modules || [];
    const nextMods = curMods.map((m) => {
      if (m.type === "mantaflow_domain") {
        return {
          ...m,
          enabled: true,
          params: {
            ...m.params,
            resolution_max: 24,
            frame_start: 1,
            frame_end: 8,
            cache_dir: "cache_s3_test",
          },
        };
      }
      if (m.type === "volumetric_plasma") {
        return {
          ...m,
          enabled: true,
          params: { ...m.params, emission_power: 140.0 },
        };
      }
      if (m.type === "behavior_flicker") {
        return {
          ...m,
          enabled: true,
          params: { ...m.params, amplitude: 1.8, frequency: 0.5 },
        };
      }
      return m;
    });
    const flickerModCfg = nextMods.find((m) => m.type === "behavior_flicker");
    assert.ok(flickerModCfg, "Expected behavior_flicker module in gemini_study_v2");
    const flickerTargetName =
      flickerModCfg.params?.target_object || flickerModCfg.target_name || "Candle_Key_Light";
    const flickerProp = flickerModCfg.params?.target_property || "energy";
    const plasmaModCfg = nextMods.find((m) => m.type === "volumetric_plasma");
    assert.ok(plasmaModCfg, "Expected volumetric_plasma module in gemini_study_v2");

    const putRes = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: { project: "gemini_study_v2", modules: nextMods },
    });
    assert.equal(putRes.status, 200, `PUT /api/modules failed: ${putRes.rawText}`);

    const page = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(studio.baseUrl, { waitUntil: "networkidle" });
      await selectStudioProject(page, "gemini_study_v2");
      await tryClickVisibleControl(page, /physics|behavior|modules|inspector/i);

      await page.waitForFunction(
        () => /mantaflow|volumetric|flicker/i.test(document.body.innerText || ""),
        undefined,
        { timeoutMs: 10000 },
      );

      // Click Apply to Scene in UI
      const fromApply = sse.events.length;
      await clickVisibleControl(page, /apply\s*to\s*scene|apply\s*modules/i);
      const applyStart = await sse.waitForEvent("job_started", { fromIndex: fromApply, timeoutMs: 15000 });
      const applyFinish = await sse.waitForEvent("job_finished", {
        fromIndex: fromApply,
        predicate: (e) => e.data?.id === applyStart.data?.id,
        timeoutMs: 90000,
      });
      assert.equal(applyFinish.data?.status, "completed", `Apply failed: ${JSON.stringify(applyFinish.data)}`);

      const workBlend = path.join(REPO_ROOT, "studio", "work", "gemini_study_v2", "working.blend");
      const appliedInfo = await inspectBlend(workBlend);
      const fluidDom = appliedInfo.objects.find((o) =>
        o.modifiers.some((m) => m.type === "FLUID" && m.fluid_type === "DOMAIN"),
      );
      assert.ok(fluidDom, "Expected FLUID DOMAIN modifier in working.blend");
      const domMod = fluidDom.modifiers.find((m) => m.type === "FLUID" && m.fluid_type === "DOMAIN");
      assert.equal(domMod.domain_settings.resolution_max, 24);
      assert.equal(domMod.domain_settings.cache_frame_start, 1);
      assert.equal(domMod.domain_settings.cache_frame_end, 8);

      const plasmaMat = appliedInfo.materials.find((m) => m.name === plasmaModCfg.target_name);
      assert.ok(plasmaMat, `Expected volumetric_plasma material '${plasmaModCfg.target_name}' in working.blend`);
      assert.ok(
        plasmaMat.node_types.includes("ShaderNodeVolumePrincipled") ||
          plasmaMat.node_types.includes("ShaderNodeEmission"),
        `Expected volumetric shader nodes on ${plasmaModCfg.target_name}, got ${JSON.stringify(plasmaMat.node_types)}`,
      );

      const flickerObj = appliedInfo.objects.find((o) => o.name === flickerTargetName);
      assert.ok(flickerObj, `Expected behavior_flicker target '${flickerTargetName}' in working.blend`);
      const flickerDrivers = [
        ...(flickerObj.driver_data_paths || []),
        ...(flickerObj.data_driver_data_paths || []),
      ];
      assert.ok(
        flickerDrivers.includes(flickerProp),
        `Expected behavior_flicker driver '${flickerProp}' on ${flickerTargetName} (driver_data_paths or data_driver_data_paths), got ${JSON.stringify({ driver_data_paths: flickerObj.driver_data_paths, data_driver_data_paths: flickerObj.data_driver_data_paths })}`,
      );

      // Click Bake Physics in Blender in UI
      const fromBake = sse.events.length;
      await clickVisibleControl(page, /bake\s*physics/i);
      const bakeStart = await sse.waitForEvent("job_started", { fromIndex: fromBake, timeoutMs: 15000 });
      const bakeFinish = await sse.waitForEvent("job_finished", {
        fromIndex: fromBake,
        predicate: (e) => e.data?.id === bakeStart.data?.id,
        timeoutMs: 120000,
      });
      assert.equal(bakeFinish.data?.status, "completed", `Bake failed: ${JSON.stringify(bakeFinish.data)}`);

      // Verify OpenVDB cache files and bake_status === "baked"
      const cachesDir = path.join(REPO_ROOT, "studio", "work", "gemini_study_v2", "caches");
      assert.ok(fs.existsSync(cachesDir), `Caches directory missing: ${cachesDir}`);
      const vdbFiles = [];
      const walk = (d) => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, ent.name);
          if (ent.isDirectory()) walk(p);
          else if (ent.name.endsWith(".vdb")) vdbFiles.push(p);
        }
      };
      walk(cachesDir);
      assert.ok(vdbFiles.length > 0, `Expected OpenVDB .vdb files under ${cachesDir}`);

      const modsAfter = (await studio.fetchJson("/api/modules?project=gemini_study_v2")).data?.modules || [];
      const domAfter = modsAfter.find((m) => m.type === "mantaflow_domain");
      assert.equal(domAfter?.bake_status, "baked", `Expected bake_status === "baked", got ${domAfter?.bake_status}`);

      await page.waitForFunction(
        () => /baked/i.test(document.body.innerText || ""),
        undefined,
        { timeoutMs: 10000 },
      );

      const s3Png = path.join(SCREENSHOTS_DIR, "s3_physics_inspector.png");
      await page.screenshot({ path: s3Png, fullPage: true });
      verifyPng(s3Png);
      page.assertNoRuntimeErrors("S3");
    } finally {
      await page.close();
    }
  } finally {
    await sse.close();
    await browser.close();
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// S4 (F6, F9, F10, F11): Story Beats & Camera Sync + Preview Render + UI Stage
// ---------------------------------------------------------------------------
test("S4 (F6, F9, F10, F11): Author Story Beat with camera motion, TRACK_TO, lens/fstop, and physics_cues, Sync to Blender, inspect layered actions, render viewport + beat_still PNGs, capture s4_beats_stage.png", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const sse = await studio.connectSSE("/api/events");
  try {
    await sse.waitForEvent("state_init", 5000);
    const page = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(studio.baseUrl, { waitUntil: "networkidle" });
      await selectStudioProject(page, "gemini_study_v2");
      await tryClickVisibleControl(page, /beats|story|sequencer/i);

      const beforeBeatCount = await page.evaluate(
        () => document.querySelectorAll("#beatList [data-beat-id]").length,
      );
      await clickVisibleControl(page, /\b(add|new)\s*beat\b|\+\s*beat/i);
      await page.waitForFunction(
        (prevCount) => {
          const ready = document.body?.dataset?.studioReady === "true";
          const items = document.querySelectorAll("#beatList [data-beat-id]");
          const heading = document.getElementById("beatEditorHeading")?.textContent || "";
          const saveBtn = document.getElementById("btnSaveBeats");
          return (
            ready &&
            items.length > prevCount &&
            /New Beat/i.test(heading) &&
            Boolean(saveBtn && !saveBtn.disabled)
          );
        },
        beforeBeatCount,
        { timeoutMs: 10000 },
      );
      const titleSet = await setInputBySemantics(page, {
        keyPatterns: ["beat.*title", "^title$", "beatTitle"],
        labelPattern: /\b(beat\s*)?title\b/i,
        value: "S4 Hero Ignition Beat",
      });
      assert.ok(titleSet.ok, "Could not locate Beat Title input in Studio UI");
      const startSet = await setInputBySemantics(page, {
        keyPatterns: ["frame_start", "start_frame"],
        labelPattern: /start\s*frame|frame\s*start/i,
        value: "1",
      });
      assert.ok(startSet.ok, "Could not locate Beat frame_start input in Studio UI");
      const endSet = await setInputBySemantics(page, {
        keyPatterns: ["frame_end", "end_frame"],
        labelPattern: /end\s*frame|frame\s*end/i,
        value: "24",
      });
      assert.ok(endSet.ok, "Could not locate Beat frame_end input in Studio UI");
      const lensSet = await setInputBySemantics(page, {
        keyPatterns: ["lens_start", "lens"],
        labelPattern: /lens/i,
        value: "52",
      });
      assert.ok(lensSet.ok, "Could not locate Beat lens input in Studio UI");
      const fstopSet = await setInputBySemantics(page, {
        keyPatterns: ["fstop", "aperture"],
        labelPattern: /f-?stop|aperture/i,
        value: "2.0",
      });
      assert.ok(fstopSet.ok, "Could not locate Beat fstop input in Studio UI");
      await clickBeatsSaveControl(page);
      await page.waitForFunction(
        () => (document.getElementById("beatList")?.textContent || "").includes("S4 Hero Ignition Beat"),
        undefined,
        { timeoutMs: 10000 },
      );

      // Ensure full camera_motion + physics_cues are attached on the active beat
      const beatsRes = await studio.fetchJson("/api/beats?project=gemini_study_v2");
      const modsRes = await studio.fetchJson("/api/modules?project=gemini_study_v2");
      const cueMod = (modsRes.data?.modules || []).find((m) => m.type.startsWith("behavior_")) || modsRes.data?.modules?.[0];
      const beatsDoc = beatsRes.data;
      const idx = beatsDoc.beats.findIndex((b) => b.title === "S4 Hero Ignition Beat");
      const targetIdx = idx >= 0 ? idx : beatsDoc.beats.length - 1;
      const targetBeat = beatsDoc.beats[targetIdx];
      beatsDoc.beats[targetIdx] = {
        ...targetBeat,
        title: "S4 Hero Ignition Beat",
        frame_start: 1,
        frame_end: 24,
        preview_frame: 12,
        camera: "Cam_S4_Hero",
        camera_motion: {
          ...targetBeat.camera_motion,
          start_loc: [1.3, -2.3, 1.1],
          end_loc: [0.75, -1.65, 0.92],
          target_start: [0.0, 0.0, 0.45],
          target_end: [0.1, 0.0, 0.5],
          focus_start: [0.0, 0.0, 0.45],
          focus_end: [0.1, 0.0, 0.5],
          lens_start_mm: 52,
          lens_end_mm: 85,
          fstop: 2.0,
          target_object: "Tgt_Cam_S4_Hero",
          focus_object: "Focus_Cam_S4_Hero",
        },
        physics_cues: cueMod
          ? [
              {
                module_id: cueMod.id,
                cue_name: `cue_${cueMod.id}`,
                frame_start: 2,
                frame_end: 22,
                intensity_start: 0.1,
                intensity_end: 1.0,
                easing: "BEZIER",
              },
            ]
          : [],
      };
      await studio.fetchJson("/api/beats?project=gemini_study_v2", {
        method: "PUT",
        body: beatsDoc,
      });

      // Reload so UI reflects full beat state, then click Sync to Blender
      await page.goto(studio.baseUrl, { waitUntil: "networkidle" });
      await selectStudioProject(page, "gemini_study_v2");
      await tryClickVisibleControl(page, /beats|story|sequencer/i);

      const fromSync = sse.events.length;
      await clickVisibleControl(page, /sync\s*to\s*blender|sync\s*beats/i);
      const syncStart = await sse.waitForEvent("job_started", { fromIndex: fromSync, timeoutMs: 15000 });
      const syncFinish = await sse.waitForEvent("job_finished", {
        fromIndex: fromSync,
        predicate: (e) => e.data?.id === syncStart.data?.id,
        timeoutMs: 90000,
      });
      assert.equal(syncFinish.data?.status, "completed");

      const workBlend = path.join(REPO_ROOT, "studio", "work", "gemini_study_v2", "working.blend");
      const info = await inspectBlend(workBlend);
      const cam = info.cameras.find((c) => c.name === "Cam_S4_Hero");
      assert.ok(cam, "Cam_S4_Hero missing in working.blend");
      assert.ok(cam.constraints.some((c) => c.type === "TRACK_TO" && c.target === "Tgt_Cam_S4_Hero"));
      assert.equal(cam.use_dof, true);
      assert.ok(info.timeline_markers.some((m) => m.name === targetBeat.id && m.camera === "Cam_S4_Hero"));
      const camAct = info.actions.find((a) => a.name === cam.action || a.data_paths.includes("location"));
      assert.ok(camAct && camAct.is_layered && camAct.fcurve_count > 0, "Missing Blender 5.3 layered action");
      if (cueMod) {
        const rig = info.objects.find((o) => o.name === "Studio_Cue_Rig");
        assert.ok(rig && `cue_${cueMod.id}` in rig.custom_props, "Cue property missing on Studio_Cue_Rig");
      }

      // Viewport preview + beat_still render
      const vpRes = await studio.fetchJson("/api/blender/viewport-preview", {
        method: "POST",
        body: { project: "gemini_study_v2", beat_id: targetBeat.id, frame: 12, camera: "Cam_S4_Hero" },
        timeoutMs: 60000,
      });
      assert.equal(vpRes.status, 200, `Viewport preview failed: ${vpRes.rawText}`);

      const fromRender = sse.events.length;
      const stillRes = await studio.fetchJson("/api/render/preview", {
        method: "POST",
        body: {
          project: "gemini_study_v2",
          mode: "beat_still",
          beat_id: targetBeat.id,
          frame: 12,
          camera: "Cam_S4_Hero",
          width: 640,
          height: 360,
          samples: 12,
        },
      });
      assert.ok([200, 202].includes(stillRes.status));
      const renJobId = stillRes.data?.job?.id || stillRes.data?.id;
      const renDone = await sse.waitForEvent("job_finished", {
        fromIndex: fromRender,
        predicate: (e) => e.data?.id === renJobId,
        timeoutMs: 120000,
      });
      assert.equal(renDone.data?.status, "completed");

      const outFiles = fs
        .readdirSync(path.join(REPO_ROOT, "renders", "studio", "gemini_study_v2"))
        .filter((f) => f.endsWith(".png"));
      assert.ok(outFiles.length >= 2, "Expected viewport and beat_still PNGs under renders/studio/gemini_study_v2/");
      for (const f of outFiles) {
        verifyPng(path.join(REPO_ROOT, "renders", "studio", "gemini_study_v2", f));
      }

      await page.waitForFunction(
        () => {
          const imgs = Array.from(document.querySelectorAll("img"));
          return imgs.some((img) => img.complete && img.naturalWidth > 0);
        },
        undefined,
        { timeoutMs: 15000 },
      );

      const s4Png = path.join(SCREENSHOTS_DIR, "s4_beats_stage.png");
      await page.screenshot({ path: s4Png, fullPage: true });
      verifyPng(s4Png);
      page.assertNoRuntimeErrors("S4");
    } finally {
      await page.close();
    }
  } finally {
    await sse.close();
    await browser.close();
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// S5 (F3, F8, F9, F11): Preserved v1 Assets Integrity Check
// ---------------------------------------------------------------------------
test("S5 (F3, F8, F9, F11): Execute module/beat edits, apply, sync, and beat_still render on gemini_study while keeping all preserved v1 assets byte-identical", async () => {
  const snap = capturePreservedSnapshot();
  const studio = await startStudio();
  try {
    const modRes = await studio.fetchJson("/api/modules?project=gemini_study");
    assert.equal(modRes.status, 200);
    const putMod = await studio.fetchJson("/api/modules?project=gemini_study", {
      method: "PUT",
      body: {
        project: "gemini_study",
        modules: (modRes.data?.modules || []).map((m, i) =>
          i === 0 ? { ...m, label: `${m.label} (S5)` } : m,
        ),
      },
    });
    assert.equal(putMod.status, 200);

    const beatsRes = await studio.fetchJson("/api/beats?project=gemini_study");
    assert.equal(beatsRes.status, 200);
    const beatsDoc = beatsRes.data;
    const putBeats = await studio.fetchJson("/api/beats?project=gemini_study", {
      method: "PUT",
      body: {
        ...beatsDoc,
        beats: beatsDoc.beats.map((b, i) =>
          i === 0 ? { ...b, notes: "S5 non-destructive edit" } : b,
        ),
      },
    });
    assert.equal(putBeats.status, 200);

    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "gemini_study" },
    });
    assert.ok([200, 202].includes(applyRes.status));
    assert.equal(
      (await studio.waitForJobFinish(applyRes.data?.job?.id || applyRes.data?.id, { timeoutMs: 90000 })).status,
      "completed",
    );

    const syncRes = await studio.fetchJson("/api/beats/sync", {
      method: "POST",
      body: { project: "gemini_study" },
    });
    assert.ok([200, 202].includes(syncRes.status));
    assert.equal(
      (await studio.waitForJobFinish(syncRes.data?.job?.id || syncRes.data?.id, { timeoutMs: 90000 })).status,
      "completed",
    );

    const renRes = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: {
        project: "gemini_study",
        mode: "beat_still",
        frame: 1,
        width: 640,
        height: 360,
        samples: 8,
      },
    });
    assert.ok([200, 202].includes(renRes.status));
    assert.equal(
      (await studio.waitForJobFinish(renRes.data?.job?.id || renRes.data?.id, { timeoutMs: 120000 })).status,
      "completed",
    );

    assert.ok(
      fs.existsSync(path.join(REPO_ROOT, "studio", "work", "gemini_study", "working.blend")),
      "Working blend missing under studio/work/gemini_study/",
    );
    assert.ok(
      fs.existsSync(path.join(REPO_ROOT, "studio", "configs", "gemini_study.studio.json")),
      "Studio config missing under studio/configs/gemini_study.studio.json",
    );
    const v1WorkRenders = fs
      .readdirSync(path.join(REPO_ROOT, "renders", "studio", "gemini_study"))
      .filter((f) => f.endsWith(".png"));
    assert.ok(v1WorkRenders.length > 0, "Expected PNG render under renders/studio/gemini_study/");
    verifyPng(path.join(REPO_ROOT, "renders", "studio", "gemini_study", v1WorkRenders[0]));

    assertPreservedIntact(snap);
  } finally {
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// S6 (F3, F4, F5, F6, F10, F11): Multi-Project Switch & Error/Recovery
// ---------------------------------------------------------------------------
test("S6 (F3, F4, F5, F6, F10, F11): Switch projects in UI, handle 400 validation error, mid-flight cancel with dead PID, offline BLENDER_MCP_PORT graceful banner & recovery, capture s6_error_recovery.png", async () => {
  // Part A: Multi-project switching, 400 validation UI feedback, and mid-flight cancel
  const studio1 = await startStudio();
  const browser = await launchBrowser({ headless: true });
  try {
    const page1 = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      await page1.goto(studio1.baseUrl, { waitUntil: "networkidle" });
      for (const pid of ["gemini_study_v2", "gemini_study", "dark_lab"]) {
        await selectStudioProject(page1, pid);
        const st = await studio1.fetchJson(`/api/state?project=${encodeURIComponent(pid)}`);
        assert.equal(st.status, 200);
        await page1.waitForFunction(
          (p) => {
            const selects = Array.from(document.querySelectorAll("select"));
            const sel = selects.find((s) => Array.from(s.options).some((o) => o.value === p));
            return Boolean(sel && sel.value === p);
          },
          pid,
          { timeoutMs: 5000 },
        );
      }
      page1.assertNoRuntimeErrors("S6 project switches");

      // Invalid input 400 validation check (API + UI inline feedback)
      const beatsBefore = (await studio1.fetchJson("/api/beats?project=dark_lab")).data;
      const badPut = await studio1.fetchJson("/api/beats?project=dark_lab", {
        method: "PUT",
        body: {
          ...beatsBefore,
          beats: beatsBefore.beats.map((b, i) =>
            i === 0 ? { ...b, frame_start: 100, frame_end: 10 } : b,
          ),
        },
      });
      assert.equal(badPut.status, 400, `Expected 400 for invalid frame range, got ${badPut.status}`);
      assert.equal(badPut.data?.ok, false);
      assert.ok(badPut.data?.error && badPut.data?.code);

      // Trigger invalid frame range in UI to confirm visible inline error feedback (never alert())
      await tryClickVisibleControl(page1, /beats|story|sequencer/i);
      const startSet = await setInputBySemantics(page1, {
        keyPatterns: ["frame_start", "start_frame"],
        labelPattern: /start\s*frame|frame\s*start/i,
        value: "250",
      });
      assert.ok(startSet.ok, "Could not locate beat frame_start input in Studio UI for S6 validation check");
      const endSet = await setInputBySemantics(page1, {
        keyPatterns: ["frame_end", "end_frame"],
        labelPattern: /end\s*frame|frame\s*end/i,
        value: "10",
      });
      assert.ok(endSet.ok, "Could not locate beat frame_end input in Studio UI for S6 validation check");

      let playwrightDialogMessage = null;
      if (typeof page1.raw?.on === "function") {
        page1.raw.on("dialog", async (dialog) => {
          playwrightDialogMessage = dialog.message();
          await dialog.dismiss();
        });
      }
      await page1.evaluate(() => {
        window.__e2eAlertCalls = [];
        window.alert = (msg) => {
          window.__e2eAlertCalls.push(String(msg));
        };
      });

      await clickBeatsSaveControl(page1);
      await page1.waitForFunction(
        () => {
          const inlineCandidates = Array.from(
            document.querySelectorAll(
              "[role='alert'], .error, .error-banner, .alert-error, .validation-error, .inline-error, [data-testid*='error' i], .toast-error, .banner, .status-error",
            ),
          );
          const hasVisibleInlineError = inlineCandidates.some((el) => {
            const st = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return (
              st.display !== "none" &&
              st.visibility !== "hidden" &&
              r.width > 0 &&
              r.height > 0 &&
              /error|invalid|frame_end|frame_start|must/i.test(el.textContent || "")
            );
          });
          if (hasVisibleInlineError) return true;
          return /error|invalid|frame_end|must be/i.test(document.body.innerText || "");
        },
        undefined,
        { timeoutMs: 8000 },
      );

      const alertCalls = await page1.evaluate(() => window.__e2eAlertCalls || []);
      assert.equal(
        playwrightDialogMessage,
        null,
        `Studio UI triggered browser dialog instead of inline error feedback: ${playwrightDialogMessage}`,
      );
      assert.deepEqual(
        alertCalls,
        [],
        `Studio UI called window.alert() instead of inline error feedback: ${JSON.stringify(alertCalls)}`,
      );

      // Mid-flight job cancellation + dead PID verification
      const sse = await studio1.connectSSE("/api/events");
      try {
        await sse.waitForEvent("state_init", 5000);
        const fromIdx = sse.events.length;
        const jobRes = await studio1.fetchJson("/api/render/preview", {
          method: "POST",
          body: {
            project: "dark_lab",
            mode: "eevee",
            frame_start: 1,
            frame_end: 48,
            width: 960,
            height: 540,
          },
        });
        assert.ok([200, 202].includes(jobRes.status));
        const started = await sse.waitForEvent("job_started", { fromIndex: fromIdx, timeoutMs: 15000 });
        const pid = started.data?.pid;
        assert.ok(Number.isInteger(pid) && pid > 0, `Expected live subprocess PID, got ${pid}`);

        await clickVisibleControl(page1, /\bcancel\b/i);
        const finished = await sse.waitForEvent("job_finished", {
          fromIndex: fromIdx,
          predicate: (e) => e.data?.id === started.data?.id,
          timeoutMs: 20000,
        });
        assert.ok(["cancelled", "canceled"].includes(String(finished.data?.status).toLowerCase()));

        let alive = true;
        const killDeadline = Date.now() + 3000;
        while (Date.now() < killDeadline) {
          try {
            process.kill(pid, 0);
            await new Promise((r) => setTimeout(r, 100));
          } catch (err) {
            if (err.code === "ESRCH") {
              alive = false;
              break;
            }
            throw err;
          }
        }
        assert.equal(alive, false, `Cancelled job subprocess PID ${pid} is still alive`);
      } finally {
        await sse.close();
      }
      const diag1 = page1.getDiagnostics();
      assert.deepEqual(diag1.pageErrors, [], `Uncaught pageErrors in S6 Part A: ${JSON.stringify(diag1.pageErrors)}`);
    } finally {
      await page1.close();
    }
  } finally {
    await studio1.stop();
  }

  // Part B: Offline BLENDER_MCP_PORT graceful banner + recovery
  const closedMcpPort = await allocateFreePort();
  const studioOffline = await startStudio({
    env: { BLENDER_MCP_PORT: String(closedMcpPort) },
  });
  try {
    const stateOffline = await studioOffline.fetchJson("/api/state?project=dark_lab");
    assert.equal(stateOffline.status, 200);
    assert.equal(stateOffline.data?.blender?.connected, false);
    assert.ok(stateOffline.data?.blender?.error, "Expected non-empty blender.error when MCP offline");

    const page2 = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      await page2.goto(studioOffline.baseUrl, { waitUntil: "networkidle" });
      await selectStudioProject(page2, "dark_lab");
      await page2.waitForFunction(
        () => /offline|disconnected|unavailable|not connected/i.test(document.body.innerText || ""),
        undefined,
        { timeoutMs: 10000 },
      );

      const s6Png = path.join(SCREENSHOTS_DIR, "s6_error_recovery.png");
      await page2.screenshot({ path: s6Png, fullPage: true });
      verifyPng(s6Png);
      page2.assertNoRuntimeErrors("S6 offline MCP");
    } finally {
      await page2.close();
    }

    // Recovery: CLI scene introspection + viewport render still succeed when MCP is offline
    const sceneRec = await studioOffline.fetchJson("/api/blender/scene?project=dark_lab", {
      timeoutMs: 60000,
    });
    assert.equal(sceneRec.status, 200);
    assert.ok((sceneRec.data?.objects || []).length > 0);

    const vpRec = await studioOffline.fetchJson("/api/render/preview", {
      method: "POST",
      body: {
        project: "dark_lab",
        mode: "viewport",
        frame: 1,
        width: 480,
        height: 270,
      },
      timeoutMs: 60000,
    });
    assert.ok([200, 202].includes(vpRec.status));
    const vpJob = vpRec.data?.job?.id || vpRec.data?.id;
    const vpDone = await studioOffline.waitForJobFinish(vpJob, { timeoutMs: 90000 });
    assert.equal(vpDone.status, "completed");
  } finally {
    await studioOffline.stop();
    await browser.close();
  }
});
