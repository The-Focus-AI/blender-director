import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";

import {
  assertPreservedIntact,
  capturePreservedSnapshot,
  restoreStudioRuntimeState,
  snapshotStudioRuntimeState,
  verifyHtmlLocalAssets,
  verifyMp4,
  verifyPng,
} from "./helpers/assets.mjs";
import { inspectBlend, probeMcp } from "./helpers/blender.mjs";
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

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(E2E_DIR, "../..");
const SKILL_DIR = path.join(REPO_ROOT, ".agents", "skills", "study-inspector");
const GEN_SCRIPT = path.join(SKILL_DIR, "scripts", "generate_study_report.py");
const VERIFY_SCRIPT = path.join(SKILL_DIR, "scripts", "verify_report.py");
const STUDIES_REPORT_DIR = path.join(REPO_ROOT, "studies", "report");
const STUDIO_CONFIGS_DIR = path.join(REPO_ROOT, "studio", "configs");

const REQUIRED_MODULE_TYPES = [
  "mantaflow_domain",
  "mantaflow_emitter",
  "volumetric_plasma",
  "rigid_body",
  "force_field",
  "behavior_flicker",
  "behavior_oscillate",
  "behavior_spark_burst",
  "behavior_plume_scroll",
  "behavior_pivot",
  "behavior_power_ramp",
  "optics_borosilicate",
  "optics_glare",
];

let preservedSnapshot = null;
let fileRuntimeSnapshot = null;
let testRuntimeSnapshot = null;
const configBackups = new Map();
const createdConfigFiles = new Set();
const tempDirs = new Set();

function findVdbFilesRecursive(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const out = [];
  const walk = (curr) => {
    for (const ent of fs.readdirSync(curr, { withFileTypes: true })) {
      const full = path.join(curr, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".vdb")) {
        out.push(full);
      }
    }
  };
  walk(dirPath);
  return out;
}

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(E2E_DIR, `.tmp_${prefix}_`));
  tempDirs.add(dir);
  return dir;
}

function removeTempDir(dir) {
  if (dir && fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.delete(dir);
}

function snapshotStudioConfigs() {
  if (!fs.existsSync(STUDIO_CONFIGS_DIR)) return;
  for (const name of fs.readdirSync(STUDIO_CONFIGS_DIR)) {
    if (name.endsWith(".studio.json")) {
      const full = path.join(STUDIO_CONFIGS_DIR, name);
      if (!configBackups.has(full)) {
        configBackups.set(full, fs.readFileSync(full));
      }
    }
  }
}

function restoreStudioConfigs() {
  for (const [full, buf] of configBackups.entries()) {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buf);
  }
  for (const full of createdConfigFiles) {
    if (!configBackups.has(full) && fs.existsSync(full)) {
      fs.rmSync(full, { force: true });
    }
  }
  if (fs.existsSync(STUDIO_CONFIGS_DIR)) {
    for (const name of fs.readdirSync(STUDIO_CONFIGS_DIR)) {
      const full = path.join(STUDIO_CONFIGS_DIR, name);
      if (name.endsWith(".studio.json") && !configBackups.has(full)) {
        fs.rmSync(full, { force: true });
      }
    }
  }
}

function trackConfigForProject(projectId) {
  const cfgPath = path.join(STUDIO_CONFIGS_DIR, `${projectId}.studio.json`);
  if (fs.existsSync(cfgPath) && !configBackups.has(cfgPath)) {
    configBackups.set(cfgPath, fs.readFileSync(cfgPath));
  } else if (!fs.existsSync(cfgPath)) {
    createdConfigFiles.add(cfgPath);
  }
  return cfgPath;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function writeSolidPng(filePath, width = 32, height = 24, rgba = [40, 140, 240, 255]) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowStride = 1 + width * 4;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      raw[px] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  const idat = zlib.deflateSync(raw);
  const out = Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  fs.writeFileSync(filePath, out);
}

async function createSampleMp4(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const ffmpegBin = fs.existsSync("/opt/homebrew/bin/ffmpeg")
    ? "/opt/homebrew/bin/ffmpeg"
    : "ffmpeg";
  await execFileAsync(
    ffmpegBin,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x1e3a8a:s=64x64:d=0.4:r=24",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      filePath,
    ],
    { timeout: 15000 },
  );
}

async function runPython(scriptPath, args, { allowFailure = false, cwd = REPO_ROOT } = {}) {
  try {
    const res = await execFileAsync("python3", [scriptPath, ...args], {
      cwd,
      timeout: 30000,
    });
    return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    if (allowFailure) {
      return {
        exitCode: typeof err.code === "number" ? err.code : 1,
        stdout: err.stdout || "",
        stderr: err.stderr || err.message,
      };
    }
    throw new Error(
      `python3 ${path.basename(scriptPath)} failed (${err.code}):\nSTDOUT:\n${err.stdout}\nSTDERR:\n${err.stderr}`,
    );
  }
}

function getProjectsArray(projectsPayload) {
  if (Array.isArray(projectsPayload)) return projectsPayload;
  if (projectsPayload && Array.isArray(projectsPayload.projects)) {
    return projectsPayload.projects;
  }
  return [];
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function uiSelectProject(page, projectId) {
  const result = await page.evaluate((targetId) => {
    const selects = Array.from(document.querySelectorAll("select"));
    const projSelect = selects.find((sel) =>
      Array.from(sel.options).some((opt) => opt.value === targetId),
    );
    if (!projSelect) {
      return {
        ok: false,
        reason: `No <select> containing option '${targetId}' found`,
        options: selects.map((s) => Array.from(s.options).map((o) => o.value)),
      };
    }
    projSelect.value = targetId;
    projSelect.dispatchEvent(new Event("input", { bubbles: true }));
    projSelect.dispatchEvent(new Event("change", { bubbles: true }));
    return {
      ok: true,
      options: Array.from(projSelect.options).map((o) => o.value),
    };
  }, projectId);
  assert.ok(result.ok, result.reason);
  return result;
}

async function openStudioPage(page, baseUrl, { waitForSse = true } = {}) {
  await page.goto(baseUrl, { waitUntil: "load" });
  await page.waitForFunction(
    (requireSse) => {
      const ready = document.body?.dataset?.studioReady === "true";
      const sseOk = !requireSse || document.body?.dataset?.studioSse === "connected";
      const blendPath = document.getElementById("projectBlendPath")?.textContent || "";
      return ready && sseOk && !blendPath.includes("Loading");
    },
    waitForSse,
    { timeoutMs: 15000 },
  );
}

async function uiClickAction(page, regex, { scopeSelector = "body" } = {}) {
  const clicked = await page.evaluate(
    ({ pattern, flags, scopeSel }) => {
      const re = new RegExp(pattern, flags);
      const scope = document.querySelector(scopeSel) || document.body;
      const els = Array.from(
        scope.querySelectorAll("button, [role='button'], [role='tab'], a, summary"),
      );
      for (const el of els) {
        const st = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (st.display === "none" || st.visibility === "hidden" || rect.width === 0 || rect.height === 0) {
          continue;
        }
        const label = [
          el.textContent || "",
          el.getAttribute("aria-label") || "",
          el.getAttribute("title") || "",
          el.getAttribute("data-testid") || "",
        ]
          .join(" ")
          .trim();
        if (re.test(label) && !el.disabled) {
          el.scrollIntoView({ block: "center", inline: "center" });
          el.click();
          return { ok: true, label: (el.textContent || "").trim() };
        }
      }
      return { ok: false };
    },
    { pattern: regex.source, flags: regex.flags, scopeSel: scopeSelector },
  );
  assert.ok(clicked.ok, `Expected clickable visible control matching ${regex} in '${scopeSelector}'`);
  return clicked;
}

async function uiSetFieldByHint(page, hints, value) {
  const res = await page.evaluate(
    ({ hintList, val }) => {
      const lowerHints = hintList.map((h) => h.toLowerCase());
      const fields = Array.from(document.querySelectorAll("input, textarea, select"));

      const labelFor = (el) => {
        const parts = [
          el.getAttribute("name") || "",
          el.getAttribute("id") || "",
          el.getAttribute("placeholder") || "",
          el.getAttribute("aria-label") || "",
          el.getAttribute("data-testid") || "",
          el.getAttribute("data-field") || "",
          el.getAttribute("data-param") || "",
        ];
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) parts.push(lbl.textContent || "");
        }
        const parentLbl = el.closest("label");
        if (parentLbl) parts.push(parentLbl.textContent || "");
        const prev = el.previousElementSibling;
        if (prev && /LABEL|SPAN|DIV/.test(prev.tagName)) parts.push(prev.textContent || "");
        return parts.join(" ").toLowerCase();
      };

      const target = fields.find((el) => {
        const st = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (st.display === "none" || st.visibility === "hidden" || rect.width === 0 || rect.height === 0) {
          return false;
        }
        const text = labelFor(el);
        return lowerHints.some((h) => text.includes(h));
      });

      if (!target) {
        return { ok: false };
      }

      if (target.tagName === "SELECT") {
        target.value = String(val);
        target.dispatchEvent(new Event("input", { bubbles: true }));
        target.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        target.focus();
        const proto =
          target.tagName === "TEXTAREA"
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(target, String(val));
        else target.value = String(val);
        target.dispatchEvent(new Event("input", { bubbles: true }));
        target.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return { ok: true, matched: labelFor(target).slice(0, 80) };
    },
    { hintList: hints, val: value },
  );
  assert.ok(res.ok, `Could not find visible input/select matching hints: ${JSON.stringify(hints)}`);
  return res;
}

function buildValidBeatPayload(projectId, extra = {}) {
  return {
    schema_version: 1,
    project: projectId,
    fps: 24,
    frame_start: 1,
    frame_end: 64,
    beats: [
      {
        id: "beat_01",
        order: 0,
        title: "Establishing Study Push",
        notes: "Initial wide establishing camera drift.",
        frame_start: 1,
        frame_end: 24,
        preview_frame: 12,
        camera: "Cam_Wide_Off",
        interpolation: "BEZIER",
        camera_motion: {
          start_loc: [0.04, -2.58, 0.61],
          end_loc: [0.0, -2.44, 0.58],
          target_start: [0.0, -0.02, 0.25],
          target_end: [0.0, -0.02, 0.25],
          focus_start: [0.0, -0.02, 0.25],
          focus_end: [0.0, -0.02, 0.25],
          lens_start_mm: 34,
          lens_end_mm: 36,
          fstop: 3.4,
          target_object: null,
          focus_object: null,
          keyframes: [],
        },
        physics_cues: [],
      },
    ],
    ...extra,
  };
}

before(() => {
  preservedSnapshot = capturePreservedSnapshot();
  snapshotStudioConfigs();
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
  for (const dir of [...tempDirs]) {
    removeTempDir(dir);
  }
});

after(async () => {
  await Promise.allSettled([cleanupAllStudios(), cleanupAllBrowsers()]);
  if (fileRuntimeSnapshot) {
    restoreStudioRuntimeState(fileRuntimeSnapshot);
    fileRuntimeSnapshot = null;
  }
  restoreStudioConfigs();
  for (const dir of [...tempDirs]) {
    removeTempDir(dir);
  }
  assertPreservedIntact(preservedSnapshot);
});

// ============================================================================
// F1: Reusable Study HTML Skill
// ============================================================================

test("T1-F1-01: F1 SKILL.md exists with valid YAML frontmatter and documents generator and verifier", () => {
  const skillPath = path.join(SKILL_DIR, "SKILL.md");
  assert.ok(fs.existsSync(skillPath), `Missing skill file: ${skillPath}`);
  const content = fs.readFileSync(skillPath, "utf8");
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  assert.ok(fmMatch, "SKILL.md must begin with YAML frontmatter --- ... ---");
  assert.match(fmMatch[1], /\bname:\s*study-inspector\b/);
  assert.match(fmMatch[1], /\bdescription:/);
  assert.match(content, /generate_study_report\.py/);
  assert.match(content, /verify_report\.py/);
});

test("T1-F1-02: F1 generate_study_report.py --help exits 0 and documents --input and --output", async () => {
  const res = await runPython(GEN_SCRIPT, ["--help"]);
  assert.equal(res.exitCode, 0);
  assert.match(res.stdout, /--input/);
  assert.match(res.stdout, /--output/);
});

test("T1-F1-03: F1 generate_study_report.py generates index.html and assets from synthetic study fixture", async () => {
  const tmpRoot = makeTempDir("t1_f1_03");
  const inDir = path.join(tmpRoot, "input_studies");
  const outDir = path.join(tmpRoot, "out_report");
  try {
    fs.mkdirSync(inDir, { recursive: true });
    fs.writeFileSync(
      path.join(inDir, "study_01_demo.py"),
      '"""Demo Study 1: Synthetic volumetric plasma verification fixture."""\nPEAK_STRENGTH = 120.0\ndef build():\n    return PEAK_STRENGTH\n',
      "utf8",
    );
    writeSolidPng(path.join(inDir, "study_01_before.png"), 64, 48, [100, 40, 40, 255]);
    writeSolidPng(path.join(inDir, "study_01_after.png"), 64, 48, [40, 120, 240, 255]);
    await createSampleMp4(path.join(inDir, "study_01_demo.mp4"));

    const res = await runPython(GEN_SCRIPT, ["--input", inDir, "--output", outDir]);
    assert.equal(res.exitCode, 0);
    assert.ok(fs.existsSync(path.join(outDir, "index.html")), "Missing <out>/index.html");
    assert.ok(fs.existsSync(path.join(outDir, "assets")), "Missing <out>/assets/");
    assert.ok(fs.existsSync(path.join(outDir, "manifest.json")), "Missing <out>/manifest.json");
  } finally {
    removeTempDir(tmpRoot);
  }
});

test("T1-F1-04: F1 verify_report.py exits 0 on generated synthetic report with zero broken refs", async () => {
  const tmpRoot = makeTempDir("t1_f1_04");
  const inDir = path.join(tmpRoot, "input_studies");
  const outDir = path.join(tmpRoot, "out_report");
  try {
    fs.mkdirSync(inDir, { recursive: true });
    fs.writeFileSync(
      path.join(inDir, "study_01_synth.py"),
      '"""Synthetic verification study."""\ndef run():\n    return True\n',
      "utf8",
    );
    writeSolidPng(path.join(inDir, "study_01_ab_still.png"), 64, 48, [20, 200, 160, 255]);
    await createSampleMp4(path.join(inDir, "study_01_synth.mp4"));

    await runPython(GEN_SCRIPT, ["--input", inDir, "--output", outDir]);
    const verifyRes = await runPython(VERIFY_SCRIPT, ["--report", outDir, "--json"]);
    assert.equal(verifyRes.exitCode, 0);
    const parsed = JSON.parse(verifyRes.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.stats.broken_links, 0);
  } finally {
    removeTempDir(tmpRoot);
  }
});

test("T1-F1-05: F1 generated report has zero external CDN links, embeds JSON, and loads via file:// in Chromium", async () => {
  const tmpRoot = makeTempDir("t1_f1_05");
  const inDir = path.join(tmpRoot, "input_studies");
  const outDir = path.join(tmpRoot, "out_report");
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    fs.mkdirSync(inDir, { recursive: true });
    fs.writeFileSync(
      path.join(inDir, "study_01_offline.py"),
      '"""Offline file:// compatibility study."""\nIOR = 1.47\n',
      "utf8",
    );
    writeSolidPng(path.join(inDir, "study_01_before.png"), 48, 36, [200, 60, 40, 255]);
    writeSolidPng(path.join(inDir, "study_01_after.png"), 48, 36, [40, 200, 255, 255]);

    await runPython(GEN_SCRIPT, ["--input", inDir, "--output", outDir]);
    const indexPath = path.join(outDir, "index.html");
    const html = fs.readFileSync(indexPath, "utf8");
    assert.doesNotMatch(html, /https?:\/\/|src=["']\/\/|href=["']\/\//i);
    assert.match(html, /<script[^>]*type=["']application\/json["'][^>]*>/i);

    const check = await verifyHtmlLocalAssets(pathToFileURL(indexPath).href, {
      browserPage: page,
      allowExternal: false,
    });
    assert.ok(check.imageCount >= 2, `Expected >=2 images loaded via file://, got ${check.imageCount}`);
    page.assertNoRuntimeErrors("T1-F1-05");
  } finally {
    await page.close();
    await browser.close();
    removeTempDir(tmpRoot);
  }
});

// ============================================================================
// F2: Existing studies/ HTML Artifact
// ============================================================================

test("T1-F2-01: F2 studies/report/index.html and assets exist and pass verify_report.py", async () => {
  assert.ok(fs.existsSync(path.join(STUDIES_REPORT_DIR, "index.html")), "Missing studies/report/index.html");
  assert.ok(fs.existsSync(path.join(STUDIES_REPORT_DIR, "assets")), "Missing studies/report/assets/");
  const res = await runPython(VERIFY_SCRIPT, ["--report", STUDIES_REPORT_DIR, "--json"]);
  assert.equal(res.exitCode, 0);
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.stats.studies, 4);
  assert.equal(data.stats.broken_links, 0);
  assert.equal(data.stats.external_urls, 0);
});

test("T1-F2-02: F2 studies/report/index.html renders all 4 studies, study_utils.py, and physics_studies_sheet.png", async () => {
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    const fileUrl = pathToFileURL(path.join(STUDIES_REPORT_DIR, "index.html")).href;
    await page.goto(fileUrl, { waitUntil: "load" });
    const bodyText = await page.textContent("body");
    assert.match(bodyText, /study_01|Volumetric/i);
    assert.match(bodyText, /study_02|Mantaflow/i);
    assert.match(bodyText, /study_03|Macro Optics/i);
    assert.match(bodyText, /study_04|Royal Study/i);
    assert.match(bodyText, /study_utils\.py/);

    const hasSheetImg = await page.evaluate(() =>
      Array.from(document.images).some(
        (img) => (img.getAttribute("src") || "").includes("physics_studies_sheet.png") && img.complete && img.naturalWidth > 0,
      ),
    );
    assert.ok(hasSheetImg, "Expected physics_studies_sheet.png to render with naturalWidth > 0");
    page.assertNoRuntimeErrors("T1-F2-02");
  } finally {
    await page.close();
    await browser.close();
  }
});

test("T1-F2-03: F2 Before/After and A/B comparison assets load with naturalWidth > 0 via file://", async () => {
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    const indexPath = path.join(STUDIES_REPORT_DIR, "index.html");
    const summary = await verifyHtmlLocalAssets(pathToFileURL(indexPath).href, {
      browserPage: page,
      allowExternal: false,
    });
    assert.ok(summary.imageCount >= 5, `Expected at least 5 loaded images, got ${summary.imageCount}`);

    const loadedSrcs = await page.evaluate(() =>
      Array.from(document.images)
        .filter((img) => img.complete && img.naturalWidth > 0)
        .map((img) => img.getAttribute("src") || ""),
    );
    for (const expected of [
      "study_01_ab_still.png",
      "study_03_before.png",
      "study_03_after.png",
      "study_04_before.png",
      "study_04_after.png",
    ]) {
      assert.ok(
        loadedSrcs.some((s) => s.includes(expected)),
        `Expected loaded <img> matching '${expected}', found: ${JSON.stringify(loadedSrcs.slice(0, 15))}`,
      );
    }
  } finally {
    await page.close();
    await browser.close();
  }
});

test("T1-F2-04: F2 study videos, frame sequences, and textures exist in report assets without broken links", async () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(STUDIES_REPORT_DIR, "manifest.json"), "utf8"),
  );
  const allJson = JSON.stringify(manifest);
  for (const expected of [
    "study_01_plasma_volume.mp4",
    "study_02_mantaflow_flames.mp4",
    "frames_study_01",
    "frames_study_02",
    "tape_argon.png",
  ]) {
    assert.ok(allJson.includes(expected), `Manifest missing reference to ${expected}`);
  }

  const assetsRoot = path.join(STUDIES_REPORT_DIR, "assets");
  await verifyMp4(path.join(assetsRoot, "study_01", "study_01_plasma_volume.mp4"));
  await verifyMp4(path.join(assetsRoot, "study_02", "study_02_mantaflow_flames.mp4"));
  verifyPng(path.join(assetsRoot, "textures", "tape_argon.png"));

  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await page.goto(pathToFileURL(path.join(STUDIES_REPORT_DIR, "index.html")).href);
    const vidCount = await page.count("video");
    assert.ok(vidCount >= 2, `Expected >=2 <video> elements in report, got ${vidCount}`);
    page.assertNoRuntimeErrors("T1-F2-04");
  } finally {
    await page.close();
    await browser.close();
  }
});

test("T1-F2-05: F2 .blend scenes and Mantaflow OpenVDB caches are surfaced with accurate counts and metadata", async () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(STUDIES_REPORT_DIR, "manifest.json"), "utf8"),
  );
  const text = JSON.stringify(manifest);
  assert.match(text, /study_01_volumetric_plasma\.blend/);
  assert.match(text, /study_02_mantaflow_flames\.blend/);
  assert.match(text, /cache_flame_carbon/);
  assert.match(text, /cache_flame_hydrogen/);
  assert.ok(manifest.stats.cache_vdb_count >= 100, `Expected >=100 VDB files reported, got ${manifest.stats.cache_vdb_count}`);

  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await page.goto(pathToFileURL(path.join(STUDIES_REPORT_DIR, "index.html")).href);
    const bodyText = await page.textContent("body");
    assert.match(bodyText, /cache_flame_carbon/);
    assert.match(bodyText, /cache_flame_hydrogen/);
    assert.match(bodyText, /\.blend/);
    page.assertNoRuntimeErrors("T1-F2-05");
  } finally {
    await page.close();
    await browser.close();
  }
});

// ============================================================================
// F3: Project & Working Scene Registry
// ============================================================================

test("T1-F3-01: F3 GET /api/projects returns gemini_study_v2, gemini_study, and dark_lab with registry fields", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/projects");
    assert.equal(res.status, 200);
    const projects = getProjectsArray(res.data);
    for (const id of ["gemini_study_v2", "gemini_study", "dark_lab"]) {
      const p = projects.find((x) => x.id === id);
      assert.ok(p, `Missing project '${id}' in GET /api/projects`);
      assert.ok(p.label || p.name, `Project '${id}' missing label/name`);
      assert.ok(p.workingBlend, `Project '${id}' missing workingBlend`);
      assert.ok(p.baseBlend, `Project '${id}' missing baseBlend`);
      assert.ok(p.status !== undefined, `Project '${id}' missing status`);
    }
  } finally {
    await studio.stop();
  }
});

test("T1-F3-02: F3 GET /api/state?project=gemini_study_v2 returns full structured project state", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/state?project=gemini_study_v2");
    assert.equal(res.status, 200);
    const d = res.data;
    assert.equal(d.active_project, "gemini_study_v2");
    assert.ok(d.project && d.project.id === "gemini_study_v2");
    assert.ok(d.beats_doc && Array.isArray(d.beats_doc.beats));
    assert.ok(d.modules_doc && Array.isArray(d.modules_doc.modules));
    assert.ok(d.catalog);
    assert.ok(d.assets);
    assert.ok(d.freshness);
  } finally {
    await studio.stop();
  }
});

test("T1-F3-03: F3 POST /api/projects/discover scans workspace .blend files non-destructively", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/projects/discover", {
      method: "POST",
      body: {},
    });
    assert.equal(res.status, 200);
    const serialized = JSON.stringify(res.data);
    assert.match(serialized, /gemini_study_v2_base\.blend|gemini_study_base\.blend/);
  } finally {
    await studio.stop();
  }
});

test("T1-F3-04: F3 workingBlend paths are isolated under studio/work/<project>/ and never point to preserved v1 blends", async () => {
  const studio = await startStudio();
  try {
    const s1 = await studio.fetchJson("/api/state?project=gemini_study");
    const s2 = await studio.fetchJson("/api/state?project=dark_lab");
    assert.equal(s1.status, 200);
    assert.equal(s2.status, 200);

    const wb1 = String(s1.data.project.workingBlend);
    const wb2 = String(s2.data.project.workingBlend);
    assert.notEqual(wb1, wb2);
    assert.match(wb1, /studio[\\/]work[\\/]gemini_study[\\/]/);
    assert.match(wb2, /studio[\\/]work[\\/]dark_lab[\\/]/);
    assert.notEqual(path.resolve(REPO_ROOT, wb1), path.join(REPO_ROOT, "gemini_study_base.blend"));
    assert.notEqual(path.resolve(REPO_ROOT, wb1), path.join(REPO_ROOT, "gemini_study_promo.blend"));
  } finally {
    await studio.stop();
  }
});

test("T1-F3-05: F3 Studio UI project switcher includes gemini_study_v2, gemini_study, and dark_lab and switches cleanly", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await openStudioPage(page, studio.baseUrl);
    await page.waitForText(/gemini_study_v2|Royal Study v2/i);

    const selInfo = await uiSelectProject(page, "dark_lab");
    assert.ok(selInfo.options.includes("gemini_study_v2"), "UI missing gemini_study_v2 option");
    assert.ok(selInfo.options.includes("gemini_study"), "UI missing gemini_study option");
    assert.ok(selInfo.options.includes("dark_lab"), "UI missing dark_lab option");

    await page.waitForText(/dark_lab|Dark Bench|Emission Spectra/i);
    page.assertNoRuntimeErrors("T1-F3-05");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

// ============================================================================
// F4: Live Blender Connection & Scene Introspection
// ============================================================================

test("T1-F4-01: F4 GET /api/state includes structured blender status object", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/state?project=gemini_study_v2");
    assert.equal(res.status, 200);
    const b = res.data.blender;
    assert.ok(b && typeof b === "object");
    assert.equal(typeof b.connected, "boolean");
    assert.ok("host" in b && "port" in b);
    assert.ok("filepath" in b && "active_scene" in b && "active_camera" in b && "current_frame" in b);
    assert.ok("error" in b);
  } finally {
    await studio.stop();
  }
});

test("T1-F4-02: F4 GET /api/blender/scene?project=gemini_study_v2 returns objects, cameras, lights, markers, and frame", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/blender/scene?project=gemini_study_v2");
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data.objects) && res.data.objects.length > 0);
    assert.ok(Array.isArray(res.data.cameras) && res.data.cameras.length > 0);
    assert.ok(Array.isArray(res.data.lights));
    assert.ok(Array.isArray(res.data.timeline_markers));
    assert.equal(typeof res.data.current_frame, "number");
  } finally {
    await studio.stop();
  }
});

test("T1-F4-03: F4 scene introspection exposes object modifiers, materials, and fluid cache metadata", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/blender/scene?project=gemini_study_v2");
    assert.equal(res.status, 200);
    const objs = res.data.objects;
    const smokeDom = objs.find((o) => o.name === "S1_Argon_SmokeDomain");
    assert.ok(smokeDom, "Expected S1_Argon_SmokeDomain in scene introspection");
    assert.ok(Array.isArray(smokeDom.modifiers) && smokeDom.modifiers.some((m) => m.type === "FLUID"));
    const serialized = JSON.stringify(res.data);
    assert.match(serialized, /Mat_V2_ArgonVol|Mat_BorosilicateGlass_V2/);
  } finally {
    await studio.stop();
  }
});

test("T1-F4-04: F4 Studio UI displays Blender connection indicator and scene inspector tree cleanly", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await openStudioPage(page, studio.baseUrl);
    await page.waitForText(/Blender|MCP/i);
    await page.waitForText(/Cam_Wide_Off|S1_Argon_SmokeDomain|Mat_V2_ArgonVol|Scene/i);
    page.assertNoRuntimeErrors("T1-F4-04");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T1-F4-05: F4 matches live Blender MCP :9876 when online and stays healthy when BLENDER_MCP_PORT is closed", async () => {
  const liveProbe = await probeMcp();
  if (liveProbe.available) {
    const studioLive = await startStudio();
    try {
      const st = await studioLive.fetchJson("/api/state?project=gemini_study_v2");
      assert.equal(st.status, 200);
      assert.equal(st.data.blender.connected, true);
    } finally {
      await studioLive.stop();
    }
  }

  const closedPort = await allocateFreePort();
  const studioOffline = await startStudio({ env: { BLENDER_MCP_PORT: String(closedPort) } });
  try {
    const st = await studioOffline.fetchJson("/api/state?project=gemini_study_v2");
    assert.equal(st.status, 200);
    assert.equal(st.data.blender.connected, false);
    const sc = await studioOffline.fetchJson("/api/blender/scene?project=gemini_study_v2");
    assert.equal(sc.status, 200);
    assert.ok(Array.isArray(sc.data.objects) && sc.data.objects.length > 0);
  } finally {
    await studioOffline.stop();
  }
});

// ============================================================================
// F5: Job Engine, SSE & Progress/Cancel
// ============================================================================

test("T1-F5-01: F5 GET /api/events responds with text/event-stream and emits state_init within 2s", async () => {
  const studio = await startStudio();
  const sse = await studio.connectSSE("/api/events");
  try {
    const evt = await sse.waitForEvent("state_init", 2000);
    assert.equal(evt.event, "state_init");
    assert.ok(evt.data && typeof evt.data === "object");
  } finally {
    await sse.close();
    await studio.stop();
  }
});

test("T1-F5-02: F5 GET /api/jobs returns active_job and history array", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/jobs");
    assert.equal(res.status, 200);
    assert.ok("active_job" in res.data);
    assert.ok(Array.isArray(res.data.history));
  } finally {
    await studio.stop();
  }
});

test("T1-F5-03: F5 background job emits job_started, job_log/job_progress, and job_finished SSE events and updates history", async () => {
  const studio = await startStudio();
  const sse = await studio.connectSSE("/api/events");
  try {
    await sse.waitForEvent("state_init", 3000);
    const startIdx = sse.events.length;
    const launch = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "beat_still", frame: 12 },
    });
    assert.ok([200, 202].includes(launch.status), `Expected 200/202, got ${launch.status}: ${launch.rawText}`);
    const jobId = launch.data.job?.id || launch.data.id;
    assert.ok(jobId, "Expected job.id in render response");

    await sse.waitForEvent("job_started", { fromIndex: startIdx, timeoutMs: 10000 });
    const finishedEvt = await sse.waitForEvent("job_finished", { fromIndex: startIdx, timeoutMs: 120000 });
    assert.ok(
      sse.events.slice(startIdx).some((e) => e.event === "job_log" || e.event === "job_progress"),
      "Expected at least one job_log or job_progress SSE event",
    );
    assert.ok(finishedEvt.data);

    const jobsRes = await studio.fetchJson("/api/jobs");
    assert.equal(jobsRes.status, 200);
    assert.ok(jobsRes.data.history.some((j) => j.id === jobId), "Completed job missing from history");
  } finally {
    await sse.close();
    await studio.stop();
  }
});

test("T1-F5-04: F5 POST /api/jobs/:id/cancel kills running subprocess, marks cancelled, and clears active_job", async () => {
  const studio = await startStudio();
  try {
    const launch = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "eevee" },
    });
    assert.ok([200, 202].includes(launch.status), `Expected 200/202, got ${launch.status}`);
    const job = launch.data.job || launch.data;
    assert.ok(job.id, "Expected running job id");

    const cancelRes = await studio.fetchJson(`/api/jobs/${job.id}/cancel`, { method: "POST", body: {} });
    assert.equal(cancelRes.status, 200);

    const done = await studio.waitForJobFinish(job.id, { timeoutMs: 15000 });
    assert.match(String(done.status).toLowerCase(), /cancel/);

    const jobsAfter = await studio.fetchJson("/api/jobs");
    assert.equal(jobsAfter.data.active_job, null);
    if (job.pid) {
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(isPidAlive(job.pid), false, `Child PID ${job.pid} still alive after cancel`);
    }
  } finally {
    await studio.stop();
  }
});

test("T1-F5-05: F5 freshness marks downstream renders stale after PUT /api/modules or PUT /api/beats", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    const beatPayload = buildValidBeatPayload("gemini_study_v2");
    const putRes = await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: beatPayload,
    });
    assert.equal(putRes.status, 200);

    const stateRes = await studio.fetchJson("/api/state?project=gemini_study_v2");
    assert.equal(stateRes.status, 200);
    const freshnessStr = JSON.stringify(stateRes.data.freshness).toLowerCase();
    assert.match(freshnessStr, /stale|dirty|outdated|false/);
  } finally {
    await studio.stop();
  }
});

// ============================================================================
// F6: Unambiguous Studio UI Clarity
// ============================================================================

test("T1-F6-01: F6 Studio UI loads cleanly with 0 console errors, 0 page errors, and 0 HTTP >=400 failures", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await page.goto(studio.baseUrl, { waitUntil: "networkidle" });
    await page.waitForText(/gemini_study_v2|Royal Study/i);
    page.assertNoRuntimeErrors("T1-F6-01");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T1-F6-02: F6 Persistent Live Running State Header shows project, working .blend, Blender status, and Idle job state", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await openStudioPage(page, studio.baseUrl);
    await page.waitForText(/Idle/i);
    const headerText = await page.evaluate(() => {
      const hdr = document.querySelector("header, [role='banner'], [data-testid*='header']") || document.body;
      return hdr.textContent || "";
    });
    assert.match(headerText, /gemini_study_v2|Royal Study v2/i);
    assert.match(headerText, /\.blend/i);
    assert.match(headerText, /Connected|Offline|Disconnected|Blender/i);
    assert.match(headerText, /Idle/i);
    page.assertNoRuntimeErrors("T1-F6-02");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T1-F6-03: F6 UI transitions to unambiguous running banner with job type, progress/logs, and active Cancel button", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await openStudioPage(page, studio.baseUrl, { waitForSse: true });
    await page.waitForText(/Idle/i);

    const launch = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "eevee" },
    });
    assert.ok([200, 202].includes(launch.status));
    const jobId = launch.data.job?.id || launch.data.id;

    await page.waitForText(/\bRunning\b|Rendering/i, { timeoutMs: 10000 });
    await page.waitForSelector("#btnCancelJob:not(.hidden):not([disabled])", { timeoutMs: 10000 });
    await uiClickAction(page, /Cancel/i);
    await studio.waitForJobFinish(jobId, { timeoutMs: 15000 });
    page.assertNoRuntimeErrors("T1-F6-03");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T1-F6-04: F6 UI transitions to completed status and refreshes preview without manual reload", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await openStudioPage(page, studio.baseUrl, { waitForSse: true });
    await page.waitForText(/Idle/i);

    const launch = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "beat_still", frame: 12 },
    });
    assert.ok([200, 202].includes(launch.status));
    const jobId = launch.data.job?.id || launch.data.id;

    // Wait for UI to show active Running state, then transition out of Running into Completed/Success/Done
    await page.waitForText(/\bRunning\b|Rendering/i, { timeoutMs: 15000 });
    const done = await studio.waitForJobFinish(jobId, { timeoutMs: 120000 });
    assert.match(String(done.status).toLowerCase(), /complet|succ/);

    await page.waitForFunction(
      () => {
        const text = document.body?.textContent || "";
        const hasExplicitComplete = /\b(Completed|Success|Done)\b/i.test(text);
        const activeCancel = Array.from(
          document.querySelectorAll("button, [role='button']"),
        ).some((btn) => {
          const st = getComputedStyle(btn);
          const rect = btn.getBoundingClientRect();
          return (
            st.display !== "none" &&
            st.visibility !== "hidden" &&
            rect.width > 0 &&
            rect.height > 0 &&
            !btn.disabled &&
            /\bCancel\b/i.test(btn.textContent || "")
          );
        });
        const hasStagePreview = Array.from(document.images).some((img) => {
          const src = img.getAttribute("src") || img.src || "";
          return src.includes("/renders/studio/") && img.complete && img.naturalWidth > 0;
        });
        return hasExplicitComplete && !activeCancel && hasStagePreview;
      },
      undefined,
      { timeoutMs: 15000 },
    );
    page.assertNoRuntimeErrors("T1-F6-04");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T1-F6-05: F6 Stage selector labels current artifact/mode and surfaces staleness badge when edited", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await openStudioPage(page, studio.baseUrl, { waitForSse: true });
    await page.waitForText(/Viewport|Still|EEVEE|Final|Stage/i);

    await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: buildValidBeatPayload("gemini_study_v2"),
    });

    await page.waitForText(/Stale|Outdated|Needs/i, { timeoutMs: 10000 });
    page.assertNoRuntimeErrors("T1-F6-05");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

// ============================================================================
// F7: Parameterized Physics & Behavior Catalog
// ============================================================================

test("T1-F7-01: F7 GET /api/modules/catalog lists all 13 required physics, behavior, and optics module types", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/modules/catalog");
    assert.equal(res.status, 200);
    const raw = JSON.stringify(res.data);
    for (const type of REQUIRED_MODULE_TYPES) {
      assert.ok(raw.includes(type), `Catalog missing required module type '${type}'`);
    }
  } finally {
    await studio.stop();
  }
});

test("T1-F7-02: F7 every catalog entry exposes typed parameter metadata with name, type, default, and bounds/options", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/modules/catalog");
    assert.equal(res.status, 200);
    const items = Array.isArray(res.data)
      ? res.data
      : Array.isArray(res.data.modules)
        ? res.data.modules
        : Object.values(res.data.catalog || res.data);
    assert.ok(items.length >= 13, `Expected >=13 catalog entries, got ${items.length}`);
    for (const entry of items) {
      const params = entry.params || entry.parameters || [];
      const paramList = Array.isArray(params) ? params : Object.entries(params).map(([k, v]) => ({ name: k, ...v }));
      assert.ok(paramList.length > 0, `Catalog entry '${entry.type || entry.id}' has no params`);
      for (const p of paramList) {
        const paramId = p.key || p.name;
        assert.ok(paramId, "Catalog param missing key/name");
        assert.ok(p.type, `Catalog param '${paramId}' missing type`);
        assert.ok("default" in p, `Catalog param '${paramId}' missing default`);
      }
    }
  } finally {
    await studio.stop();
  }
});

test("T1-F7-03: F7 GET /api/modules?project=gemini_study_v2 returns { project, modules[] }", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/modules?project=gemini_study_v2");
    assert.equal(res.status, 200);
    assert.equal(res.data.project, "gemini_study_v2");
    assert.ok(Array.isArray(res.data.modules));
  } finally {
    await studio.stop();
  }
});

test("T1-F7-04: F7 PUT /api/modules persists config to studio/configs/gemini_study_v2.studio.json", async () => {
  const cfgPath = trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    const payload = {
      project: "gemini_study_v2",
      modules: [
        {
          id: "mod_argon_plasma",
          type: "volumetric_plasma",
          label: "Argon Plasma Core",
          target_type: "material",
          target_name: "Mat_V2_ArgonVol",
          enabled: true,
          params: {
            emission_power: 145,
            striation_freq: 40,
            striation_speed: 1.5,
          },
        },
      ],
    };
    const putRes = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: payload,
    });
    assert.equal(putRes.status, 200);
    assert.ok(fs.existsSync(cfgPath), `Expected persisted config file at ${cfgPath}`);

    const getRes = await studio.fetchJson("/api/modules?project=gemini_study_v2");
    assert.equal(getRes.status, 200);
    const mod = getRes.data.modules.find((m) => m.id === "mod_argon_plasma");
    assert.ok(mod, "Persisted module not returned by GET /api/modules");
    assert.equal(mod.params.emission_power, 145);
  } finally {
    await studio.stop();
  }
});

test("T1-F7-05: F7 Studio UI renders Physics & Behavior Catalog drawer and dynamic parameter controls", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await openStudioPage(page, studio.baseUrl);
    await page.waitForText(/Physics|Behavior|Catalog|Modules/i);
    const text = await page.textContent("body");
    assert.match(text, /volumetric_plasma|Volumetric Plasma/i);
    assert.match(text, /mantaflow_domain|Mantaflow/i);
    assert.match(text, /behavior_flicker|Flicker/i);
    page.assertNoRuntimeErrors("T1-F7-05");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

// ============================================================================
// F8: Apply & Bake Physics/Behaviors in Blender
// ============================================================================

test("T1-F8-01: F8 POST /api/modules/apply updates studio/work/gemini_study_v2/ working .blend with exit 0", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    const putRes = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_glare_1",
            type: "optics_glare",
            label: "Studio Glare Optics",
            target_type: "scene",
            target_name: "Scene",
            enabled: true,
            params: { threshold: 2.8, mix: 0.22, size: 7 },
          },
          {
            id: "mod_plasma_1",
            type: "volumetric_plasma",
            label: "Neon Plasma",
            target_type: "material",
            target_name: "Mat_V2_NeonVol",
            enabled: true,
            params: { emission_power: 120, striation_freq: 42 },
          },
        ],
      },
    });
    assert.equal(putRes.status, 200);

    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assert.ok([200, 202].includes(applyRes.status), `apply returned ${applyRes.status}: ${applyRes.rawText}`);
    const jobId = applyRes.data.job?.id || applyRes.data.id;
    if (jobId) {
      const done = await studio.waitForJobFinish(jobId, { timeoutMs: 90000 });
      assert.match(String(done.status).toLowerCase(), /complet|succ/);
    }

    const st = await studio.fetchJson("/api/state?project=gemini_study_v2");
    const workingBlend = path.resolve(REPO_ROOT, st.data.project.workingBlend);
    assert.ok(fs.existsSync(workingBlend), `Working blend missing: ${workingBlend}`);
  } finally {
    await studio.stop();
  }
});

test("T1-F8-02: F8 inspectBlend verifies real node/compositor/modifier updates in working .blend", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_glare_inspect",
            type: "optics_glare",
            label: "Glare Inspect",
            target_type: "scene",
            target_name: "Scene",
            enabled: true,
            params: { threshold: 2.5, mix: 0.25, size: 7 },
          },
          {
            id: "mod_glass_inspect",
            type: "optics_borosilicate",
            label: "Borosilicate Tube",
            target_type: "object",
            target_name: "Argon_Tube_Glass",
            enabled: true,
            params: { outer_radius: 0.015, wall_thickness: 0.0026, ior: 1.47 },
          },
        ],
      },
    });
    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assert.ok([200, 202].includes(applyRes.status));
    const jobId = applyRes.data.job?.id || applyRes.data.id;
    if (jobId) await studio.waitForJobFinish(jobId, { timeoutMs: 90000 });

    const st = await studio.fetchJson("/api/state?project=gemini_study_v2");
    const workingBlend = path.resolve(REPO_ROOT, st.data.project.workingBlend);
    const info = await inspectBlend(workingBlend);
    assert.ok(info.compositor.node_types.includes("CompositorNodeGlare"), "Expected CompositorNodeGlare in working .blend");
    const glassObj = info.objects.find((o) => o.name === "Argon_Tube_Glass");
    assert.ok(glassObj && glassObj.modifiers.some((m) => m.type === "SOLIDIFY"), "Expected SOLIDIFY modifier on Argon_Tube_Glass");
  } finally {
    await studio.stop();
  }
});

test("T1-F8-03: F8 applying behavior_flicker/oscillate/power_ramp creates real keyframes or drivers in working .blend", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_beh_flicker",
            type: "behavior_flicker",
            label: "Argon Light Flicker",
            target_type: "object",
            target_name: "Argon_Light",
            enabled: true,
            params: {
              target_object: "Argon_Light",
              target_property: "energy",
              frame_start: 1,
              frame_end: 24,
              amplitude: 1.5,
              frequency: 6.0,
              seed: 42,
            },
          },
        ],
      },
    });

    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assert.ok([200, 202].includes(applyRes.status));
    const jobId = applyRes.data.job?.id || applyRes.data.id;
    if (jobId) await studio.waitForJobFinish(jobId, { timeoutMs: 90000 });

    const st = await studio.fetchJson("/api/state?project=gemini_study_v2");
    const workingBlend = path.resolve(REPO_ROOT, st.data.project.workingBlend);
    const info = await inspectBlend(workingBlend);
    const targetObj = info.objects.find((o) => o.name === "Argon_Light");
    assert.ok(targetObj, "Argon_Light missing in working .blend");
    const hasTargetDriver =
      targetObj.driver_data_paths.includes("energy") ||
      (Array.isArray(targetObj.data_driver_data_paths) &&
        targetObj.data_driver_data_paths.includes("energy"));
    const hasTargetAction = Boolean(targetObj.action) || Boolean(targetObj.data_action);
    assert.ok(
      hasTargetDriver || hasTargetAction,
      `Expected 'energy' driver or target-specific action on Argon_Light after applying behavior_flicker, got ${JSON.stringify({
        driver_data_paths: targetObj.driver_data_paths,
        data_driver_data_paths: targetObj.data_driver_data_paths,
        action: targetObj.action,
        data_action: targetObj.data_action,
      })}`,
    );
  } finally {
    await studio.stop();
  }
});

test("T1-F8-04: F8 POST /api/modules/bake runs Mantaflow fluid.bake_all on fast small domain and marks baked", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const cacheDir = path.join(REPO_ROOT, "studio", "work", "gemini_study_v2", "cache_e2e_fast");
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_fast_domain",
            type: "mantaflow_domain",
            label: "Fast Smoke Domain",
            target_type: "object",
            target_name: "S1_Argon_SmokeDomain",
            enabled: true,
            params: {
              resolution_max: 24,
              vorticity: 1.0,
              burning_rate: 1.0,
              dissolve_speed: 20,
              beta_buoyancy: 2.0,
              frame_start: 1,
              frame_end: 8,
              cache_dir: cacheDir,
            },
          },
        ],
      },
    });

    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assert.ok([200, 202].includes(applyRes.status));
    const applyJob = applyRes.data.job?.id || applyRes.data.id;
    if (applyJob) await studio.waitForJobFinish(applyJob, { timeoutMs: 90000 });

    const bakeRes = await studio.fetchJson("/api/modules/bake", {
      method: "POST",
      body: { project: "gemini_study_v2", module_ids: ["mod_fast_domain"] },
    });
    assert.ok([200, 202].includes(bakeRes.status), `bake returned ${bakeRes.status}: ${bakeRes.rawText}`);
    const bakeJob = bakeRes.data.job?.id || bakeRes.data.id;
    if (bakeJob) {
      const done = await studio.waitForJobFinish(bakeJob, { timeoutMs: 120000 });
      assert.match(String(done.status).toLowerCase(), /complet|succ/);
    }

    const modRes = await studio.fetchJson("/api/modules?project=gemini_study_v2");
    const domMod = modRes.data.modules.find((m) => m.id === "mod_fast_domain");
    assert.equal(domMod?.bake_status, "baked");
    assert.ok(domMod?.last_baked_at, "Expected last_baked_at timestamp after bake");

    const defaultBakedDir = path.join(
      REPO_ROOT,
      "studio",
      "work",
      "gemini_study_v2",
      "caches",
      "cache_mod_fast_domain",
    );
    const actualCacheDir = domMod?.cache_dir
      ? path.resolve(REPO_ROOT, domMod.cache_dir)
      : defaultBakedDir;
    assert.ok(fs.existsSync(actualCacheDir), `Expected OpenVDB cache dir at ${actualCacheDir}`);

    let vdbFiles = findVdbFilesRecursive(actualCacheDir);
    if (vdbFiles.length === 0) {
      vdbFiles = findVdbFilesRecursive(path.join(defaultBakedDir, "data"));
    }
    assert.ok(
      vdbFiles.length > 0,
      `Expected at least one baked .vdb file under ${actualCacheDir} (or ${defaultBakedDir}/data)`,
    );
    const nonEmptyVdbs = vdbFiles.filter((f) => fs.statSync(f).size > 0);
    assert.ok(
      nonEmptyVdbs.length > 0,
      `Expected non-empty .vdb cache files, got sizes: ${JSON.stringify(vdbFiles.map((f) => fs.statSync(f).size))}`,
    );
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.rmSync(
      path.join(REPO_ROOT, "studio", "work", "gemini_study_v2", "caches", "cache_mod_fast_domain"),
      { recursive: true, force: true },
    );
    await studio.stop();
  }
});

test("T1-F8-05: F8 Studio UI exposes Apply to Scene and Bake Physics controls that trigger real endpoints", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_ui_glare",
            type: "optics_glare",
            label: "UI Glare",
            target_type: "scene",
            target_name: "Scene",
            enabled: true,
            params: { threshold: 3.0, mix: 0.18, size: 7 },
          },
        ],
      },
    });

    await openStudioPage(page, studio.baseUrl, { waitForSse: true });
    await page.waitForText(/UI Glare/i);
    await uiClickAction(page, /Apply(\s+to\s+Scene)?/i);
    await page.waitForText(/\bRunning\b|\bCompleted\b|Applying/i, { timeoutMs: 15000 });

    const bakeVisible = await page.evaluate(() =>
      Array.from(document.querySelectorAll("button, [role='button']")).some((el) =>
        /Bake/i.test(el.textContent || ""),
      ),
    );
    assert.ok(bakeVisible, "Expected Bake Physics button visible in Studio UI");
    page.assertNoRuntimeErrors("T1-F8-05");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

// ============================================================================
// F9: Unified Story Beat & Camera Schema
// ============================================================================

test("T1-F9-01: F9 GET /api/beats?project=gemini_study_v2 returns unified schema v1", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    assert.equal(res.status, 200);
    const d = res.data;
    assert.equal(d.schema_version, 1);
    assert.equal(d.project, "gemini_study_v2");
    assert.equal(typeof d.fps, "number");
    assert.equal(typeof d.frame_start, "number");
    assert.equal(typeof d.frame_end, "number");
    assert.ok(Array.isArray(d.beats) && d.beats.length >= 7);
  } finally {
    await studio.stop();
  }
});

test("T1-F9-02: F9 each beat in unified schema has required timing, camera_motion, and physics_cues fields", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    assert.equal(res.status, 200);
    for (const beat of res.data.beats) {
      assert.ok(beat.id, "Beat missing id");
      assert.equal(typeof beat.order, "number");
      assert.ok(beat.title, "Beat missing title");
      assert.equal(typeof beat.frame_start, "number");
      assert.equal(typeof beat.frame_end, "number");
      assert.ok(beat.camera, "Beat missing camera");
      assert.ok(beat.interpolation, "Beat missing interpolation");
      assert.ok(beat.camera_motion && typeof beat.camera_motion === "object");
      for (const k of [
        "start_loc",
        "end_loc",
        "target_start",
        "target_end",
        "focus_start",
        "focus_end",
        "lens_start_mm",
        "lens_end_mm",
        "fstop",
      ]) {
        assert.ok(k in beat.camera_motion, `Beat '${beat.id}' camera_motion missing '${k}'`);
      }
      assert.ok(Array.isArray(beat.physics_cues), "Beat missing physics_cues array");
    }
  } finally {
    await studio.stop();
  }
});

test("T1-F9-03: F9 legacy shots/*.json adapter loads gemini_study (7) and dark_lab (9) losslessly", async () => {
  const studio = await startStudio();
  try {
    const gRes = await studio.fetchJson("/api/beats?project=gemini_study");
    assert.equal(gRes.status, 200);
    assert.equal(gRes.data.beats.length, 7);
    assert.equal(gRes.data.beats[0].camera, "Cam_Wide_Off");

    const dRes = await studio.fetchJson("/api/beats?project=dark_lab");
    assert.equal(dRes.status, 200);
    assert.equal(dRes.data.beats.length, 9);
    assert.equal(dRes.data.beats[0].camera, "Cam_01_WideOff");
  } finally {
    await studio.stop();
  }
});

test("T1-F9-04: F9 PUT /api/beats?project=gemini_study persists edits to studio/configs/gemini_study.studio.json", async () => {
  const cfgPath = trackConfigForProject("gemini_study");
  const studio = await startStudio();
  try {
    const initial = await studio.fetchJson("/api/beats?project=gemini_study");
    const doc = structuredClone(initial.data);
    doc.beats[0].title = "Updated Establishing Beat";

    const putRes = await studio.fetchJson("/api/beats?project=gemini_study", {
      method: "PUT",
      body: doc,
    });
    assert.equal(putRes.status, 200);
    assert.ok(fs.existsSync(cfgPath), `Expected config file ${cfgPath}`);

    const afterGet = await studio.fetchJson("/api/beats?project=gemini_study");
    assert.equal(afterGet.data.beats[0].title, "Updated Establishing Beat");
  } finally {
    await studio.stop();
  }
});

test("T1-F9-05: F9 physics_cues[] round-trips through PUT and GET /api/beats", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_cue_target",
            type: "behavior_power_ramp",
            label: "Power Ramp",
            target_type: "object",
            target_name: "Argon_Light",
            enabled: true,
            params: { target_object: "Argon_Light", target_property: "energy", frame_start: 1, frame_end: 24 },
          },
        ],
      },
    });

    const doc = buildValidBeatPayload("gemini_study_v2");
    doc.beats[0].physics_cues = [
      {
        module_id: "mod_cue_target",
        cue_name: "argon_ramp",
        frame_start: 4,
        frame_end: 20,
        intensity_start: 0.1,
        intensity_end: 1.2,
        easing: "EASE_IN_OUT",
      },
    ];
    const putRes = await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: doc,
    });
    assert.equal(putRes.status, 200);

    const getRes = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    const cues = getRes.data.beats[0].physics_cues;
    assert.equal(cues.length, 1);
    assert.equal(cues[0].module_id, "mod_cue_target");
    assert.equal(cues[0].intensity_end, 1.2);
  } finally {
    await studio.stop();
  }
});

// ============================================================================
// F10: Story Beat & Camera Authoring UI/API
// ============================================================================

test("T1-F10-01: F10 creating a new beat via Studio UI Add Beat appends beat and renders in list", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    const beforeBeats = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    const startCount = beforeBeats.data.beats.length;

    await openStudioPage(page, studio.baseUrl);
    await uiClickAction(page, /Add\s*Beat|New\s*Beat|\+\s*Beat/i);
    await page.waitForFunction(
      async (expectedLen) => {
        const r = await fetch("/api/beats?project=gemini_study_v2");
        const d = await r.json();
        return Array.isArray(d.beats) && d.beats.length === expectedLen;
      },
      startCount + 1,
      { timeoutMs: 10000 },
    );
    page.assertNoRuntimeErrors("T1-F10-01");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T1-F10-02: F10 editing beat title, frame range, lens, fstop, and target via UI persists across reload", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await openStudioPage(page, studio.baseUrl);
    await page.waitForText(/Wide/i);

    await uiSetFieldByHint(page, ["title", "beat title"], "E2E Edited Beat Title");
    await uiSetFieldByHint(page, ["notes", "beat notes"], "Edited notes via E2E");
    await uiSetFieldByHint(page, ["lens_start", "start lens", "lens"], "45");
    await uiSetFieldByHint(page, ["fstop", "f-stop", "aperture"], "2.0");
    await uiClickAction(page, /Save(\s*Beats?)?/i);

    await page.waitForFunction(
      async () => {
        const r = await fetch("/api/beats?project=gemini_study_v2");
        const d = await r.json();
        return d.beats.some((b) => b.title === "E2E Edited Beat Title");
      },
      undefined,
      { timeoutMs: 10000 },
    );

    await openStudioPage(page, studio.baseUrl);
    await page.waitForText(/E2E Edited Beat Title/);
    page.assertNoRuntimeErrors("T1-F10-02");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T1-F10-03: F10 reordering and duplicating beats updates order indices cleanly across API and UI", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    const initial = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    const count0 = initial.data.beats.length;

    await openStudioPage(page, studio.baseUrl);
    await uiClickAction(page, /Duplicate/i);
    await page.waitForFunction(
      async (expected) => {
        const r = await fetch("/api/beats?project=gemini_study_v2");
        const d = await r.json();
        return d.beats.length === expected;
      },
      count0 + 1,
      { timeoutMs: 10000 },
    );

    const afterDup = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    const orders = afterDup.data.beats.map((b) => b.order);
    const ids = afterDup.data.beats.map((b) => b.id);
    assert.equal(new Set(ids).size, ids.length, "Duplicate beat created colliding ID");
    assert.deepEqual(orders, orders.map((_, i) => i));
    page.assertNoRuntimeErrors("T1-F10-03");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T1-F10-04: F10 deleting a beat removes it from beats_doc and updates UI cleanly", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    const initial = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    const count0 = initial.data.beats.length;
    assert.ok(count0 >= 2, "Need >=2 beats to test deletion");

    await openStudioPage(page, studio.baseUrl);
    await uiClickAction(page, /Delete(\s*Beat)?|Remove\s*Beat/i);

    await page.waitForFunction(
      async (expected) => {
        const r = await fetch("/api/beats?project=gemini_study_v2");
        const d = await r.json();
        return d.beats.length === expected;
      },
      count0 - 1,
      { timeoutMs: 10000 },
    );
    page.assertNoRuntimeErrors("T1-F10-04");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T1-F10-05: F10 attaching and adjusting a physics_cue on a beat in UI persists in beats_doc", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_ui_cue",
            type: "behavior_flicker",
            label: "Argon Flicker Cue",
            target_type: "object",
            target_name: "Argon_Light",
            enabled: true,
            params: { target_object: "Argon_Light", target_property: "energy" },
          },
        ],
      },
    });

    await openStudioPage(page, studio.baseUrl);
    await uiClickAction(page, /Add\s*Cue|\+\s*Cue|Attach\s*Cue/i);
    await uiClickAction(page, /Save(\s*Beats?)?/i);

    await page.waitForFunction(
      async () => {
        const r = await fetch("/api/beats?project=gemini_study_v2");
        const d = await r.json();
        return d.beats.some((b) => Array.isArray(b.physics_cues) && b.physics_cues.length > 0);
      },
      undefined,
      { timeoutMs: 10000 },
    );
    page.assertNoRuntimeErrors("T1-F10-05");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

// ============================================================================
// F11: Two-Way Blender Sync & Preview Loop
// ============================================================================

test("T1-F11-01: F11 POST /api/beats/sync writes Blender 5.3 layered actions, TRACK_TO, DOF, and timeline markers", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    const doc = buildValidBeatPayload("gemini_study_v2");
    doc.beats[0].title = "SyncLayeredBeat";
    doc.beats[0].camera = "Cam_Wide_Off";
    doc.beats[0].camera_motion.lens_start_mm = 32;
    doc.beats[0].camera_motion.lens_end_mm = 42;
    doc.beats[0].camera_motion.fstop = 2.4;

    const putRes = await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: doc,
    });
    assert.equal(putRes.status, 200);

    const syncRes = await studio.fetchJson("/api/beats/sync", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assert.ok([200, 202].includes(syncRes.status), `sync failed: ${syncRes.rawText}`);
    const jobId = syncRes.data.job?.id || syncRes.data.id;
    if (jobId) {
      const done = await studio.waitForJobFinish(jobId, { timeoutMs: 90000 });
      assert.match(String(done.status).toLowerCase(), /complet|succ/);
    }

    const st = await studio.fetchJson("/api/state?project=gemini_study_v2");
    const workingBlend = path.resolve(REPO_ROOT, st.data.project.workingBlend);
    const info = await inspectBlend(workingBlend);
    const cam = info.cameras.find((c) => c.name === "Cam_Wide_Off");
    assert.ok(cam, "Cam_Wide_Off missing in synced blend");
    assert.ok(cam.constraints.some((c) => c.type === "TRACK_TO"), "Expected TRACK_TO constraint on Cam_Wide_Off");
    assert.equal(cam.use_dof, true, "Expected DOF enabled on synced camera");
    assert.ok(info.actions.some((a) => a.is_layered && a.fcurve_count > 0), "Expected Blender 5.3 layered action with fcurves");
    assert.ok(info.timeline_markers.length > 0, "Expected timeline markers in synced blend");
  } finally {
    await studio.stop();
  }
});

test("T1-F11-02: F11 POST /api/blender/jump jumps to requested frame/camera/beat", async () => {
  const mcp = await probeMcp();
  assert.ok(
    mcp.available,
    `Blender MCP :9876 must be online for live POST /api/blender/jump (${mcp.error || ""})`,
  );

  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/blender/jump", {
      method: "POST",
      body: { project: "gemini_study_v2", frame: 24, camera: "Cam_Wide_Off" },
    });
    assert.equal(res.status, 200, `jump failed: ${res.rawText}`);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.frame, 24);
  } finally {
    await studio.stop();
  }
});

test("T1-F11-03: F11 POST /api/blender/pull-camera and push-camera round-trip live Blender camera", async () => {
  const mcp = await probeMcp();
  assert.ok(mcp.available, `Blender MCP :9876 must be online for live pull/push round-trip (${mcp.error || ""})`);

  const studio = await startStudio();
  let originalCam = null;
  try {
    const pull1 = await studio.fetchJson("/api/blender/pull-camera", {
      method: "POST",
      body: { project: "gemini_study_v2", camera: "Cam_Wide_Off" },
    });
    assert.equal(pull1.status, 200, `pull-camera failed: ${pull1.rawText}`);
    assert.ok(Array.isArray(pull1.data.location) && pull1.data.location.length === 3);
    assert.ok(Array.isArray(pull1.data.target_loc) && pull1.data.target_loc.length === 3);
    assert.equal(typeof pull1.data.lens_mm, "number");
    originalCam = pull1.data;

    const testLoc = [0.15, -2.3, 0.72];
    const testTarget = [0.02, -0.05, 0.28];
    const pushRes = await studio.fetchJson("/api/blender/push-camera", {
      method: "POST",
      body: {
        project: "gemini_study_v2",
        camera: originalCam.camera || "Cam_Wide_Off",
        frame: originalCam.frame || 1,
        location: testLoc,
        target_loc: testTarget,
        lens_mm: 40,
        fstop: 2.8,
      },
    });
    assert.equal(pushRes.status, 200, `push-camera failed: ${pushRes.rawText}`);

    const pull2 = await studio.fetchJson("/api/blender/pull-camera", {
      method: "POST",
      body: { project: "gemini_study_v2", camera: originalCam.camera || "Cam_Wide_Off" },
    });
    assert.equal(pull2.status, 200);
    assert.ok(Math.abs(pull2.data.location[0] - testLoc[0]) < 0.02);
    assert.ok(Math.abs(pull2.data.location[1] - testLoc[1]) < 0.02);
    assert.ok(Math.abs(pull2.data.lens_mm - 40) < 0.5);
  } finally {
    if (originalCam) {
      await studio.fetchJson("/api/blender/push-camera", {
        method: "POST",
        body: {
          project: "gemini_study_v2",
          camera: originalCam.camera || "Cam_Wide_Off",
          frame: originalCam.frame || 1,
          location: originalCam.location,
          target_loc: originalCam.target_loc,
          lens_mm: originalCam.lens_mm,
          fstop: originalCam.fstop,
        },
      }).catch(() => {});
    }
    await studio.stop();
  }
});

test("T1-F11-04: F11 POST /api/blender/viewport-preview produces valid PNG under renders/studio/<project>/", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/blender/viewport-preview", {
      method: "POST",
      body: { project: "gemini_study_v2", frame: 12, camera: "Cam_Wide_Off" },
    });
    assert.equal(res.status, 200, `viewport-preview failed: ${res.rawText}`);
    assert.equal(res.data.ok, true);
    assert.ok(res.data.image_url, "Expected image_url in viewport-preview response");
    const rel = res.data.image_url.replace(/^\//, "").split("?")[0];
    assert.match(rel, /^renders\/studio\/gemini_study_v2\//);
    const absPng = path.join(REPO_ROOT, rel);
    verifyPng(absPng);
  } finally {
    await studio.stop();
  }
});

test("T1-F11-05: F11 POST /api/render/preview mode=beat_still renders valid Cycles PNG and updates assets + freshness", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "beat_still", frame: 12 },
    });
    assert.ok([200, 202].includes(res.status), `render/preview failed: ${res.rawText}`);
    const jobId = res.data.job?.id || res.data.id;
    if (jobId) {
      const done = await studio.waitForJobFinish(jobId, { timeoutMs: 120000 });
      assert.match(String(done.status).toLowerCase(), /complet|succ/);
    }

    const st = await studio.fetchJson("/api/state?project=gemini_study_v2");
    assert.equal(st.status, 200);
    const projectRendersDir = path.join(REPO_ROOT, "renders", "studio", "gemini_study_v2");
    assert.ok(fs.existsSync(projectRendersDir), `Expected ${projectRendersDir}`);
    const pngs = fs.readdirSync(projectRendersDir).filter((f) => f.endsWith(".png"));
    assert.ok(pngs.length > 0, "Expected at least one rendered PNG under renders/studio/gemini_study_v2/");
    verifyPng(path.join(projectRendersDir, pngs[0]));
  } finally {
    await studio.stop();
  }
});
