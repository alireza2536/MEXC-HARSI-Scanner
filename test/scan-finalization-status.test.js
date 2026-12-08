import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const app = await readFile(new URL("../public/android-app.js", import.meta.url), "utf8");
const scanner = await readFile(new URL("../src/local-scanner.js", import.meta.url), "utf8");

function loadRender() {
  const match = html.match(/function render\(job\)\{[\s\S]*?\n\}\nwindow\.localHarsiRender=render;/);
  assert.ok(match, "the production render(job) function must remain available");
  const source = match[0].replace("\nwindow.localHarsiRender=render;", "");

  const button = {
    disabled: false,
    textContent: "",
    classList: { toggle() {} },
    setAttribute() {}
  };
  const progressTrack = {
    classList: { toggle() {} },
    setAttribute() {}
  };
  const progressFill = { style: { width: "" } };
  const message = { textContent: "" };
  const errorCount = { textContent: "" };
  const errorEl = { textContent: "" };
  const progressDetails = { style: { display: "" } };

  const context = {
    terminalJobStatusSeen: false,
    selectedTimeframes: new Set(),
    successfulRefreshTimes: {},
    latestProgress: null,
    latestResults: [],
    localDisplayErrors: [],
    button,
    progressTrack,
    progressFill,
    message,
    errorCount,
    errorEl,
    document: { querySelector: () => progressDetails, getElementById: () => ({ textContent: "" }) },
    elapsedStartedAt: null,
    updateElapsedTime() {},
    updateTimeframeButtons() {},
    updateResultsUpdateTimes() {},
    isTimeframeUpToDate: () => false,
    renderRows() {},
    renderNewCoins() {},
    renderScanErrors() {},
    renderConnectionDiagnostics() {},
    addDisplayError() {},
    toEnglishDigits: value => String(value)
  };
  vm.runInNewContext(source, context);
  return { render: context.render, button, progressTrack, progressFill, message, progressDetails };
}

test("finalizing UI stays at 100%, shows finalization stage, and allows cancellation", () => {
  const ui = loadRender();
  ui.render({
    status: "running",
    progress: {
      stage: "finalizing",
      processed: 120,
      total: 120,
      remaining: 0,
      failed: 0,
      skipped: 0,
      errors: [],
      errorCounts: {},
      results: []
    }
  });

  assert.equal(ui.button.disabled, false);
  assert.equal(ui.button.textContent, "لغو بروزرسانی");
  assert.equal(ui.message.textContent, "در حال نهایی‌سازی: آماده‌سازی ذخیره‌سازی");
  assert.equal(ui.progressFill.style.width, "100%");
  assert.equal(ui.progressTrack.value, undefined);
});

test("finalization warning takes precedence while cancellation remains available", () => {
  const ui = loadRender();
  const warning = "ذخیره نهایی بیش از ۴۵ ثانیه طول کشیده است؛ برنامه هنوز منتظر پایان عملیات است.";
  ui.render({
    status: "running",
    progress: {
      stage: "finalizing",
      processed: 120,
      total: 120,
      remaining: 0,
      warning,
      errors: [],
      errorCounts: {},
      results: []
    }
  });
  assert.equal(ui.message.textContent, warning);
  assert.equal(ui.button.disabled, false);
});

test("finalization watchdog uses 45 seconds and publishes the long-save warning", () => {
  assert.match(app, /finalizationWatchdog\s*=\s*setTimeout\([\s\S]*?\},\s*45000\s*\)/);
  assert.match(app, /ذخیره نهایی بیش از ۴۵ ثانیه طول کشیده است/);
});

test("failed finalization cannot be reported as completed", () => {
  const commitIndex = app.indexOf("await store.commitScan(");
  const completedIndex = app.indexOf('activeJob = "completed";', commitIndex);
  const catchIndex = app.indexOf("} catch (error) {", commitIndex);
  const failedIndex = app.indexOf('activeJob = "failed";', catchIndex);
  assert.ok(commitIndex >= 0, "final commit must exist");
  assert.ok(completedIndex > commitIndex, "completed status must follow a successful commit");
  assert.ok(catchIndex > commitIndex, "commit failures must enter the error handler");
  assert.ok(failedIndex > catchIndex, "the error handler must expose a failed state");
});


test("adaptive workers exit when the final contract has been claimed", () => {
  const workerStart = scanner.indexOf("async function worker(workerIndex)");
  const workerEnd = scanner.indexOf("\n  const workerPoolSize", workerStart);
  assert.ok(workerStart >= 0 && workerEnd > workerStart, "scanner worker loop must remain available");
  const workerLoop = scanner.slice(workerStart, workerEnd);

  assert.match(
    workerLoop,
    /while \(workerIndex >= targetConcurrency[\s\S]*?&& nextIndex < contracts\.length\)/
  );
  assert.match(
    workerLoop,
    /if \(nextIndex >= contracts\.length\) wakeWorkers\(\)/
  );
  assert.ok(
    workerLoop.indexOf("if (nextIndex >= contracts.length) wakeWorkers();")
      < workerLoop.indexOf("const contract = contracts[index];"),
    "parked workers must be woken as soon as the final queued contract is claimed"
  );
});
