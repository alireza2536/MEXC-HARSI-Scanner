import { Capacitor } from "@capacitor/core";
import { App } from "@capacitor/app";
import { registerPlugin } from "@capacitor/core";
import { CapacitorSQLite, SQLiteConnection } from "@capacitor-community/sqlite";
import { config } from "../src/config.js";
import { createMexcRequestLimiter, MexcClient } from "../src/mexc-client.js";
import { runLocalHarsiScan } from "../src/local-scanner.js";
import { createAdaptiveWorkerController } from "../src/adaptive-worker-controller.js";
import { createLocalSqliteStore } from "../src/local-sqlite-store.js";

const DATABASE_NAME = "harsi_local";
const BackgroundScan = registerPlugin("BackgroundScan");

async function renderAndroidAppVersion() {
  const element = document.getElementById("appVersion");
  if (!element || !Capacitor.isNativePlatform()) return;
  try {
    const info = await App.getInfo();
    const version = String(info.version || "نامشخص");
    const build = String(info.build || "نامشخص");
    element.textContent = `نسخه برنامه: ${version} | ساخت: ${build}`;
  } catch (error) {
    console.warn("[App version] Could not read native app version", error);
    element.textContent = "نسخه برنامه: نامشخص";
  }
}

void renderAndroidAppVersion();
// Preserve IP-rate-limit cooldowns across refreshes and all timeframe scans
// for the lifetime of this WebView.
const sharedMexcRequestLimiter = createMexcRequestLimiter();

let androidStartupPromise = null;

export function startAndroidLocalApp(options = {}) {
  // Capacitor can re-enter the app bootstrap after a WebView reload. Reuse
  // one startup promise so the same SQLite database is never opened twice.
  if (!androidStartupPromise) {
    androidStartupPromise = startAndroidLocalAppOnce(options).catch((error) => {
      androidStartupPromise = null;
      throw error;
    });
  }
  return androidStartupPromise;
}

async function startAndroidLocalAppOnce({ onStatus } = {}) {
  if (!Capacitor.isNativePlatform()) {
    throw new Error("Local SQLite mode is available only inside the Android app.");
  }

  const sqlite = new SQLiteConnection(CapacitorSQLite);
  let db = null;
  let store = null;
  let startupReady = false;
  const startupReadiness = {
    sqlite: "starting",
    network: "checking",
    mexcClock: "syncing"
  };
  const startupReadinessErrors = {
    sqlite: null,
    network: null,
    mexcClock: null
  };
  let timeframeRefreshTimes = {};
  let startupSavedResults = [];
  let startupSavedVwapResults = [];

  function updateStartupNetworkReadiness(deviceNetworkStatus) {
    if (deviceNetworkStatus?.connected === true && deviceNetworkStatus?.validated === true) {
      startupReadiness.network = "online";
      startupReadinessErrors.network = null;
    } else if (deviceNetworkStatus?.connected === true) {
      startupReadiness.network = "weak";
      startupReadinessErrors.network = "اتصال شبکه برقرار است اما دسترسی معتبر اینترنت تأیید نشده است.";
    } else if (deviceNetworkStatus?.connected === false) {
      startupReadiness.network = "offline";
      startupReadinessErrors.network = "اتصال اینترنت دستگاه برقرار نیست.";
    } else {
      startupReadiness.network = "unknown";
      startupReadinessErrors.network = "وضعیت اتصال اینترنت قابل تشخیص نیست.";
    }
    if (startupReady) publish();
  }

  // Begin the device-network check alongside SQLite startup. Neither startup
  // task waits for the other; the first MEXC clock request reuses this result.
  const initialNetworkStatusPromise = Promise.resolve()
    .then(() => BackgroundScan.getNetworkStatus())
    .then((status) => {
      updateStartupNetworkReadiness(status);
      return status;
    })
    .catch((error) => {
      console.warn("Unable to read Android connectivity during startup.", error);
      startupReadiness.network = "unknown";
      startupReadinessErrors.network = error?.message || String(error);
      if (startupReady) publish();
      return null;
    });
  async function getStartupNetworkStatus() {
    const initialStatus = await initialNetworkStatusPromise;
    if (initialStatus) return initialStatus;
    const fallbackStatus = await BackgroundScan.getNetworkStatus();
    updateStartupNetworkReadiness(fallbackStatus);
    return fallbackStatus;
  }

  async function openStore() {
    await sqlite.checkConnectionsConsistency();
    const connectionStatus = await sqlite.isConnection(DATABASE_NAME, false);
    db = connectionStatus.result
      ? await sqlite.retrieveConnection(DATABASE_NAME, false)
      : await sqlite.createConnection(DATABASE_NAME, false, "no-encryption", 1, false);
    // A previous WebView bootstrap may have left a short-lived native SQLite
    // operation finishing. Do not create a second connection; wait for the
    // existing connection to become available and retry transient SQLITE_BUSY.
    let lastOpenError = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const isOpen = await db.isDBOpen();
      if (isOpen.result) {
        lastOpenError = null;
        break;
      }
      try {
        await db.open();
        lastOpenError = null;
        break;
      } catch (error) {
        lastOpenError = error;
        const message = error?.message || String(error);
        if (!/database is locked|SQLITE_BUSY|SQLITE_LOCKED|code 5/i.test(message) || attempt === 5) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        await sqlite.checkConnectionsConsistency().catch(() => {});
      }
    }
    if (lastOpenError) throw lastOpenError;
    // Apply a bounded wait to subsequent native reads/writes as well.
    await db.query("PRAGMA busy_timeout = 10000;");
    store = createLocalSqliteStore(db);
    await store.initialize();
  }

  try {
    await openStore();
    const [savedRefreshTimes, savedResults] = await Promise.all([
      store.getTimeframeRefreshTimes(),
      store.getAllLatestHarsiResults()
    ]);
    timeframeRefreshTimes = savedRefreshTimes;

    // Restore HARSI first, then enrich it through independent grouped reads.
    // Price lookup matches each HARSI candle timestamp exactly; it does not
    // substitute the newest stored candle when timestamps differ.
    const startupPriceRows = Object.create(null);
    const startupVwapRows = Object.create(null);
    const startupSymbols = [...new Set(savedResults.map((item) => item.symbol))];
    const startupUtcDate = new Date().toISOString().slice(0, 10);
    await Promise.all([
      (async () => {
        for (let offset = 0; offset < savedResults.length; offset += 300) {
          try {
            const batch = await store.getPriceFilterResultsForHarsiBatch(savedResults.slice(offset, offset + 300));
            Object.assign(startupPriceRows, batch);
          } catch (error) {
            console.warn("[Startup price filter] grouped restore failed", error);
          }
        }
      })(),
      (async () => {
        for (let offset = 0; offset < startupSymbols.length; offset += 400) {
          try {
            const batch = await store.getDailyVwapResultsBatch(startupSymbols.slice(offset, offset + 400), startupUtcDate);
            Object.assign(startupVwapRows, batch);
          } catch (error) {
            console.warn("[Startup daily VWAP] grouped restore failed", error);
          }
        }
      })()
    ]);
    startupSavedVwapResults = Object.entries(startupVwapRows).map(([symbol, row]) => ({ symbol, vwapDaily: row.vwapDaily }));
    startupSavedResults = savedResults.map((item) => {
      const key = `${item.timeframe}|${item.symbol}`;
      const price = startupPriceRows[key];
      const vwap = startupVwapRows[item.symbol];
      return {
        ...item,
        candleClose: price?.candleClose ?? null,
        previousCandleClose: price?.previousCandleClose ?? null,
        vwapDaily: vwap?.vwapDaily ?? null
      };
    });
    startupReadiness.sqlite = "ready";
    startupReadinessErrors.sqlite = null;
  } catch (error) {
    startupReadiness.sqlite = "error";
    startupReadinessErrors.sqlite = error?.message || String(error);
    console.error("SQLite is not ready during Android startup.", error);
  }
  let running = false;
  let controller = null;

  let statusRevision = 0;
  // Restore the last committed SQLite results immediately on launch. A new
  // scan updates this snapshot; it must not be required just to show saved rows.
  let lastSummary = (startupSavedResults.length || startupSavedVwapResults.length)
    ? { results: startupSavedResults, vwapResults: startupSavedVwapResults }
    : null;
  let lastError = null;
  let activeJob = "idle";
  let completedAt = null;
  let serverNowMs = null;
  let serverTimeObservedAtMs = null;
  // Keep the latest live progress in the authoritative status snapshot. Without
  // this, the 3-second UI poll replaces fresh progress with the previous summary.
  let currentProgress = null;
  let scanStartedAt = null;
  let finalizationWatchdog = null;
  let cancelRequested = false;
  let commitStarted = false;
  // Only persisted successful-refresh state is authoritative at startup.
  // If SQLite failed, scanning remains blocked and no refresh time is inferred.
  let startupClockRetryTimer = null;
  let startupClockAttempts = 0;
  const maxStartupClockAttempts = 5;
  const startupClockRetryDelayMs = 3_000;

  // Seed the exchange-clock anchor independently of scan results. The scanner
  // intentionally starts with an empty result snapshot on every app launch.
  const startupClockClient = new MexcClient({
    requestLimiter: sharedMexcRequestLimiter,
    getDeviceNetworkStatus: getStartupNetworkStatus,
    // Startup uses the same bounded offline-recovery policy as scan requests.
    networkRecoveryTimeoutMs: 60_000,
    networkProbeIntervalMs: 3_000,
    onNetworkStatus: (networkStatus) => {
      if (networkStatus === "offline") {
        startupReadiness.network = "offline";
        startupReadinessErrors.network = "اینترنت دستگاه قطع است.";
        lastError = "اینترنت دستگاه قطع است؛ برای دریافت ساعت سرور تا ۶۰ ثانیه منتظر اتصال مجدد می‌مانیم.";
        currentProgress = {
          stage: "network_wait",
          networkMessage: lastError
        };
      } else if (networkStatus === "online") {
        startupReadiness.network = "online";
        startupReadinessErrors.network = null;
        lastError = null;
        if (currentProgress?.stage === "network_wait" || currentProgress?.stage === "clock_sync_retry") currentProgress = null;
      } else if (networkStatus === "weak") {
        startupReadiness.network = "weak";
        startupReadinessErrors.network = "اتصال شبکه برقرار است اما اینترنت معتبر در دسترس نیست.";
        lastError = "اتصال اینترنت هنوز معتبر نیست.";
        currentProgress = {
          stage: "network_wait",
          networkMessage: lastError
        };
      } else if (networkStatus === "timeout") {
        // A failed connectivity-recovery window is not a terminal startup
        // failure. syncStartupClock owns the bounded retry policy.
        startupReadiness.network = "unknown";
        startupReadinessErrors.network = "مهلت بررسی اتصال شبکه به پایان رسید.";
        lastError = null;
        currentProgress = {
          stage: "clock_sync_retry",
          networkMessage: "در انتظار تلاش مجدد برای دریافت ساعت سرور MEXC"
        };
      }
      if (startupReady) publish();
    }
  });
  async function syncStartupClock() {
    startupClockAttempts += 1;
    try {
      const serverTime = await startupClockClient.getServerTimeMs();
      serverNowMs = serverTime;
      serverTimeObservedAtMs = Date.now();
      startupReadiness.mexcClock = "ready";
      startupReadinessErrors.mexcClock = null;
      startupClockAttempts = 0;
      if (startupClockRetryTimer !== null) {
        clearTimeout(startupClockRetryTimer);
        startupClockRetryTimer = null;
      }
      lastError = null;
      if (currentProgress?.stage === "network_wait" || currentProgress?.stage === "clock_sync_retry") currentProgress = null;
      if (activeJob === "failed") activeJob = "idle";
      if (startupReady) publish();
    } catch (error) {
      console.warn("Unable to sync MEXC server time during startup.", error);
      if (error?.name === "AbortError") {
        activeJob = "paused";
        lastError = null;
      } else if (startupClockAttempts < maxStartupClockAttempts) {
        startupReadiness.mexcClock = "syncing";
        startupReadinessErrors.mexcClock = error?.message || String(error);
        // Retry a temporary MEXC/API or connectivity failure a bounded number
        // of times. Device connectivity metadata is advisory only: a missing
        // or unvalidated status must not suppress a retry of the exchange ping.
        activeJob = "idle";
        lastError = null;
        currentProgress = {
          stage: "clock_sync_retry",
          attempt: startupClockAttempts,
          maxAttempts: maxStartupClockAttempts,
          retryInMs: startupClockRetryDelayMs,
          networkMessage: "دریافت ساعت سرور MEXC ناموفق بود؛ تلاش مجدد انجام می‌شود."
        };
        if (startupClockRetryTimer !== null) clearTimeout(startupClockRetryTimer);
        startupClockRetryTimer = setTimeout(() => {
          startupClockRetryTimer = null;
          void syncStartupClock();
        }, startupClockRetryDelayMs);
      } else {
        startupReadiness.mexcClock = "error";
        startupReadinessErrors.mexcClock = error?.message || "دریافت ساعت سرور MEXC پس از چند تلاش ناموفق بود.";
        activeJob = "failed";
        lastError = error?.message || "دریافت ساعت سرور MEXC پس از چند تلاش ناموفق بود؛ اتصال اینترنت را بررسی و برای تلاش دوباره برنامه را راه‌اندازی کنید.";
        currentProgress = null;
      }
      if (startupReady) publish();
    }
  }

  void syncStartupClock();

  completedAt = null;
  startupReady = true;
  publish();

  function getStatus() {
    return {
      revision: statusRevision,
      status: activeJob,
      startedAt: scanStartedAt,
      finishedAt: completedAt,
      error: lastError,
      summary: lastSummary,
      progress: currentProgress,
      timeframeRefreshTimes: { ...timeframeRefreshTimes },
      serverNowMs,
      serverTimeObservedAtMs,
      readiness: { ...startupReadiness },
      readinessErrors: { ...startupReadinessErrors }
    };
  }

  function publish() {
    statusRevision += 1;
    onStatus?.(getStatus());
  }

  async function runScan(timeframes) {
    if (running) return;
    running = true;
    controller = new AbortController();
    activeJob = "running";
    lastError = null;
    currentProgress = null;
    publish();
    let transactionOpen = false;
    // These values are shared with catch/finally; keep them in runScan scope,
    // not inside the try block, so terminal cleanup can always access them.
    const requestLimiter = sharedMexcRequestLimiter;
    const scanPerformanceStartedAt = Date.now();
    let progressPublishTimer = null;

    try {
      const initialWorkerCount = 7;
      const minWorkerCount = 7;
      const maxWorkerCount = 7;
      requestLimiter.resetMetrics?.();
      const dailyVwapCache = new Map();
      const progressByTimeframe = new Map();
      const completedTimeframes = new Set();
      let activeTimeframe = null;
      const pendingProgressResults = [];
      let latestProgressUpdate = null;
      const getTimeframeProgress = () => timeframes.map((timeframe) => {
        const progress = progressByTimeframe.get(timeframe);
        const isCompleted = completedTimeframes.has(timeframe);
        const total = Number(progress?.total) || eligibleContracts.length;
        const processed = isCompleted ? total : Math.min(total, Number(progress?.processed) || 0);
        return {
          timeframe,
          processed,
          total,
          percent: total > 0 ? Math.round(processed / total * 100) : 0,
          status: isCompleted ? "completed" : timeframe === activeTimeframe ? "active" : "pending"
        };
      });
      function flushProgressPublish() {
        if (progressPublishTimer !== null) {
          clearTimeout(progressPublishTimer);
          progressPublishTimer = null;
        }
        if (currentProgress?.stage === "network_wait") return;
        if (!latestProgressUpdate || controller?.signal.aborted) {
          pendingProgressResults.length = 0;
          return;
        }
        const { progress } = latestProgressUpdate;
        // Scans run sequentially by timeframe. Use the latest timeframe's
        // counters and stage; taking max(processed) across old timeframe
        // snapshots falsely displays 523/523 while the next timeframe is
        // still running, and forcing "scanning" hides SQLite finalization.
        const timeframeSnapshots = [...progressByTimeframe.values()];
        const perTimeframeProgress = getTimeframeProgress();
        const aggregateTotal = eligibleContracts.length * timeframes.length;
        const aggregateProcessed = perTimeframeProgress.reduce((sum, item) => sum + item.processed, 0);
        const combined = {
          stage: progress.stage || "scanning",
          processed: aggregateProcessed,
          total: aggregateTotal,
          remaining: Math.max(0, aggregateTotal - aggregateProcessed),
          updated: timeframeSnapshots.reduce((sum, item) => sum + (Number(item.updated) || 0), 0),
          failed: timeframeSnapshots.reduce((sum, item) => sum + (Number(item.failed) || 0), 0),
          skipped: timeframeSnapshots.reduce((sum, item) => sum + (Number(item.skipped) || 0), 0),
          errors: timeframeSnapshots.flatMap((item) => item.errors || []),
          errorCounts: Object.fromEntries([...new Set(timeframeSnapshots.flatMap((item) => Object.keys(item.errorCounts || {})))]
            .map((key) => [key, timeframeSnapshots.reduce((sum, item) => sum + (Number(item.errorCounts?.[key]) || 0), 0)]))
        };
        const uniqueErrors = [...new Map(combined.errors.map((item) =>
          [String(item.timeframe) + "|" + String(item.symbol).toUpperCase() + "|" + (item.stage || "scan"), item]
        )).values()];
        currentProgress = {
          ...combined,
          errors: uniqueErrors,
          results: [],
          resultsDelta: pendingProgressResults.splice(0),
          timeframes: [...timeframes],
          timeframeProgress: perTimeframeProgress,
          diagnostics: currentProgress?.diagnostics || []
        };
        onStatus?.(getStatus());
        if (progress.processed === 1 || progress.processed % 5 === 0 || progress.processed === progress.total) {
          void BackgroundScan.update({
            message: `پردازش ${combined.processed} از ${combined.total} ارز`,
            processed: combined.processed,
            total: combined.total
          }).catch(() => {});
        }
        latestProgressUpdate = null;
      }
      let progressBeforeNetworkWait = null;
      const sharedMexc = new MexcClient({
        signal: controller.signal,
        requestLimiter,
        onRequestStatus: (event) => {
          if (!currentProgress) return;
          const diagnostics = new Map((currentProgress.diagnostics || []).map((item) => [item.path, item]));
          diagnostics.set(event.path, event);
          currentProgress = { ...currentProgress, diagnostics: [...diagnostics.values()] };
          publish();
        },
        getDeviceNetworkStatus: () => BackgroundScan.getNetworkStatus(),
        onNetworkStatus: (networkStatus) => {
          if (networkStatus === "offline" || networkStatus === "weak") {
            if (currentProgress?.stage !== "network_wait") progressBeforeNetworkWait = currentProgress;
            lastError = null;
            const networkMessage = networkStatus === "weak"
              ? "اینترنت دستگاه بسیار ضعیف است. به‌روزرسانی موقتاً متوقف شد. در انتظار بهبود اتصال تا ۳۰ ثانیه."
              : "اینترنت دستگاه قطع شده است. به‌روزرسانی موقتاً متوقف شد.در انتظار اتصال تا ۳۰ ثانیه";
            currentProgress = {
              ...(currentProgress || {}),
              stage: "network_wait",
              networkMessage
            };
            publish();
            void BackgroundScan.update({
              message: networkMessage,
              processed: Number(currentProgress?.processed) || 0,
              total: Number(currentProgress?.total) || 0
            }).catch(() => {});
          } else if (networkStatus === "online") {
            lastError = null;
            const networkNotice = "اتصال اینترنت برقرار شد. به‌روزرسانی ادامه پیدا می‌کند";
            currentProgress = progressBeforeNetworkWait || {};
            progressBeforeNetworkWait = null;
            flushProgressPublish();
            currentProgress = {
              ...(currentProgress || {}),
              networkNotice
            };
            publish();
            void BackgroundScan.update({
              message: networkNotice,
              processed: Number(currentProgress?.processed) || 0,
              total: Number(currentProgress?.total) || 0
            }).catch(() => {});
          } else if (networkStatus === "timeout") {
            // The final timeout message is published only after the open SQLite
            // transaction has actually been rolled back in the catch handler.
          }
        }
      });

      // Load the eligible market universe once. The exchange clock is refreshed
      // immediately before each timeframe's candle-window calculations below.
      currentProgress = { stage: "preparing", processed: 0, total: 0, remaining: 0, updated: 0, failed: 0, errors: [], errorCounts: {}, results: [], diagnostics: [] };
      publish();
      const preparationStartedAt = Date.now();
      console.info("[Harsi startup] requesting fresh active MEXC contract universe");
      const contractDetails = await sharedMexc.getUsdtContractDetails();
      const activeContractSymbols = contractDetails
        .filter((contract) => Number(contract.state) === 0)
        .map((contract) => contract.symbol);
      const allEligibleContracts = await sharedMexc.getEligibleUsdtContracts(config.maxPrice);
      // Process the complete eligible USDT-M contract universe returned by MEXC.
      const eligibleContracts = allEligibleContracts;
      console.info("[Harsi startup] eligible contracts received", {
        exchangeCount: allEligibleContracts.length,
        count: eligibleContracts.length,
        elapsedMs: Date.now() - preparationStartedAt
      });
      if (controller.signal.aborted) throw new DOMException("Scan was stopped.", "AbortError");
      // One adaptive controller is shared by every selected timeframe. Its
      // baseline starts after preparation so only scan traffic affects tuning.
      const adaptiveWorkerController = createAdaptiveWorkerController({
        initialWorkerCount,
        minWorkerCount,
        maxWorkerCount,
        initialMetrics: requestLimiter.getMetrics?.() || {}
      });
      await store.beginScanTransaction(controller.signal);
      transactionOpen = true;
      currentProgress = {
        stage: "scanning", processed: 0, total: eligibleContracts.length * timeframes.length,
        remaining: eligibleContracts.length * timeframes.length, updated: 0, failed: 0, errors: [], errorCounts: {}, results: [],
        timeframes: [...timeframes],
        timeframeProgress: getTimeframeProgress()
      };
      publish();

      // Min15 builds the shared daily VWAP from 15m candles. When selected, it
      // runs first so every timeframe can use the same daily VWAP value.
      const scanOrder = [...timeframes].sort((a, b) =>
        (a === "Min15" ? 0 : a === "Min5" ? 1 : 2) - (b === "Min15" ? 0 : b === "Min5" ? 1 : 2)
      );
      const outcomes = [];
      const buildRequestMetricsDelta = (before, after, startedAt) => {
        if (!before || !after) return null;
        const cumulativeMetricKeys = [
          "requestAttempts", "successfulRequests", "failedAttempts", "rateLimitResponses",
          "responseTimeTotalMs", "limiterWaitTotalMs", "limiterWaitCount",
          "globalQueueWaitTotalMs", "globalQueueWaitCount",
          "endpointPacingWaitTotalMs", "endpointPacingWaitCount",
          "cooldownWaitTotalMs", "cooldownWaitCount",
          "retryAfterHeaderCount", "retryAfterDelayTotalMs", "retryAfterExtraDelayTotalMs",
          "retryAfterExtendedCooldownCount",
          "unattributedWaitTotalMs", "unattributedWaitCount", "cooldownEvents"
        ];
        const delta = Object.fromEntries(cumulativeMetricKeys.map((key) => [
          key, Number(((after[key] || 0) - (before[key] || 0)).toFixed(1))
        ]));
        const categoryKeys = new Set([
          ...Object.keys(before.failureCategories || {}),
          ...Object.keys(after.failureCategories || {})
        ]);
        const failureCategories = Object.fromEntries([...categoryKeys].map((key) => [
          key, Math.max(0, (after.failureCategories?.[key] || 0) - (before.failureCategories?.[key] || 0))
        ]).filter(([, count]) => count > 0));
        const routes = {};
        for (const route of ["direct", "proxy"]) {
          const prior = before.routes?.[route] || {};
          const current = after.routes?.[route] || {};
          routes[route] = {
            attempts: Math.max(0, (current.attempts || 0) - (prior.attempts || 0)),
            successes: Math.max(0, (current.successes || 0) - (prior.successes || 0)),
            failures: Math.max(0, (current.failures || 0) - (prior.failures || 0)),
            responseTimeTotalMs: Number(Math.max(0, (current.responseTimeTotalMs || 0) - (prior.responseTimeTotalMs || 0)).toFixed(1)),
            responseTimeMaxMs: (current.responseTimeMaxMs || 0) > (prior.responseTimeMaxMs || 0)
              ? current.responseTimeMaxMs : 0
          };
          const routeResponses = routes[route].successes + routes[route].failures;
          routes[route].responseTimeAverageMs = routeResponses > 0
            ? Number((routes[route].responseTimeTotalMs / routeResponses).toFixed(1)) : 0;
        }
        const failureSamples = (after.failureSamples || [])
          .filter((sample) => Number(sample.timestamp) >= startedAt)
          .slice(-12);
        const responseCount = delta.successfulRequests + delta.failedAttempts;
        return {
          ...delta, routes, failureCategories, failureSamples,
          retryAfterSamples: (after.retryAfterSamples || []).filter((sample) => Number(sample.timestamp) >= startedAt).slice(-12),
          retryAfterDelayMaxMs: (after.retryAfterSamples || [])
            .filter((sample) => Number(sample.timestamp) >= startedAt)
            .reduce((maximum, sample) => Math.max(maximum, Number(sample.delayMs) || 0), 0),
          responseTimeAverageMs: responseCount > 0
            ? Number((delta.responseTimeTotalMs / responseCount).toFixed(1)) : 0,
          responseTimeMaxMs: after.responseTimeMaxMs,
          limiterWaitMaxMs: after.limiterWaitMaxMs,
          currentGlobalSpacingMs: after.currentGlobalSpacingMs,
          initialGlobalSpacingMs: after.initialGlobalSpacingMs,
          minObservedGlobalSpacingMs: after.minObservedGlobalSpacingMs,
          maxObservedGlobalSpacingMs: after.maxObservedGlobalSpacingMs,
          spacingChangeCount: Math.max(0, (after.spacingChangeCount || 0) - (before.spacingChangeCount || 0)),
          spacingChanges: (after.spacingChanges || []).filter((item) =>
            !(before.spacingChanges || []).some((prior) =>
              prior.fromMs === item.fromMs && prior.toMs === item.toMs
              && prior.reason === item.reason && prior.afterRequestAttempts === item.afterRequestAttempts
            )
          ),
          scheduledSlotsBySpacingMs: Object.fromEntries(Object.entries(after.scheduledSlotsBySpacingMs || {}).map(([spacing, count]) => [
            spacing, Math.max(0, count - (before.scheduledSlotsBySpacingMs?.[spacing] || 0))
          ]).filter(([, count]) => count > 0)),
          requestStartIntervalCount: Math.max(0, (after.requestStartIntervalCount || 0) - (before.requestStartIntervalCount || 0)),
          requestStartIntervalMinMs: after.requestStartIntervalMinMs,
          requestStartIntervalMaxMs: after.requestStartIntervalMaxMs,
          requestStartIntervalAverageMs: after.requestStartIntervalAverageMs
        };
      };
      for (const timeframe of scanOrder) {
        activeTimeframe = timeframe;
        currentProgress = {
          ...(currentProgress || {}),
          stage: "scanning",
          timeframes: [...timeframes],
          timeframeProgress: getTimeframeProgress()
        };
        publish();
        const timeframeStartedAt = Date.now();
        const metricsBeforeTimeframe = requestLimiter.getMetrics?.() || null;
        try {
          if (controller.signal.aborted) throw new DOMException("Scan was stopped.", "AbortError");
          // Refresh the exchange clock before each sequential timeframe so a
          // long earlier scan cannot leave the next timeframe using a stale
          // candle-window anchor. The eligible contract universe is still
          // fetched once and shared across all selected timeframes.
          const timeframeServerTimeStartedAt = Date.now();
          serverNowMs = await sharedMexc.getServerTimeMs();
          serverTimeObservedAtMs = Date.now();
          console.info("[Harsi startup] timeframe server time received", {
            timeframe,
            elapsedMs: Date.now() - timeframeServerTimeStartedAt
          });
          if (controller.signal.aborted) throw new DOMException("Scan was stopped.", "AbortError");
          const value = await runLocalHarsiScan({
          mexc: sharedMexc,
          store,
          maxPrice: config.maxPrice,
          nowMs: serverNowMs,
          eligibleContracts,
          signal: controller.signal,
          timeframe,
          workerCount: adaptiveWorkerController.getWorkerCount(),
          minWorkerCount,
          maxWorkerCount,
          workerController: adaptiveWorkerController,
          getRequestMetrics: () => requestLimiter.getMetrics?.() || null,
          dailyVwapCache,
          onFatalError: () => {
            if (!controller.signal.aborted) controller.abort();
          },
          onProgress: (progress) => {
            if (controller?.signal.aborted) return;
            progressByTimeframe.set(timeframe, progress);
            if (Array.isArray(progress.resultsDelta) && progress.resultsDelta.length) {
              pendingProgressResults.push(...progress.resultsDelta);
            }
            latestProgressUpdate = { progress, timeframe };
            if (currentProgress?.stage !== "network_wait" && progressPublishTimer === null) {
              progressPublishTimer = setTimeout(flushProgressPublish, 120);
            }
          }
          });
          outcomes.push({ status: "fulfilled", value });
          completedTimeframes.add(timeframe);
          progressByTimeframe.set(timeframe, {
            ...(progressByTimeframe.get(timeframe) || {}),
            processed: Number(value.updatedContracts || 0) + Number(value.failedContracts || 0) + Number(value.skippedContracts || 0),
            total: Number(value.eligibleContracts) || eligibleContracts.length,
            updated: value.updatedContracts,
            failed: value.failedContracts,
            skipped: value.skippedContracts
          });
          const completedProgress = getTimeframeProgress();
          const completedAggregate = completedProgress.reduce((sum, item) => sum + item.processed, 0);
          const completedTotal = eligibleContracts.length * timeframes.length;
          currentProgress = {
            ...(currentProgress || {}),
            processed: completedAggregate,
            total: completedTotal,
            remaining: Math.max(0, completedTotal - completedAggregate),
            timeframeProgress: completedProgress
          };
          publish();
          const metricsAfterTimeframe = requestLimiter.getMetrics?.() || null;
          console.info("[Harsi performance] timeframe completed", JSON.stringify({
            timeframe,
            durationMs: Date.now() - timeframeStartedAt,
            workerCount: adaptiveWorkerController.getWorkerCount(),
            minWorkerCount,
            maxWorkerCount,
            updatedContracts: value.updatedContracts,
            failedContracts: value.failedContracts,
            skippedContracts: value.skippedContracts,
            historyCacheHits: value.historyCacheHits || 0,
            historyIncrementalSymbols: value.historyIncrementalSymbols || 0,
            historyBackfills: value.historyBackfills || 0,
            scanTimingMetrics: value.timingMetrics || null,
            requestMetrics: buildRequestMetricsDelta(metricsBeforeTimeframe, metricsAfterTimeframe, timeframeStartedAt)
          }));
        } catch (reason) {
          outcomes.push({ status: "rejected", reason });
          const metricsAfterTimeframe = requestLimiter.getMetrics?.() || null;
          console.info("[Harsi performance] timeframe failed", JSON.stringify({
            timeframe,
            durationMs: Date.now() - timeframeStartedAt,
            workerCount: adaptiveWorkerController.getWorkerCount(),
            minWorkerCount,
            maxWorkerCount,
            requestMetrics: buildRequestMetricsDelta(metricsBeforeTimeframe, metricsAfterTimeframe, timeframeStartedAt),
            error: reason?.message || String(reason)
          }));
        }
      }
      flushProgressPublish();
      // All selected timeframe scans have finished. Their completed batches are
      // already written inside the still-uncommitted SQLite transaction.
      currentProgress = currentProgress ? { ...currentProgress, stage: "finalizing", warning: null } : null;
      if (finalizationWatchdog) clearTimeout(finalizationWatchdog);
      finalizationWatchdog = setTimeout(() => {
        if (activeJob === "running" && currentProgress?.stage === "finalizing") {
          currentProgress = {
            ...currentProgress,
            warning: "ذخیره نهایی بیش از ۴۵ ثانیه طول کشیده است؛ برنامه هنوز منتظر پایان عملیات است."
          };
          publish();
        }
      }, 45000);
      publish();

      if (controller.signal.aborted || cancelRequested) {
        throw new DOMException("Scan was stopped.", "AbortError");
      }
      const failedScan = outcomes.find((outcome) => outcome.status === "rejected");
      if (failedScan) throw failedScan.reason;
      const summaries = outcomes.map((outcome) => outcome.value);
      const completedRefreshTimes = [];
      for (let index = 0; index < summaries.length; index += 1) {
        const completed = summaries[index];
        const hasEligibleContracts = Number(completed.eligibleContracts) > 0;
        const hasValidCurrentCandle = Number(completed.validCurrentCandles) > 0;
        const hasValidCurrentResult = Number(completed.updatedContracts) > 0;
        const candleCloseTime = completed.candleCloseTime;
        if (hasEligibleContracts
            && hasValidCurrentCandle
            && hasValidCurrentResult
            && typeof candleCloseTime === "string"
            && Number.isFinite(Date.parse(candleCloseTime))) {
          completedRefreshTimes.push({ timeframe: scanOrder[index], candleCloseTime });
        }
      }

      if (controller.signal.aborted || cancelRequested) {
        throw new DOMException("Scan was stopped.", "AbortError");
      }

      // Keep cancellation enabled throughout cleanup. The store marks the
      // operation non-cancellable only immediately before SQLite COMMIT.
      const finalizationResult = await store.commitScan({
        timeframes: summaries.map((summary) => summary.timeframe),
        refreshEntries: completedRefreshTimes,
        serverNowIso: new Date(serverNowMs).toISOString(),
        activeSymbols: activeContractSymbols,
        contractDetails
      }, controller.signal, {
        onStage: (stage) => {
          if (controller.signal.aborted) return;
          currentProgress = {
            ...currentProgress,
            stage: "finalizing",
            finalizationStage: stage,
            warning: currentProgress?.warning || null
          };
          publish();
        },
        onBeforeCommit: () => {
          if (controller.signal.aborted || cancelRequested) {
            throw new DOMException("Scan was stopped.", "AbortError");
          }
          commitStarted = true;
          currentProgress = {
            ...currentProgress,
            stage: "committing",
            finalizationStage: "ثبت نهایی تراکنش SQLite",
            warning: null
          };
          publish();
        }
      });
      transactionOpen = false;
      const scanLifecycleTotalMs = Date.now() - scanPerformanceStartedAt;
      console.info("[Harsi performance] finalization completed", JSON.stringify({
        scanLifecycleTotalMs,
        finalizationTimingMetrics: finalizationResult.timingMetrics
      }));
      for (const item of completedRefreshTimes) {
        timeframeRefreshTimes[item.timeframe] = item.candleCloseTime;
      }
      publish();

      // Read HARSI/VWAP results independently from the price-filter candles.
      // Keep their result maps separate so either lookup can fail without
      // suppressing or overwriting the other result set.
      const dailyVwapResultsBySymbol = new Map(
        (lastSummary?.vwapResults || []).map((item) => [String(item.symbol).toUpperCase(), item])
      );
      for (const summary of summaries) {
        const timeframe = summary.timeframe;
        const utcDate = new Date(serverNowMs).toISOString().slice(0, 10);
        const symbols = summary.results.map((item) => item.symbol);
        const harsiRows = Object.create(null);
        const vwapRows = Object.create(null);
        const priceFilterRows = Object.create(null);

        for (let offset = 0; offset < symbols.length; offset += 400) {
          const symbolBatch = symbols.slice(offset, offset + 400);
          try {
            const batch = await store.getHarsiRamResultsBatch(symbolBatch, timeframe);
            Object.assign(harsiRows, batch);
          } catch (error) {
            console.warn("[HARSI state] bulk " + timeframe + " result lookup failed", error);
          }
        }

        // VWAP and price-filter lookups use independent tables and can run
        // concurrently. Keep their batches and error handling isolated.
        await Promise.all([
          (async () => {
            for (let offset = 0; offset < symbols.length; offset += 400) {
              const symbolBatch = symbols.slice(offset, offset + 400);
              try {
                const batch = await store.getDailyVwapResultsBatch(symbolBatch, utcDate);
                Object.assign(vwapRows, batch);
              } catch (error) {
                console.warn("[Daily VWAP] bulk " + timeframe + " result lookup failed", error);
              }
            }
          })(),
          (async () => {
            for (let offset = 0; offset < symbols.length; offset += 400) {
              const symbolBatch = symbols.slice(offset, offset + 400);
              try {
                const batch = await store.getPriceFilterResultsBatch(symbolBatch, timeframe);
                Object.assign(priceFilterRows, batch);
              } catch (error) {
                console.warn("[Price filter] bulk " + timeframe + " result lookup failed", error);
              }
            }
          })()
        ]);

        for (const [symbol, row] of Object.entries(vwapRows)) {
          dailyVwapResultsBySymbol.set(String(symbol).toUpperCase(), { symbol, vwapDaily: row.vwapDaily });
        }
        summary.results = summary.results.map((item) => {
          const harsi = harsiRows[item.symbol];
          const vwap = vwapRows[item.symbol];
          const price = priceFilterRows[item.symbol];
          return {
            ...item,
            ...(harsi ? {
              haClose: harsi.haClose,
              candleOpenTime: harsi.candleOpenTime || item.candleOpenTime
            } : {}),
            vwapDaily: vwap?.vwapDaily ?? item.vwapDaily ?? null,
            ...(price ? {
              candleClose: price.candleClose ?? item.candleClose,
              previousCandleClose: price.previousCandleClose ?? item.previousCandleClose
            } : {})
          };
        });
      }

      // Keep the latest saved value for every symbol/timeframe pair. A scan
      // of 15m must not discard previously saved 1h or 5m values from the UI.
      const removedSymbolSet = new Set((finalizationResult.removedSymbols || []).map((symbol) => String(symbol).toUpperCase()));
      const mergedResults = new Map(
        (lastSummary?.results || [])
          .filter((item) => !removedSymbolSet.has(String(item.symbol).toUpperCase()))
          .map((item) => [`${item.timeframe}|${String(item.symbol).toUpperCase()}`, item])
      );
      for (const item of summaries.flatMap((summary) => summary.results)) {
        if (!removedSymbolSet.has(String(item.symbol).toUpperCase())) {
          mergedResults.set(`${item.timeframe}|${String(item.symbol).toUpperCase()}`, item);
        }
      }
      for (const removedSymbol of removedSymbolSet) dailyVwapResultsBySymbol.delete(removedSymbol);
      const contractStateMessage = (state) => ({
        1: "قرارداد وارد مرحله تحویل/سررسید شده است.",
        2: "قرارداد تحویل‌شده یا تسویه‌شده است.",
        3: "وضعیت قرارداد در MEXC آفلاین است.",
        4: "قرارداد در MEXC موقتاً متوقف شده است.",
        "-1": "نماد از فهرست قراردادهای MEXC ناپدید شده است."
      }[String(state)] || ("وضعیت قرارداد در MEXC تغییر کرده است (state=" + state + ")."));
      lastSummary = {
        // A currency selected in two timeframes is still one eligible currency.
        eligibleContracts: Math.max(0, ...summaries.map((item) => Number(item.eligibleContracts) || 0)),
        processedContracts: Math.max(0, ...summaries.map((item) =>
          (Number(item.updatedContracts) || 0) + (Number(item.failedContracts) || 0) + (Number(item.skippedContracts) || 0)
        )),
        updatedContracts: summaries.reduce((sum, item) => sum + item.updatedContracts, 0),
        failedContracts: Math.max(0, ...summaries.map((item) => Number(item.failedContracts) || 0)),
        skippedContracts: Math.max(0, ...summaries.map((item) => Number(item.skippedContracts) || 0)),
        errors: [...new Map([
          ...summaries.flatMap((item) => item.errors || []),
          ...(finalizationResult.newListings || []).map((symbol) => ({ category: "new_listing", symbol, message: "قرارداد جدید در فهرست رسمی MEXC شناسایی شد." })),
          ...(finalizationResult.inactiveContracts || []).map((item) => ({ category: "contract_inactive", symbol: item.symbol, message: contractStateMessage(item.state) })),
          ...(finalizationResult.reactivatedContracts || []).map((symbol) => ({ category: "contract_reactivated", symbol, message: "قرارداد دوباره در وضعیت فعال قرار گرفت." }))
        ].map((item) => [String(item.category || "") + "|" + String(item.symbol || "").toUpperCase() + "|" + (item.stage || "scan"), item])).values()].slice(0, 150),
        marketChanges: [
          ...(finalizationResult.newListings || []).map((symbol) => ({
            category: "new_listing", symbol, message: "قرارداد جدید در فهرست رسمی MEXC شناسایی شد."
          })),
          ...(finalizationResult.inactiveContracts || []).map((item) => ({
            category: "contract_inactive", symbol: item.symbol,
            message: contractStateMessage(item.state)
          })),
          ...(finalizationResult.reactivatedContracts || []).map((symbol) => ({
            category: "contract_reactivated", symbol, message: "قرارداد دوباره در وضعیت فعال قرار گرفت."
          }))
        ],
        errorCounts: summaries.reduce((counts, item) => {
          for (const [category, count] of Object.entries(item.errorCounts || {})) {
            counts[category] = (counts[category] || 0) + (Number(count) || 0);
          }
          return counts;
        }, {}),
        completedAt: new Date().toISOString(),
        scanLifecycleTotalMs,
        scanTimingMetrics: summaries.map((summary) => ({
          timeframe: summary.timeframe,
          ...(summary.timingMetrics || {})
        })),
        finalizationTimingMetrics: finalizationResult.timingMetrics,
        results: [...mergedResults.values()],
        // Dedicated VWAP display dataset from mexc_daily_vwap_accumulator.
        vwapResults: [...dailyVwapResultsBySymbol.values()]
      };
      completedAt = lastSummary.completedAt;
      activeJob = "completed";
      lastError = null;
      currentProgress = null;
    } catch (error) {
      // The progress publisher is scoped to the try block. finally clears
      // its timer; failed-scan progress is discarded instead of flushed.
      let rollbackError = null;
      if (transactionOpen) {
        try {
          await store.rollbackScanTransaction();
          transactionOpen = false;
        } catch (failure) {
          rollbackError = failure;
        }
      }
      if (rollbackError) {
        store.rollbackRecoveryRequired = true;
        activeJob = "failed";
        lastError = "بازگردانی تراکنش SQLite ناموفق بود؛ پیش از اسکن بعدی دوباره تلاش می‌شود: " + (rollbackError?.message || String(rollbackError));
        currentProgress = null;
      } else if (error.name === "MexcNetworkError") {
        activeJob = "paused";
        lastError = error.message || "اینترنت دستگاه قطع است؛ اسکن لغو شد.";
        currentProgress = null;
      } else if (error.name === "AbortError" || (controller.signal.aborted && error.name !== "MexcNetworkError")) {
        activeJob = "paused";
        currentProgress = null;
      } else {
        const failedDuringPreparation = currentProgress?.stage === "preparing";
        const isMexcServerError = Number.isInteger(error?.httpStatus)
          || /MEXC HTTP \d{3}/i.test(String(error?.message || ""));
        activeJob = "failed";
        if (isMexcServerError) {
          lastError = "درخواست به سرور MEXC با خطا مواجه شد.";
        } else if (failedDuringPreparation) {
          const technicalDetails = error?.message || String(error);
          lastError = "دریافت اطلاعات اولیه از سرورهای MEXC ناموفق بود. اتصال اینترنت و دسترسی به api.mexc.com را بررسی کنید؛ سپس دکمه «بروزرسانی» را برای تلاش مجدد بزنید.\nجزئیات فنی: " + technicalDetails;
        } else {
          lastError = error.message || String(error);
        }
        // Do not leave the UI showing a stale preparation/progress state after failure.
        currentProgress = null;
      }
    } finally {
      if (progressPublishTimer !== null) {
        clearTimeout(progressPublishTimer);
        progressPublishTimer = null;
      }
      console.info("[Harsi performance] scan finished", JSON.stringify({
        durationMs: Date.now() - scanPerformanceStartedAt,
        requestMetrics: requestLimiter.getMetrics?.() || null,
        status: activeJob
      }));
      if (finalizationWatchdog) {
        clearTimeout(finalizationWatchdog);
        finalizationWatchdog = null;
      }
      running = false;
      controller = null;
      commitStarted = false;
      // Do not publish a terminal status yet. refreshNow() publishes it only
      // after the Android foreground service has fully stopped, so the UI
      // remains locked during native shutdown.
    }
  }

  // Keep the refresh operation locked until Android has processed the
  // foreground-service stop request. runScan() can finish before that native
  // lifecycle transition completes, so the next timeframe must wait here.
  let refreshInFlight = null;
  // A failed native stop must not silently unlock a new scan. Keep this
  // recovery flag until a later stop() call confirms the service is stopped.
  let serviceStopUnconfirmed = false;

  async function refreshNow(timeframes = ["Min15"]) {
    // Never overlap refreshes. Do not silently ignore a tap when the
    // previous scan is still releasing its native service/refresh lock:
    // surface a retryable explanation so the user knows why nothing started.
    if (refreshInFlight) {
      throw new Error(
        "بروزرسانی قبلی هنوز کاملاً پایان نیافته یا توقف سرویس آن در انتظار تأیید است؛ چند لحظه صبر کنید و دوباره «بروزرسانی» را بزنید."
      );
    }
    if (running) {
      throw new Error(
        "پردازش اسکن قبلی هنوز فعال است؛ تا پایان آن اسکن جدید آغاز نمی‌شود."
      );
    }

    let releaseRefresh;
    const thisRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
    refreshInFlight = thisRefresh;
    // The visible processing timer starts when the user requests an update,
    // including foreground-service startup and scan preparation. runScan must
    // not reset this timestamp when network processing begins.
    scanStartedAt = Date.now();
    cancelRequested = false;
    commitStarted = false;
    const selected = [...new Set(timeframes)].filter((value) => ["Min1", "Min5", "Min15", "Min60", "Min240"].includes(value));
    let serviceStarted = false;
    // Start a clean technical report for this refresh. Keep the saved result
    // rows so other timeframes remain visible, but discard all prior-run metrics.
    currentProgress = null;
    if (typeof lastSummary !== "undefined") {
      lastSummary = lastSummary ? { results: lastSummary.results || [] } : null;
    }
    activeJob = "starting";
    lastError = null;
    publish();
    try {
      if (!selected.length) throw new Error("حداقل یک تایم‌فریم را انتخاب کنید.");
      if (startupReadiness.sqlite !== "ready" || !store) {
        throw new Error(
          "پایگاه داده SQLite هنوز آماده نیست؛ اسکن تا آماده‌شدن پایگاه داده شروع نمی‌شود. " +
          (startupReadinessErrors.sqlite || "")
        );
      }
      if (startupReadiness.mexcClock !== "ready" || !Number.isFinite(serverNowMs) || serverNowMs <= 0) {
        throw new Error("ساعت سرور MEXC هنوز دریافت نشده است؛ تا دریافت ساعت معتبر، اسکن شروع نمی‌شود.");
      }

      if (store.rollbackRecoveryRequired) {
        console.warn("[Harsi SQLite] previous rollback was not confirmed; retrying before new scan");
        try {
          await store.rollbackScanTransaction();
          store.rollbackRecoveryRequired = false;
          console.info("[Harsi SQLite] previous scan transaction rollback confirmed");
        } catch (error) {
          throw new Error(
            "تراکنش قبلی SQLite هنوز بسته نشده است؛ اسکن جدید آغاز نشد. دوباره «بروزرسانی» را بزنید تا بازگردانی مجدداً تلاش شود. جزئیات: " +
            (error?.message || String(error))
          );
        }
      }

      if (serviceStopUnconfirmed) {
        console.warn("[Harsi lifecycle] previous service stop was unconfirmed; retrying stop before new scan");
        try {
          await BackgroundScan.stop();
          serviceStopUnconfirmed = false;
          console.info("[Harsi lifecycle] previous foreground service stop confirmed");
        } catch (error) {
          throw new Error(
            "سرویس اسکن قبلی هنوز متوقف‌شدنش تأیید نشده است؛ اسکن جدید آغاز نشد. دوباره «بروزرسانی» را بزنید تا توقف سرویس مجدداً بررسی شود. جزئیات: " +
            (error?.message || String(error))
          );
        }
      }

      const startupStartedAt = Date.now();
      // Start the foreground service immediately. Notification permission is
      // optional on Android and must never hold up market-data preparation.
      console.info("[Harsi startup] refresh requested", { timeframes: selected });
      if (cancelRequested) {
        activeJob = "paused";
        currentProgress = null;
        publish();
        return getStatus();
      }
      console.info("[Harsi startup] starting foreground service");
      // Mark the start attempt before awaiting its native acknowledgement.
      // If the acknowledgement times out, finally must still issue stop() so
      // a late-starting Android service cannot be left running unnoticed.
      serviceStarted = true;
      await BackgroundScan.start();
      console.info("[Harsi startup] foreground service started", {
        elapsedMs: Date.now() - startupStartedAt
      });

      // Ask for notification permission independently; do not await the
      // Android permission dialog before requesting market data.
      void BackgroundScan.requestNotificationPermission().catch((permissionError) => {
        console.warn("Harsi notification permission was not granted; scan continues.", permissionError);
      });

      if (cancelRequested) {
        activeJob = "paused";
        currentProgress = null;
        publish();
        return getStatus();
      }
      console.info("[Harsi startup] beginning market-data preparation", {
        elapsedMs: Date.now() - startupStartedAt
      });
      await runScan(selected);
      return getStatus();
    } catch (error) {
      if (cancelRequested || error?.name === "AbortError") {
        activeJob = "paused";
        lastError = null;
        currentProgress = null;
        publish();
        return getStatus();
      }
      activeJob = "failed";
      lastError = error?.message || String(error);
      currentProgress = null;
      publish();
      throw error;
    } finally {
      // Keep the refresh lock until Android confirms ACTION_STOPPED.
      // BackgroundScan.stop() already has its own 15-second native timeout;
      // an additional shorter JS timeout could release this lock while the
      // previous foreground service is still shutting down.
      let stopError = null;
      try {
        if (serviceStarted) {
          await BackgroundScan.stop();
        }
      } catch (error) {
        stopError = error;
        serviceStopUnconfirmed = true;
      } finally {
        if (refreshInFlight === thisRefresh) refreshInFlight = null;
        releaseRefresh();
        if (stopError) {
          const stopMessage = "توقف سرویس اسکن تأیید نشد؛ شروع اسکن بعدی تا تأیید توقف مسدود است: " + (stopError?.message || String(stopError));
          // The SQLite transaction may already be committed. Do not relabel a
          // successful scan as failed merely because Android's service did not
          // acknowledge shutdown; surface a warning while restoring the UI.
          if (activeJob === "completed") {
            lastError = stopMessage + " داده‌های اسکن با موفقیت ذخیره شده‌اند.";
          } else {
            activeJob = "failed";
            lastError = stopMessage;
            currentProgress = null;
          }
        }
        // Publish a terminal snapshot so the user can retry. If native stop
        // was not confirmed, refreshNow() will perform recovery before allowing
        // another scan; releasing this promise does not unlock scanning.
        if (!running) publish();
      }
    }
  }


  return {
    getStatus,
    async syncServerTime() {
      if (running) {
        throw new Error("هنگام اجرای اسکن امکان همگام‌سازی جداگانه ساعت سرور وجود ندارد.");
      }
      const refreshedServerTime = await startupClockClient.getServerTimeMs();
      serverNowMs = refreshedServerTime;
      serverTimeObservedAtMs = Date.now();
      startupReadiness.mexcClock = "ready";
      startupReadinessErrors.mexcClock = null;
      lastError = null;
      if (currentProgress?.stage === "clock_sync_retry") currentProgress = null;
      publish();
      return getStatus();
    },
    async cancelNow() {
      if (!refreshInFlight || commitStarted) return getStatus();
      cancelRequested = true;
      activeJob = "cancelling";
      publish();
      if (running && controller && !controller.signal.aborted) controller.abort();
      // Wait for all workers, in-flight SQLite writes, and the single native
      // foreground-service shutdown. Do not report cancellation before work ends.
      const activeRefresh = refreshInFlight;
      await activeRefresh;
      return getStatus();
    },
    refreshNow
  };
}

if (Capacitor.isNativePlatform()) {
  window.localHarsiReady = startAndroidLocalApp({
    onStatus: (job) => window.localHarsiRender?.(job)
  }).then((runtime) => {
    window.localHarsiBridge = runtime;
    window.localHarsiRender?.(runtime.getStatus());
    return runtime;
  }).catch((error) => {
    const failed = {
      status: "failed",
      startedAt: null,
      finishedAt: null,
      error: error.message || String(error),
      summary: null
    };
    window.localHarsiRender?.(failed);
    return {
      getStatus: () => failed,
      async refreshNow() { throw error; }
    };
  });
}

// Native Android TXT export: save directly into the public Downloads/Harsi folder.
window.harsiAndroidExportText = async (content, fileName) => BackgroundScan.saveTextToDownloads({ content, fileName });
