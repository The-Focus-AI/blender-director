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
  verifyMp4,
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
  createTarpitServer,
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

let preservedSnapshot = null;
let fileRuntimeSnapshot = null;
let testRuntimeSnapshot = null;
const configBackups = new Map();
const createdConfigFiles = new Set();
const tempDirs = new Set();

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

function writeSolidPng(filePath, width = 32, height = 24, rgba = [60, 120, 220, 255]) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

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
  fs.writeFileSync(
    filePath,
    Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]),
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

function assertErrorJson(res, expectedStatuses, label) {
  assert.ok(
    expectedStatuses.includes(res.status),
    `${label}: expected HTTP ${expectedStatuses.join("/")}, got ${res.status} (${res.rawText})`,
  );
  assert.ok(res.data && typeof res.data === "object", `${label}: expected JSON error body, got ${res.rawText}`);
  assert.equal(res.data.ok, false, `${label}: expected ok: false in error JSON`);
  assert.ok(res.data.error, `${label}: expected non-empty error field`);
  assert.ok(res.data.code, `${label}: expected non-empty error code field`);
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

function buildValidBeatDoc(projectId = "gemini_study_v2") {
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
        title: "Establishing Beat",
        notes: "Valid baseline beat.",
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
          lens_end_mm: 35,
          fstop: 3.4,
          target_object: null,
          focus_object: null,
          keyframes: [],
        },
        physics_cues: [],
      },
    ],
  };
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

async function uiClickAction(page, regex) {
  const clicked = await page.evaluate(
    ({ pattern, flags }) => {
      const re = new RegExp(pattern, flags);
      const els = Array.from(
        document.querySelectorAll("button, [role='button'], [role='tab'], a, summary"),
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
    { pattern: regex.source, flags: regex.flags },
  );
  assert.ok(clicked.ok, `Expected clickable visible control matching ${regex}`);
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
        ];
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) parts.push(lbl.textContent || "");
        }
        const parentLbl = el.closest("label");
        if (parentLbl) parts.push(parentLbl.textContent || "");
        return parts.join(" ").toLowerCase();
      };
      const target = fields.find((el) => {
        const st = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (st.display === "none" || st.visibility === "hidden" || rect.width === 0 || rect.height === 0) {
          return false;
        }
        const t = labelFor(el);
        return lowerHints.some((h) => t.includes(h));
      });
      if (!target) return { ok: false };
      if (target.tagName === "SELECT") {
        target.value = String(val);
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
      return { ok: true };
    },
    { hintList: hints, val: value },
  );
  assert.ok(res.ok, `Could not find visible input matching hints: ${JSON.stringify(hints)}`);
  return res;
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
// F1: Reusable Study HTML Skill Boundaries
// ============================================================================

test("T2-F1-01: F1 generate_study_report.py --input /nonexistent/dir exits non-zero with clear stderr error", async () => {
  const tmpOut = makeTempDir("t2_f1_01");
  try {
    const res = await runPython(
      GEN_SCRIPT,
      ["--input", "/nonexistent/study_dir_xyz_999", "--output", path.join(tmpOut, "report")],
      { allowFailure: true },
    );
    assert.notEqual(res.exitCode, 0, "Expected non-zero exit code for missing input directory");
    assert.ok((res.stderr + res.stdout).trim().length > 0, "Expected error message on stderr/stdout");
  } finally {
    removeTempDir(tmpOut);
  }
});

test("T2-F1-02: F1 generate_study_report.py on an empty directory produces valid empty-state report passing verify_report.py", async () => {
  const tmpRoot = makeTempDir("t2_f1_02");
  const inDir = path.join(tmpRoot, "empty_in");
  const outDir = path.join(tmpRoot, "empty_out");
  try {
    fs.mkdirSync(inDir, { recursive: true });
    const genRes = await runPython(GEN_SCRIPT, ["--input", inDir, "--output", outDir]);
    assert.equal(genRes.exitCode, 0);
    assert.ok(fs.existsSync(path.join(outDir, "index.html")));

    const verRes = await runPython(VERIFY_SCRIPT, ["--report", outDir, "--json"]);
    assert.equal(verRes.exitCode, 0);
    assert.equal(JSON.parse(verRes.stdout).ok, true);
  } finally {
    removeTempDir(tmpRoot);
  }
});

test("T2-F1-03: F1 verify_report.py exits non-zero and names broken reference when PNG asset is missing", async () => {
  const tmpRoot = makeTempDir("t2_f1_03");
  const inDir = path.join(tmpRoot, "in");
  const outDir = path.join(tmpRoot, "out");
  try {
    fs.mkdirSync(inDir, { recursive: true });
    fs.writeFileSync(path.join(inDir, "study_01_corrupt.py"), '"""Corrupt test."""\n', "utf8");
    writeSolidPng(path.join(inDir, "study_01_ab_still.png"));

    await runPython(GEN_SCRIPT, ["--input", inDir, "--output", outDir]);
    const targetPng = path.join(outDir, "assets", "study_01", "study_01_ab_still.png");
    assert.ok(fs.existsSync(targetPng), `Expected generated PNG at ${targetPng}`);
    fs.rmSync(targetPng);

    const verRes = await runPython(VERIFY_SCRIPT, ["--report", outDir], { allowFailure: true });
    assert.notEqual(verRes.exitCode, 0, "Expected verify_report.py to fail on missing PNG");
    assert.match(verRes.stdout + verRes.stderr, /study_01_ab_still\.png|missing|broken/i);
  } finally {
    removeTempDir(tmpRoot);
  }
});

test("T2-F1-04: F1 verify_report.py rejects reports containing external CDN script or link tags", async () => {
  const tmpRoot = makeTempDir("t2_f1_04");
  const inDir = path.join(tmpRoot, "in");
  const outDir = path.join(tmpRoot, "out");
  try {
    fs.mkdirSync(inDir, { recursive: true });
    fs.writeFileSync(path.join(inDir, "study_01_cdn.py"), '"""CDN check."""\n', "utf8");
    await runPython(GEN_SCRIPT, ["--input", inDir, "--output", outDir]);

    const htmlPath = path.join(outDir, "index.html");
    const injected = fs
      .readFileSync(htmlPath, "utf8")
      .replace("</head>", '<script src="https://cdn.example.com/lib.js"></script></head>');
    fs.writeFileSync(htmlPath, injected, "utf8");

    const verRes = await runPython(VERIFY_SCRIPT, ["--report", outDir], { allowFailure: true });
    assert.notEqual(verRes.exitCode, 0, "Expected verify_report.py to reject external CDN URL");
    assert.match(verRes.stdout + verRes.stderr, /cdn\.example\.com|external|https/i);
  } finally {
    removeTempDir(tmpRoot);
  }
});

test("T2-F1-05: F1 re-running generate_study_report.py idempotently onto same --output leaves zero stale broken refs", async () => {
  const tmpRoot = makeTempDir("t2_f1_05");
  const inDir = path.join(tmpRoot, "in");
  const outDir = path.join(tmpRoot, "out");
  try {
    fs.mkdirSync(inDir, { recursive: true });
    fs.writeFileSync(path.join(inDir, "study_01_idem.py"), '"""Idempotent test."""\n', "utf8");
    writeSolidPng(path.join(inDir, "study_01_ab_still.png"));

    await runPython(GEN_SCRIPT, ["--input", inDir, "--output", outDir]);
    await runPython(GEN_SCRIPT, ["--input", inDir, "--output", outDir]);

    const verRes = await runPython(VERIFY_SCRIPT, ["--report", outDir, "--json"]);
    assert.equal(verRes.exitCode, 0);
    const parsed = JSON.parse(verRes.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.stats.broken_links, 0);
  } finally {
    removeTempDir(tmpRoot);
  }
});

// ============================================================================
// F2: Existing studies/ HTML Artifact Boundaries
// ============================================================================

test("T2-F2-01: F2 studies/report/index.html has no ../ escapes or unescaped script injection and passes verify_report.py", async () => {
  const html = fs.readFileSync(path.join(STUDIES_REPORT_DIR, "index.html"), "utf8");
  assert.doesNotMatch(html, /(?:src|href|poster)=["']\.\.\//i);
  const res = await runPython(VERIFY_SCRIPT, ["--report", STUDIES_REPORT_DIR, "--json"]);
  assert.equal(res.exitCode, 0);
  assert.equal(JSON.parse(res.stdout).ok, true);
});

test("T2-F2-02: F2 studies/report/index.html at mobile 390x844 has zero horizontal overflow and 0 console errors", async () => {
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser, { viewport: { width: 390, height: 844 } });
  try {
    await page.goto(pathToFileURL(path.join(STUDIES_REPORT_DIR, "index.html")).href);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(
      overflow.scrollWidth <= overflow.innerWidth + 2,
      `Mobile horizontal overflow: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`,
    );
    page.assertNoRuntimeErrors("T2-F2-02");
  } finally {
    await page.close();
    await browser.close();
  }
});

test("T2-F2-03: F2 interacting with study tabs, .py drawers, and frame strips leaves 0 broken images and 0 JS errors", async () => {
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await page.goto(pathToFileURL(path.join(STUDIES_REPORT_DIR, "index.html")).href);
    await page.evaluate(() => {
      for (const el of document.querySelectorAll("details")) {
        el.open = true;
      }
      for (const btn of document.querySelectorAll("[role='tab'], button")) {
        if (/study|frame|source|compare|side/i.test(btn.textContent || "")) {
          try {
            btn.click();
          } catch {
            // ignore non-interactive
          }
        }
      }
    });
    const brokenImgs = await page.evaluate(() =>
      Array.from(document.images)
        .filter((img) => !img.complete || img.naturalWidth === 0)
        .map((img) => img.getAttribute("src") || img.src),
    );
    assert.deepEqual(brokenImgs, [], `Broken images after interaction: ${JSON.stringify(brokenImgs)}`);
    page.assertNoRuntimeErrors("T2-F2-03");
  } finally {
    await page.close();
    await browser.close();
  }
});

test("T2-F2-04: F2 every .mp4 referenced in studies/report/ passes verifyMp4()", async () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(STUDIES_REPORT_DIR, "manifest.json"), "utf8"),
  );
  const mp4Rels = new Set();
  const walk = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      node.forEach(walk);
    } else if (typeof node === "object") {
      if (typeof node.rel_path === "string" && node.rel_path.endsWith(".mp4")) {
        mp4Rels.add(node.rel_path);
      }
      Object.values(node).forEach(walk);
    }
  };
  walk(manifest);
  assert.ok(mp4Rels.size >= 2, `Expected >=2 MP4 rel_path entries in manifest, got ${mp4Rels.size}`);
  for (const rel of mp4Rels) {
    await verifyMp4(path.join(STUDIES_REPORT_DIR, rel));
  }
});

test("T2-F2-05: F2 studies/report/ generation left all original studies/* files byte-identical", () => {
  assertPreservedIntact(preservedSnapshot);
});

// ============================================================================
// F3: Project & Working Scene Registry Boundaries
// ============================================================================

test("T2-F3-01: F3 GET /api/state?project=does_not_exist returns 404 error JSON (no silent fallback)", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/state?project=does_not_exist_xyz");
    assertErrorJson(res, [404], "T2-F3-01");
  } finally {
    await studio.stop();
  }
});

test("T2-F3-02: F3 path traversal ?project=../../etc/passwd returns 400 or 404 error JSON", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/state?project=../../etc/passwd");
    assertErrorJson(res, [400, 404], "T2-F3-02");
  } finally {
    await studio.stop();
  }
});

test("T2-F3-03: F3 static file traversal GET /renders/../../etc/passwd and /../../package.json return 403/404", async () => {
  const studio = await startStudio();
  try {
    const r1 = await studio.fetchRaw("/renders/../../etc/passwd");
    assert.ok([403, 404].includes(r1.status), `Expected 403/404 for traversal 1, got ${r1.status}`);
    const r2 = await studio.fetchRaw("/../../package.json");
    assert.ok([403, 404].includes(r2.status), `Expected 403/404 for traversal 2, got ${r2.status}`);
    assert.doesNotMatch(r2.buffer.toString("utf8"), /thefocus-blender-studio/);
  } finally {
    await studio.stop();
  }
});

test("T2-F3-04: F3 POST /api/projects/discover excludes .blend1 backups and studio/work copies and handles malformed JSON safely", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/projects/discover", {
      method: "POST",
      body: {},
    });
    assert.equal(res.status, 200, `discover failed: ${res.rawText}`);
    const projects = Array.isArray(res.data?.projects) ? res.data.projects : [];
    assert.ok(projects.length >= 3, `Expected >=3 projects, got ${projects.length}`);

    for (const proj of projects) {
      const base = String(proj.baseBlend || "");
      assert.doesNotMatch(base, /\.blend1$/i, `Discovered project '${proj.id}' points to .blend1 backup: ${base}`);
      assert.doesNotMatch(base, /studio[\\/]work[\\/]/i, `Discovered project '${proj.id}' points to studio/work copy: ${base}`);
      assert.notEqual(proj.id, "working", "working.blend must not be discovered as a standalone project");
      assert.doesNotMatch(String(proj.id || ""), /blend1/i, `Discovered project ID looks like .blend1 backup: ${proj.id}`);
    }

    const malRes = await studio.fetchJson("/api/projects/discover", {
      method: "POST",
      rawBody: "{bad json",
    });
    if (malRes.status === 400) {
      assertErrorJson(malRes, [400], "T2-F3-04 malformed JSON");
    } else {
      assert.equal(malRes.status, 200, `Unexpected status on malformed discover body: ${malRes.status}`);
      assert.ok(Array.isArray(malRes.data?.projects));
    }

    const health = await studio.fetchJson("/api/projects");
    assert.equal(health.status, 200);
  } finally {
    await studio.stop();
  }
});

test("T2-F3-05: F3 gemini_study workingBlend never shares path or inode with preserved v1 .blend files", async () => {
  const studio = await startStudio();
  try {
    const st = await studio.fetchJson("/api/state?project=gemini_study");
    assert.equal(st.status, 200);
    const workingBlendAbs = path.resolve(REPO_ROOT, st.data.project.workingBlend);
    const v1BaseAbs = path.join(REPO_ROOT, "gemini_study_base.blend");
    const v1PromoAbs = path.join(REPO_ROOT, "gemini_study_promo.blend");

    assert.notEqual(workingBlendAbs, v1BaseAbs);
    assert.notEqual(workingBlendAbs, v1PromoAbs);
    assert.match(workingBlendAbs, /studio[\\/]work[\\/]gemini_study[\\/]/);

    if (fs.existsSync(workingBlendAbs)) {
      const wStat = fs.statSync(workingBlendAbs);
      assert.notEqual(wStat.ino, fs.statSync(v1BaseAbs).ino);
      assert.notEqual(wStat.ino, fs.statSync(v1PromoAbs).ino);
    }
  } finally {
    await studio.stop();
  }
});

// ============================================================================
// F4: Live Blender Connection & Scene Introspection Boundaries
// ============================================================================

test("T2-F4-01: F4 unreachable BLENDER_MCP_PORT returns GET /api/state 200 in <3s with connected=false & error", async () => {
  const closedPort = await allocateFreePort();
  const studio = await startStudio({ env: { BLENDER_MCP_PORT: String(closedPort) } });
  try {
    const t0 = Date.now();
    const res = await studio.fetchJson("/api/state?project=gemini_study_v2");
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.ok(elapsed < 3000, `GET /api/state took ${elapsed}ms (>=3000ms) when MCP unreachable`);
    assert.equal(res.data.blender.connected, false);
    assert.ok(String(res.data.blender.error || "").length > 0, "Expected non-empty blender.error");
  } finally {
    await studio.stop();
  }
});

test("T2-F4-02: F4 GET /api/blender/scene?project=unknown_proj returns 404 error JSON", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/blender/scene?project=unknown_proj_999");
    assertErrorJson(res, [404], "T2-F4-02");
  } finally {
    await studio.stop();
  }
});

test("T2-F4-03: F4 hanging TCP tarpit on BLENDER_MCP_PORT times out cleanly without hanging event loop", async () => {
  const tarpit = await createTarpitServer({ mode: "hang" });
  const studio = await startStudio({ env: { BLENDER_MCP_PORT: String(tarpit.port) } });
  try {
    const t0 = Date.now();
    const res = await studio.fetchJson("/api/state?project=gemini_study_v2", { timeoutMs: 8000 });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.equal(res.data.blender.connected, false);
    assert.ok(elapsed < 8000, `Tarpit caused excessive delay (${elapsed}ms)`);
  } finally {
    await studio.stop();
    await tarpit.close();
  }
});

test("T2-F4-04: F4 malformed TCP response on BLENDER_MCP_PORT does not crash Studio server", async () => {
  const tarpit = await createTarpitServer({ mode: "malformed", response: "GARBAGE_NOT_JSON{{{{" });
  const studio = await startStudio({ env: { BLENDER_MCP_PORT: String(tarpit.port) } });
  try {
    const st = await studio.fetchJson("/api/state?project=gemini_study_v2");
    assert.equal(st.status, 200);
    assert.equal(st.data.blender.connected, false);
    assert.ok(st.data.blender.error);

    const pull = await studio.fetchJson("/api/blender/pull-camera", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assertErrorJson(pull, [502, 503], "T2-F4-04 pull-camera malformed MCP");
    const alive = await studio.fetchJson("/api/projects");
    assert.equal(alive.status, 200);
  } finally {
    await studio.stop();
    await tarpit.close();
  }
});

test("T2-F4-05: F4 Studio UI shows offline Blender banner with 0 uncaught JS errors when BLENDER_MCP_PORT is closed", async () => {
  const closedPort = await allocateFreePort();
  const studio = await startStudio({ env: { BLENDER_MCP_PORT: String(closedPort) } });
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await page.goto(studio.baseUrl, { waitUntil: "load" });
    await page.waitForText(/Offline|Disconnected|Not Connected|Unavailable/i);
    page.assertNoRuntimeErrors("T2-F4-05");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

// ============================================================================
// F5: Job Engine, SSE & Progress/Cancel Boundaries
// ============================================================================

test("T2-F5-01: F5 concurrent job conflict returns 409 error JSON without corrupting active_job", async () => {
  const studio = await startStudio();
  try {
    const j1 = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "eevee" },
    });
    assert.ok([200, 202].includes(j1.status));
    const jobId1 = j1.data.job?.id || j1.data.id;

    const j2 = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "beat_still", frame: 12 },
    });
    assertErrorJson(j2, [409], "T2-F5-01");

    const jobs = await studio.fetchJson("/api/jobs");
    assert.equal(jobs.data.active_job?.id, jobId1);

    await studio.fetchJson(`/api/jobs/${jobId1}/cancel`, { method: "POST", body: {} });
    await studio.waitForJobFinish(jobId1, { timeoutMs: 15000 });
  } finally {
    await studio.stop();
  }
});

test("T2-F5-02: F5 POST /api/jobs/nonexistent_id/cancel returns 404 error JSON", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/jobs/nonexistent_job_999/cancel", {
      method: "POST",
      body: {},
    });
    assertErrorJson(res, [404], "T2-F5-02");
  } finally {
    await studio.stop();
  }
});

test("T2-F5-03: F5 cancelling an already-finished job returns 409 or 400 error JSON", async () => {
  const studio = await startStudio();
  try {
    const j1 = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "beat_still", frame: 12 },
    });
    assert.ok([200, 202].includes(j1.status));
    const jobId = j1.data.job?.id || j1.data.id;
    await studio.waitForJobFinish(jobId, { timeoutMs: 120000 });

    const cancelFinished = await studio.fetchJson(`/api/jobs/${jobId}/cancel`, {
      method: "POST",
      body: {},
    });
    assertErrorJson(cancelFinished, [400, 409], "T2-F5-03");
  } finally {
    await studio.stop();
  }
});

test("T2-F5-04: F5 failing Blender subprocess surfaces SSE error/failed status, clears active_job, and allows recovery", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const sse = await studio.connectSSE("/api/events");
  try {
    await sse.waitForEvent("state_init", 3000);
    const putRes = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_bad_target",
            type: "rigid_body",
            label: "Incompatible Camera Target",
            target_type: "object",
            target_name: "Cam_Wide_Off",
            enabled: true,
            params: { body_type: "ACTIVE", mass: 1.0 },
          },
        ],
      },
    });
    assert.equal(putRes.status, 200, `PUT /api/modules failed: ${putRes.rawText}`);

    const startIdx = sse.events.length;
    const failLaunch = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    if ([200, 202].includes(failLaunch.status)) {
      const jobId = failLaunch.data.job?.id || failLaunch.data.id;
      const done = await studio.waitForJobFinish(jobId, { timeoutMs: 90000 });
      assert.match(String(done.status).toLowerCase(), /fail|error/);
      const evts = sse.events.slice(startIdx).map((e) => e.event);
      assert.ok(evts.includes("error") || evts.includes("job_finished"), "Expected error/job_finished SSE event");
    } else {
      assertErrorJson(failLaunch, [400, 404, 422, 500], "T2-F5-04 sync fail");
    }

    const jobs = await studio.fetchJson("/api/jobs");
    assert.equal(jobs.data.active_job, null, "active_job should be cleared after failure");

    const okJob = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "beat_still", frame: 12 },
    });
    assert.ok([200, 202].includes(okJob.status), "Subsequent valid job failed to start after failed job");
    const okId = okJob.data.job?.id || okJob.data.id;
    await studio.waitForJobFinish(okId, { timeoutMs: 120000 });
  } finally {
    await sse.close();
    await studio.stop();
  }
});

test("T2-F5-05: F5 disconnecting an SSE client mid-stream does not crash Studio or break new SSE clients", async () => {
  const studio = await startStudio();
  const sse1 = await studio.connectSSE("/api/events");
  try {
    await sse1.waitForEvent("state_init", 2000);
    await sse1.close();

    const sse2 = await studio.connectSSE("/api/events");
    try {
      const evt = await sse2.waitForEvent("state_init", 2000);
      assert.equal(evt.event, "state_init");
    } finally {
      await sse2.close();
    }
  } finally {
    await studio.stop();
  }
});

// ============================================================================
// F6: Unambiguous Studio UI Clarity Boundaries
// ============================================================================

test("T2-F6-01: F6 requesting unknown frontend asset /nonexistent_xyz.js returns 404 without crashing", async () => {
  const studio = await startStudio();
  try {
    const r = await studio.fetchRaw("/nonexistent_xyz.js");
    assert.equal(r.status, 404);
    const health = await studio.fetchJson("/api/state");
    assert.equal(health.status, 200);
  } finally {
    await studio.stop();
  }
});

test("T2-F6-02: F6 MP4 Range bytes=0-1023 returns 206 Partial Content and out-of-bounds Range handles safely", async () => {
  const studio = await startStudio();
  try {
    const r1 = await studio.fetchRaw("/renders/gemini_v2_preview.mp4", {
      headers: { Range: "bytes=0-1023" },
    });
    assert.equal(r1.status, 206);
    assert.match(String(r1.headers["content-range"] || ""), /^bytes 0-1023\/\d+/);
    assert.equal(r1.buffer.length, 1024);

    const r2 = await studio.fetchRaw("/renders/gemini_v2_preview.mp4", {
      headers: { Range: "bytes=999999999-" },
    });
    assert.ok([200, 206, 416].includes(r2.status), `Unexpected status for out-of-bounds range: ${r2.status}`);
    const alive = await studio.fetchJson("/api/state");
    assert.equal(alive.status, 200);
  } finally {
    await studio.stop();
  }
});

test("T2-F6-03: F6 responsive layout at 1280x800 and 768x1024 keeps controls visible without horizontal overflow", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser, { viewport: { width: 1280, height: 800 } });
  try {
    await page.goto(studio.baseUrl, { waitUntil: "load" });
    await page.waitForText(/gemini_study_v2|Royal Study/i);
    const ov1 = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth,
    }));
    assert.ok(ov1.sw <= ov1.iw + 2, `Overflow at 1280x800: ${ov1.sw} > ${ov1.iw}`);

    await page.setViewportSize({ width: 768, height: 1024 });
    const ov2 = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth,
    }));
    assert.ok(ov2.sw <= ov2.iw + 2, `Overflow at 768x1024: ${ov2.sw} > ${ov2.iw}`);
    page.assertNoRuntimeErrors("T2-F6-03");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T2-F6-04: F6 invalid UI action surfaces visible inline error state and never calls window.alert()", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await openStudioPage(page, studio.baseUrl);
    await page.evaluate(() => {
      window.__alertCalled = 0;
      window.alert = () => {
        window.__alertCalled += 1;
      };
    });

    await uiSetFieldByHint(page, ["frame_start", "start frame"], "100");
    await uiSetFieldByHint(page, ["frame_end", "end frame"], "10");
    await uiClickAction(page, /Save(\s*Beats?)?/i);

    await page.waitForText(/error|invalid|frame_end|must be/i, { timeoutMs: 8000 });
    const alertCount = await page.evaluate(() => window.__alertCalled);
    assert.equal(alertCount, 0, "Studio UI must never use blocking window.alert()");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T2-F6-05: F6 reloading Studio page mid-job rehydrates running job state and progress logs", async () => {
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    const launch = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "eevee" },
    });
    assert.ok([200, 202].includes(launch.status));
    const jobId = launch.data.job?.id || launch.data.id;

    await page.goto(studio.baseUrl, { waitUntil: "load" });
    await page.waitForText(/Running|eevee/i, { timeoutMs: 10000 });

    // Reload mid-job
    await page.goto(studio.baseUrl, { waitUntil: "load" });
    await page.waitForText(/Running|eevee/i, { timeoutMs: 10000 });

    await studio.fetchJson(`/api/jobs/${jobId}/cancel`, { method: "POST", body: {} });
    await studio.waitForJobFinish(jobId, { timeoutMs: 15000 });
    page.assertNoRuntimeErrors("T2-F6-05");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

// ============================================================================
// F7: Parameterized Physics & Behavior Catalog Boundaries
// ============================================================================

test("T2-F7-01: F7 PUT /api/modules with unknown module type returns 400 and leaves config unchanged on disk", async () => {
  const cfgPath = trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    const beforeExists = fs.existsSync(cfgPath);
    const beforeBytes = beforeExists ? fs.readFileSync(cfgPath) : null;

    const res = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_bogus",
            type: "bogus_physics_unknown",
            label: "Bogus",
            target_type: "scene",
            target_name: "Scene",
            enabled: true,
            params: {},
          },
        ],
      },
    });
    assertErrorJson(res, [400], "T2-F7-01");
    assert.equal(fs.existsSync(cfgPath), beforeExists);
    if (beforeExists) {
      assert.deepEqual(fs.readFileSync(cfgPath), beforeBytes);
    }
  } finally {
    await studio.stop();
  }
});

test("T2-F7-02: F7 PUT /api/modules with out-of-range numeric parameter returns 400 with zero disk mutation", async () => {
  const cfgPath = trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    const beforeBytes = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath) : null;

    const res = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_oob_domain",
            type: "mantaflow_domain",
            label: "OOB Domain",
            target_type: "object",
            target_name: "S1_Argon_SmokeDomain",
            enabled: true,
            params: { resolution_max: -5 },
          },
        ],
      },
    });
    assertErrorJson(res, [400], "T2-F7-02");
    if (beforeBytes !== null) {
      assert.deepEqual(fs.readFileSync(cfgPath), beforeBytes);
    }
  } finally {
    await studio.stop();
  }
});

test("T2-F7-03: F7 PUT /api/modules with missing required fields returns 400 error JSON", async () => {
  const studio = await startStudio();
  try {
    const r1 = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: { project: "gemini_study_v2", modules: "not-an-array" },
    });
    assertErrorJson(r1, [400], "T2-F7-03 modules not array");

    const r2 = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [{ type: "optics_glare", label: "Missing ID & Target" }],
      },
    });
    assertErrorJson(r2, [400], "T2-F7-03 missing id/target_type");
  } finally {
    await studio.stop();
  }
});

test("T2-F7-04: F7 PUT /api/modules with duplicate module IDs rejects with 400 error JSON", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "dup_id_1",
            type: "optics_glare",
            label: "Glare A",
            target_type: "scene",
            target_name: "Scene",
            enabled: true,
            params: { threshold: 2.5 },
          },
          {
            id: "dup_id_1",
            type: "optics_glare",
            label: "Glare B",
            target_type: "scene",
            target_name: "Scene",
            enabled: true,
            params: { threshold: 3.0 },
          },
        ],
      },
    });
    assertErrorJson(res, [400], "T2-F7-04");
  } finally {
    await studio.stop();
  }
});

test("T2-F7-05: F7 malformed JSON body on PUT /api/modules returns 400 error JSON", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      rawBody: "{bad json",
    });
    assertErrorJson(res, [400], "T2-F7-05");
  } finally {
    await studio.stop();
  }
});

// ============================================================================
// F8: Apply & Bake Physics/Behaviors Boundaries
// ============================================================================

test("T2-F8-01: F8 POST /api/modules/apply with unknown module_ids returns 400 or 404 error JSON", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "gemini_study_v2", module_ids: ["missing_mod_xyz"] },
    });
    assertErrorJson(res, [400, 404], "T2-F8-01");
  } finally {
    await studio.stop();
  }
});

test("T2-F8-02: F8 POST /api/modules/apply targeting incompatible object fails cleanly without corrupting working .blend", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    const putRes = await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_incompat_domain",
            type: "mantaflow_domain",
            label: "Incompatible Camera Target",
            target_type: "object",
            target_name: "Cam_Wide_Off",
            enabled: true,
            params: { resolution_max: 24, frame_start: 1, frame_end: 8 },
          },
        ],
      },
    });
    assert.equal(putRes.status, 200, `PUT /api/modules failed: ${putRes.rawText}`);

    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    if ([200, 202].includes(applyRes.status)) {
      const jobId = applyRes.data.job?.id || applyRes.data.id;
      const done = await studio.waitForJobFinish(jobId, { timeoutMs: 90000 });
      assert.match(String(done.status).toLowerCase(), /fail|error/);
      const errText = `${done.error || ""} ${JSON.stringify(done.logs || [])}`;
      assert.match(errText, /INVALID_MODULE_TARGET|not a MESH|CAMERA/i);
    } else {
      assertErrorJson(applyRes, [400, 404, 422, 500], "T2-F8-02");
    }

    const st = await studio.fetchJson("/api/state?project=gemini_study_v2");
    const workingBlend = path.resolve(REPO_ROOT, st.data.project.workingBlend);
    if (fs.existsSync(workingBlend)) {
      const info = await inspectBlend(workingBlend);
      assert.ok(info.objects.length > 0, "Working .blend corrupted after failed apply");
    }
  } finally {
    await studio.stop();
  }
});

test("T2-F8-03: F8 POST /api/modules/bake with no enabled bakeable domain returns 400 error JSON", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_glare_only",
            type: "optics_glare",
            label: "Glare Only",
            target_type: "scene",
            target_name: "Scene",
            enabled: true,
            params: { threshold: 3.0, mix: 0.2, size: 7 },
          },
        ],
      },
    });

    const res = await studio.fetchJson("/api/modules/bake", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assertErrorJson(res, [400], "T2-F8-03");
  } finally {
    await studio.stop();
  }
});

test("T2-F8-04: F8 applying disabled module (enabled: false) no-ops/skips cleanly without crashing", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_disabled",
            type: "optics_glare",
            label: "Disabled Glare",
            target_type: "scene",
            target_name: "Scene",
            enabled: false,
            params: { threshold: 2.0, mix: 0.5, size: 7 },
          },
        ],
      },
    });

    const applyRes = await studio.fetchJson("/api/modules/apply", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assert.ok([200, 202, 400].includes(applyRes.status), `Unexpected status ${applyRes.status}`);
    if ([200, 202].includes(applyRes.status) && (applyRes.data.job?.id || applyRes.data.id)) {
      const jobId = applyRes.data.job?.id || applyRes.data.id;
      const done = await studio.waitForJobFinish(jobId, { timeoutMs: 90000 });
      assert.match(String(done.status).toLowerCase(), /complet|succ|skip/);
    }
  } finally {
    await studio.stop();
  }
});

test("T2-F8-05: F8 cancelling running bake kills Blender PID and does not mark bake_status as baked", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const cacheDir = path.join(REPO_ROOT, "studio", "work", "gemini_study_v2", "cache_e2e_cancel");
  try {
    await studio.fetchJson("/api/modules?project=gemini_study_v2", {
      method: "PUT",
      body: {
        project: "gemini_study_v2",
        modules: [
          {
            id: "mod_slow_domain",
            type: "mantaflow_domain",
            label: "Cancellable Smoke Domain",
            target_type: "object",
            target_name: "S1_Argon_SmokeDomain",
            enabled: true,
            params: {
              resolution_max: 64,
              frame_start: 1,
              frame_end: 48,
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
    const applyJob = applyRes.data.job?.id || applyRes.data.id;
    if (applyJob) await studio.waitForJobFinish(applyJob, { timeoutMs: 90000 });

    const bakeRes = await studio.fetchJson("/api/modules/bake", {
      method: "POST",
      body: { project: "gemini_study_v2", module_ids: ["mod_slow_domain"] },
    });
    assert.ok([200, 202].includes(bakeRes.status));
    const job = bakeRes.data.job || bakeRes.data;

    await studio.fetchJson(`/api/jobs/${job.id}/cancel`, { method: "POST", body: {} });
    const done = await studio.waitForJobFinish(job.id, { timeoutMs: 15000 });
    assert.match(String(done.status).toLowerCase(), /cancel/);
    if (job.pid) {
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(isPidAlive(job.pid), false, `Bake child PID ${job.pid} remained alive`);
    }
    const modRes = await studio.fetchJson("/api/modules?project=gemini_study_v2");
    const m = modRes.data.modules.find((x) => x.id === "mod_slow_domain");
    assert.notEqual(m?.bake_status, "baked");
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    await studio.stop();
  }
});

// ============================================================================
// F9: Unified Story Beat & Camera Schema Boundaries
// ============================================================================

test("T2-F9-01: F9 PUT /api/beats with frame_end < frame_start returns 400 with zero disk mutation", async () => {
  const cfgPath = trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    const beforeBytes = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath) : null;
    const bad = buildValidBeatDoc("gemini_study_v2");
    bad.beats[0].frame_start = 40;
    bad.beats[0].frame_end = 10;

    const res = await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: bad,
    });
    assertErrorJson(res, [400], "T2-F9-01");
    if (beforeBytes !== null) {
      assert.deepEqual(fs.readFileSync(cfgPath), beforeBytes);
    }
  } finally {
    await studio.stop();
  }
});

test("T2-F9-02: F9 PUT /api/beats with duplicate beat IDs or frame_start < 1 returns 400", async () => {
  const studio = await startStudio();
  try {
    const dupDoc = buildValidBeatDoc("gemini_study_v2");
    dupDoc.beats.push(structuredClone(dupDoc.beats[0]));
    const r1 = await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: dupDoc,
    });
    assertErrorJson(r1, [400], "T2-F9-02 duplicate IDs");

    const negDoc = buildValidBeatDoc("gemini_study_v2");
    negDoc.beats[0].frame_start = 0;
    const r2 = await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: negDoc,
    });
    assertErrorJson(r2, [400], "T2-F9-02 frame_start < 1");
  } finally {
    await studio.stop();
  }
});

test("T2-F9-03: F9 PUT /api/beats with lens_start_mm <= 0 or fstop <= 0 returns 400", async () => {
  const studio = await startStudio();
  try {
    const d1 = buildValidBeatDoc("gemini_study_v2");
    d1.beats[0].camera_motion.lens_start_mm = 0;
    assertErrorJson(
      await studio.fetchJson("/api/beats?project=gemini_study_v2", { method: "PUT", body: d1 }),
      [400],
      "T2-F9-03 lens <= 0",
    );

    const d2 = buildValidBeatDoc("gemini_study_v2");
    d2.beats[0].camera_motion.fstop = -1.4;
    assertErrorJson(
      await studio.fetchJson("/api/beats?project=gemini_study_v2", { method: "PUT", body: d2 }),
      [400],
      "T2-F9-03 fstop <= 0",
    );
  } finally {
    await studio.stop();
  }
});

test("T2-F9-04: F9 PUT /api/beats with unknown cue module_id or invalid cue frame bounds returns 400", async () => {
  const studio = await startStudio();
  try {
    const d1 = buildValidBeatDoc("gemini_study_v2");
    d1.beats[0].physics_cues = [
      {
        module_id: "unknown_module_xyz",
        cue_name: "bad_cue",
        frame_start: 1,
        frame_end: 10,
        intensity_start: 0,
        intensity_end: 1,
        easing: "LINEAR",
      },
    ];
    assertErrorJson(
      await studio.fetchJson("/api/beats?project=gemini_study_v2", { method: "PUT", body: d1 }),
      [400],
      "T2-F9-04 unknown module_id",
    );

    const d2 = buildValidBeatDoc("gemini_study_v2");
    d2.beats[0].physics_cues = [
      {
        module_id: "mod_argon_plasma",
        cue_name: "inverted_cue",
        frame_start: 20,
        frame_end: 5,
        intensity_start: 0,
        intensity_end: 1,
        easing: "LINEAR",
      },
    ];
    assertErrorJson(
      await studio.fetchJson("/api/beats?project=gemini_study_v2", { method: "PUT", body: d2 }),
      [400],
      "T2-F9-04 cue frame_end < frame_start",
    );

    const d3 = buildValidBeatDoc("gemini_study_v2");
    d3.beats[0].physics_cues = [
      {
        module_id: "",
        cue_name: "",
        frame_start: 0,
        frame_end: 10,
        intensity_start: 0,
        intensity_end: 1,
        easing: "LINEAR",
      },
    ];
    assertErrorJson(
      await studio.fetchJson("/api/beats?project=gemini_study_v2", { method: "PUT", body: d3 }),
      [400],
      "T2-F9-04 cue frame_start < 1 and empty module_id",
    );
  } finally {
    await studio.stop();
  }
});

test("T2-F9-05: F9 PUT /api/beats with empty beats[] or missing camera handles boundary cleanly", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    const missingCam = buildValidBeatDoc("gemini_study_v2");
    delete missingCam.beats[0].camera;
    assertErrorJson(
      await studio.fetchJson("/api/beats?project=gemini_study_v2", { method: "PUT", body: missingCam }),
      [400],
      "T2-F9-05 missing camera",
    );

    const emptyBeats = buildValidBeatDoc("gemini_study_v2");
    emptyBeats.beats = [];
    const rEmpty = await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: emptyBeats,
    });
    assert.ok([200, 400].includes(rEmpty.status), `Unexpected status for empty beats: ${rEmpty.status}`);
    if (rEmpty.status === 400) {
      assertErrorJson(rEmpty, [400], "T2-F9-05 empty beats");
    } else {
      const st = await studio.fetchJson("/api/state?project=gemini_study_v2");
      assert.equal(st.status, 200);
    }
  } finally {
    await studio.stop();
  }
});

// ============================================================================
// F10: Story Beat & Camera Authoring Boundaries
// ============================================================================

test("T2-F10-01: F10 deleting beat down to last remaining beat handles boundary cleanly via UI and API", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    const twoBeatDoc = buildValidBeatDoc("gemini_study_v2");
    const beat2 = structuredClone(twoBeatDoc.beats[0]);
    beat2.id = "beat_02";
    beat2.order = 1;
    beat2.title = "Second Boundary Beat";
    beat2.frame_start = 25;
    beat2.frame_end = 48;
    beat2.preview_frame = 36;
    twoBeatDoc.beats.push(beat2);

    const putRes = await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: twoBeatDoc,
    });
    assert.equal(putRes.status, 200);

    await page.goto(studio.baseUrl, { waitUntil: "load" });
    await page.waitForText(/Second Boundary Beat/i);

    await uiClickAction(page, /Delete(\s*Beat)?|Remove\s*Beat/i);
    await page.waitForFunction(
      async () => {
        const r = await fetch("/api/beats?project=gemini_study_v2");
        const d = await r.json();
        return Array.isArray(d.beats) && d.beats.length === 1;
      },
      undefined,
      { timeoutMs: 10000 },
    );

    // Check remaining beat's Delete control (if enabled, click and verify safe 0-or-1 boundary; if disabled, verify guarded)
    const lastDeleteState = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll("button, [role='button']")).filter((el) => {
        const st = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (st.display === "none" || st.visibility === "hidden" || rect.width === 0 || rect.height === 0) {
          return false;
        }
        const label = [
          el.textContent || "",
          el.getAttribute("aria-label") || "",
          el.getAttribute("title") || "",
          el.getAttribute("data-testid") || "",
        ].join(" ");
        return /Delete(\s*Beat)?|Remove\s*Beat/i.test(label);
      });
      if (btns.length === 0) return { found: false, clicked: false };
      const enabledBtn = btns.find((b) => !b.disabled);
      if (enabledBtn) {
        enabledBtn.click();
        return { found: true, clicked: true };
      }
      return { found: true, clicked: false, disabled: true };
    });
    assert.ok(lastDeleteState.found, "Expected Delete control to remain visible in beat list");
    if (lastDeleteState.clicked) {
      await new Promise((r) => setTimeout(r, 400));
    }

    const afterCheck = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    assert.equal(afterCheck.status, 200);
    assert.ok(afterCheck.data.beats.length <= 1, `Expected <=1 beat after deletion, got ${afterCheck.data.beats.length}`);
    for (const b of afterCheck.data.beats) {
      assert.ok(Number.isInteger(b.order) && !Number.isNaN(b.order), "Beat order became NaN");
    }
    page.assertNoRuntimeErrors("T2-F10-01");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T2-F10-02: F10 XSS payload in beat notes is safely escaped in Studio UI with zero script execution", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  const xssPayload = '<script>window.__xssFired=true;alert(1)</script> & "quotes"';
  try {
    const doc = buildValidBeatDoc("gemini_study_v2");
    doc.beats[0].notes = xssPayload;
    const putRes = await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: doc,
    });
    assert.equal(putRes.status, 200);

    await page.goto(studio.baseUrl, { waitUntil: "load" });
    const fired = await page.evaluate(() => Boolean(window.__xssFired));
    assert.equal(fired, false, "XSS payload executed in Studio UI!");
    page.assertNoRuntimeErrors("T2-F10-02");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T2-F10-03: F10 rapid sequential PUT /api/beats edits serialize cleanly without JSON corruption on disk", async () => {
  const cfgPath = trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  try {
    const ops = [];
    for (let i = 0; i < 6; i++) {
      const doc = buildValidBeatDoc("gemini_study_v2");
      doc.beats[0].title = `Rapid Beat ${i}`;
      ops.push(
        studio.fetchJson("/api/beats?project=gemini_study_v2", {
          method: "PUT",
          body: doc,
        }),
      );
    }
    const results = await Promise.all(ops);
    for (const r of results) {
      assert.equal(r.status, 200);
    }
    const parsedOnDisk = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.ok(parsedOnDisk && typeof parsedOnDisk === "object");
    const getRes = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    assert.equal(getRes.status, 200);
    assert.match(getRes.data.beats[0].title, /^Rapid Beat \d$/);
  } finally {
    await studio.stop();
  }
});

test("T2-F10-04: F10 invalid frame range in UI shows error clearly without losing user input", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await openStudioPage(page, studio.baseUrl);
    await uiSetFieldByHint(page, ["title", "beat title"], "Preserved User Input Title");
    await uiSetFieldByHint(page, ["frame_start", "start frame"], "80");
    await uiSetFieldByHint(page, ["frame_end", "end frame"], "20");
    await uiClickAction(page, /Save(\s*Beats?)?/i);

    await page.waitForText(/error|invalid|frame_end|must/i, { timeoutMs: 8000 });
    const titlePreserved = await page.evaluate(() =>
      Array.from(document.querySelectorAll("input, textarea")).some(
        (el) => el.value === "Preserved User Input Title",
      ),
    );
    assert.ok(titlePreserved, "User input was lost after validation error in UI");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

test("T2-F10-05: F10 duplicating a beat creates strictly unique ID and sequential order", async () => {
  trackConfigForProject("gemini_study_v2");
  const studio = await startStudio();
  const browser = await launchBrowser({ headless: true });
  const page = await createPage(browser);
  try {
    await studio.fetchJson("/api/beats?project=gemini_study_v2", {
      method: "PUT",
      body: buildValidBeatDoc("gemini_study_v2"),
    });
    await openStudioPage(page, studio.baseUrl);
    await uiClickAction(page, /Duplicate/i);
    await uiClickAction(page, /Duplicate/i);

    await page.waitForFunction(
      async () => {
        const r = await fetch("/api/beats?project=gemini_study_v2");
        const d = await r.json();
        return d.beats.length === 3;
      },
      undefined,
      { timeoutMs: 10000 },
    );

    const res = await studio.fetchJson("/api/beats?project=gemini_study_v2");
    const ids = res.data.beats.map((b) => b.id);
    const orders = res.data.beats.map((b) => b.order);
    assert.equal(new Set(ids).size, 3, `Expected 3 unique beat IDs, got ${JSON.stringify(ids)}`);
    assert.deepEqual(orders, [0, 1, 2]);
    page.assertNoRuntimeErrors("T2-F10-05");
  } finally {
    await page.close();
    await browser.close();
    await studio.stop();
  }
});

// ============================================================================
// F11: Two-Way Blender Sync & Preview Loop Boundaries
// ============================================================================

test("T2-F11-01: F11 POST /api/render/preview with invalid mode returns 400 error JSON", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "invalid_mode_xyz" },
    });
    assertErrorJson(res, [400], "T2-F11-01");
  } finally {
    await studio.stop();
  }
});

test("T2-F11-02: F11 POST /api/render/preview with unknown beat_id returns 404 or 400 error JSON", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/render/preview", {
      method: "POST",
      body: { project: "gemini_study_v2", mode: "beat_still", beat_id: "beat_999_missing" },
    });
    assertErrorJson(res, [400, 404], "T2-F11-02");
  } finally {
    await studio.stop();
  }
});

test("T2-F11-03: F11 POST /api/blender/jump with out-of-range frame returns 400 or clamps safely without crash", async () => {
  const mcp = await probeMcp();
  assert.ok(
    mcp.available,
    `Blender MCP :9876 must be online to test POST /api/blender/jump frame bounds (${mcp.error || ""})`,
  );

  const studio = await startStudio();
  try {
    const rNeg = await studio.fetchJson("/api/blender/jump", {
      method: "POST",
      body: { project: "gemini_study_v2", frame: -10 },
    });
    if (rNeg.status >= 400) {
      assertErrorJson(rNeg, [400], "T2-F11-03 negative frame");
    } else {
      assert.equal(rNeg.status, 200);
      assert.ok(rNeg.data.frame >= 1, `Expected clamped frame >= 1, got ${rNeg.data.frame}`);
    }

    const rHigh = await studio.fetchJson("/api/blender/jump", {
      method: "POST",
      body: { project: "gemini_study_v2", frame: 999999 },
    });
    if (rHigh.status >= 400) {
      assertErrorJson(rHigh, [400], "T2-F11-03 high frame");
    } else {
      assert.equal(rHigh.status, 200);
      assert.ok(rHigh.data.frame <= 10000, `Expected clamped frame, got ${rHigh.data.frame}`);
    }
  } finally {
    await studio.stop();
  }
});

test("T2-F11-04: F11 pull-camera and push-camera with offline BLENDER_MCP_PORT return 502 or 503 error JSON", async () => {
  const closedPort = await allocateFreePort();
  const studio = await startStudio({ env: { BLENDER_MCP_PORT: String(closedPort) } });
  try {
    const pull = await studio.fetchJson("/api/blender/pull-camera", {
      method: "POST",
      body: { project: "gemini_study_v2" },
    });
    assertErrorJson(pull, [502, 503], "T2-F11-04 pull-camera");

    const push = await studio.fetchJson("/api/blender/push-camera", {
      method: "POST",
      body: {
        project: "gemini_study_v2",
        camera: "Cam_Wide_Off",
        location: [0, -2, 0.5],
        target_loc: [0, 0, 0.25],
        lens_mm: 35,
      },
    });
    assertErrorJson(push, [502, 503], "T2-F11-04 push-camera");
  } finally {
    await studio.stop();
  }
});

test("T2-F11-05: F11 push-camera with invalid location vector [1, 2] returns 400 error JSON", async () => {
  const studio = await startStudio();
  try {
    const res = await studio.fetchJson("/api/blender/push-camera", {
      method: "POST",
      body: {
        project: "gemini_study_v2",
        camera: "Cam_Wide_Off",
        location: [1, 2],
        target_loc: [0, 0, 0.25],
        lens_mm: 35,
      },
    });
    assertErrorJson(res, [400], "T2-F11-05");
  } finally {
    await studio.stop();
  }
});
