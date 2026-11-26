import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

export const PRESERVED_V1_PATHS = [
  // Core preserved v1 assets
  "gemini_study_base.blend",
  "gemini_study_promo.blend",
  "shots/gemini_promo_sequence.json",
  "scripts/build_gemini_study.py",
  "scripts/gemini_study_animator.py",
  "renders/gemini_stills",
  "renders/gemini_preview.mp4",
  "renders/gemini_final.mp4",
  "storyboard/contact_sheet_gemini.png",

  // Existing studies/ originals (studies/report/ is excluded)
  "studies/study_utils.py",
  "studies/build_studies_sheet.py",
  "studies/generate_study_textures.py",
  "studies/physics_studies_sheet.png",

  "studies/study_01_volumetric_plasma.py",
  "studies/study_01_volumetric_plasma.blend",
  "studies/study_01_volumetric_plasma.blend1",
  "studies/study_01_ab_still.png",
  "studies/study_01_plasma_volume.mp4",

  "studies/study_02_mantaflow_flames.py",
  "studies/study_02_mantaflow_flames.blend",
  "studies/study_02_mantaflow_flames.blend1",
  "studies/study_02_flames_still.png",
  "studies/study_02_mantaflow_flames.mp4",

  "studies/study_03_macro_optics.py",
  "studies/study_03_macro_optics.blend",
  "studies/study_03_macro_optics.blend1",
  "studies/study_03_ab_still.png",
  "studies/study_03_before.png",
  "studies/study_03_after.png",

  "studies/study_04_royal_study_upgrade.py",
  "studies/study_04_royal_upgraded.blend",
  "studies/study_04_ab_still.png",
  "studies/study_04_before.png",
  "studies/study_04_after.png",

  "studies/frames_study_01",
  "studies/frames_study_02",
  "studies/textures",
  "studies/cache_flame_carbon",
  "studies/cache_flame_hydrogen",
];

function sha256File(absPath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(65536);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

function collectFilesRecursive(relPath, outMap, dirList) {
  const absPath = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Preserved v1 path is missing: ${relPath}`);
  }
  const st = fs.statSync(absPath);
  if (st.isDirectory()) {
    dirList.push(relPath);
    const entries = fs.readdirSync(absPath, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const ent of entries) {
      if (ent.name === ".DS_Store" || ent.name === "__pycache__") continue;
      collectFilesRecursive(path.posix.join(relPath, ent.name), outMap, dirList);
    }
  } else if (st.isFile()) {
    outMap.set(relPath, {
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256: sha256File(absPath),
    });
  }
}

export function capturePreservedSnapshot(paths = PRESERVED_V1_PATHS) {
  const files = new Map();
  const dirs = [];
  for (const rel of paths) {
    collectFilesRecursive(rel, files, dirs);
  }
  return {
    capturedAt: new Date().toISOString(),
    repoRoot: REPO_ROOT,
    paths: [...paths],
    dirs,
    files,
  };
}

export function assertPreservedIntact(snapshot) {
  assert.ok(snapshot && snapshot.files instanceof Map, "Invalid preserved snapshot");
  const currentFiles = new Map();
  const currentDirs = [];
  const missingTop = [];
  for (const rel of snapshot.paths) {
    const absPath = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(absPath)) {
      missingTop.push(rel);
      continue;
    }
    collectFilesRecursive(rel, currentFiles, currentDirs);
  }

  const violations = [];
  for (const m of missingTop) {
    violations.push(`Missing preserved path: ${m}`);
  }
  for (const [rel, prev] of snapshot.files.entries()) {
    const curr = currentFiles.get(rel);
    if (!curr) {
      violations.push(`Deleted preserved file: ${rel}`);
      continue;
    }
    if (curr.size !== prev.size) {
      violations.push(`Size changed for ${rel}: expected ${prev.size}, got ${curr.size}`);
    }
    if (curr.sha256 !== prev.sha256) {
      violations.push(`SHA-256 changed for ${rel}: expected ${prev.sha256}, got ${curr.sha256}`);
    }
    if (Math.abs(curr.mtimeMs - prev.mtimeMs) > 1) {
      violations.push(
        `mtimeMs changed for ${rel}: expected ${prev.mtimeMs}, got ${curr.mtimeMs}`,
      );
    }
  }
  for (const rel of currentFiles.keys()) {
    if (!snapshot.files.has(rel)) {
      violations.push(`Unexpected new file inside preserved directory: ${rel}`);
    }
  }

  if (violations.length > 0) {
    assert.fail(
      `Preserved v1 assets guardrail violated (${violations.length} issue(s)):\n- ${violations.join("\n- ")}`,
    );
  }
  return {
    checkedFiles: snapshot.files.size,
    checkedDirs: snapshot.dirs.length,
  };
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function verifyPng(filePath) {
  assert.ok(fs.existsSync(filePath), `PNG file does not exist: ${filePath}`);
  const st = fs.statSync(filePath);
  assert.ok(st.isFile(), `PNG path is not a file: ${filePath}`);
  assert.ok(st.size >= 67, `PNG file too small (${st.size} bytes): ${filePath}`);

  const fd = fs.openSync(filePath, "r");
  const header = Buffer.alloc(24);
  try {
    const n = fs.readSync(fd, header, 0, 24, 0);
    assert.ok(n === 24, `Could not read 24-byte PNG header from ${filePath}`);
  } finally {
    fs.closeSync(fd);
  }

  assert.ok(
    header.subarray(0, 8).equals(PNG_MAGIC),
    `Invalid PNG magic header in ${filePath}`,
  );
  const ihdrTag = header.subarray(12, 16).toString("ascii");
  assert.equal(ihdrTag, "IHDR", `Missing IHDR chunk in ${filePath}`);

  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  assert.ok(width > 0 && height > 0, `Invalid PNG dimensions ${width}x${height} in ${filePath}`);

  return { filePath, size: st.size, width, height };
}

export async function resolveFfprobeBin() {
  const candidates = [
    process.env.E2E_FFPROBE_BIN,
    "/opt/homebrew/bin/ffprobe",
    "/usr/local/bin/ffprobe",
    "ffprobe",
  ].filter(Boolean);
  for (const bin of candidates) {
    if (path.isAbsolute(bin)) {
      if (fs.existsSync(bin)) return bin;
    } else {
      try {
        await execFileAsync(bin, ["-version"], { timeout: 5000 });
        return bin;
      } catch {
        // try next
      }
    }
  }
  throw new Error("ffprobe binary not found");
}

export async function verifyMp4(filePath) {
  assert.ok(fs.existsSync(filePath), `MP4 file does not exist: ${filePath}`);
  const st = fs.statSync(filePath);
  assert.ok(st.isFile(), `MP4 path is not a file: ${filePath}`);
  assert.ok(st.size > 1024, `MP4 file too small (${st.size} bytes): ${filePath}`);

  const fd = fs.openSync(filePath, "r");
  const header = Buffer.alloc(16);
  try {
    const n = fs.readSync(fd, header, 0, 16, 0);
    assert.ok(n >= 12, `Could not read MP4 box header from ${filePath}`);
  } finally {
    fs.closeSync(fd);
  }
  const boxType = header.subarray(4, 8).toString("ascii");
  assert.equal(boxType, "ftyp", `Missing ISO BMFF 'ftyp' box in ${filePath} (got '${boxType}')`);

  const ffprobe = await resolveFfprobeBin();
  const { stdout } = await execFileAsync(
    ffprobe,
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name,width,height,r_frame_rate",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      filePath,
    ],
    { timeout: 15000 },
  );
  const probe = JSON.parse(stdout);
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  assert.ok(videoStream, `MP4 has no video stream: ${filePath}`);
  assert.equal(
    videoStream.codec_name,
    "h264",
    `Expected h264 video stream in ${filePath}, got ${videoStream.codec_name}`,
  );
  const duration = Number(probe.format?.duration || 0);
  assert.ok(Number.isFinite(duration) && duration > 0, `MP4 duration must be > 0, got ${duration}`);

  return {
    filePath,
    size: st.size,
    codec: videoStream.codec_name,
    width: videoStream.width,
    height: videoStream.height,
    fps: videoStream.r_frame_rate,
    duration,
  };
}

function stripQueryAndHash(ref) {
  return ref.split("#")[0].split("?")[0];
}

function extractHtmlAndCssRefs(htmlText) {
  const refs = [];
  // src="...", href="...", poster="..."
  const attrRe = /\b(src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m;
  while ((m = attrRe.exec(htmlText)) !== null) {
    const attr = m[1].toLowerCase();
    const val = (m[2] ?? m[3] ?? "").trim();
    if (val) refs.push({ kind: attr, ref: val });
  }
  // CSS url(...) inside <style> blocks or inline style
  const styleBlockRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  while ((m = styleBlockRe.exec(htmlText)) !== null) {
    refs.push(...extractCssUrlRefs(m[1]));
  }
  return refs;
}

function extractCssUrlRefs(cssText) {
  const refs = [];
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi;
  let m;
  while ((m = urlRe.exec(cssText)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (val) refs.push({ kind: "css-url", ref: val });
  }
  return refs;
}

function isIgnoredScheme(ref) {
  return (
    ref.startsWith("#") ||
    ref.startsWith("data:") ||
    ref.startsWith("blob:") ||
    ref.startsWith("mailto:") ||
    ref.startsWith("tel:") ||
    ref.startsWith("javascript:")
  );
}

function isExternalRef(ref) {
  return /^https?:\/\//i.test(ref) || ref.startsWith("//");
}

export async function verifyHtmlLocalAssets(
  targetPathOrUrl,
  { browserPage = null, allowExternal = false } = {},
) {
  const isHttp = /^https?:\/\//i.test(targetPathOrUrl);
  const isFileUrl = /^file:\/\//i.test(targetPathOrUrl);

  let htmlPath = null;
  let baseUrl = null;
  let htmlText = "";

  if (isHttp) {
    baseUrl = targetPathOrUrl;
    const res = await fetch(targetPathOrUrl);
    assert.ok(res.ok, `HTTP fetch failed (${res.status}) for ${targetPathOrUrl}`);
    htmlText = await res.text();
  } else {
    htmlPath = isFileUrl
      ? fileURLToPath(targetPathOrUrl)
      : path.resolve(targetPathOrUrl);
    assert.ok(fs.existsSync(htmlPath), `HTML file does not exist: ${htmlPath}`);
    htmlText = fs.readFileSync(htmlPath, "utf8");
    baseUrl = pathToFileURL(htmlPath).href;
  }

  const refs = extractHtmlAndCssRefs(htmlText);
  const externalRefs = [];
  const brokenRefs = [];
  let checkedRefs = 0;

  if (htmlPath) {
    const htmlDir = path.dirname(htmlPath);
    const seenCss = new Set();

    const checkLocalRef = (kind, rawRef, fromDir) => {
      if (isIgnoredScheme(rawRef)) return;
      if (isExternalRef(rawRef)) {
        externalRefs.push({ kind, ref: rawRef });
        return;
      }
      checkedRefs += 1;
      const clean = decodeURIComponent(stripQueryAndHash(rawRef));
      if (!clean) return;
      if (path.isAbsolute(clean)) {
        brokenRefs.push(`${kind}="${rawRef}" uses non-portable absolute path`);
        return;
      }
      const resolved = path.resolve(fromDir, clean);
      const relFromRoot = path.relative(htmlDir, resolved);
      if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
        brokenRefs.push(`${kind}="${rawRef}" escapes report directory (${resolved})`);
        return;
      }
      if (!fs.existsSync(resolved)) {
        brokenRefs.push(`${kind}="${rawRef}" missing on disk (${resolved})`);
        return;
      }
      const st = fs.statSync(resolved);
      if (st.isFile() && st.size === 0) {
        brokenRefs.push(`${kind}="${rawRef}" is empty (0 bytes)`);
      }
      if (
        st.isFile() &&
        path.extname(resolved).toLowerCase() === ".css" &&
        !seenCss.has(resolved)
      ) {
        seenCss.add(resolved);
        const cssText = fs.readFileSync(resolved, "utf8");
        for (const cssRef of extractCssUrlRefs(cssText)) {
          checkLocalRef(cssRef.kind, cssRef.ref, path.dirname(resolved));
        }
      }
    };

    for (const item of refs) {
      checkLocalRef(item.kind, item.ref, htmlDir);
    }
  } else {
    const origin = new URL(baseUrl).origin;
    const seenCss = new Set();
    const checkHttpRef = async (kind, rawRef, parentUrl) => {
      if (isIgnoredScheme(rawRef)) return;
      const resolvedUrl = new URL(rawRef, parentUrl);
      if (isExternalRef(rawRef) && resolvedUrl.origin !== origin) {
        externalRefs.push({ kind, ref: rawRef });
        return;
      }
      checkedRefs += 1;
      const res = await fetch(resolvedUrl.href, { method: "GET" });
      if (!res.ok) {
        brokenRefs.push(`${kind}="${rawRef}" returned HTTP ${res.status}`);
        return;
      }
      const ct = res.headers.get("content-type") || "";
      if (ct.includes("text/css") && !seenCss.has(resolvedUrl.href)) {
        seenCss.add(resolvedUrl.href);
        const cssText = await res.text();
        for (const cssRef of extractCssUrlRefs(cssText)) {
          await checkHttpRef(cssRef.kind, cssRef.ref, resolvedUrl.href);
        }
      } else {
        await res.arrayBuffer();
      }
    };

    for (const item of refs) {
      await checkHttpRef(item.kind, item.ref, baseUrl);
    }
  }

  if (!allowExternal && externalRefs.length > 0) {
    assert.fail(
      `External CDN/HTTP references disallowed in ${targetPathOrUrl}:\n- ${externalRefs
        .map((e) => `${e.kind}: ${e.ref}`)
        .join("\n- ")}`,
    );
  }
  if (brokenRefs.length > 0) {
    assert.fail(
      `Broken local asset references in ${targetPathOrUrl}:\n- ${brokenRefs.join("\n- ")}`,
    );
  }

  let imageCount = 0;
  let videoCount = 0;

  if (browserPage) {
    await browserPage.goto(baseUrl, { waitUntil: "load" });
    await browserPage.waitForFunction(
      () => Array.from(document.images).every((img) => img.complete),
      undefined,
      { timeoutMs: 15000 },
    );

    const mediaResult = await browserPage.evaluate(() => {
      const imgs = Array.from(document.images);
      const brokenImages = imgs
        .filter((img) => !img.complete || img.naturalWidth <= 0)
        .map((img) => img.getAttribute("src") || img.src || "<img without src>");

      const vids = Array.from(document.querySelectorAll("video"));
      const brokenVideos = vids
        .filter((v) => {
          if (v.error) return true;
          const hasSrc = Boolean(
            v.getAttribute("src") || v.querySelector("source[src]"),
          );
          return hasSrc && !v.currentSrc && !v.getAttribute("src");
        })
        .map((v) => ({
          src: v.getAttribute("src") || v.currentSrc || "",
          error: v.error ? `${v.error.code}:${v.error.message}` : "missing src",
        }));

      return {
        imageCount: imgs.length,
        videoCount: vids.length,
        brokenImages,
        brokenVideos,
      };
    });

    imageCount = mediaResult.imageCount;
    videoCount = mediaResult.videoCount;

    assert.deepEqual(
      mediaResult.brokenImages,
      [],
      `Broken <img> elements in ${targetPathOrUrl}: ${JSON.stringify(mediaResult.brokenImages)}`,
    );
    assert.deepEqual(
      mediaResult.brokenVideos,
      [],
      `Broken <video> elements in ${targetPathOrUrl}: ${JSON.stringify(mediaResult.brokenVideos)}`,
    );
    browserPage.assertNoRuntimeErrors(`verifyHtmlLocalAssets(${targetPathOrUrl})`);
  }

  return {
    checkedRefs,
    imageCount,
    videoCount,
    externalRefs,
  };
}

export const STUDIO_RUNTIME_DIRS = [
  "studio/configs",
  "studio/work",
  "renders/studio",
];

function assertSafeStudioRuntimeDir(rootDir, relDir) {
  assert.ok(
    typeof relDir === "string" && relDir.length > 0 && !path.isAbsolute(relDir),
    `Studio runtime dir must be a non-empty relative path: ${relDir}`,
  );
  const normRel = relDir.replace(/\\/g, "/").replace(/\/+$/, "");
  assert.ok(
    normRel !== "studies" && !normRel.startsWith("studies/"),
    `Refusing to snapshot/restore protected studies path: ${relDir}`,
  );
  for (const preserved of PRESERVED_V1_PATHS) {
    const p = preserved.replace(/\\/g, "/").replace(/\/+$/, "");
    assert.ok(
      normRel !== p &&
        !normRel.startsWith(`${p}/`) &&
        !p.startsWith(`${normRel}/`),
      `Refusing to snapshot/restore preserved v1 path overlap: ${relDir} <-> ${preserved}`,
    );
  }
  const absRoot = path.resolve(rootDir, normRel);
  const resolvedBase = path.resolve(rootDir);
  assert.ok(
    absRoot.startsWith(`${resolvedBase}${path.sep}`),
    `Studio runtime dir escapes rootDir: ${absRoot}`,
  );
  return { normRel, absRoot };
}

function walkRuntimeTree(absDir, relPrefix, outDirs, outFiles, outSymlinks) {
  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const ent of entries) {
    const absPath = path.join(absDir, ent.name);
    const relPath = relPrefix ? path.posix.join(relPrefix, ent.name) : ent.name;
    const lst = fs.lstatSync(absPath);
    if (lst.isSymbolicLink()) {
      outSymlinks.set(relPath, { target: fs.readlinkSync(absPath) });
    } else if (lst.isDirectory()) {
      outDirs.add(relPath);
      walkRuntimeTree(absPath, relPath, outDirs, outFiles, outSymlinks);
    } else if (lst.isFile()) {
      const data = fs.readFileSync(absPath);
      const sha256 = crypto.createHash("sha256").update(data).digest("hex");
      outFiles.set(relPath, {
        data,
        size: data.length,
        sha256,
        atimeMs: lst.atimeMs,
        mtimeMs: lst.mtimeMs,
      });
    }
  }
}

export function snapshotStudioRuntimeState({
  rootDir = REPO_ROOT,
  dirs = STUDIO_RUNTIME_DIRS,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const roots = [];

  for (const relDir of dirs) {
    const { normRel, absRoot } = assertSafeStudioRuntimeDir(resolvedRoot, relDir);
    const existed = fs.existsSync(absRoot);
    const dirSet = new Set();
    const files = new Map();
    const symlinks = new Map();

    if (existed) {
      const st = fs.lstatSync(absRoot);
      assert.ok(
        st.isDirectory(),
        `Expected studio runtime path to be a directory: ${absRoot}`,
      );
      walkRuntimeTree(absRoot, "", dirSet, files, symlinks);
    }

    roots.push({
      relRoot: normRel,
      absRoot,
      existed,
      dirs: [...dirSet].sort((a, b) => a.length - b.length || a.localeCompare(b)),
      files,
      symlinks,
    });
  }

  return {
    capturedAt: new Date().toISOString(),
    rootDir: resolvedRoot,
    roots,
  };
}

export function restoreStudioRuntimeState(snapshot) {
  assert.ok(
    snapshot && Array.isArray(snapshot.roots) && typeof snapshot.rootDir === "string",
    "Invalid studio runtime snapshot",
  );

  let restoredFiles = 0;
  let removedFiles = 0;
  let removedDirs = 0;

  for (const rootEntry of snapshot.roots) {
    const { absRoot } = assertSafeStudioRuntimeDir(
      snapshot.rootDir,
      rootEntry.relRoot,
    );
    assert.equal(absRoot, rootEntry.absRoot, "Snapshot root path mismatch");

    if (!rootEntry.existed) {
      if (fs.existsSync(absRoot)) {
        fs.rmSync(absRoot, { recursive: true, force: true });
        removedDirs += 1;
      }
      continue;
    }

    if (fs.existsSync(absRoot)) {
      const rootStat = fs.lstatSync(absRoot);
      if (!rootStat.isDirectory()) {
        fs.rmSync(absRoot, { recursive: true, force: true });
        fs.mkdirSync(absRoot, { recursive: true });
      }
    } else {
      fs.mkdirSync(absRoot, { recursive: true });
    }

    const expectedDirs = new Set(rootEntry.dirs);
    const currDirs = new Set();
    const currFiles = new Map();
    const currSymlinks = new Map();
    walkRuntimeTree(absRoot, "", currDirs, currFiles, currSymlinks);

    // 1. Remove unexpected symlinks and files
    for (const relPath of currSymlinks.keys()) {
      if (!rootEntry.symlinks.has(relPath)) {
        fs.rmSync(path.join(absRoot, relPath), { force: true });
        removedFiles += 1;
      }
    }
    for (const relPath of currFiles.keys()) {
      if (!rootEntry.files.has(relPath)) {
        fs.rmSync(path.join(absRoot, relPath), { force: true });
        removedFiles += 1;
      }
    }

    // 2. Remove unexpected directories deepest-first
    const unexpectedDirs = [...currDirs]
      .filter((d) => !expectedDirs.has(d))
      .sort((a, b) => b.length - a.length || b.localeCompare(a));
    for (const relDir of unexpectedDirs) {
      const target = path.join(absRoot, relDir);
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
        removedDirs += 1;
      }
    }

    // 3. Ensure all expected directories exist (clearing any conflicting file/symlink)
    for (const relDir of rootEntry.dirs) {
      const target = path.join(absRoot, relDir);
      if (fs.existsSync(target)) {
        const st = fs.lstatSync(target);
        if (!st.isDirectory()) {
          fs.rmSync(target, { recursive: true, force: true });
          fs.mkdirSync(target, { recursive: true });
        }
      } else {
        fs.mkdirSync(target, { recursive: true });
      }
    }

    // 4. Restore pre-existing files' exact bytes
    for (const [relFile, entry] of rootEntry.files.entries()) {
      const target = path.join(absRoot, relFile);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      let needsWrite = true;
      if (fs.existsSync(target)) {
        const st = fs.lstatSync(target);
        if (!st.isFile() || st.isSymbolicLink()) {
          fs.rmSync(target, { recursive: true, force: true });
        } else if (st.size === entry.size && sha256File(target) === entry.sha256) {
          needsWrite = false;
        }
      }
      if (needsWrite) {
        fs.writeFileSync(target, entry.data);
        restoredFiles += 1;
      }
      try {
        fs.utimesSync(target, new Date(entry.atimeMs), new Date(entry.mtimeMs));
      } catch {
        // ignore timestamp restore errors on unsupported filesystems
      }
    }

    // 5. Restore pre-existing symlinks if any
    for (const [relSym, symEntry] of rootEntry.symlinks.entries()) {
      const target = path.join(absRoot, relSym);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (fs.existsSync(target)) {
        const st = fs.lstatSync(target);
        if (st.isSymbolicLink() && fs.readlinkSync(target) === symEntry.target) {
          continue;
        }
        fs.rmSync(target, { recursive: true, force: true });
      }
      fs.symlinkSync(symEntry.target, target);
    }
  }

  return {
    restoredRoots: snapshot.roots.length,
    restoredFiles,
    removedFiles,
    removedDirs,
  };
}
