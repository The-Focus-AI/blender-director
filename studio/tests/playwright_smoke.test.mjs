import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  REPO_ROOT,
  createIsolatedWorkspace,
  startIsolatedStudio,
  stopIsolatedStudio,
} from "./helpers/test-env.mjs";

test("Playwright availability & cached Chromium smoke check against isolated Studio server", async () => {
  const { chromium } = await import("playwright");
  const ws = createIsolatedWorkspace({ copyConfigs: true });
  // Symlink read-only preview assets so legacy app.js initial gallery requests resolve cleanly with 200
  for (const [srcRel, dstRel, type] of [
    ["renders/gemini_stills", "renders/gemini_stills", "dir"],
    ["renders/gemini_preview.mp4", "renders/gemini_preview.mp4", "file"],
    ["storyboard/contact_sheet_gemini.png", "storyboard/contact_sheet_gemini.png", "file"],
  ]) {
    const src = path.join(REPO_ROOT, srcRel);
    const dst = path.join(ws.tmpRoot, dstRel);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.symlinkSync(src, dst, type);
    }
  }
  const srv = await startIsolatedStudio(ws.tmpRoot);
  const browser = await chromium.launch({ headless: true });

  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    const consoleErrors = [];
    const pageErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    const resp = await page.goto(srv.url, { waitUntil: "domcontentloaded" });
    assert.ok(resp && resp.status() === 200, `Expected HTTP 200, got ${resp?.status()}`);

    await page.waitForTimeout(300);
    const bodyText = await page.evaluate(() => document.body?.innerText?.trim() || "");
    assert.ok(bodyText.length > 0, "Expected non-empty Studio DOM");

    assert.deepEqual(consoleErrors, [], `Console errors observed: ${consoleErrors.join("; ")}`);
    assert.deepEqual(pageErrors, [], `Page errors observed: ${pageErrors.join("; ")}`);
    await context.close();
  } finally {
    await browser.close();
    await stopIsolatedStudio(srv);
    ws.cleanup();
  }
});
