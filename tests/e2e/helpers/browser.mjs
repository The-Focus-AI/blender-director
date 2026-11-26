import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const TMP_BASE_DIR = path.join(REPO_ROOT, "tests", "e2e", ".tmp_browser");
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const activeBrowsers = new Set();

function parseRevision(dirName) {
  const m = /-(\d+)$/.exec(dirName);
  return m ? Number(m[1]) : 0;
}

export function discoverChromiumPath() {
  if (process.env.E2E_CHROMIUM_BIN) {
    if (fs.existsSync(process.env.E2E_CHROMIUM_BIN)) {
      return process.env.E2E_CHROMIUM_BIN;
    }
    throw new Error(
      `E2E_CHROMIUM_BIN points to missing path: ${process.env.E2E_CHROMIUM_BIN}`,
    );
  }

  const cacheRoots = [
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ];

  const headlessCandidates = [];
  const fullCandidates = [];

  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    const entries = fs.readdirSync(root, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const dirPath = path.join(root, ent.name);
      const rev = parseRevision(ent.name);

      if (ent.name.startsWith("chromium_headless_shell-")) {
        const subPaths = [
          path.join(dirPath, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
          path.join(dirPath, "chrome-headless-shell-mac-x64", "chrome-headless-shell"),
          path.join(dirPath, "chrome-headless-shell-linux", "chrome-headless-shell"),
          path.join(dirPath, "chrome-headless-shell-win64", "chrome-headless-shell.exe"),
        ];
        for (const p of subPaths) {
          if (fs.existsSync(p)) headlessCandidates.push({ rev, path: p });
        }
      } else if (ent.name.startsWith("chromium-")) {
        const subPaths = [
          path.join(
            dirPath,
            "chrome-mac-arm64",
            "Google Chrome for Testing.app",
            "Contents",
            "MacOS",
            "Google Chrome for Testing",
          ),
          path.join(
            dirPath,
            "chrome-mac-x64",
            "Google Chrome for Testing.app",
            "Contents",
            "MacOS",
            "Google Chrome for Testing",
          ),
          path.join(dirPath, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
          path.join(dirPath, "chrome-linux", "chrome"),
        ];
        for (const p of subPaths) {
          if (fs.existsSync(p)) fullCandidates.push({ rev, path: p });
        }
      }
    }
  }

  headlessCandidates.sort((a, b) => b.rev - a.rev);
  fullCandidates.sort((a, b) => b.rev - a.rev);

  if (headlessCandidates.length > 0) return headlessCandidates[0].path;
  if (fullCandidates.length > 0) return fullCandidates[0].path;

  const systemCandidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ];
  for (const p of systemCandidates) {
    if (fs.existsSync(p)) return p;
  }

  throw new Error(
    "Chromium binary not found. Set E2E_CHROMIUM_BIN or ensure ms-playwright cache exists in ~/Library/Caches/ms-playwright/",
  );
}

async function tryImportPlaywright() {
  if (process.env.E2E_BROWSER_DRIVER === "cdp") {
    return null;
  }

  // 1. Direct "playwright"
  try {
    const mod = await import("playwright");
    if (mod?.chromium) return { kind: "playwright", mod };
  } catch {
    // not installed
  }

  // 2. Direct "playwright-core"
  try {
    const mod = await import("playwright-core");
    if (mod?.chromium) return { kind: "playwright-core", mod };
  } catch {
    // not installed directly
  }

  // 2b. Workspace node_modules, NODE_PATH, and ~/.npm/_npx/*/node_modules/playwright-core
  const searchFiles = [
    path.join(REPO_ROOT, "node_modules", "playwright", "index.mjs"),
    path.join(REPO_ROOT, "node_modules", "playwright-core", "index.mjs"),
  ];

  if (process.env.NODE_PATH) {
    for (const dir of process.env.NODE_PATH.split(path.delimiter).filter(Boolean)) {
      searchFiles.push(path.join(dir, "playwright", "index.mjs"));
      searchFiles.push(path.join(dir, "playwright-core", "index.mjs"));
    }
  }

  const npxRoot = path.join(os.homedir(), ".npm", "_npx");
  if (fs.existsSync(npxRoot)) {
    const npxDirs = fs
      .readdirSync(npxRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const full = path.join(npxRoot, d.name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const d of npxDirs) {
      searchFiles.push(path.join(d.full, "node_modules", "playwright-core", "index.mjs"));
    }
  }

  for (const entryFile of searchFiles) {
    if (!fs.existsSync(entryFile)) continue;
    try {
      const mod = await import(pathToFileURL(entryFile).href);
      if (mod?.chromium) {
        return {
          kind: entryFile.includes("playwright-core") ? "playwright-core" : "playwright",
          mod,
        };
      }
    } catch {
      // try next candidate
    }
  }

  return null;
}

function assertValidPngBuffer(buf, outPath) {
  assert.ok(Buffer.isBuffer(buf) && buf.length > 100, `Screenshot buffer too small (${buf?.length || 0} B) for ${outPath}`);
  assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), `Screenshot is not a valid PNG: ${outPath}`);
}

function wrapPlaywrightPage(pwPage, pwContext) {
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const httpErrors = [];

  pwPage.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  pwPage.on("pageerror", (err) => {
    pageErrors.push(err?.message || String(err));
  });
  pwPage.on("requestfailed", (req) => {
    failedRequests.push({
      url: req.url(),
      method: req.method(),
      reason: req.failure()?.errorText || "requestfailed",
    });
  });
  pwPage.on("response", (res) => {
    if (res.status() >= 400) {
      httpErrors.push({
        url: res.url(),
        status: res.status(),
        statusText: res.statusText(),
      });
    }
  });

  const facade = {
    driver: "playwright",
    raw: pwPage,

    async goto(url, { waitUntil = "load", timeoutMs = 15000 } = {}) {
      await pwPage.goto(url, { waitUntil, timeout: timeoutMs });
    },

    async setViewportSize({ width, height }) {
      await pwPage.setViewportSize({ width, height });
    },

    async waitForSelector(selector, { timeoutMs = 10000, state = "visible" } = {}) {
      await pwPage.waitForSelector(selector, { timeout: timeoutMs, state });
    },

    async waitForFunction(fnOrExpr, arg, { timeoutMs = 10000 } = {}) {
      await pwPage.waitForFunction(fnOrExpr, arg, { timeout: timeoutMs });
    },

    async waitForText(textOrRegex, { selector = "body", timeoutMs = 10000 } = {}) {
      const isRegex = textOrRegex instanceof RegExp;
      await pwPage.waitForFunction(
        ({ sel, pattern, flags, literal }) => {
          const nodes = Array.from(document.querySelectorAll(sel));
          const txt = nodes.map((n) => n.textContent || "").join("\n");
          if (pattern !== null) {
            return new RegExp(pattern, flags).test(txt);
          }
          return txt.includes(literal);
        },
        {
          sel: selector,
          pattern: isRegex ? textOrRegex.source : null,
          flags: isRegex ? textOrRegex.flags : "",
          literal: isRegex ? "" : String(textOrRegex),
        },
        { timeout: timeoutMs },
      );
    },

    async click(selector) {
      await pwPage.locator(selector).first().click({ timeout: 10000 });
    },

    async fill(selector, value) {
      await pwPage.locator(selector).first().fill(String(value), { timeout: 10000 });
    },

    async selectOption(selector, value) {
      await pwPage.locator(selector).first().selectOption(String(value), { timeout: 10000 });
    },

    async clickByText(
      textOrRegex,
      { selector = "button, a, [role='button'], [role='tab'], summary, label" } = {},
    ) {
      const loc = pwPage.locator(selector).filter({ hasText: textOrRegex }).first();
      await loc.waitFor({ state: "visible", timeout: 10000 });
      await loc.click({ timeout: 10000 });
    },

    async textContent(selector) {
      return await pwPage.locator(selector).first().textContent({ timeout: 10000 });
    },

    async getAttribute(selector, attr) {
      return await pwPage.locator(selector).first().getAttribute(attr, { timeout: 10000 });
    },

    async count(selector) {
      return await pwPage.locator(selector).count();
    },

    async isVisible(selector) {
      const c = await pwPage.locator(selector).count();
      if (c === 0) return false;
      return await pwPage.locator(selector).first().isVisible();
    },

    async evaluate(fn, arg) {
      return await pwPage.evaluate(fn, arg);
    },

    async screenshot({ path: outPath, fullPage = true }) {
      assert.ok(outPath, "screenshot({ path }) requires a target path");
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const buf = await pwPage.screenshot({ path: outPath, fullPage });
      assertValidPngBuffer(buf, outPath);
      return outPath;
    },

    getDiagnostics() {
      return {
        consoleErrors: [...consoleErrors],
        pageErrors: [...pageErrors],
        failedRequests: [...failedRequests],
        httpErrors: [...httpErrors],
      };
    },

    assertNoRuntimeErrors(contextLabel = "page") {
      const diag = facade.getDiagnostics();
      const problems = [];
      if (diag.consoleErrors.length > 0) {
        problems.push(`consoleErrors: ${JSON.stringify(diag.consoleErrors)}`);
      }
      if (diag.pageErrors.length > 0) {
        problems.push(`pageErrors: ${JSON.stringify(diag.pageErrors)}`);
      }
      if (diag.failedRequests.length > 0) {
        problems.push(`failedRequests: ${JSON.stringify(diag.failedRequests)}`);
      }
      if (diag.httpErrors.length > 0) {
        problems.push(`httpErrors: ${JSON.stringify(diag.httpErrors)}`);
      }
      if (problems.length > 0) {
        assert.fail(
          `Runtime errors detected in ${contextLabel}:\n- ${problems.join("\n- ")}`,
        );
      }
    },

    async close() {
      await pwContext.close();
    },
  };

  return facade;
}

class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
  }

  async connect(timeoutMs = 10000) {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        reject(new Error(`CDP WebSocket connect timeout (${this.wsUrl})`));
      }, timeoutMs);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", (evt) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${evt?.message || "connection error"}`));
      });
      ws.addEventListener("message", (evt) => {
        const msg = JSON.parse(String(evt.data));
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
            } else {
              entry.resolve(msg.result || {});
            }
          }
        } else if (msg.method) {
          for (const fn of this.listeners) {
            try {
              fn(msg);
            } catch {
              // ignore listener error
            }
          }
        }
      });
      ws.addEventListener("close", () => {
        for (const [, entry] of this.pending) {
          entry.reject(new Error("CDP WebSocket closed"));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function launchCdpBrowser({ headless = true } = {}) {
  const executablePath = discoverChromiumPath();
  fs.mkdirSync(TMP_BASE_DIR, { recursive: true });
  const profileDir = fs.mkdtempSync(path.join(TMP_BASE_DIR, `cdp_${process.pid}_`));

  const args = [
    headless ? "--headless=new" : "",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ].filter(Boolean);

  const child = spawn(executablePath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let exited = false;
  const stderrLines = [];

  const wsUrl = await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(
          new Error(
            `Chromium CDP failed to report DevTools WebSocket URL.\nStderr:\n${stderrLines.join("\n")}`,
          ),
        );
      }
    }, 15000);

    const checkText = (text) => {
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(text);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(m[1]);
      }
    };

    child.stderr.on("data", (d) => {
      const s = d.toString("utf8");
      stderrLines.push(s);
      checkText(s);
    });
    child.stdout.on("data", (d) => checkText(d.toString("utf8")));
    child.on("close", (code) => {
      exited = true;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(
            `Chromium exited prematurely (${code}).\nStderr:\n${stderrLines.join("\n")}`,
          ),
        );
      }
    });
    child.on("error", (err) => {
      exited = true;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });

  const cdp = new CdpConnection(wsUrl);
  await cdp.connect();

  const pages = new Set();

  const browserHandle = {
    driver: "cdp",
    executablePath,
    async newPage({ viewport = { width: 1440, height: 900 } } = {}) {
      const { targetId } = await cdp.send("Target.createTarget", {
        url: "about:blank",
      });
      const { sessionId } = await cdp.send("Target.attachToTarget", {
        targetId,
        flatten: true,
      });

      const consoleErrors = [];
      const pageErrors = [];
      const failedRequests = [];
      const httpErrors = [];
      const inflight = new Set();
      let loadWaiters = [];

      const unsub = cdp.onEvent((msg) => {
        if (msg.sessionId !== sessionId) return;
        if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
          const txt = (msg.params.args || [])
            .map((a) => a.value ?? a.description ?? "")
            .join(" ");
          consoleErrors.push(txt || "console.error");
        } else if (msg.method === "Runtime.exceptionThrown") {
          const ex = msg.params?.exceptionDetails;
          pageErrors.push(
            ex?.exception?.description || ex?.text || "Uncaught exception",
          );
        } else if (msg.method === "Network.requestWillBeSent") {
          inflight.add(msg.params.requestId);
        } else if (msg.method === "Network.loadingFinished") {
          inflight.delete(msg.params.requestId);
        } else if (msg.method === "Network.loadingFailed") {
          inflight.delete(msg.params.requestId);
          failedRequests.push({
            url: msg.params?.requestId || "",
            reason: msg.params?.errorText || "loadingFailed",
          });
        } else if (msg.method === "Network.responseReceived") {
          const status = msg.params?.response?.status || 0;
          if (status >= 400) {
            httpErrors.push({
              url: msg.params?.response?.url || "",
              status,
              statusText: msg.params?.response?.statusText || "",
            });
          }
        } else if (msg.method === "Page.loadEventFired") {
          for (const resolveLoad of loadWaiters) resolveLoad();
          loadWaiters = [];
        }
      });

      await cdp.send("Page.enable", {}, sessionId);
      await cdp.send("Runtime.enable", {}, sessionId);
      await cdp.send("Network.enable", {}, sessionId);
      await cdp.send("DOM.enable", {}, sessionId);
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: 1,
          mobile: false,
        },
        sessionId,
      );

      async function evalInPage(fnOrExpr, arg) {
        const expr =
          typeof fnOrExpr === "function"
            ? `(${fnOrExpr.toString()})(${arg === undefined ? "undefined" : JSON.stringify(arg)})`
            : `(() => { return (${fnOrExpr}); })()`;
        const res = await cdp.send(
          "Runtime.evaluate",
          {
            expression: expr,
            awaitPromise: true,
            returnByValue: true,
          },
          sessionId,
        );
        if (res.exceptionDetails) {
          throw new Error(
            res.exceptionDetails.exception?.description ||
              res.exceptionDetails.text ||
              "CDP evaluate error",
          );
        }
        return res.result?.value;
      }

      const pageFacade = {
        driver: "cdp",
        raw: { cdp, targetId, sessionId },

        async goto(url, { waitUntil = "load", timeoutMs = 15000 } = {}) {
          const loadPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              reject(new Error(`CDP goto(${url}) timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            loadWaiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
          const nav = await cdp.send("Page.navigate", { url }, sessionId);
          if (nav.errorText) {
            throw new Error(`CDP navigation failed for ${url}: ${nav.errorText}`);
          }
          await loadPromise;
          if (waitUntil === "networkidle") {
            const idleDeadline = Date.now() + Math.min(timeoutMs, 5000);
            let quietSince = inflight.size === 0 ? Date.now() : null;
            while (Date.now() < idleDeadline) {
              if (inflight.size === 0) {
                quietSince ??= Date.now();
                if (Date.now() - quietSince >= 250) break;
              } else {
                quietSince = null;
              }
              await new Promise((r) => setTimeout(r, 50));
            }
          }
        },

        async setViewportSize({ width, height }) {
          await cdp.send(
            "Emulation.setDeviceMetricsOverride",
            { width, height, deviceScaleFactor: 1, mobile: false },
            sessionId,
          );
        },

        async waitForSelector(selector, { timeoutMs = 10000, state = "visible" } = {}) {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const ok = await evalInPage(
              ({ sel, wantVisible }) => {
                const el = document.querySelector(sel);
                if (!el) return false;
                if (!wantVisible) return true;
                const style = getComputedStyle(el);
                const rect = el.getBoundingClientRect();
                return (
                  style.display !== "none" &&
                  style.visibility !== "hidden" &&
                  rect.width > 0 &&
                  rect.height > 0
                );
              },
              { sel: selector, wantVisible: state === "visible" },
            );
            if (ok) return;
            await new Promise((r) => setTimeout(r, 75));
          }
          throw new Error(`Timed out waiting for selector '${selector}'`);
        },

        async waitForFunction(fnOrExpr, arg, { timeoutMs = 10000 } = {}) {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const val = await evalInPage(fnOrExpr, arg);
            if (val) return val;
            await new Promise((r) => setTimeout(r, 75));
          }
          throw new Error(`Timed out after ${timeoutMs}ms in waitForFunction`);
        },

        async waitForText(textOrRegex, { selector = "body", timeoutMs = 10000 } = {}) {
          const isRegex = textOrRegex instanceof RegExp;
          await pageFacade.waitForFunction(
            ({ sel, pattern, flags, literal }) => {
              const nodes = Array.from(document.querySelectorAll(sel));
              const txt = nodes.map((n) => n.textContent || "").join("\n");
              if (pattern !== null) {
                return new RegExp(pattern, flags).test(txt);
              }
              return txt.includes(literal);
            },
            {
              sel: selector,
              pattern: isRegex ? textOrRegex.source : null,
              flags: isRegex ? textOrRegex.flags : "",
              literal: isRegex ? "" : String(textOrRegex),
            },
            { timeoutMs },
          );
        },

        async click(selector) {
          await pageFacade.waitForSelector(selector, { state: "visible" });
          const clicked = await evalInPage((sel) => {
            const el = document.querySelector(sel);
            if (!el) return false;
            el.scrollIntoView({ block: "center", inline: "center" });
            el.click();
            return true;
          }, selector);
          assert.ok(clicked, `click: element not found for ${selector}`);
        },

        async fill(selector, value) {
          await pageFacade.waitForSelector(selector, { state: "attached" });
          const ok = await evalInPage(
            ({ sel, val }) => {
              const el = document.querySelector(sel);
              if (!el) return false;
              el.focus();
              const proto =
                el.tagName === "TEXTAREA"
                  ? HTMLTextAreaElement.prototype
                  : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
              if (setter) setter.call(el, val);
              else el.value = val;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              return true;
            },
            { sel: selector, val: String(value) },
          );
          assert.ok(ok, `fill: element not found for ${selector}`);
        },

        async selectOption(selector, value) {
          await pageFacade.waitForSelector(selector, { state: "attached" });
          const ok = await evalInPage(
            ({ sel, val }) => {
              const el = document.querySelector(sel);
              if (!el) return false;
              el.value = val;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              return true;
            },
            { sel: selector, val: String(value) },
          );
          assert.ok(ok, `selectOption: element not found for ${selector}`);
        },

        async clickByText(
          textOrRegex,
          { selector = "button, a, [role='button'], [role='tab'], summary, label" } = {},
        ) {
          const isRegex = textOrRegex instanceof RegExp;
          const ok = await evalInPage(
            ({ sel, pattern, flags, literal }) => {
              const re = pattern !== null ? new RegExp(pattern, flags) : null;
              const candidates = Array.from(document.querySelectorAll(sel));
              for (const el of candidates) {
                const style = getComputedStyle(el);
                const rect = el.getBoundingClientRect();
                if (
                  style.display === "none" ||
                  style.visibility === "hidden" ||
                  rect.width === 0 ||
                  rect.height === 0
                ) {
                  continue;
                }
                const txt = (el.textContent || "").trim();
                const matches = re ? re.test(txt) : txt.includes(literal);
                if (matches) {
                  el.scrollIntoView({ block: "center", inline: "center" });
                  el.click();
                  return true;
                }
              }
              return false;
            },
            {
              sel: selector,
              pattern: isRegex ? textOrRegex.source : null,
              flags: isRegex ? textOrRegex.flags : "",
              literal: isRegex ? "" : String(textOrRegex),
            },
          );
          assert.ok(ok, `clickByText: no visible '${selector}' matching ${textOrRegex}`);
        },

        async textContent(selector) {
          return await evalInPage((sel) => {
            const el = document.querySelector(sel);
            return el ? el.textContent : null;
          }, selector);
        },

        async getAttribute(selector, attr) {
          return await evalInPage(
            ({ sel, a }) => {
              const el = document.querySelector(sel);
              return el ? el.getAttribute(a) : null;
            },
            { sel: selector, a: attr },
          );
        },

        async count(selector) {
          return await evalInPage(
            (sel) => document.querySelectorAll(sel).length,
            selector,
          );
        },

        async isVisible(selector) {
          return await evalInPage((sel) => {
            const el = document.querySelector(sel);
            if (!el) return false;
            const style = getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return (
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              rect.width > 0 &&
              rect.height > 0
            );
          }, selector);
        },

        async evaluate(fn, arg) {
          return await evalInPage(fn, arg);
        },

        async screenshot({ path: outPath, fullPage = true }) {
          assert.ok(outPath, "screenshot({ path }) requires a target path");
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          const params = { format: "png", fromSurface: true };
          if (fullPage) {
            const metrics = await cdp.send("Page.getLayoutMetrics", {}, sessionId);
            const size = metrics.cssContentSize || metrics.contentSize;
            if (size && size.width > 0 && size.height > 0) {
              params.captureBeyondViewport = true;
              params.clip = {
                x: 0,
                y: 0,
                width: Math.ceil(size.width),
                height: Math.ceil(size.height),
                scale: 1,
              };
            }
          }
          const { data } = await cdp.send("Page.captureScreenshot", params, sessionId);
          const buf = Buffer.from(data, "base64");
          assertValidPngBuffer(buf, outPath);
          fs.writeFileSync(outPath, buf);
          return outPath;
        },

        getDiagnostics() {
          return {
            consoleErrors: [...consoleErrors],
            pageErrors: [...pageErrors],
            failedRequests: [...failedRequests],
            httpErrors: [...httpErrors],
          };
        },

        assertNoRuntimeErrors(contextLabel = "page") {
          const diag = pageFacade.getDiagnostics();
          const problems = [];
          if (diag.consoleErrors.length > 0) {
            problems.push(`consoleErrors: ${JSON.stringify(diag.consoleErrors)}`);
          }
          if (diag.pageErrors.length > 0) {
            problems.push(`pageErrors: ${JSON.stringify(diag.pageErrors)}`);
          }
          if (diag.failedRequests.length > 0) {
            problems.push(`failedRequests: ${JSON.stringify(diag.failedRequests)}`);
          }
          if (diag.httpErrors.length > 0) {
            problems.push(`httpErrors: ${JSON.stringify(diag.httpErrors)}`);
          }
          if (problems.length > 0) {
            assert.fail(
              `Runtime errors detected in ${contextLabel}:\n- ${problems.join("\n- ")}`,
            );
          }
        },

        async close() {
          unsub();
          pages.delete(pageFacade);
          try {
            await cdp.send("Target.closeTarget", { targetId });
          } catch {
            // ignore
          }
        },
      };

      pages.add(pageFacade);
      return pageFacade;
    },

    async close() {
      activeBrowsers.delete(browserHandle);
      for (const p of [...pages]) {
        await p.close().catch(() => {});
      }
      cdp.close();
      if (!exited) {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            if (!exited) {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
            resolve();
          }, 2000);
          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      fs.rmSync(profileDir, { recursive: true, force: true });
      try {
        if (fs.existsSync(TMP_BASE_DIR) && fs.readdirSync(TMP_BASE_DIR).length === 0) {
          fs.rmdirSync(TMP_BASE_DIR);
        }
      } catch {
        // ignore
      }
    },
  };

  return browserHandle;
}

export async function launchBrowser({ headless = true } = {}) {
  const pw = await tryImportPlaywright();
  if (pw) {
    const executablePath = discoverChromiumPath();
    const pwBrowser = await pw.mod.chromium.launch({
      headless,
      executablePath,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    const handle = {
      driver: pw.kind,
      executablePath,
      async newPage({ viewport = { width: 1440, height: 900 } } = {}) {
        const ctx = await pwBrowser.newContext({ viewport });
        const page = await ctx.newPage();
        return wrapPlaywrightPage(page, ctx);
      },
      async close() {
        activeBrowsers.delete(handle);
        await pwBrowser.close();
      },
    };
    activeBrowsers.add(handle);
    return handle;
  }

  const cdpBrowser = await launchCdpBrowser({ headless });
  activeBrowsers.add(cdpBrowser);
  return cdpBrowser;
}

export async function createPage(
  browser,
  { viewport = { width: 1440, height: 900 } } = {},
) {
  return await browser.newPage({ viewport });
}

export async function cleanupAllBrowsers() {
  const closes = [...activeBrowsers].map((b) => b.close().catch(() => {}));
  await Promise.allSettled(closes);
  if (fs.existsSync(TMP_BASE_DIR)) {
    fs.rmSync(TMP_BASE_DIR, { recursive: true, force: true });
  }
}
