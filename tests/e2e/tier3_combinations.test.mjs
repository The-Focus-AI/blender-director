import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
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

const E2E_DIR = path.join(REPO_ROOT, "tests", "e2e");
const CONFIGS_DIR = path.join(REPO_ROOT, "studio", "configs");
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
const tempDirsToClean = new Set();

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(E2E_DIR, `.tmp_${prefix}_${process.pid}_`));
  tempDirsToClean.add(dir);
  return dir;
}

async function startStaticHttpServer(rootDir) {
  const port = await allocateFreePort();
  const mimeTypes = {
    ".html": "text/html; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".mp4": "video/mp4",
    ".py": "text/plain; charset=utf-8",
  };

  const server = http.createServer((req, res) => {
    const reqPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
    const abs = path.resolve(rootDir, rel);
    if (abs !== rootDir && !abs.startsWith(rootDir + path.sep)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, { "Content-Type": mimeTypes[ext] || "application/octet-stream" });
    fs.createReadStream(abs).pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function selectStudioProject(page, projectId) {
  await page.waitForFunction(
    (pid) => {
      const selects = Array.from(document.querySelectorAll("select"));
      return selects.some((sel) => Array.from(sel.options).some((o) => o.value === pid));
    },
    projectId,
    { timeoutMs: 15000 },
  );
  const selectorFound = await page.evaluate((pid) => {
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
  assert.ok(selectorFound, `Studio UI project switcher missing option '${projectId}'`);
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
  const result = await page.evaluate(
    ({ keys, lPat, lFlags, val }) => {
      const labelRe = lPat ? new RegExp(lPat, lFlags) : null;
      const inputs = Array.from(document.querySelectorAll("input, textarea, select"));

      const isVisible = (el) => {
        const st = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
      };

      let target = null;

      // 1. Match attributes / data-testid / name / id / aria-label / placeholder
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

      // 2. Match associated <label>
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
      return { ok: true, id: target.id || target.name || target.getAttribute("data-testid") || target.tagName };
    },
    {
      keys: keyPatterns,
      lPat: labelPattern ? labelPattern.source : null,
      lFlags: labelPattern ? labelPattern.flags : "",
      val: value,
    },
  );
  return result;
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
    // 1. Prefer explicit Save Beats / Save Story / Save Sequence / Save & Sync control
    const explicit = buttons.find((el) =>
      /save\s*(beat|beats|story|sequence|config|changes)|save\s*&?\s*sync/i.test(labelOf(el)),
    );
    if (explicit) {
      explicit.scrollIntoView({ block: "center", inline: "center" });
      explicit.click();
      return labelOf(explicit);
    }

    // 2. Otherwise find a generic "Save" button inside a beat/sequencer panel (avoiding Save Modules)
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

async function tryClickBeatsSaveIfEnabled(page) {
  return await page.evaluate(() => {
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
    return null;
  });
}

async function clickBeatReorderControl(page, beatTitle, direction = "up") {
  const clicked = await page.evaluate(
    ({ title, dir }) => {
      const dirRe =
        dir === "down"
          ? /move\s*down|reorder\s*down|\bdown\b|▼|↓/i
          : /move\s*up|reorder\s*up|\bup\b|▲|↑/i;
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

      const items = Array.from(
        document.querySelectorAll(
          "[data-beat-id], .beat-item, .beat-row, [data-testid*='beat-item' i], [data-testid*='beat-row' i]",
        ),
      );
      const targetItem =
        items.find((el) => (el.textContent || "").includes(title)) ||
        items.find(
          (el) =>
            el.classList.contains("active") ||
            el.classList.contains("selected") ||
            el.getAttribute("aria-selected") === "true",
        );

      if (targetItem) {
        // Ensure target beat item is selected if clickable
        targetItem.click();
        const itemBtns = Array.from(targetItem.querySelectorAll("button, [role='button']")).filter(isVisibleEnabled);
        const rowBtn = itemBtns.find((b) => dirRe.test(labelOf(b)));
        if (rowBtn) {
          rowBtn.scrollIntoView({ block: "center", inline: "center" });
          rowBtn.click();
          return { clicked: labelOf(rowBtn), scope: "beat-row" };
        }
      }

      const allBtns = Array.from(document.querySelectorAll("button, [role='button']")).filter(isVisibleEnabled);
      const toolbarBtn = allBtns.find((b) =>
        dir === "down"
          ? /move\s*down|reorder\s*down/i.test(labelOf(b))
          : /move\s*up|reorder\s*up/i.test(labelOf(b)),
      );
      if (toolbarBtn) {
        toolbarBtn.scrollIntoView({ block: "center", inline: "center" });
        toolbarBtn.click();
        return { clicked: labelOf(toolbarBtn), scope: "toolbar" };
      }

      const anyDirBtn = allBtns.find((b) => dirRe.test(labelOf(b)));
      if (anyDirBtn) {
        anyDirBtn.scrollIntoView({ block: "center", inline: "center" });
        anyDirBtn.click();
        return { clicked: labelOf(anyDirBtn), scope: "fallback" };
      }
      return null;
    },
    { title: beatTitle, dir: direction },
  );
  assert.ok(
    clicked && clicked.clicked,
    `Expected visible enabled beat reorder control (${direction}) for '${beatTitle}' in Studio UI`,
  );
  return clicked;
}

before(() => {
  preservedSnapshot = capturePreservedSnapshot();
  fileRuntimeSnapshot = snapshotStudioRuntimeState();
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
  for (const d of tempDirsToClean) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  tempDirsToClean.clear();
});

after(async () => {
  await Promise.allSettled([cleanupAllStudios(), cleanupAllBrowsers()]);
  if (fileRuntimeSnapshot) {
    restoreStudioRuntimeState(fileRuntimeSnapshot);
  }
  for (const d of tempDirsToClean) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  tempDirsToClean.clear();
  if (preservedSnapshot) {
    assertPreservedIntact(preservedSnapshot);
  }
});

// ---------------------------------------------------------------------------
// T3-01 (F1, F2): Study Inspector generation + verify_report.py + Chromium file:// & HTTP
// ---------------------------------------------------------------------------
test("T3-01 (F1, F2): Generate study report on studies/ into temp dir, pass verify_report.py and Chromium verifyHtmlLocalAssets under file:// and Studio HTTP", async () => {
  const outDir = makeTempDir("t3_01_report");

  const genRes = await execFileAsync(
    "python3",
    [GEN_SCRIPT, "--input", path.join(REPO_ROOT, "studies"), "--output", outDir],
    { cwd: REPO_ROOT, timeout: 60000 },
  );
  assert.ok(fs.existsSync(path.join(outDir, "index.html")), "Generated index.html missing");
  assert.ok(fs.existsSync(path.join(outDir, "assets")), "Generated assets/ missing");
  assert.ok(genRes.stdout.length >= 0);

  const verRes = await execFileAsync(
    "python3",
    [VERIFY_SCRIPT, "--report", outDir, "--json"],
    { cwd: REPO_ROOT, timeout: 30000 },
  );
  const verJson = JSON.parse(verRes.stdout);
  assert.equal(verJson.ok, true, `verify_report.py failed: ${verRes.stdout}`);
  assert.equal(verJson.errors?.length || 0, 0);
  assert.equal(verJson.external_urls?.length || 0, 0);

  const browser = await launchBrowser({ headless: true });
  const httpSrv = await startStaticHttpServer(outDir);
  const studio = await startStudio();
  try {
    const page1 = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const fileRes = await verifyHtmlLocalAssets(
        pathToFileURL(path.join(outDir, "index.html")).href,
        { browserPage: page1, allowExternal: false },
      );
      assert.ok(fileRes.imageCount >= 4, `Expected >=4 images under file://, got ${fileRes.imageCount}`);
      assert.ok(fileRes.videoCount >= 2, `Expected >=2 videos under file://, got ${fileRes.videoCount}`);
    } finally {
      await page1.close();
    }

    const page2 = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      // Check temp output served over HTTP
      const httpRes = await verifyHtmlLocalAssets(`${httpSrv.baseUrl}/index.html`, {
        browserPage: page2,
        allowExternal: false,
      });
      assert.ok(httpRes.imageCount >= 4, "HTTP report render missing images");
    } finally {
      await page2.close();
    }

    // If Studio also mounts /studies/report/ over HTTP, verify it cleanly in Chromium too
    const studioProbe = await studio.fetchRaw("/studies/report/index.html");
    if (studioProbe.status === 200) {
      const page3 = await createPage(browser, { viewport: { width: 1440, height: 900 } });
      try {
        const stRes = await verifyHtmlLocalAssets(`${studio.baseUrl}/studies/report/index.html`, {
          browserPage: page3,
          allowExternal: false,
        });
        assert.ok(stRes.imageCount >= 4, "Studio HTTP /studies/report/ missing images");
      } finally {
        await page3.close();
      }
    }
  } finally {
    await studio.stop();
    await httpSrv.close();
    await browser.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T3-02 (F3, F4): Project switching & distinct /api/blender/scene introspection
// ---------------------------------------------------------------------------
test("T3-02 (F3, F4): Switching gemini_study_v2 -> gemini_study -> dark_lab returns distinct scene objects and cameras per project .blend", async () => {
  const studio = await startStudio();
  try {
    const projRes = await studio.fetchJson("/api/projects");
    assert.equal(projRes.status, 200);
    const ids = (projRes.data?.projects || []).map((p) => p.id);
    for (const reqId of ["gemini_study_v2", "gemini_study", "dark_lab"]) {
      assert.ok(ids.includes(reqId), `Missing project '${reqId}' in GET /api/projects`);
    }

    const scenes = {};
    for (const id of ["gemini_study_v2", "gemini_study", "dark_lab"]) {
      const st = await studio.fetchJson(`/api/state?project=${encodeURIComponent(id)}`);
      assert.equal(st.status, 200);
      assert.equal(st.data?.active_project, id);

      const sc = await studio.fetchJson(`/api/blender/scene?project=${encodeURIComponent(id)}`, {
        timeoutMs: 60000,
      });
      assert.equal(sc.status, 200, `GET /api/blender/scene?project=${id} failed: ${sc.rawText}`);
      const objNames = (sc.data?.objects || []).map((o) => o.name);
      const camNames = (sc.data?.cameras || []).map((c) => c.name);
      assert.ok(objNames.length > 0, `Project ${id} returned 0 scene objects`);
      assert.ok(camNames.length > 0, `Project ${id} returned 0 cameras`);
      scenes[id] = {
        objects: new Set(objNames),
        cameras: new Set(camNames),
        materials: new Set((sc.data?.materials || []).map((m) => m.name)),
      };
    }

    // Distinctness checks across all 3 scenes
    assert.ok(
      scenes.gemini_study_v2.objects.has("S1_Argon_SmokeDomain") ||
        scenes.gemini_study_v2.materials.has("Mat_V2_ArgonVol"),
      "gemini_study_v2 scene missing v2 volumetric objects/materials",
    );
    assert.ok(
      !scenes.gemini_study.objects.has("S1_Argon_SmokeDomain"),
      "gemini_study (v1) should not contain v2 S1_Argon_SmokeDomain",
    );
    assert.ok(
      !scenes.dark_lab.objects.has("S1_Argon_SmokeDomain") &&
        !scenes.dark_lab.materials.has("Mat_V2_ArgonVol"),
      "dark_lab scene should be distinct from gemini_study_v2",
    );
    const diffV2VsLab = [...scenes.gemini_study_v2.objects].filter(
      (n) => !scenes.dark_lab.objects.has(n),
    );
    assert.ok(diffV2VsLab.length > 0, "Expected distinct object sets between gemini_study_v2 and dark_lab");
  } finally {
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// T3-03 (F3, F5): SSE job events carry project attribution & isolated freshness
// ---------------------------------------------------------------------------
test("T3-03 (F3, F5): Job on gemini_study_v2 emits SSE job_started/job_finished with project tag while dark_lab freshness stays independent", async () => {
  const studio = await startStudio();
  const sse = await studio.connectSSE("/api/events");
  try {
    await sse.waitForEvent("state_init", 5000);
    const darkBefore = await studio.fetchJson("/api/state?project=dark_lab");
    assert.equal(darkBefore.status, 200);
    const darkFreshBefore = darkBefore.data?.freshness;

    const fromIdx = sse.events.length;
    const renderRes = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: {
        project: "gemini_study_v2",
        mode: "viewport",
        frame: 1,
        width: 480,
        height: 270,
      },
      timeoutMs: 30000,
    });
    assert.ok([200, 202].includes(renderRes.status), `Expected 200/202, got ${renderRes.status}: ${renderRes.rawText}`);
    const jobId = renderRes.data?.job?.id || renderRes.data?.id;

    const startedEvt = await sse.waitForEvent(
      "job_started",
      {
        fromIndex: fromIdx,
        predicate: (e) => e.data?.project === "gemini_study_v2",
        timeoutMs: 15000,
      },
    );
    assert.equal(startedEvt.data?.project, "gemini_study_v2");
    if (jobId) assert.equal(startedEvt.data?.id, jobId);

    const finishedEvt = await sse.waitForEvent(
      "job_finished",
      {
        fromIndex: fromIdx,
        predicate: (e) => e.data?.id === startedEvt.data?.id,
        timeoutMs: 90000,
      },
    );
    assert.equal(finishedEvt.data?.project, "gemini_study_v2");
    assert.equal(finishedEvt.data?.status, "completed");

    const darkAfter = await studio.fetchJson("/api/state?project=dark_lab");
    assert.equal(darkAfter.status, 200);
    assert.deepEqual(
      darkAfter.data?.freshness?.timestamps,
      darkFreshBefore?.timestamps,
      "dark_lab freshness timestamps mutated by gemini_study_v2 job",
    );
    assert.deepEqual(
      darkAfter.data?.freshness?.hashes?.rendered,
      darkFreshBefore?.hashes?.rendered,
      "dark_lab rendered hash mutated by gemini_study_v2 job",
    );
  } finally {
    await sse.close();
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// T3-04 (F4, F6): Live Blender status & scene inspector tree render in UI & survive reload
// ---------------------------------------------------------------------------
test("T3-04 (F4, F6): Live Blender status and /api/blender/scene object/material tree render in Studio UI Inspector and survive page reload", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  try {
    const stateRes = await studio.fetchJson("/api/state?project=gemini_study_v2");
    assert.equal(stateRes.status, 200);
    const sceneRes = await studio.fetchJson("/api/blender/scene?project=gemini_study_v2", {
      timeoutMs: 60000,
    });
    assert.equal(sceneRes.status, 200);
    const expectedObject = sceneRes.data?.objects?.find((o) => o.type === "MESH" || o.type === "CAMERA")?.name;
    const expectedMaterial = sceneRes.data?.materials?.[0]?.name;
    assert.ok(expectedObject, "Expected at least one object in scene_info");

    const page = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(studio.baseUrl, { waitUntil: "networkidle" });
      await selectStudioProject(page, "gemini_study_v2");
      await tryClickVisibleControl(page, /scene|inspector|physics|modules/i);

      await page.waitForFunction(
        ({ objName, matName, connected }) => {
          const text = document.body.innerText || "";
          const hasObj = text.includes(objName);
          const hasMat = !matName || text.includes(matName);
          const hasBlenderStatus = connected
            ? /connected|online|9876/i.test(text)
            : /offline|disconnected|9876/i.test(text);
          return hasObj && hasMat && hasBlenderStatus;
        },
        {
          objName: expectedObject,
          matName: expectedMaterial,
          connected: Boolean(stateRes.data?.blender?.connected),
        },
        { timeoutMs: 15000 },
      );

      // Reload page and confirm inspector & status rehydrate cleanly
      await page.goto(studio.baseUrl, { waitUntil: "networkidle" });
      await tryClickVisibleControl(page, /scene|inspector|physics|modules/i);
      await page.waitForFunction(
        ({ objName }) => (document.body.innerText || "").includes(objName),
        { objName: expectedObject },
        { timeoutMs: 15000 },
      );
      page.assertNoRuntimeErrors("T3-04");
    } finally {
      await page.close();
    }
  } finally {
    await browser.close();
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// T3-05 (F5, F6): SSE job_progress/job_log drive UI running header & Cancel button
// ---------------------------------------------------------------------------
test("T3-05 (F5, F6): SSE job_progress and job_log drive live UI running header, log tail, Running -> Completed, and Cancelled via UI Cancel button", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const sse = await studio.connectSSE("/api/events");
  try {
    await sse.waitForEvent("state_init", 5000);
    const page = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(studio.baseUrl, { waitUntil: "networkidle" });
      await selectStudioProject(page, "gemini_study_v2");

      // Part A: Running -> Completed
      const fromA = sse.events.length;
      const startA = await studio.fetchJson("/api/render/preview", {
        method: "POST",
        body: {
          project: "gemini_study_v2",
          mode: "beat_still",
          frame: 1,
          width: 640,
          height: 360,
          samples: 12,
        },
      });
      assert.ok([200, 202].includes(startA.status));
      const jobIdA = startA.data?.job?.id || startA.data?.id;

      await sse.waitForEvent("job_started", { fromIndex: fromA, timeoutMs: 10000 });
      await page.waitForFunction(
        () => /running|rendering|in progress/i.test(document.body.innerText || ""),
        undefined,
        { timeoutMs: 10000 },
      );

      const finishA = await sse.waitForEvent("job_finished", {
        fromIndex: fromA,
        predicate: (e) => !jobIdA || e.data?.id === jobIdA,
        timeoutMs: 120000,
      });
      assert.equal(finishA.data?.status, "completed");

      const logEvtsA = sse.events.slice(fromA).filter((e) => e.event === "job_log" || e.event === "job_progress");
      assert.ok(logEvtsA.length > 0, "Expected job_log or job_progress SSE events during render");

      await page.waitForFunction(
        () => /completed|idle|finished|ready/i.test(document.body.innerText || "") && !/\bRunning\b/.test(document.body.innerText || ""),
        undefined,
        { timeoutMs: 15000 },
      );

      // Part B: Running -> Cancelled via UI Cancel button
      const fromB = sse.events.length;
      const startB = await studio.fetchJson("/api/render/preview", {
        method: "POST",
        body: {
          project: "gemini_study_v2",
          mode: "eevee",
          frame_start: 1,
          frame_end: 48,
          width: 960,
          height: 540,
          samples: 16,
        },
      });
      assert.ok([200, 202].includes(startB.status));
      const jobIdB = startB.data?.job?.id || startB.data?.id;

      await sse.waitForEvent("job_started", { fromIndex: fromB, timeoutMs: 10000 });
      await page.waitForFunction(
        () => {
          const btns = Array.from(document.querySelectorAll("button, [role='button']"));
          return btns.some((b) => /cancel/i.test(b.textContent || b.getAttribute("aria-label") || "") && !b.disabled);
        },
        undefined,
        { timeoutMs: 10000 },
      );

      await clickVisibleControl(page, /\bcancel\b/i);

      const finishB = await sse.waitForEvent("job_finished", {
        fromIndex: fromB,
        predicate: (e) => !jobIdB || e.data?.id === jobIdB,
        timeoutMs: 20000,
      });
      assert.ok(
        ["cancelled", "canceled"].includes(String(finishB.data?.status).toLowerCase()),
        `Expected cancelled status, got ${finishB.data?.status}`,
      );

      await page.waitForFunction(
        () => /cancel/i.test(document.body.innerText || "") || /\bIdle\b/i.test(document.body.innerText || ""),
        undefined,
        { timeoutMs: 10000 },
      );
      page.assertNoRuntimeErrors("T3-05");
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
// T3-06 (F7, F8): Catalog defaults -> PUT /api/modules -> apply -> inspectBlend()
// ---------------------------------------------------------------------------
test("T3-06 (F7, F8): Pull volumetric_plasma and behavior_flicker defaults from catalog, save via PUT /api/modules, apply, and verify nodes/drivers in working .blend", async () => {
  const studio = await startStudio();
  try {
    const catRes = await studio.fetchJson("/api/modules/catalog");
    assert.equal(catRes.status, 200);
    const catalogList = catRes.data?.modules || [];
    const plasmaDef = catalogList.find((m) => m.type === "volumetric_plasma");
    const flickerDef = catalogList.find((m) => m.type === "behavior_flicker");
    assert.ok(plasmaDef && flickerDef, "Missing volumetric_plasma or behavior_flicker in catalog");

    const defaultsOf = (def) =>
      Object.fromEntries(def.params.map((p) => [p.key, Array.isArray(p.default) ? [...p.default] : p.default]));

    const existingRes = await studio.fetchJson("/api/modules?project=gemini_study_v2");
    assert.equal(existingRes.status, 200);
    const existingMods = (existingRes.data?.modules || []).filter(
      (m) => m.id !== "mod_t3_06_plasma" && m.id !== "mod_t3_06_flicker",
    );

    const plasmaMod = {
      id: "mod_t3_06_plasma",
      type: "volumetric_plasma",
      label: "T3-06 Test Volumetric Plasma",
      target_type: "material",
      target_name: "Mat_T3_06_Plasma",
      enabled: true,
      params: {
        ...defaultsOf(plasmaDef),
        emission_power: 147.0,
      },
    };
    const flickerMod = {
      id: "mod_t3_06_flicker",
      type: "behavior_flicker",
      label: "T3-06 Test Argon Light Flicker",
      target_type: "object",
      target_name: "Argon_Light",
      enabled: true,
      params: {
        ...defaultsOf(flickerDef),
        target_object: "Argon_Light",
        target_material: "",
        target_property: "energy",
        amplitude: 0.33,
        frequency: 3.1,
      },
    };

    const putRes = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [...existingMods, plasmaMod, flickerMod],
      },
    });
    assert.equal(putRes.status, 200, `PUT /api/modules failed: ${putRes.rawText}`);

    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: {
        project: "gemini_study_v2",
        module_ids: ["mod_t3_06_plasma", "mod_t3_06_flicker"],
      },
    });
    assert.ok([200, 202].includes(applyRes.status), `POST /api/modules/apply failed: ${applyRes.rawText}`);
    const jobId = applyRes.data?.job?.id || applyRes.data?.id;
    assert.ok(jobId, "Missing job id from /api/modules/apply");
    const done = await studio.waitForJobFinish(jobId, { timeoutMs: 90000 });
    assert.equal(done.status, "completed", `Apply job failed: ${JSON.stringify(done)}`);

    const workBlend = path.join(REPO_ROOT, "studio", "work", "gemini_study_v2", "working.blend");
    assert.ok(fs.existsSync(workBlend), `Working blend missing: ${workBlend}`);
    const blendInfo = await inspectBlend(workBlend);

    const mat = blendInfo.materials.find((m) => m.name === "Mat_T3_06_Plasma");
    assert.ok(mat, "Mat_T3_06_Plasma material missing from working.blend");
    assert.ok(
      mat.node_types.includes("ShaderNodeVolumePrincipled") ||
        mat.node_types.includes("ShaderNodeEmission"),
      `Expected volumetric shader nodes in Mat_T3_06_Plasma, got ${JSON.stringify(mat.node_types)}`,
    );

    const argonLight = blendInfo.objects.find((o) => o.name === "Argon_Light");
    assert.ok(argonLight, "Argon_Light missing from working.blend");
    const argonDrivers = [
      ...(argonLight.driver_data_paths || []),
      ...(argonLight.data_driver_data_paths || []),
    ];
    assert.ok(
      argonDrivers.includes("energy"),
      `Expected behavior_flicker 'energy' driver on Argon_Light (driver_data_paths or data_driver_data_paths), got ${JSON.stringify({ driver_data_paths: argonLight.driver_data_paths, data_driver_data_paths: argonLight.data_driver_data_paths })}`,
    );

    const rig = blendInfo.objects.find((o) => o.name === "Studio_Cue_Rig");
    assert.ok(
      rig && "cue_mod_t3_06_flicker" in (rig.custom_props || {}),
      "Expected cue_mod_t3_06_flicker property on Studio_Cue_Rig",
    );
  } finally {
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// T3-07 (F3, F8): Apply modules to gemini_study -> isolated under studio/work/gemini_study/
// ---------------------------------------------------------------------------
test("T3-07 (F3, F8): Apply modules to gemini_study writes working .blend under studio/work/gemini_study/ while preserved v1 .blend files remain byte-identical", async () => {
  const snap = capturePreservedSnapshot();
  const studio = await startStudio();
  try {
    const st = await studio.fetchJson("/api/state?project=gemini_study");
    assert.equal(st.status, 200);
    const workBlendPath = st.data?.project?.workingBlend || st.data?.project?.working_blend;
    assert.ok(workBlendPath, "Missing workingBlend on gemini_study project");
    const expectedPrefix = path.join(REPO_ROOT, "studio", "work", "gemini_study");
    assert.ok(
      path.resolve(workBlendPath).startsWith(expectedPrefix + path.sep),
      `workingBlend '${workBlendPath}' is not inside ${expectedPrefix}`,
    );

    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "gemini_study" },
    });
    assert.ok([200, 202].includes(applyRes.status), `Apply failed: ${applyRes.rawText}`);
    const jobId = applyRes.data?.job?.id || applyRes.data?.id;
    const done = await studio.waitForJobFinish(jobId, { timeoutMs: 90000 });
    assert.equal(done.status, "completed");

    assert.ok(fs.existsSync(workBlendPath), `Expected working blend at ${workBlendPath}`);
    const info = await inspectBlend(workBlendPath);
    assert.ok(info.objects.length > 0, "Working .blend has no objects");
    assertPreservedIntact(snap);
  } finally {
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// T3-08 (F9, F10): Create/edit/reorder beats in Studio UI -> GET /api/beats & config persistence
// ---------------------------------------------------------------------------
test("T3-08 (F9, F10): Create, edit, and reorder beats in Studio UI, verify GET /api/beats unified schema and studio/configs persistence without touching shots/gemini_promo_sequence.json", async () => {
  const snap = capturePreservedSnapshot();
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  try {
    const page = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(studio.baseUrl, { waitUntil: "networkidle" });
      await selectStudioProject(page, "gemini_study");
      await tryClickVisibleControl(page, /beats|story|sequencer/i);

      const beforeBeats = (await studio.fetchJson("/api/beats?project=gemini_study")).data?.beats || [];
      assert.ok(beforeBeats.length > 0, "Expected seeded beats for gemini_study");

      await clickVisibleControl(page, /\b(add|new)\s*beat\b|\+\s*beat/i);
      await page.waitForFunction(
        (prevLen) => {
          const items = document.querySelectorAll("[data-beat-id], .beat-item, .beat-row, [data-testid*='beat-item']");
          const hasTitleInput = Boolean(
            document.querySelector("input[name*='title' i], input[id*='title' i], input[data-field*='title' i]"),
          );
          return items.length > prevLen || hasTitleInput;
        },
        beforeBeats.length,
        { timeoutMs: 8000 },
      );

      const editedTitle = "T3-08 UI Beat Edited";
      const titleRes = await setInputBySemantics(page, {
        keyPatterns: ["beat.*title", "^title$", "beatTitle"],
        labelPattern: /\b(beat\s*)?title\b/i,
        value: editedTitle,
      });
      assert.ok(titleRes.ok, "Could not locate Beat Title input in Studio UI");

      const startRes = await setInputBySemantics(page, {
        keyPatterns: ["frame_start", "beatStart", "start_frame"],
        labelPattern: /start\s*frame|frame\s*start/i,
        value: "12",
      });
      assert.ok(startRes.ok, "Could not locate Beat frame_start input in Studio UI");

      const endRes = await setInputBySemantics(page, {
        keyPatterns: ["frame_end", "beatEnd", "end_frame"],
        labelPattern: /end\s*frame|frame\s*end/i,
        value: "36",
      });
      assert.ok(endRes.ok, "Could not locate Beat frame_end input in Studio UI");

      // Explicitly save edited beat fields via UI Save control (no silent skip)
      await clickBeatsSaveControl(page);

      // Wait for edited beat to persist so we can capture its exact pre-reorder order
      let preReorderBeats = null;
      const saveDeadline = Date.now() + 8000;
      while (Date.now() < saveDeadline) {
        const res = await studio.fetchJson("/api/beats?project=gemini_study");
        const list = (res.data?.beats || []).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        if (list.some((b) => b.title === editedTitle)) {
          preReorderBeats = list;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(preReorderBeats, `Edited beat '${editedTitle}' did not persist in GET /api/beats after Save`);
      const preIdx = preReorderBeats.findIndex((b) => b.title === editedTitle);
      const createdBefore = preReorderBeats[preIdx];
      const beforeOrderSnapshot = preReorderBeats.map((b) => `${b.id}:${b.order}`);

      // Explicitly locate and click UI reorder control (Move Up if not first, else Move Down)
      const reorderDir = preIdx > 0 ? "up" : "down";
      await clickBeatReorderControl(page, editedTitle, reorderDir);

      // If an explicit Beats Save button remains enabled after reorder, click it too
      await tryClickBeatsSaveIfEnabled(page);

      // Assert beat order actually changed in GET /api/beats
      let afterBeats = null;
      const reorderDeadline = Date.now() + 8000;
      while (Date.now() < reorderDeadline) {
        const afterRes = await studio.fetchJson("/api/beats?project=gemini_study");
        assert.equal(afterRes.status, 200);
        assert.equal(afterRes.data?.schema_version, 1);
        assert.equal(afterRes.data?.project, "gemini_study");
        const list = (afterRes.data?.beats || []).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        const curSnap = list.map((b) => `${b.id}:${b.order}`);
        const curCreated = list.find((b) => b.id === createdBefore.id || b.title === editedTitle);
        if (
          curCreated &&
          curCreated.order !== createdBefore.order &&
          JSON.stringify(curSnap) !== JSON.stringify(beforeOrderSnapshot)
        ) {
          afterBeats = list;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }

      assert.ok(
        afterBeats,
        `Beat order did not change in GET /api/beats after UI '${reorderDir}' reorder (before=${JSON.stringify(beforeOrderSnapshot)})`,
      );
      assert.ok(afterBeats.length >= beforeBeats.length + 1, "New beat missing from GET /api/beats");
      const created = afterBeats.find((b) => b.title === editedTitle);
      assert.ok(created, `Edited beat title '${editedTitle}' not found in GET /api/beats`);
      assert.notEqual(
        created.order,
        createdBefore.order,
        `Expected created beat order to change from ${createdBefore.order}`,
      );
      assert.equal(created.frame_start, 12);
      assert.equal(created.frame_end, 36);
      assert.ok(created.camera_motion && Array.isArray(created.physics_cues), "Missing unified Beat schema fields");

      const cfgPath = path.join(CONFIGS_DIR, "gemini_study.studio.json");
      assert.ok(fs.existsSync(cfgPath), `Missing config persistence file ${cfgPath}`);
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      assert.ok(Array.isArray(cfg.beats) && cfg.beats.some((b) => b.title === editedTitle));
      const cfgCreated = cfg.beats.find((b) => b.title === editedTitle);
      assert.equal(cfgCreated?.order, created.order, "Persisted config beat order mismatch");

      assertPreservedIntact(snap);
      page.assertNoRuntimeErrors("T3-08");
    } finally {
      await page.close();
    }
  } finally {
    await browser.close();
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// T3-09 (F10, F11): Beat camera motion/lens/fstop/target -> POST /api/beats/sync -> layered actions
// ---------------------------------------------------------------------------
test("T3-09 (F10, F11): Edit beat camera motion, lens, fstop, target_start, sync via POST /api/beats/sync, and verify Blender 5.3 layered actions, TRACK_TO, and marker", async () => {
  const studio = await startStudio();
  try {
    const getRes = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    assert.equal(getRes.status, 200);
    const doc = getRes.data;
    const beats = [...(doc.beats || [])];
    beats[0] = {
      ...beats[0],
      id: beats[0]?.id || "beat_t3_09",
      order: 0,
      title: "T3-09 Camera Sync Beat",
      frame_start: 1,
      frame_end: 24,
      preview_frame: 12,
      camera: "Cam_T3_09",
      interpolation: "BEZIER",
      camera_motion: {
        start_loc: [1.4, -2.4, 1.15],
        end_loc: [0.85, -1.75, 0.95],
        target_start: [0.0, 0.0, 0.45],
        target_end: [0.15, 0.0, 0.52],
        focus_start: [0.0, 0.0, 0.45],
        focus_end: [0.15, 0.0, 0.52],
        lens_start_mm: 52,
        lens_end_mm: 88,
        fstop: 2.0,
        target_object: "Tgt_Cam_T3_09",
        focus_object: "Focus_Cam_T3_09",
        keyframes: [],
      },
      physics_cues: beats[0]?.physics_cues || [],
    };

    const putRes = await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: { ...doc, beats },
    });
    assert.equal(putRes.status, 200, `PUT /api/beats failed: ${putRes.rawText}`);

    const syncRes = await studio.fetchJson("/api/beats/sync", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assert.ok([200, 202].includes(syncRes.status), `POST /api/beats/sync failed: ${syncRes.rawText}`);
    const jobId = syncRes.data?.job?.id || syncRes.data?.id;
    const done = await studio.waitForJobFinish(jobId, { timeoutMs: 90000 });
    assert.equal(done.status, "completed");

    const workBlend = path.join(REPO_ROOT, "studio", "work", "gemini_study_v2", "working.blend");
    const info = await inspectBlend(workBlend);

    const cam = info.cameras.find((c) => c.name === "Cam_T3_09");
    assert.ok(cam, "Cam_T3_09 missing in working.blend");
    assert.ok(
      cam.constraints.some((c) => c.type === "TRACK_TO" && c.target === "Tgt_Cam_T3_09"),
      `Expected TRACK_TO -> Tgt_Cam_T3_09, got ${JSON.stringify(cam.constraints)}`,
    );
    assert.equal(cam.use_dof, true, "Camera DOF not enabled");
    assert.equal(cam.focus_object, "Focus_Cam_T3_09", "Camera DOF focus_object mismatch");

    const marker = info.timeline_markers.find(
      (m) => m.name === beats[0].id && m.frame === 1 && m.camera === "Cam_T3_09",
    );
    assert.ok(marker, `Timeline marker for '${beats[0].id}' missing: ${JSON.stringify(info.timeline_markers)}`);

    const camAction = info.actions.find(
      (a) => a.name === cam.action || a.data_paths.includes("location"),
    );
    assert.ok(camAction, "Missing camera animation action in working.blend");
    assert.equal(camAction.is_layered, true, "Action is not Blender 5.3 layered action");
    assert.ok(camAction.fcurve_count > 0, "Expected fcurve_count > 0 in layered action");
  } finally {
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// T3-10 (F8, F11): behavior_power_ramp + physics_cue bound to beat -> apply + sync -> inspectBlend()
// ---------------------------------------------------------------------------
test("T3-10 (F8, F11): Attach behavior_power_ramp module, bind physics_cue to a beat, run apply + sync, and verify cue keyframes/drivers in working .blend", async () => {
  const studio = await startStudio();
  try {
    const sceneRes = await studio.fetchJson("/api/blender/scene?project=gemini_study_v2", {
      timeoutMs: 60000,
    });
    assert.equal(sceneRes.status, 200);
    const targetObj =
      sceneRes.data?.objects?.find((o) => o.type === "LIGHT" || o.type === "MESH")?.name ||
      "S1_Turret_Pivot";

    const modRes = await studio.fetchJson("/api/modules?project=gemini_study_v2");
    assert.equal(modRes.status, 200);
    const mods = (modRes.data?.modules || []).filter((m) => m.id !== "mod_t3_10_ramp");
    mods.push({
      id: "mod_t3_10_ramp",
      type: "behavior_power_ramp",
      label: "T3-10 Power Ramp",
      target_type: "object",
      target_name: targetObj,
      enabled: true,
      params: {
        target_object: targetObj,
        target_material: "",
        target_property: "t3_10_ramp_val",
        frame_start: 4,
        frame_end: 20,
        amplitude: 2.5,
        frequency: 1.0,
        easing: "BEZIER",
        seed: 7,
      },
    });
    const putMod = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: { project: "gemini_study_v2", modules: mods },
    });
    assert.equal(putMod.status, 200);

    const beatsRes = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    assert.equal(beatsRes.status, 200);
    const beatsDoc = beatsRes.data;
    const beats = [...(beatsDoc.beats || [])];
    beats[0] = {
      ...beats[0],
      physics_cues: [
        ...(beats[0]?.physics_cues || []).filter((c) => c.module_id !== "mod_t3_10_ramp"),
        {
          module_id: "mod_t3_10_ramp",
          cue_name: "cue_mod_t3_10_ramp",
          frame_start: 4,
          frame_end: 20,
          intensity_start: 0.0,
          intensity_end: 1.0,
          easing: "BEZIER",
        },
      ],
    };
    const putBeats = await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: { ...beatsDoc, beats },
    });
    assert.equal(putBeats.status, 200);

    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "gemini_study_v2", module_ids: ["mod_t3_10_ramp"] },
    });
    assert.ok([200, 202].includes(applyRes.status));
    const applyDone = await studio.waitForJobFinish(applyRes.data?.job?.id || applyRes.data?.id, {
      timeoutMs: 90000,
    });
    assert.equal(applyDone.status, "completed");

    const syncRes = await studio.fetchJson("/api/beats/sync", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assert.ok([200, 202].includes(syncRes.status));
    const syncDone = await studio.waitForJobFinish(syncRes.data?.job?.id || syncRes.data?.id, {
      timeoutMs: 90000,
    });
    assert.equal(syncDone.status, "completed");

    const workBlend = path.join(REPO_ROOT, "studio", "work", "gemini_study_v2", "working.blend");
    const info = await inspectBlend(workBlend);

    const rig = info.objects.find((o) => o.name === "Studio_Cue_Rig");
    assert.ok(rig, "Studio_Cue_Rig missing in working.blend");
    assert.ok("cue_mod_t3_10_ramp" in rig.custom_props, "cue_mod_t3_10_ramp custom prop missing on Studio_Cue_Rig");

    const rigAction = info.actions.find((a) => a.name === rig.action);
    assert.ok(rigAction, "Studio_Cue_Rig action missing");
    assert.equal(rigAction.is_layered, true);
    assert.ok(
      rigAction.data_paths.some((dp) => dp.includes("cue_mod_t3_10_ramp")),
      `Expected cue_mod_t3_10_ramp keyframe path in ${JSON.stringify(rigAction.data_paths)}`,
    );

    const drivenObj = info.objects.find((o) => o.name === targetObj);
    assert.ok(drivenObj && drivenObj.driver_data_paths.length > 0, `Expected driver on ${targetObj}`);
  } finally {
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// T3-11 (F5, F11): beat_still render -> SSE job_started/job_progress/job_finished -> freshness flips fresh
// ---------------------------------------------------------------------------
test("T3-11 (F5, F11): Trigger POST /api/render/preview (beat_still), track SSE lifecycle, and verify freshness flips from stale to fresh", async () => {
  const studio = await startStudio();
  const sse = await studio.connectSSE("/api/events");
  try {
    await sse.waitForEvent("state_init", 5000);

    // Ensure modules applied and beats synced on dark_lab (no unbaked fluid domains)
    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "dark_lab" },
    });
    assert.ok([200, 202].includes(applyRes.status));
    assert.equal(
      (await studio.waitForJobFinish(applyRes.data?.job?.id || applyRes.data?.id, { timeoutMs: 90000 })).status,
      "completed",
    );

    const syncRes = await studio.fetchJson("/api/beats/sync", {
      method: "POST",
      body: { project: "dark_lab" },
    });
    assert.ok([200, 202].includes(syncRes.status));
    assert.equal(
      (await studio.waitForJobFinish(syncRes.data?.job?.id || syncRes.data?.id, { timeoutMs: 90000 })).status,
      "completed",
    );

    const beforeState = await studio.fetchJson("/api/state?project=dark_lab");
    assert.equal(beforeState.data?.freshness?.renders_stale, true, "Expected renders_stale === true before render");
    assert.equal(beforeState.data?.freshness?.stale, true, "Expected stale === true before render");

    const fromIdx = sse.events.length;
    const renRes = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: {
        project: "dark_lab",
        mode: "beat_still",
        frame: 1,
        width: 480,
        height: 270,
        samples: 8,
      },
    });
    assert.ok([200, 202].includes(renRes.status));
    const jobId = renRes.data?.job?.id || renRes.data?.id;

    await sse.waitForEvent("job_started", {
      fromIndex: fromIdx,
      predicate: (e) => e.data?.id === jobId,
      timeoutMs: 10000,
    });
    const finishEvt = await sse.waitForEvent("job_finished", {
      fromIndex: fromIdx,
      predicate: (e) => e.data?.id === jobId,
      timeoutMs: 120000,
    });
    assert.equal(finishEvt.data?.status, "completed");

    const progressOrLog = sse.events
      .slice(fromIdx)
      .filter((e) => e.event === "job_progress" || e.event === "job_log");
    assert.ok(progressOrLog.length > 0, "Expected job_progress/job_log events during beat_still render");

    const afterState = await studio.fetchJson("/api/state?project=dark_lab");
    assert.equal(afterState.data?.freshness?.renders_stale, false, "Expected renders_stale to flip false");
    assert.equal(afterState.data?.freshness?.stale, false, "Expected overall stale to flip false");
  } finally {
    await sse.close();
    await studio.stop();
  }
});

// ---------------------------------------------------------------------------
// T3-12 (F6, F10, F11): Edit beat in UI -> stale badge -> sync & beat_still render -> UI stage updates & clears badge
// ---------------------------------------------------------------------------
test("T3-12 (F6, F10, F11): Sync beats, edit beat in UI (showing staleness badge), render beat_still, and verify UI stage displays new PNG and clears staleness badge", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const sse = await studio.connectSSE("/api/events");
  try {
    await sse.waitForEvent("state_init", 5000);

    // Prepare clean, fresh baseline for dark_lab (apply + sync + initial beat_still render)
    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "dark_lab" },
    });
    assert.equal((await studio.waitForJobFinish(applyRes.data?.job?.id || applyRes.data?.id, { timeoutMs: 90000 })).status, "completed");
    const syncRes = await studio.fetchJson("/api/beats/sync", {
      method: "POST",
      body: { project: "dark_lab" },
    });
    assert.equal((await studio.waitForJobFinish(syncRes.data?.job?.id || syncRes.data?.id, { timeoutMs: 90000 })).status, "completed");
    const initRenderRes = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "dark_lab", mode: "beat_still", frame: 1, width: 320, height: 180, samples: 4 },
    });
    assert.ok([200, 202].includes(initRenderRes.status));
    assert.equal(
      (await studio.waitForJobFinish(initRenderRes.data?.job?.id || initRenderRes.data?.id, { timeoutMs: 120000 })).status,
      "completed",
    );
    const freshBaseline = await studio.fetchJson("/api/state?project=dark_lab");
    assert.equal(freshBaseline.data?.freshness?.stale, false, "Expected clean fresh baseline before UI edit");

    const page = await createPage(browser, { viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(studio.baseUrl, { waitUntil: "networkidle" });
      await selectStudioProject(page, "dark_lab");
      await tryClickVisibleControl(page, /beats|story|sequencer/i);

      // Edit beat title in UI and explicitly save to make beats & renders stale
      const titleEdit = await setInputBySemantics(page, {
        keyPatterns: ["beat.*title", "^title$", "beatTitle"],
        labelPattern: /\b(beat\s*)?title\b/i,
        value: `T3-12 Stale Check ${Date.now()}`,
      });
      assert.ok(titleEdit.ok, "Could not locate Beat Title input in UI");
      await clickBeatsSaveControl(page);

      await page.waitForFunction(
        () => /stale|out[- ]?of[- ]?date|needs\s*(sync|render)|dirty/i.test(document.body.innerText || ""),
        undefined,
        { timeoutMs: 10000 },
      );

      // Explicitly locate and click UI Sync button (no API fallback!)
      const fromSync = sse.events.length;
      await clickVisibleControl(page, /sync\s*to\s*blender|sync\s*beats|\bsync\b/i);
      const syncStart = await sse.waitForEvent("job_started", {
        fromIndex: fromSync,
        predicate: (e) => e.data?.project === "dark_lab",
        timeoutMs: 15000,
      });
      const syncDone = await sse.waitForEvent("job_finished", {
        fromIndex: fromSync,
        predicate: (e) => e.data?.id === syncStart.data?.id,
        timeoutMs: 90000,
      });
      assert.equal(syncDone.data?.status, "completed", `UI Sync job failed: ${JSON.stringify(syncDone.data)}`);

      const stateAfterSync = await studio.fetchJson("/api/state?project=dark_lab");
      assert.equal(stateAfterSync.data?.freshness?.beats_dirty, false, "Expected beats_dirty === false after UI Sync");
      assert.equal(stateAfterSync.data?.freshness?.renders_stale, true, "Expected renders_stale === true after UI Sync before re-render");

      // Trigger beat_still render via UI and verify stage displays image and clears staleness
      const fromRender = sse.events.length;
      await clickVisibleControl(page, /beat\s*still|render\s*still|cycles\s*still/i);
      const renStart = await sse.waitForEvent("job_started", {
        fromIndex: fromRender,
        predicate: (e) => e.data?.project === "dark_lab",
        timeoutMs: 15000,
      });
      const renDone = await sse.waitForEvent("job_finished", {
        fromIndex: fromRender,
        predicate: (e) => e.data?.id === renStart.data?.id,
        timeoutMs: 120000,
      });
      assert.equal(renDone.data?.status, "completed", `UI beat_still render failed: ${JSON.stringify(renDone.data)}`);

      await page.waitForFunction(
        () => {
          const imgs = Array.from(document.querySelectorAll("img"));
          return imgs.some(
            (img) =>
              img.complete &&
              img.naturalWidth > 0 &&
              (img.getAttribute("src") || "").includes("/renders/studio/dark_lab/"),
          );
        },
        undefined,
        { timeoutMs: 30000 },
      );

      const stateAfter = await studio.fetchJson("/api/state?project=dark_lab");
      assert.equal(stateAfter.data?.freshness?.stale, false, "Expected freshness.stale === false after beat_still render");

      await page.waitForFunction(
        () => {
          const staleBadge = document.querySelector("[data-testid='staleness-badge'], .staleness-badge, #stalenessBadge");
          if (staleBadge) {
            return !/stale|out[- ]?of[- ]?date/i.test(staleBadge.textContent || "") || /fresh|up[- ]?to[- ]?date/i.test(staleBadge.textContent || "");
          }
          return !/\bstale\b/i.test(document.body.innerText || "");
        },
        undefined,
        { timeoutMs: 10000 },
      );

      const renderedPngs = fs
        .readdirSync(path.join(REPO_ROOT, "renders", "studio", "dark_lab"))
        .filter((f) => f.endsWith(".png"));
      assert.ok(renderedPngs.length > 0, "Expected rendered PNG in renders/studio/dark_lab/");
      verifyPng(path.join(REPO_ROOT, "renders", "studio", "dark_lab", renderedPngs[0]));
      page.assertNoRuntimeErrors("T3-12");
    } finally {
      await page.close();
    }
  } finally {
    await sse.close();
    await browser.close();
    await studio.stop();
  }
});
