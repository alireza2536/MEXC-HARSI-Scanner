import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const app = await readFile(new URL("../public/android-app.js", import.meta.url), "utf8");

function extractFunction(source, marker, declarationPrefix) {
  const markerIndex = source.indexOf(marker);
  assert.notEqual(markerIndex, -1, `production function not found: ${marker}`);
  const open = source.indexOf("{", markerIndex);
  assert.notEqual(open, -1, `function body not found: ${marker}`);

  let depth = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];

    if (lineComment) {
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (char === "\\\\") {
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return declarationPrefix + source.slice(markerIndex, index + 1);
      }
    }
  }
  throw new Error(`unterminated function body: ${marker}`);
}

const refreshFunction = extractFunction(
  app,
  "async function refreshNow(",
  ""
);
const cancelMethod = extractFunction(
  app,
  "async cancelNow()",
  ""
).replace(/^async cancelNow\(/, "async function cancelNow(");

test("cancelling one timeframe waits for native stop and permits a stale timeframe scan to restart", async () => {
  let releaseFirstStop;
  const firstStopGate = new Promise((resolve) => { releaseFirstStop = resolve; });
  let firstScanStartedResolve;
  const firstScanStarted = new Promise((resolve) => { firstScanStartedResolve = resolve; });

  const context = {
    state: null,
    console: { info() {}, warn() {}, error() {} },
    Date,
    setTimeout,
    clearTimeout,
    AbortController,
    stopCalls: 0,
    startCalls: 0,
    scanCalls: [],
    stopGate: firstStopGate,
    firstScanStartedResolve,
    BackgroundScan: {
      async start() { context.startCalls += 1; },
      async stop() {
        context.stopCalls += 1;
        if (context.stopCalls === 1) await context.stopGate;
      },
      async requestNotificationPermission() {},
      async update() {}
    },
    running: false,
    controller: null,
    refreshInFlight: null,
    serviceStopUnconfirmed: false,
    cancelRequested: false,
    commitStarted: false,
    activeJob: "idle",
    lastError: null,
    currentProgress: null,
    publishCount: 0,
    getStatus() {
      return { status: context.activeJob, error: context.lastError };
    },
    publish() { context.publishCount += 1; },
    async runScan(timeframes) {
      context.scanCalls.push([...timeframes]);
      context.running = true;
      context.controller = new AbortController();
      try {
        if (context.scanCalls.length === 1) {
          context.firstScanStartedResolve();
          await new Promise((resolve, reject) => {
            context.controller.signal.addEventListener("abort", () => {
              const error = new Error("Scan was stopped.");
              error.name = "AbortError";
              reject(error);
            }, { once: true });
          });
        } else {
          context.activeJob = "completed";
        }
      } finally {
        context.running = false;
        context.controller = null;
      }
    }
  };

  context.state = context;
  const harness = `
    let { running, controller, refreshInFlight, serviceStopUnconfirmed,
      cancelRequested, commitStarted, activeJob, lastError, currentProgress } = state;
    const { BackgroundScan, getStatus, publish } = state;
    const console = state.console;
    const Date = state.Date;
    // refreshNow now requires a valid exchange-clock anchor before starting.
    const serverNowMs = Date.now();
    const startupReadiness = { sqlite: "ready", mexcClock: "ready" };
    const store = {};
    const setTimeout = state.setTimeout;
    const clearTimeout = state.clearTimeout;
    async function runScan(timeframes) {
      state.scanCalls.push([...timeframes]);
      running = true;
      controller = new AbortController();
      try {
        if (state.scanCalls.length === 1) {
          state.firstScanStartedResolve();
          await new Promise((resolve, reject) => {
            controller.signal.addEventListener("abort", () => {
              const error = new Error("Scan was stopped.");
              error.name = "AbortError";
              reject(error);
            }, { once: true });
          });
        } else {
          activeJob = "completed";
        }
      } finally {
        running = false;
        controller = null;
      }
    }
    const refreshNow = REFRESH_FUNCTION;
    const cancelNow = CANCEL_FUNCTION;
    Object.defineProperty(state, "activeJob", { get: () => activeJob, set: value => { activeJob = value; } });
    Object.defineProperty(state, "lastError", { get: () => lastError, set: value => { lastError = value; } });
    Object.defineProperty(state, "currentProgress", { get: () => currentProgress, set: value => { currentProgress = value; } });
    Object.defineProperty(state, "refreshInFlight", { get: () => refreshInFlight, set: value => { refreshInFlight = value; } });
    Object.defineProperty(state, "serviceStopUnconfirmed", { get: () => serviceStopUnconfirmed, set: value => { serviceStopUnconfirmed = value; } });
    Object.defineProperty(state, "cancelRequested", { get: () => cancelRequested, set: value => { cancelRequested = value; } });
    Object.defineProperty(state, "commitStarted", { get: () => commitStarted, set: value => { commitStarted = value; } });
    Object.defineProperty(state, "running", { get: () => running, set: value => { running = value; } });
    Object.defineProperty(state, "controller", { get: () => controller, set: value => { controller = value; } });
    state.invokeRefresh = refreshNow;
    state.invokeCancel = cancelNow;
  `.replace("REFRESH_FUNCTION", refreshFunction).replace("CANCEL_FUNCTION", cancelMethod);


  vm.runInNewContext(harness, context);
  const firstRefresh = context.invokeRefresh(["Min15"]);
  await firstScanStarted;

  const cancellation = context.invokeCancel();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(context.scanCalls.length, 1, "the first timeframe scan should have started exactly once");
  assert.equal(context.stopCalls, 1, "cancellation must request native service shutdown");
  assert.equal(context.startCalls, 1);
  assert.equal(context.refreshInFlight !== null, true, "refresh lock must remain held until native stop is confirmed");

  releaseFirstStop();
  await cancellation;
  await firstRefresh;

  assert.equal(context.refreshInFlight, null, "refresh lock must be released after native stop confirmation");
  assert.equal(context.activeJob, "paused", "the cancelled scan must end in paused state");

  await context.invokeRefresh(["Min5"]);

  assert.equal(JSON.stringify(context.scanCalls), JSON.stringify([["Min15"], ["Min5"]]), "the stale timeframe must start a fresh scan after cancellation");
  assert.equal(context.startCalls, 2, "the foreground service must start again for the second scan");
  assert.equal(context.activeJob, "completed", "the second scan must be allowed to complete");
  assert.equal(context.serviceStopUnconfirmed, false);
});


test("two completed timeframe refreshes can run consecutively", async () => {
  const calls = [];
  const context = {
    state: null,
    console: { info() {}, warn() {}, error() {} },
    Date,
    BackgroundScan: {
      async start() {},
      async stop() {},
      async requestNotificationPermission() {},
      async update() {}
    },
    running: false,
    controller: null,
    refreshInFlight: null,
    serviceStopUnconfirmed: false,
    cancelRequested: false,
    commitStarted: false,
    activeJob: "idle",
    lastError: null,
    currentProgress: null,
    getStatus() { return { status: context.activeJob, error: context.lastError }; },
    publish() {},
    async runScan(timeframes) {
      calls.push([...timeframes]);
      context.activeJob = "completed";
    }
  };
  context.state = context;

  const harness = `
    let { running, controller, refreshInFlight, serviceStopUnconfirmed,
      cancelRequested, commitStarted, activeJob, lastError, currentProgress } = state;
    const { BackgroundScan, getStatus, publish } = state;
    const console = state.console;
    const Date = state.Date;
    // refreshNow now requires a valid exchange-clock anchor before starting.
    const serverNowMs = Date.now();
    const startupReadiness = { sqlite: "ready", mexcClock: "ready" };
    const store = {};
    const runScan = async (timeframes) => {
      await state.runScan(timeframes);
    };
    const refreshNow = REFRESH_FUNCTION;
    Object.defineProperty(state, "activeJob", { get: () => activeJob, set: value => { activeJob = value; } });
    Object.defineProperty(state, "lastError", { get: () => lastError, set: value => { lastError = value; } });
    Object.defineProperty(state, "currentProgress", { get: () => currentProgress, set: value => { currentProgress = value; } });
    Object.defineProperty(state, "refreshInFlight", { get: () => refreshInFlight, set: value => { refreshInFlight = value; } });
    Object.defineProperty(state, "serviceStopUnconfirmed", { get: () => serviceStopUnconfirmed, set: value => { serviceStopUnconfirmed = value; } });
    Object.defineProperty(state, "cancelRequested", { get: () => cancelRequested, set: value => { cancelRequested = value; } });
    Object.defineProperty(state, "commitStarted", { get: () => commitStarted, set: value => { commitStarted = value; } });
    Object.defineProperty(state, "running", { get: () => running, set: value => { running = value; } });
    Object.defineProperty(state, "controller", { get: () => controller, set: value => { controller = value; } });
    state.invokeRefresh = refreshNow;
  `.replace("REFRESH_FUNCTION", refreshFunction);

  vm.runInNewContext(harness, context);
  await context.invokeRefresh(["Min60"]);
  assert.equal(context.activeJob, "completed");
  await context.invokeRefresh(["Min5"]);

  assert.equal(JSON.stringify(calls), JSON.stringify([["Min60"], ["Min5"]]));
  assert.equal(context.activeJob, "completed");
  assert.equal(context.refreshInFlight, null);
});

test("a refresh request reports a pending previous refresh lock instead of silently returning", async () => {
  const context = {
    state: null,
    getStatus() { return { status: "completed" }; },
    refreshInFlight: new Promise(() => {}),
    running: false
  };
  context.state = context;
  const harness = `
    const { getStatus } = state;
    let { refreshInFlight, running } = state;
    const refreshNow = REFRESH_FUNCTION;
    state.invokeRefresh = refreshNow;
  `.replace("REFRESH_FUNCTION", refreshFunction);
  vm.runInNewContext(harness, context);

  await assert.rejects(
    context.invokeRefresh(["Min5"]),
    /بروزرسانی قبلی هنوز کاملاً پایان نیافته/
  );
});
