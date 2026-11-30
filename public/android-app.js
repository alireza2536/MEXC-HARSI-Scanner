import { Capacitor } from "@capacitor/core";
import { registerPlugin } from "@capacitor/core";
import { CapacitorSQLite, SQLiteConnection } from "@capacitor-community/sqlite";
import { config } from "../src/config.js";
import { createMexcRequestLimiter, MexcClient } from "../src/mexc-client.js";
import { runLocalHarsiScan } from "../src/local-scanner.js";
import { createLocalSqliteStore } from "../src/local-sqlite-store.js";

const DATABASE_NAME = "harsi_local";
const BackgroundScan = registerPlugin("BackgroundScan");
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

  await openStore();
  let running = false;
  let controller = null;

  let lastSummary = null;
  let lastError = null;
  let activeJob = "idle";
  let completedAt = null;
  // Keep the latest live progress in the authoritative status snapshot. Without
  // this, the 3-second UI poll replaces fresh progress with the previous summary.
  let currentProgress = null;
  let finalizationWatchdog = null;
  let cancelRequested = false;
  // Only the persisted successful-refresh state is authoritative at startup.
  // Candle history must never be used to infer or recreate a refresh timestamp.
  let timeframeRefreshTimes = await store.getTimeframeRefreshTimes();

  async function loadSavedRows() {
    const savedRows = (await Promise.all(["Min5", "Min15", "Min60"].map(async (timeframe) =>
      (await store.getLatestHarsiResults(2000, timeframe)).map((row) => ({ ...row, timeframe }))
    ))).flat();
    const savedFourHourRows = (await store.getLatestVwap4hResults(2000)).map((row) => ({
      symbol: row.symbol,
      timeframe: "Min240",
      candleClose: row.close_price === null || row.close_price === undefined ? null : Number(row.close_price),
      previousCandleClose: row.previous_close_price === null || row.previous_close_price === undefined
        ? null : Number(row.previous_close_price),
      vwapDaily: row.vwap_daily === null || row.vwap_daily === undefined ? null : Number(row.vwap_daily),
      candleOpenTime: row.close_time
    }));
    if (savedRows.length || savedFourHourRows.length) {
      lastSummary = {
        eligibleContracts: Math.max(savedRows.length, savedFourHourRows.length),
        updatedContracts: Math.max(savedRows.length, savedFourHourRows.length),
        failedContracts: 0,
        historyCacheHits: 0,
        historyBackfills: 0,
        candleOpenTime: savedRows[0]?.open_time || savedFourHourRows[0]?.candleOpenTime,
        completedAt: savedRows[0]?.close_time || savedFourHourRows[0]?.candleOpenTime,
        results: [
          ...savedRows.map((row) => ({
            symbol: row.symbol,
            timeframe: row.timeframe,
            haClose: row.ha_close === null || row.ha_close === undefined ? null : Number(row.ha_close),
            vwapDaily: row.vwap_daily === null || row.vwap_daily === undefined ? null : Number(row.vwap_daily),
            candleClose: row.close_price === null || row.close_price === undefined ? null : Number(row.close_price),
            previousCandleClose: row.previous_close_price === null || row.previous_close_price === undefined
              ? null : Number(row.previous_close_price),
            candleOpenTime: row.open_time
          })),
          ...savedFourHourRows
        ]
      };
      completedAt = lastSummary.completedAt;
    } else {
      lastSummary = null;
      completedAt = null;
    }
  }

  await loadSavedRows();

  function getStatus() {
    return {
      status: activeJob,
      startedAt: null,
      finishedAt: completedAt,
      error: lastError,
      summary: lastSummary,
      progress: currentProgress,
      timeframeRefreshTimes: { ...timeframeRefreshTimes }
    };
  }

  function publish() {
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

    try {
      const requestLimiter = sharedMexcRequestLimiter;
      const dailyVwapCache = new Map();
      const progressByTimeframe = new Map();
      const sharedMexc = new MexcClient({ signal: controller.signal, requestLimiter });

      // Report preparation, load the eligible market universe, then capture
      // server time as close as possible to the candle-window calculations.
      currentProgress = { stage: "preparing", processed: 0, total: 0, remaining: 0, updated: 0, failed: 0, errors: [], errorCounts: {}, results: [] };
      publish();
      const eligibleContracts = await sharedMexc.getEligibleUsdtContracts(config.maxPrice);
      if (controller.signal.aborted) throw new DOMException("Scan was stopped.", "AbortError");
      const serverNowMs = await sharedMexc.getServerTimeMs();
      if (controller.signal.aborted) throw new DOMException("Scan was stopped.", "AbortError");
      currentProgress = {
        stage: "scanning", processed: 0, total: eligibleContracts.length,
        remaining: eligibleContracts.length, updated: 0, failed: 0, errors: [], errorCounts: {}, results: []
      };
      publish();

      const outcomes = await Promise.allSettled(timeframes.map(async (timeframe) => {
        if (controller.signal.aborted) throw new DOMException("Scan was stopped.", "AbortError");
        return runLocalHarsiScan({
          mexc: sharedMexc,
          store,
          maxPrice: config.maxPrice,
          nowMs: serverNowMs,
          eligibleContracts,
          signal: controller.signal,
          timeframe,
          workerCount: timeframes.length === 1 ? 50 : timeframes.length >= 3 ? 8 : 10,
          dailyVwapCache,
          onProgress: (progress) => {
            if (controller?.signal.aborted) return;
            progressByTimeframe.set(timeframe, progress);
            const timeframeProgress = [...progressByTimeframe.values()];
            // Both timeframes scan the same currency universe. Progress is a
            // count of distinct currencies, not timeframe-currency tasks.
            const combined = timeframeProgress.reduce((total, item) => ({
              processed: Math.max(total.processed, Number(item.processed) || 0),
              total: Math.max(total.total, Number(item.total) || 0),
              remaining: Math.max(total.remaining, Number(item.remaining) || 0),
              updated: total.updated + (Number(item.updated) || 0),
              failed: Math.max(total.failed, Number(item.failed) || 0),
              skipped: Math.max(total.skipped, Number(item.skipped) || 0),
              errors: [...total.errors, ...(item.errors || [])],
              errorCounts: Object.fromEntries([...new Set([...Object.keys(total.errorCounts), ...Object.keys(item.errorCounts || {})])]
                .map((key) => [key, (total.errorCounts[key] || 0) + (Number(item.errorCounts?.[key]) || 0)])),
              results: [...total.results, ...(item.results || [])]
            }), { processed: 0, total: 0, remaining: 0, updated: 0, failed: 0, skipped: 0, errors: [], errorCounts: {}, results: [] });
            const uniqueErrors = [...new Map(combined.errors.map((item) =>
              [String(item.timeframe) + "|" + String(item.symbol).toUpperCase() + "|" + (item.stage || "scan"), item]
            )).values()];
            currentProgress = { stage: "scanning", ...combined, errors: uniqueErrors, timeframes: [...progressByTimeframe.keys()] };
            onStatus?.(getStatus());
            if (progress.processed === 1 || progress.processed % 5 === 0 || progress.processed === progress.total) {
              void BackgroundScan.update({
                message: `پردازش ${combined.processed} از ${combined.total} ارز`,
                processed: combined.processed,
                total: combined.total
              }).catch(() => {});
            }
          }
        });
      }));
      // Every timeframe has now finished its workers and awaited its final SQLite batch.
      // Keep the UI cancellable during scanning/storage, and expose the short
      // non-cancellable finalization phase only after all selected scans resolve.
      currentProgress = currentProgress ? { ...currentProgress, stage: "finalizing", warning: null } : null;
      if (finalizationWatchdog) clearTimeout(finalizationWatchdog);
      finalizationWatchdog = setTimeout(() => {
        if (activeJob === "running" && currentProgress?.stage === "finalizing") {
          currentProgress = {
            ...currentProgress,
            warning: "تکمیل ذخیره‌سازی بیش از ۴۵ ثانیه طول کشیده است؛ برنامه هنوز منتظر پایان عملیات است."
          };
          publish();
        }
      }, 45000);
      publish();
      // Cancellation wins over finalization: do not write any successful
      // timeframe timestamp when the shared multi-timeframe operation was cancelled.
      if (controller.signal.aborted || cancelRequested) {
        throw new DOMException("Scan was stopped.", "AbortError");
      }
      const completedRefreshTimes = [];
      for (let index = 0; index < outcomes.length; index += 1) {
        const outcome = outcomes[index];
        if (outcome.status !== "fulfilled") continue;
        const completed = outcome.value;
        // A fulfilled timeframe scan with a valid candle close time is a
        // completed refresh even when individual symbols failed or were skipped.
        // Those symbols keep their own incomplete/missing HARSI state; they must
        // not prevent the timeframe-level refresh timestamp from being saved.
        const hasEligibleContracts = Number(completed.eligibleContracts) > 0;
        const hasValidCurrentCandle = Number(completed.validCurrentCandles) > 0;
        const hasPersistedCurrentResult = Number(completed.updatedContracts) > 0;
        const candleCloseTime = completed.candleCloseTime;
        if (hasEligibleContracts
            && hasValidCurrentCandle
            && hasPersistedCurrentResult
            && typeof candleCloseTime === "string"
            && Number.isFinite(Date.parse(candleCloseTime))) {
          completedRefreshTimes.push({ timeframe: timeframes[index], candleCloseTime });
        }
      }
      if (controller.signal.aborted || cancelRequested) {
        throw new DOMException("Scan was stopped.", "AbortError");
      }
      // Commit all successful timeframe timestamps in one SQLite transaction,
      // so a user cancellation cannot leave only part of a parallel refresh marked successful.
      if (completedRefreshTimes.length) {
        await store.setTimeframeRefreshTimes(completedRefreshTimes, controller.signal);
        if (controller.signal.aborted || cancelRequested) {
          throw new DOMException("Scan was stopped.", "AbortError");
        }
        for (const item of completedRefreshTimes) {
          timeframeRefreshTimes[item.timeframe] = item.candleCloseTime;
        }
        publish();
      }
      // Schedule historical cleanup only after refresh timestamps have been
      // committed. It stays in the SQLite write queue, but is not awaited
      // by the user-facing scan lifecycle and cannot hold the button in finalizing.
      for (const timeframe of timeframes) {
        void store.pruneCandleHistory(timeframe).catch((error) => {
          console.warn("Harsi background candle cleanup failed.", { timeframe, error: error?.message || String(error) });
        });
      }
      if (controller.signal.aborted) throw new DOMException("Scan was stopped.", "AbortError");
      const failedScan = outcomes.find((outcome) => outcome.status === "rejected");
      if (failedScan) throw failedScan.reason;
      const summaries = outcomes.map((outcome) => outcome.value);
      // Keep the latest saved value for every symbol/timeframe pair. A scan
      // of 15m must not discard previously saved 1h or 5m values from the UI.
      const mergedResults = new Map(
        (lastSummary?.results || []).map((item) => [`${item.timeframe}|${String(item.symbol).toUpperCase()}`, item])
      );
      for (const item of summaries.flatMap((summary) => summary.results)) {
        mergedResults.set(`${item.timeframe}|${String(item.symbol).toUpperCase()}`, item);
      }
      lastSummary = {
        // A currency selected in two timeframes is still one eligible currency.
        eligibleContracts: Math.max(0, ...summaries.map((item) => Number(item.eligibleContracts) || 0)),
        processedContracts: Math.max(0, ...summaries.map((item) =>
          (Number(item.updatedContracts) || 0) + (Number(item.failedContracts) || 0) + (Number(item.skippedContracts) || 0)
        )),
        updatedContracts: summaries.reduce((sum, item) => sum + item.updatedContracts, 0),
        failedContracts: Math.max(0, ...summaries.map((item) => Number(item.failedContracts) || 0)),
        skippedContracts: Math.max(0, ...summaries.map((item) => Number(item.skippedContracts) || 0)),
        errors: [...new Map(summaries.flatMap((item) => item.errors || []).map((item) =>
          [String(item.timeframe) + "|" + String(item.symbol).toUpperCase() + "|" + (item.stage || "scan"), item]
        )).values()].slice(0, 100),
        errorCounts: summaries.reduce((counts, item) => {
          for (const [category, count] of Object.entries(item.errorCounts || {})) {
            counts[category] = (counts[category] || 0) + (Number(count) || 0);
          }
          return counts;
        }, {}),
        completedAt: new Date().toISOString(),
        results: [...mergedResults.values()]
      };
      completedAt = lastSummary.completedAt;
      activeJob = "completed";
      lastError = null;
      currentProgress = null;
    } catch (error) {
      if (error.name === "AbortError" || controller.signal.aborted) {
        activeJob = "paused";
      } else {
        const failedDuringPreparation = currentProgress?.stage === "preparing";
        activeJob = "failed";
        if (failedDuringPreparation) {
          const technicalDetails = error?.message || String(error);
          lastError = "دریافت اطلاعات اولیه از سرورهای MEXC ناموفق بود. اتصال اینترنت و دسترسی به api.mexc.com را بررسی کنید؛ سپس دکمه «بروزرسانی» را برای تلاش مجدد بزنید.\nجزئیات فنی: " + technicalDetails;
        } else {
          lastError = error.message || String(error);
        }
        // Do not leave the UI showing a stale preparation/progress state after failure.
        currentProgress = null;
      }
    } finally {
      if (finalizationWatchdog) {
        clearTimeout(finalizationWatchdog);
        finalizationWatchdog = null;
      }
      running = false;
      controller = null;
      // Do not publish a terminal status yet. refreshNow() publishes it only
      // after the Android foreground service has fully stopped, so the UI
      // remains locked during native shutdown.
    }
  }

  // Keep the refresh operation locked until Android has processed the
  // foreground-service stop request. runScan() can finish before that native
  // lifecycle transition completes, so the next timeframe must wait here.
  let refreshInFlight = null;

  async function refreshNow(timeframes = ["Min15"]) {
    // Never queue a second refresh behind an operation whose native service
    // has not stopped yet. The caller must wait for the authoritative terminal
    // status, then reselect a timeframe if it is still stale.
    if (refreshInFlight) return getStatus();
    if (running) return getStatus();

    let releaseRefresh;
    const thisRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
    refreshInFlight = thisRefresh;
    cancelRequested = false;
    const selected = [...new Set(timeframes)].filter((value) => ["Min5", "Min15", "Min60"].includes(value));
    let serviceStarted = false;
    // Clear the previous scan progress before publishing the new starting state.
    // A stale finalizing snapshot must not make the refresh button look disabled.
    currentProgress = null;
    activeJob = "starting";
    lastError = null;
    publish();
    try {
      if (!selected.length) throw new Error("حداقل یک تایم‌فریم را انتخاب کنید.");
      // Notification permission is optional: Android can still run a foreground
      // service when notifications are denied. Never block the market scan on it.
      try {
        await BackgroundScan.requestNotificationPermission();
      } catch (permissionError) {
        console.warn("Harsi notification permission was not granted; continuing scan.", permissionError);
      }
      if (cancelRequested) {
        activeJob = "paused";
        currentProgress = null;
        publish();
        return getStatus();
      }
      await BackgroundScan.start();
      serviceStarted = true;
      if (cancelRequested) {
        activeJob = "paused";
        currentProgress = null;
        publish();
        return getStatus();
      }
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
      // Bound native shutdown and always release the JS refresh lock, even when
      // Android fails to acknowledge ACTION_STOPPED. Surface that failure rather
      // than leaving the UI permanently disabled.
      let stopError = null;
      try {
        if (serviceStarted) await BackgroundScan.stop();
      } catch (error) {
        stopError = error;
      } finally {
        if (refreshInFlight === thisRefresh) refreshInFlight = null;
        releaseRefresh();
        if (stopError) {
          activeJob = "failed";
          lastError = "توقف سرویس اسکن تأیید نشد: " + (stopError?.message || String(stopError));
          currentProgress = null;
        }
        // Publish after lock release so the UI can recover from a missed stop event.
        if (!running) publish();
      }
    }
  }

  return {
    getStatus,
    async cancelNow() {
      if (!refreshInFlight) return getStatus();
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
