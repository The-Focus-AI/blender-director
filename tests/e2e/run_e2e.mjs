#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { run } from "node:test";
import { spec as SpecReporter } from "node:test/reporters";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  assertPreservedIntact,
  capturePreservedSnapshot,
  resolveFfprobeBin,
  verifyPng,
} from "./helpers/assets.mjs";
import { resolveBlenderBin, runBlenderPython } from "./helpers/blender.mjs";
import {
  cleanupAllBrowsers,
  createPage,
  discoverChromiumPath,
  launchBrowser,
} from "./helpers/browser.mjs";
import { allocateFreePort, cleanupAllStudios } from "./helpers/studio.mjs";

const execFileAsync = promisify(execFile);

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(E2E_DIR, "../..");

const TIER_DEFS = [
  { tier: "1", name: "Tier 1 (Features)", file: "tier1_features.test.mjs", minCount: 55 },
  { tier: "2", name: "Tier 2 (Boundaries)", file: "tier2_boundaries.test.mjs", minCount: 55 },
  { tier: "3", name: "Tier 3 (Combinations)", file: "tier3_combinations.test.mjs", minCount: 11 },
  { tier: "4", name: "Tier 4 (Scenarios)", file: "tier4_scenarios.test.mjs", minCount: 6 },
];

const FEATURE_IDS = ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11"];

function printHelp() {
  console.log(`Usage: node tests/e2e/run_e2e.mjs [options]

Options:
  --tier <1|2|3|4|all>   Select tier to execute (default: all)
  --list                 List discovered test cases & verify tier counts
  --smoke, --self-check  Run non-destructive preflight checks (syntax, helpers, browser, Blender, ffprobe, v1 guard)
  --timeout <ms>         Per-test timeout in milliseconds (default: 180000)
  --help, -h             Show this help message and exit 0

Environment Variables:
  E2E_STUDIO_PORT        Optional explicit port override for Studio (otherwise ephemeral free port)
  E2E_BLENDER_BIN        Override path to Blender 5.3 executable
  E2E_CHROMIUM_BIN       Override path to Chromium / Chrome-headless-shell binary
  E2E_BROWSER_DRIVER     Set to 'cdp' to force Node built-in CDP WebSocket driver
  BLENDER_MCP_PORT       Blender MCP socket port (default: 9876)
`);
}

function parseArgs(argv) {
  const opts = {
    tier: "all",
    list: false,
    smoke: false,
    help: false,
    timeout: 180000,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--list") {
      opts.list = true;
    } else if (arg === "--smoke" || arg === "--self-check") {
      opts.smoke = true;
    } else if (arg === "--tier") {
      const val = argv[++i];
      if (!val) throw new Error("--tier requires a value (1|2|3|4|all)");
      opts.tier = val;
    } else if (arg.startsWith("--tier=")) {
      opts.tier = arg.slice("--tier=".length);
    } else if (arg === "--timeout") {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val <= 0) throw new Error("--timeout requires a positive number");
      opts.timeout = val;
    } else if (arg.startsWith("--timeout=")) {
      const val = Number(arg.slice("--timeout=".length));
      if (!Number.isFinite(val) || val <= 0) throw new Error("--timeout requires a positive number");
      opts.timeout = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!["1", "2", "3", "4", "all"].includes(opts.tier)) {
    throw new Error(`Invalid --tier '${opts.tier}'. Expected 1, 2, 3, 4, or all.`);
  }
  return opts;
}

function extractTestsFromSource(src) {
  const tests = [];
  // Match test("...") or it("...") including template/single/double quotes
  const re = /(?:^|\n)\s*(?:await\s+)?(?:test|it)\s*\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const title = m[2].replace(/\s+/g, " ").trim();
    const featureMatches = [...title.matchAll(/\b(F(?:1[01]|[1-9]))\b/g)].map((x) => x[1]);
    tests.push({
      title,
      features: [...new Set(featureMatches)],
    });
  }
  return tests;
}

function runListMode() {
  console.log("=== E2E Test Inventory ===");
  const featureTotals = Object.fromEntries(FEATURE_IDS.map((f) => [f, 0]));
  let totalTests = 0;
  let countFailure = false;

  for (const def of TIER_DEFS) {
    const absPath = path.join(E2E_DIR, def.file);
    if (!fs.existsSync(absPath)) {
      console.log(`- ${def.name} (${def.file}): [MISSING - pending] 0 / min ${def.minCount}`);
      continue;
    }
    const src = fs.readFileSync(absPath, "utf8");
    const tests = extractTestsFromSource(src);
    totalTests += tests.length;
    for (const t of tests) {
      for (const f of t.features) {
        if (f in featureTotals) featureTotals[f] += 1;
      }
    }
    const ok = tests.length >= def.minCount;
    if (!ok) countFailure = true;
    console.log(
      `- ${def.name} (${def.file}): ${tests.length} tests (min ${def.minCount}) [${ok ? "OK" : "BELOW_MIN"}]`,
    );
    for (const t of tests) {
      console.log(`    • ${t.title}`);
    }
  }

  console.log("\n=== Counts by Feature ID ===");
  for (const f of FEATURE_IDS) {
    console.log(`  ${f}: ${featureTotals[f]}`);
  }
  console.log(`\nTotal discovered tests: ${totalTests}`);

  if (countFailure) {
    console.error("ERROR: One or more existing tier files have fewer tests than required minimum.");
    return 1;
  }
  return 0;
}

function cleanupTempArtifacts() {
  if (!fs.existsSync(E2E_DIR)) return;
  for (const ent of fs.readdirSync(E2E_DIR, { withFileTypes: true })) {
    if (ent.isDirectory() && ent.name.startsWith(".tmp")) {
      fs.rmSync(path.join(E2E_DIR, ent.name), { recursive: true, force: true });
    }
  }
}

async function runTeardown() {
  await Promise.allSettled([cleanupAllStudios(), cleanupAllBrowsers()]);
  cleanupTempArtifacts();
}

async function runSmokeMode() {
  const results = [];
  const smokeTmpDir = path.join(E2E_DIR, `.tmp_smoke_${process.pid}`);

  const step = async (name, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      const ms = Date.now() - t0;
      console.log(`[PASS] ${name} (${ms}ms)${detail ? ` — ${detail}` : ""}`);
      results.push({ name, ok: true });
    } catch (err) {
      const ms = Date.now() - t0;
      console.error(`[FAIL] ${name} (${ms}ms) — ${err.message}`);
      results.push({ name, ok: false, error: err });
    }
  };

  try {
    await step("Syntax check (node --check) on run_e2e.mjs, helpers/*.mjs, and existing tier*.test.mjs", async () => {
      const targets = [
        path.join(E2E_DIR, "run_e2e.mjs"),
        ...fs
          .readdirSync(path.join(E2E_DIR, "helpers"))
          .filter((f) => f.endsWith(".mjs"))
          .sort()
          .map((f) => path.join(E2E_DIR, "helpers", f)),
      ];
      for (const def of TIER_DEFS) {
        const p = path.join(E2E_DIR, def.file);
        if (fs.existsSync(p)) targets.push(p);
      }
      for (const file of targets) {
        await execFileAsync(process.execPath, ["--check", file], { timeout: 10000 });
      }
      return `${targets.length} file(s) clean`;
    });

    await step("Import all helper modules & verify exports", async () => {
      const assets = await import(pathToFileURL(path.join(E2E_DIR, "helpers/assets.mjs")).href);
      const blender = await import(pathToFileURL(path.join(E2E_DIR, "helpers/blender.mjs")).href);
      const studio = await import(pathToFileURL(path.join(E2E_DIR, "helpers/studio.mjs")).href);
      const browser = await import(pathToFileURL(path.join(E2E_DIR, "helpers/browser.mjs")).href);

      for (const fn of ["verifyPng", "verifyMp4", "verifyHtmlLocalAssets", "capturePreservedSnapshot", "assertPreservedIntact"]) {
        assert.equal(typeof assets[fn], "function", `Missing assets.${fn}`);
      }
      assert.ok(Array.isArray(assets.PRESERVED_V1_PATHS), "Missing assets.PRESERVED_V1_PATHS");
      for (const fn of ["resolveBlenderBin", "getBlenderVersion", "runBlenderPython", "inspectBlend", "probeMcp", "sendMcpCommand"]) {
        assert.equal(typeof blender[fn], "function", `Missing blender.${fn}`);
      }
      for (const fn of ["allocateFreePort", "startStudio", "cleanupAllStudios", "createTarpitServer"]) {
        assert.equal(typeof studio[fn], "function", `Missing studio.${fn}`);
      }
      for (const fn of ["discoverChromiumPath", "launchBrowser", "createPage", "cleanupAllBrowsers"]) {
        assert.equal(typeof browser[fn], "function", `Missing browser.${fn}`);
      }
      return "all 4 helpers verified";
    });

    await step("Allocate & release ephemeral free port", async () => {
      const p1 = await allocateFreePort();
      assert.ok(Number.isInteger(p1) && p1 > 0 && p1 !== 4173, `Invalid port ${p1}`);
      return `127.0.0.1:${p1}`;
    });

    await step("Launch headless Chromium, capture screenshot & verify PNG", async () => {
      const bin = discoverChromiumPath();
      const browser = await launchBrowser({ headless: true });
      try {
        const page = await createPage(browser, { viewport: { width: 800, height: 600 } });
        try {
          await page.goto(
            "data:text/html,<html><body style='background:%23111;color:%23eee'><h1 id='smoke'>E2E Smoke OK</h1></body></html>",
          );
          await page.waitForSelector("#smoke");
          const text = await page.textContent("#smoke");
          assert.equal(text?.trim(), "E2E Smoke OK");

          fs.mkdirSync(smokeTmpDir, { recursive: true });
          const pngPath = path.join(smokeTmpDir, "smoke.png");
          await page.screenshot({ path: pngPath, fullPage: true });
          const pngInfo = verifyPng(pngPath);
          page.assertNoRuntimeErrors("smoke");
          return `driver=${browser.driver}, bin=${path.basename(bin)}, png=${pngInfo.width}x${pngInfo.height}`;
        } finally {
          await page.close();
        }
      } finally {
        await browser.close();
        fs.rmSync(smokeTmpDir, { recursive: true, force: true });
      }
    });

    await step("Probe Blender 5.3 CLI", async () => {
      const bin = resolveBlenderBin();
      const res = await runBlenderPython(
        null,
        `import bpy\nprint("BLENDER_VERSION:" + bpy.app.version_string)\ne2e_emit({"version": bpy.app.version_string})`,
        { timeoutMs: 30000 },
      );
      const ver = res.json?.version;
      assert.ok(ver && ver.startsWith("5.3"), `Expected Blender 5.3.x, got '${ver}'`);
      return `${bin} (${ver})`;
    });

    await step("Probe ffprobe CLI", async () => {
      const ffprobe = await resolveFfprobeBin();
      const { stdout } = await execFileAsync(ffprobe, ["-version"], { timeout: 5000 });
      const firstLine = stdout.split(/\r?\n/)[0] || "";
      assert.ok(firstLine.toLowerCase().includes("ffprobe"), `Unexpected ffprobe output: ${firstLine}`);
      return firstLine;
    });

    await step("Capture & verify preserved v1 assets snapshot", async () => {
      const snap = capturePreservedSnapshot();
      const verified = assertPreservedIntact(snap);
      return `${verified.checkedFiles} files across ${verified.checkedDirs} dirs intact`;
    });
  } finally {
    await runTeardown();
    fs.rmSync(smokeTmpDir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSmoke summary: ${results.length - failed.length}/${results.length} checks passed.`);
  return failed.length === 0 ? 0 : 1;
}

async function runTierExecution(opts) {
  const selectedDefs =
    opts.tier === "all"
      ? TIER_DEFS
      : TIER_DEFS.filter((d) => d.tier === opts.tier);

  const files = [];
  for (const def of selectedDefs) {
    const absPath = path.join(E2E_DIR, def.file);
    if (!fs.existsSync(absPath)) {
      console.error(`ERROR: Missing test file for ${def.name}: ${absPath}`);
      return 1;
    }
    const tests = extractTestsFromSource(fs.readFileSync(absPath, "utf8"));
    if (tests.length < def.minCount) {
      console.error(
        `ERROR: ${def.file} has ${tests.length} tests, below minimum ${def.minCount}.`,
      );
      return 1;
    }
    files.push(absPath);
  }

  const snapshot = capturePreservedSnapshot();

  let failCount = 0;
  let passCount = 0;
  let diagnosticErrors = 0;

  const onSignal = async (sig) => {
    console.error(`\nReceived ${sig}, tearing down Studio and browser processes...`);
    await runTeardown();
    process.exit(1);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const stream = run({
      files,
      concurrency: false,
      timeout: opts.timeout,
      cwd: REPO_ROOT,
    });

    stream.on("test:pass", (evt) => {
      if (evt.details?.type !== "suite") passCount += 1;
    });
    stream.on("test:fail", (evt) => {
      if (evt.details?.type !== "suite") failCount += 1;
    });
    stream.on("test:stderr", () => {});
    stream.on("error", () => {
      diagnosticErrors += 1;
    });

    const reporter = new SpecReporter();
    stream.compose(reporter).pipe(process.stdout);

    await new Promise((resolve) => {
      stream.on("end", resolve);
      stream.on("close", resolve);
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await runTeardown();
  }

  try {
    const guard = assertPreservedIntact(snapshot);
    console.log(
      `\n[GUARD PASS] All ${guard.checkedFiles} preserved v1 files remain byte-identical.`,
    );
  } catch (err) {
    console.error(`\n[GUARD FAIL] ${err.message}`);
    return 1;
  }

  if (failCount > 0 || diagnosticErrors > 0 || passCount === 0) {
    console.error(
      `\nE2E suite failed (passed=${passCount}, failed=${failCount}, streamErrors=${diagnosticErrors}).`,
    );
    return 1;
  }

  console.log(`\nE2E suite passed (${passCount} passed, 0 failed).`);
  return 0;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Usage error: ${err.message}\n`);
    printHelp();
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (opts.list) {
    process.exit(runListMode());
  }
  if (opts.smoke) {
    process.exit(await runSmokeMode());
  }

  process.exit(await runTierExecution(opts));
}

main().catch(async (err) => {
  console.error("Fatal error in run_e2e.mjs:", err);
  await runTeardown();
  process.exit(1);
});
