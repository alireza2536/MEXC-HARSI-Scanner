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

async function startAndroidLocalAppOnce({ onStatus, getMin5TestSymbols } = {}) {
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

  let statusRevision = 0;
  let lastSummary = null;
  let lastError = null;
  let activeJob = "idle";
  let completedAt = null;
  let serverNowMs = null;
  let serverTimeObservedAtMs = null;
  // Keep the latest live progress in the authoritative status snapshot. Without
  // this, the 3-second UI poll replaces fresh progress with the previous summary.
  let currentProgress = null;
  let finalizationWatchdog = null;
  let cancelRequested = false;
  let commitStarted = false;
  // Only the persisted successful-refresh state is authoritative at startup.
  // Candle history must never be used to infer or recreate a refresh timestamp.
  let timeframeRefreshTimes = await store.getTimeframeRefreshTimes();

  async function loadSavedRows() {
    const savedRows = (await Promise.all(["Min5", "Min15", "Min60"].map(async (timeframe) =>
      (await store.getLatestHarsiResults(2000, timeframe)).map((row) => ({ ...row, timeframe }))
    ))).flat();
    const savedFourHourRows = (await store.getLatestFourHourResults(2000)).map((row) => ({
      symbol: row.symbol,
      timeframe: "Min240",
      candleClose: row.close_price === null || row.close_price === undefined ? null : Number(row.close_price),
      previousCandleClose: row.previous_close_price === null || row.previous_close_price === undefined
        ? null : Number(row.previous_close_price),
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

  const MIN5_TEST_BASELINE_FILE = "harsi_min5_incremental_baseline.json";
  const MIN5_TEST_UPDATE_FILE = "harsi_min5_incremental_update.json";
  const MIN5_TEST_METADATA_KEY = "harsiMin5IncrementalBaselineV1";
  let min5TestBaselinePromise = null;

  function readMin5TestBaselineMetadata() {
    try {
      const raw = window.localStorage.getItem(MIN5_TEST_METADATA_KEY);
      if (!raw) return null;
      const value = JSON.parse(raw);
      if (!Array.isArray(value.symbols) || value.symbols.length !== 10
          || !value.lastOpenTimeBySymbol || typeof value.lastOpenTimeBySymbol !== "object") return null;
      return value;
    } catch {
      return null;
    }
  }

  function getEstimatedServerNowMs() {
    if (!Number.isFinite(serverNowMs) || !Number.isFinite(serverTimeObservedAtMs)) return null;
    return serverNowMs + Math.max(0, Date.now() - serverTimeObservedAtMs);
  }

  async function ensureMin5TestBaseline() {
    const savedMetadata = readMin5TestBaselineMetadata();
    if (savedMetadata) return { created: false, exists: true, metadata: savedMetadata };
    if (min5TestBaselinePromise) return min5TestBaselinePromise;

    min5TestBaselinePromise = (async () => {
      const symbols = typeof getMin5TestSymbols === "function"
        ? [...new Set(getMin5TestSymbols().map((symbol) => String(symbol || "").trim()).filter(Boolean))]
        : [];
      if (symbols.length !== 10) {
        return {
          created: false,
          exists: false,
          reason: "برای ساخت فایل پایه باید دقیقاً ۱۰ ردیف اول جدول ۵ دقیقه قابل خواندن باشد؛ ابتدا جدول را بارگذاری یا یک اسکن ۵ دقیقه اجرا کنید."
        };
      }
      const estimatedServerNowMs = getEstimatedServerNowMs();
      if (!Number.isFinite(estimatedServerNowMs)) {
        return { created: false, exists: false, reason: "ساعت سرور MEXC هنوز آماده نیست؛ چند لحظه بعد دوباره تلاش کنید." };
      }
      const currentCandleOpenMs = Math.floor(estimatedServerNowMs / 300000) * 300000;
      const beforeOpenTime = new Date(currentCandleOpenMs).toISOString();
      const histories = await store.getHistoricalCandlesBatch(
        symbols, beforeOpenTime, 2323, "Min5"
      );
      const lastOpenTimeBySymbol = {};
      const candlesBySymbol = {};
      for (const symbol of symbols) {
        const candles = histories?.[symbol] || [];
        if (candles.length !== 2323) {
          throw new Error(`تاریخچه ${symbol} کامل نیست؛ ${candles.length} از ۲۳۲۳ کندل دریافت شد. فایل پایه ساخته نشد.`);
        }
        if (candles.some((candle) => !Number.isFinite(Date.parse(candle.close_time))
            || Date.parse(candle.close_time) > estimatedServerNowMs)) {
          throw new Error(`تاریخچه ${symbol} شامل کندل بسته‌نشده است؛ فایل پایه ساخته نشد.`);
        }
        for (let index = 1; index < candles.length; index += 1) {
          if (Date.parse(candles[index].open_time) - Date.parse(candles[index - 1].open_time) !== 300000) {
            throw new Error(`تاریخچه ۵ دقیقه ${symbol} پیوسته نیست؛ فایل پایه ساخته نشد.`);
          }
        }
        lastOpenTimeBySymbol[symbol] = candles[candles.length - 1].open_time;
        candlesBySymbol[symbol] = candles.map((candle) => [
          candle.open_time, candle.close_time, candle.open_price, candle.high_price,
          candle.low_price, candle.close_price, candle.volume, candle.amount
        ]);
      }

      const metadata = {
        version: 1,
        timeframe: "Min5",
        createdAt: new Date().toISOString(),
        symbols,
        lastOpenTimeBySymbol
      };
      const payload = {
        schema: "harsi-min5-incremental-baseline-v1",
        ...metadata,
        candleFields: ["open_time", "close_time", "open_price", "high_price", "low_price", "close_price", "volume", "amount"],
        candleCountPerSymbol: 2323,
        candlesBySymbol
      };
      const saveResult = await BackgroundScan.saveTextToDownloads({
        content: JSON.stringify(payload),
        fileName: MIN5_TEST_BASELINE_FILE,
        overwrite: false
      });
      if (saveResult?.alreadyExists) {
        throw new Error("فایل پایه قبلی از قبل در Downloads/Harsi وجود دارد اما اطلاعات تطبیق آن در برنامه موجود نیست؛ برای جلوگیری از مقایسه اشتباه، فایل قبلی را حذف کنید و دوباره برنامه را باز کنید.");
      }
      window.localStorage.setItem(MIN5_TEST_METADATA_KEY, JSON.stringify(metadata));
      const message = "فایل پایه ۲۳۲۳ کندلی برای ۱۰ ارز اول جدول در Downloads/Harsi ذخیره شد. اکنون می‌توانید به‌روزرسانی آزمایشی را اجرا کنید.";
      const messageElement = document.getElementById("min5TestMessage");
      if (messageElement) messageElement.textContent = message;
      console.info("[HARSI Min5 test] baseline exported", { symbols, fileName: MIN5_TEST_BASELINE_FILE });
      return { created: true, exists: true, metadata, message };
    })();

    try {
      return await min5TestBaselinePromise;
    } finally {
      min5TestBaselinePromise = null;
    }
  }

  let pendingRefreshOptions = {};

  async function refreshMin5Test() {
    let metadata = readMin5TestBaselineMetadata();
    if (!metadata) {
      const baseline = await ensureMin5TestBaseline();
      if (!baseline.exists) {
        throw new Error(baseline.reason || "فایل پایه آماده نیست؛ ابتدا یک اسکن عادی ۵ دقیقه انجام دهید.");
      }
      return {
        baselineCreated: true,
        message: baseline.message || "فایل پایه ذخیره شد. اکنون دوباره دکمه آزمایش را بزنید تا فقط همان ۱۰ ارز به‌روزرسانی شوند."
      };
    }

    let status;
    pendingRefreshOptions = { symbolSubset: metadata.symbols };
    try {
      status = await refreshNow(["Min5"]);
    } finally {
      pendingRefreshOptions = {};
    }
    const summary = status.summary || {};
    if (status.status !== "completed"
        || Number(summary.eligibleContracts) !== 10
        || Number(summary.updatedContracts) !== 10
        || Number(summary.failedContracts) !== 0
        || Number(summary.skippedContracts) !== 0) {
      throw new Error(status.error || `اسکن آزمایشی کامل نبود (موفق: ${Number(summary.updatedContracts) || 0} از ۱۰، ناموفق: ${Number(summary.failedContracts) || 0}، ردشده: ${Number(summary.skippedContracts) || 0})؛ برای جلوگیری از فایل ناقص، فایل دوم ذخیره نشد.`);
    }

    const cutoffServerNowMs = getEstimatedServerNowMs();
    if (!Number.isFinite(cutoffServerNowMs)) {
      throw new Error("زمان معتبر سرور برای تشخیص کندل‌های بسته‌شده در دسترس نیست؛ فایل دوم ذخیره نشد.");
    }
    const closedAtOrBefore = new Date(cutoffServerNowMs).toISOString();
    const clauses = metadata.symbols.map(() => "(symbol = ? AND open_time > ?)").join(" OR ");
    const queryValues = [
      ...metadata.symbols.flatMap((symbol) => [
        symbol, metadata.lastOpenTimeBySymbol[symbol]
      ]),
      closedAtOrBefore
    ];
    const result = await db.query(
      `SELECT symbol, open_time, close_time, open_price, high_price, low_price,
              close_price, volume, amount
       FROM mexc_futures_ohlcv_5m
       WHERE ((${clauses})) AND close_time <= ?
       ORDER BY symbol ASC, open_time ASC`,
      queryValues
    );
    const newCandles = result.values || [];
    const payload = {
      schema: "harsi-min5-incremental-update-v1",
      timeframe: "Min5",
      baselineCreatedAt: metadata.createdAt,
      updatedAt: new Date().toISOString(),
      symbols: metadata.symbols,
      candleFields: ["symbol", "open_time", "close_time", "open_price", "high_price", "low_price", "close_price", "volume", "amount"],
      newClosedCandles: newCandles,
      scanSummary: {
        updatedContracts: Number(status.summary?.updatedContracts) || 0,
        failedContracts: Number(status.summary?.failedContracts) || 0,
        skippedContracts: Number(status.summary?.skippedContracts) || 0
      }
    };
    await BackgroundScan.saveTextToDownloads({
      content: JSON.stringify(payload),
      fileName: MIN5_TEST_UPDATE_FILE,
      overwrite: true
    });
    const message = newCandles.length
      ? `آزمایش انجام شد؛ فقط ۱۰ ارز پردازش شدند و ${newCandles.length} کندل جدید در فایل دوم ذخیره شد.`
      : "اسکن ۱۰ ارز پایان یافت، اما هنوز کندل ۵ دقیقه‌ای جدیدی بسته نشده است. فایل دوم با فهرست خالی ذخیره شد؛ پس از بسته‌شدن کندل بعدی دوباره آزمایش کنید.";
    const messageElement = document.getElementById("min5TestMessage");
    if (messageElement) messageElement.textContent = message;
    return { updated: true, newCandles: newCandles.length, message, status };
  }

  let startupReady = false;
  let startupClockRetryTimer = null;

  // Seed the exchange-clock anchor while saved rows are loading. Defer the
  // status publish until the saved-result snapshot is ready to avoid an empty
  // initial render.
  const startupClockClient = new MexcClient({
    requestLimiter: sharedMexcRequestLimiter,
    getDeviceNetworkStatus: () => BackgroundScan.getNetworkStatus(),
    // Startup uses the same bounded offline-recovery policy as scan requests.
    networkRecoveryTimeoutMs: 60_000,
    networkProbeIntervalMs: 3_000,
    onNetworkStatus: (networkStatus) => {
      if (networkStatus === "offline") {
        lastError = "اینترنت دستگاه قطع است؛ برای دریافت ساعت سرور تا ۶۰ ثانیه منتظر اتصال مجدد می‌مانیم.";
        currentProgress = {
          stage: "network_wait",
          networkMessage: lastError
        };
      } else if (networkStatus === "online") {
        lastError = null;
        if (currentProgress?.stage === "network_wait") currentProgress = null;
      } else if (networkStatus === "timeout") {
        activeJob = "failed";
        lastError = "اینترنت دستگاه تا ۶۰ ثانیه وصل نشد؛ ساعت سرور دریافت نشد و اسکن قابل شروع نیست.";
        currentProgress = null;
      }
      if (startupReady) publish();
    }
  });
  async function syncStartupClock() {
    try {
      const serverTime = await startupClockClient.getServerTimeMs();
      serverNowMs = serverTime;
      serverTimeObservedAtMs = Date.now();
      if (startupClockRetryTimer !== null) {
        clearTimeout(startupClockRetryTimer);
        startupClockRetryTimer = null;
      }
      lastError = null;
      if (currentProgress?.stage === "network_wait") currentProgress = null;
      if (activeJob === "failed") activeJob = "idle";
      if (startupReady) publish();
    } catch (error) {
      // Do not retry forever: transport failures already receive one bounded
      // 60-second connectivity-recovery window inside MexcClient.
      console.warn("Unable to sync MEXC server time during startup.", error);
      if (error?.name === "AbortError") {
        activeJob = "paused";
        lastError = null;
      } else {
        let deviceNetworkStatus = null;
        try {
          deviceNetworkStatus = await BackgroundScan.getNetworkStatus();
        } catch (networkStatusError) {
          console.warn("Unable to read Android connectivity during startup clock retry.", networkStatusError);
        }
        if (deviceNetworkStatus?.connected === true && deviceNetworkStatus?.validated === true) {
          // Device internet is available; an MEXC endpoint timeout must not
          // lock the app. Keep waiting for the exchange clock and retry in 3s.
          activeJob = "idle";
          lastError = null;
          currentProgress = null;
          if (startupClockRetryTimer !== null) clearTimeout(startupClockRetryTimer);
          startupClockRetryTimer = setTimeout(() => {
            startupClockRetryTimer = null;
            void syncStartupClock();
          }, 3_000);
        } else {
          activeJob = "failed";
          lastError = error?.message || "دریافت ساعت سرور MEXC ناموفق بود؛ اتصال اینترنت را بررسی و برنامه را دوباره راه‌اندازی کنید.";
          currentProgress = null;
        }
      }
      if (startupReady) publish();
    }
  }
  void syncStartupClock();

  await loadSavedRows();
  startupReady = true;
  publish();
  void ensureMin5TestBaseline().catch((error) => {
    console.warn("[HARSI Min5 test] baseline export deferred", error);
  });

  function getStatus() {
    return {
      revision: statusRevision,
      status: activeJob,
      startedAt: null,
      finishedAt: completedAt,
      error: lastError,
      summary: lastSummary,
      progress: currentProgress,
      timeframeRefreshTimes: { ...timeframeRefreshTimes },
      serverNowMs,
      serverTimeObservedAtMs
    };
  }

  function publish() {
    statusRevision += 1;
    onStatus?.(getStatus());
  }

  async function runScan(timeframes, { symbolSubset = null } = {}) {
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
      const initialWorkerCount = 8;
      const minWorkerCount = 4;
      const maxWorkerCount = 30;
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
          timeframeProgress: perTimeframeProgress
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
      currentProgress = { stage: "preparing", processed: 0, total: 0, remaining: 0, updated: 0, failed: 0, errors: [], errorCounts: {}, results: [] };
      publish();
      const preparationStartedAt = Date.now();
      console.info("[Harsi startup] requesting eligible contracts");
      const marketContracts = await sharedMexc.getEligibleUsdtContracts(config.maxPrice);
      const requestedSymbols = Array.isArray(symbolSubset)
        ? new Set(symbolSubset.map((symbol) => String(symbol).toUpperCase()))
        : null;
      const eligibleContracts = requestedSymbols
        ? marketContracts.filter((contract) => requestedSymbols.has(String(contract.symbol).toUpperCase()))
        : marketContracts;
      if (requestedSymbols && eligibleContracts.length !== requestedSymbols.size) {
        const found = new Set(eligibleContracts.map((contract) => String(contract.symbol).toUpperCase()));
        const missing = [...requestedSymbols].filter((symbol) => !found.has(symbol));
        throw new Error("برخی از ۱۰ نماد آزمایشی دیگر در فهرست قراردادهای فعال MEXC نیستند: " + missing.join(", "));
      }
      console.info("[Harsi startup] eligible contracts received", {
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

      // Min15 must finish first when selected so its shared daily VWAP is
      // committed in the open transaction before Min5/Min60 read it.
      const scanOrder = [...timeframes].sort((a, b) =>
        (a === "Min15" ? 0 : a === "Min5" ? 1 : 2) - (b === "Min15" ? 0 : b === "Min5" ? 1 : 2)
      );
      const outcomes = [];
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
            historyBackfills: value.historyBackfills || 0,
            scanTimingMetrics: value.timingMetrics || null,
            requestMetrics: metricsBeforeTimeframe && metricsAfterTimeframe
              ? (() => {
                const cumulativeMetricKeys = [
                  "requestAttempts",
                  "successfulRequests",
                  "failedAttempts",
                  "rateLimitResponses",
                  "responseTimeTotalMs",
                  "limiterWaitTotalMs",
                  "limiterWaitCount",
                  "globalQueueWaitTotalMs",
                  "globalQueueWaitCount",
                  "endpointPacingWaitTotalMs",
                  "endpointPacingWaitCount",
                  "cooldownWaitTotalMs",
                  "cooldownWaitCount",
                  "unattributedWaitTotalMs",
                  "unattributedWaitCount",
                  "cooldownEvents"
                ];
                const delta = Object.fromEntries(cumulativeMetricKeys.map((key) => [
                  key,
                  Number(((metricsAfterTimeframe[key] || 0) - (metricsBeforeTimeframe[key] || 0)).toFixed(1))
                ]));
                const categoryKeys = new Set([
                  ...Object.keys(metricsBeforeTimeframe.failureCategories || {}),
                  ...Object.keys(metricsAfterTimeframe.failureCategories || {})
                ]);
                const failureCategories = Object.fromEntries([...categoryKeys].map((key) => [
                  key,
                  Math.max(0, (metricsAfterTimeframe.failureCategories?.[key] || 0)
                    - (metricsBeforeTimeframe.failureCategories?.[key] || 0))
                ]).filter(([, count]) => count > 0));
                const failureSamples = (metricsAfterTimeframe.failureSamples || [])
                  .filter((sample) => Number(sample.timestamp) >= timeframeStartedAt)
                  .slice(-8);
                const responseCount = delta.successfulRequests + delta.failedAttempts;
                return {
                  ...delta,
                  failureCategories,
                  failureSamples,
                  responseTimeAverageMs: responseCount > 0
                    ? Number((delta.responseTimeTotalMs / responseCount).toFixed(1))
                    : 0,
                  responseTimeMaxMs: metricsAfterTimeframe.responseTimeMaxMs,
                  limiterWaitMaxMs: metricsAfterTimeframe.limiterWaitMaxMs,
                  currentGlobalSpacingMs: metricsAfterTimeframe.currentGlobalSpacingMs
                };
              })()
              : null
          }));
        } catch (reason) {
          outcomes.push({ status: "rejected", reason });
          console.info("[Harsi performance] timeframe failed", JSON.stringify({
            timeframe,
            durationMs: Date.now() - timeframeStartedAt,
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
        serverNowIso: new Date(serverNowMs).toISOString()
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

      // Min5 does not read daily VWAP per symbol during scanning. After
      // commit, retrieve the saved values with one indexed bulk JOIN so the
      // Cross Up / Cross Down filter still works even when enabled later.
      const min5Summary = summaries.find((summary) => summary.timeframe === "Min5");
      if (min5Summary) {
        try {
          const utcDate = new Date(serverNowMs).toISOString().slice(0, 10);
          const savedMin5Rows = await store.getLatestHarsiResults(2000, "Min5", utcDate);
          const dailyVwapBySymbol = new Map((savedMin5Rows || []).map((row) => [
            String(row.symbol).toUpperCase(),
            row.vwap_daily === null || row.vwap_daily === undefined ? null : Number(row.vwap_daily)
          ]));
          min5Summary.results = min5Summary.results.map((item) => ({
            ...item,
            vwapDaily: dailyVwapBySymbol.get(String(item.symbol).toUpperCase()) ?? null
          }));
        } catch (error) {
          console.warn("[Harsi VWAP] bulk Min5 result lookup failed", error);
          min5Summary.results = min5Summary.results.map((item) => ({ ...item, vwapDaily: null }));
        }
      }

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
        scanLifecycleTotalMs,
        scanTimingMetrics: summaries.map((summary) => ({
          timeframe: summary.timeframe,
          ...(summary.timingMetrics || {})
        })),
        finalizationTimingMetrics: finalizationResult.timingMetrics,
        results: [...mergedResults.values()]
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
        activeJob = "failed";
        lastError = "بازگردانی تراکنش SQLite ناموفق بود: " + (rollbackError?.message || String(rollbackError));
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
    const options = pendingRefreshOptions;
    pendingRefreshOptions = {};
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
    cancelRequested = false;
    commitStarted = false;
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
      if (!Number.isFinite(serverNowMs) || serverNowMs <= 0) {
        throw new Error("ساعت سرور MEXC هنوز دریافت نشده است؛ تا دریافت ساعت معتبر، اسکن شروع نمی‌شود.");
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
      await runScan(selected, options);
      if (!readMin5TestBaselineMetadata() && !options.symbolSubset) {
        await loadSavedRows();
        publish();
        await ensureMin5TestBaseline().catch((error) => {
          console.warn("[HARSI Min5 test] baseline export deferred after scan", error);
        });
      }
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
    refreshNow,
    refreshMin5Test
  };
}

if (Capacitor.isNativePlatform()) {
  window.localHarsiReady = startAndroidLocalApp({
    onStatus: (job) => window.localHarsiRender?.(job),
    getMin5TestSymbols: () => window.localHarsiGetVisibleSymbols?.() || []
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
