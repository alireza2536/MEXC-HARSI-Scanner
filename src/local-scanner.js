import { calculateHarsiForOrderedCandle, HARSI_LENGTH } from "./harsi.js";
import { getLiveCandleWindow } from "./live-candle-window.js";
import {
  getMissingCandleRanges,
  hasCompleteCandleWindow,
  hasValidCandleOhlc,
  mergeCandleHistory,
  splitCandleRangeIntoChunks
} from "./candle-history-cache.js";
import { aggregateRollingFourHourCandles, calculateDailyVwap, calculateDailyVwapBatch } from "./vwap.js";

export async function getSharedDailyVwap({ mexc, symbol, serverNowMs, nowSeconds, cache = new Map(), cachedCandles = null, timingMetrics = null }) {
  const utcDayStart = new Date(serverNowMs);
  utcDayStart.setUTCHours(0, 0, 0, 0);
  const utcDate = utcDayStart.toISOString().slice(0, 10);
  const dayStartSeconds = Math.floor(utcDayStart.getTime() / 1000);
  const effectiveNowSeconds = Number.isFinite(nowSeconds)
    ? nowSeconds
    : Math.floor(serverNowMs / 1000);
  // MEXC timestamps 15m candles by their open time. At 12:30 UTC,
  // 12:15 is the latest fully closed candle; 12:30 is still forming.
  const lastClosed15mOpen = Math.floor(effectiveNowSeconds / 900) * 900 - 900;
  const cacheKey = `${symbol}|${utcDate}`;

  if (!cache.has(cacheKey)) {
    const request = (async () => {
      // Before 00:15 UTC, no 15m candle from the current UTC day is closed.
      if (lastClosed15mOpen < dayStartSeconds) {
        return { utc_date: utcDate, vwap_daily: null, daily_candle_count: 0 };
      }

      // Reuse the already loaded 15m history only when every expected closed
      // candle for the UTC day is present and valid. Otherwise fall back to
      // the dedicated daily request so a gap can never silently skew VWAP.
      const expectedCount = Math.floor((lastClosed15mOpen - dayStartSeconds) / 900) + 1;
      const dayStartMs = dayStartSeconds * 1000;
      const intervalMs = 900000;
      // The 15m history is normally chronological, but place candles by their
      // expected slot so gaps, duplicates, and out-of-order rows are handled
      // without building temporary Sets or filtered arrays.
      const dayCandles = new Array(expectedCount);
      let cachedDayCount = 0;
      let completeCachedDay = Array.isArray(cachedCandles);
      if (completeCachedDay) {
        for (const candle of cachedCandles) {
          const openTime = Date.parse(candle?.open_time);
          if (!Number.isFinite(openTime)
              || openTime < dayStartMs
              || openTime > lastClosed15mOpen * 1000) continue;

          const offset = openTime - dayStartMs;
          if (offset % intervalMs !== 0) {
            completeCachedDay = false;
            break;
          }
          const index = offset / intervalMs;
          if (dayCandles[index] !== undefined) {
            completeCachedDay = false;
            break;
          }
          dayCandles[index] = candle;
          cachedDayCount += 1;
        }
      }
      completeCachedDay = completeCachedDay && cachedDayCount === expectedCount;
      if (completeCachedDay) {
        for (let index = 0; index < expectedCount; index += 1) {
          if (!dayCandles[index] || !hasValidCandleOhlc(dayCandles[index])) {
            completeCachedDay = false;
            break;
          }
        }
      }

      if (completeCachedDay) {
        return { utc_date: utcDate, ...calculateDailyVwap(dayCandles, serverNowMs) };
      }

      const requestStartedAt = scanTimer();
      let response;
      try {
        response = await mexc.getCandles(
          symbol,
          "Min15",
          dayStartSeconds,
          lastClosed15mOpen
        );
      } finally {
        addScanTiming(timingMetrics, "mexcCandleRequestMs", scanTimer() - requestStartedAt);
      }
      // Apply the closed-candle cutoff locally too, even if the API returns
      // a forming candle despite the requested end timestamp.
      const closedCandles = response.filter((candle) => {
        const openTime = Date.parse(candle?.open_time);
        return Number.isFinite(openTime)
          && openTime >= dayStartSeconds * 1000
          && openTime <= lastClosed15mOpen * 1000;
      });
      return { utc_date: utcDate, ...calculateDailyVwap(closedCandles, serverNowMs) };
    })();
    cache.set(cacheKey, request);
    request.catch(() => {
      if (cache.get(cacheKey) === request) cache.delete(cacheKey);
    });
  }
  return cache.get(cacheKey);
}

const TIMEFRAME_SECONDS = Object.freeze({ Min5: 300, Min15: 900, Min60: 3600 });
const HISTORY_CANDLES = 2323;
// RSI(210) needs 210 price changes, so 211 consecutive closed candles.
const MIN_HARSI_HISTORY_CANDLES = HARSI_LENGTH + 1;
const PERSISTENCE_BATCH_SIZE = 50;

class IncompleteCandleHistoryError extends Error {
  constructor(expected, received, rollingWindowInvalid = false) {
    super(`History is incomplete or non-consecutive: expected at least ${expected} consecutive closed candles for HARSI, received ${received} valid candles`);
    this.name = "IncompleteCandleHistoryError";
    this.code = "INCOMPLETE_CANDLE_HISTORY";
    this.rollingWindowInvalid = rollingWindowInvalid;
  }
}

export function getConsecutiveCandleTail(candles, expectedLastOpenTime, intervalMs) {
  if (!Array.isArray(candles) || candles.length === 0) return [];

  // mergeCandleHistory normally supplies valid, chronological rows. Verify
  // that invariant once, then avoid allocating, filtering, and sorting a copy.
  let previousTime = -Infinity;
  let lastOpenTime = -Infinity;
  let consecutiveTailStart = 0;
  let alreadyOrderedAndValid = true;
  for (let index = 0; index < candles.length; index += 1) {
    const candle = candles[index];
    const openTime = Date.parse(candle?.open_time);
    if (!Number.isFinite(openTime) || openTime <= previousTime || !hasValidCandleOhlc(candle)) {
      alreadyOrderedAndValid = false;
      break;
    }
    if (index > 0 && openTime - previousTime !== intervalMs) {
      consecutiveTailStart = index;
    }
    previousTime = openTime;
    lastOpenTime = openTime;
  }

  // On the normal chronological path, the validation pass also identifies
  // the latest uninterrupted tail. Avoid parsing timestamps a second time.
  if (alreadyOrderedAndValid) {
    if (lastOpenTime !== expectedLastOpenTime) return [];
    return candles.slice(consecutiveTailStart);
  }

  const ordered = [...candles]
    .filter((candle) => Number.isFinite(Date.parse(candle.open_time)) && hasValidCandleOhlc(candle))
    .sort((left, right) => Date.parse(left.open_time) - Date.parse(right.open_time));
  if (ordered.length === 0) return [];

  let startIndex = ordered.length - 1;
  if (Date.parse(ordered[startIndex].open_time) !== expectedLastOpenTime) return [];

  while (startIndex > 0) {
    const currentTime = Date.parse(ordered[startIndex].open_time);
    const previousTime = Date.parse(ordered[startIndex - 1].open_time);
    if (currentTime - previousTime !== intervalMs) break;
    startIndex -= 1;
  }
  return ordered.slice(startIndex);
}

function log(event, details = {}) {
  console.info(JSON.stringify({ at: new Date().toISOString(), event, ...details }));
}

function classifyScanError(error) {
  const message = String(error?.message || error || "Unknown error");
  const code = String(error?.code || "");
  if (code === "INCOMPLETE_CANDLE_HISTORY") return "insufficient_history";
  if (/HTTP\s*(?:429|510)|rate.?limit|too many requests|频率/i.test(message)) return "mexc_limit";
  if (/timed?\s*out|timeout|ETIMEDOUT/i.test(message)) return "timeout";
  if (/network|fetch failed|failed to fetch|ECONN|ENOTFOUND|socket|internet/i.test(message)) return "network";
  if (/INCOMPLETE_CANDLE_HISTORY|INVALID_ROLLING_4H_WINDOW|did not return|not ready|OHLC|invalid response/i.test(code + " " + message)) return "invalid_data";
  if (/database|sqlite|SQLITE|storage|persist/i.test(message)) return "storage";
  if (/MEXC (?:HTTP|API)|request failed/i.test(message)) return "mexc_api";
  return "other";
}

const HISTORICAL_READ_BATCH_SIZE = 50;

function addScanTiming(metrics, key, elapsedMs, count = 1) {
  if (!metrics) return;
  metrics[key] = (metrics[key] || 0) + elapsedMs;
  const countKey = `${key}Count`;
  metrics[countKey] = (metrics[countKey] || 0) + count;
}

function addScanCount(metrics, key, count = 1) {
  if (!metrics || !Number.isFinite(count) || count <= 0) return;
  metrics[key] = (metrics[key] || 0) + count;
}

function scanTimer() { return Date.now(); }

// Retry only transient transport/timeout, malformed-JSON, and server failures.
// Walk wrapped causes because direct/proxy fallback errors preserve the
// underlying transport error in error.cause.
function isRetryableHistoryRequestError(error) {
  const seen = new Set();
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current.code === "MEXC_ATTEMPT_BUDGET_EXHAUSTED") return false;
    if (current.retryableMexcResponse === true) return true;
    const status = Number(current.httpStatus);
    if (Number.isInteger(status) && status >= 500 && status <= 599) return true;
    if (current.name === "TimeoutError") return true;
    if (current.name === "AbortError") return false;
    const message = String(current.message || "");
    // A confirmed device-offline/shared-pause error belongs to the scan-wide
    // connectivity recovery path; retrying individual symbols would delay the
    // required cancellation and SQLite rollback.
    if (/device is offline|device offline|aborted by shared network pause|internet .*disconnected/i.test(message)) {
      return false;
    }
    if (/\bMEXC HTTP 5\d\d\b/i.test(message)
        || /timed?\s*out|timeout|ETIMEDOUT|signal timed out/i.test(message)
        || /failed to fetch|network request failed|load failed|ECONN(?:RESET|REFUSED|ABORTED)?|ENOTFOUND|EAI_AGAIN|socket hang up|network error/i.test(message)) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

// Coalesce the active workers' history reads into bounded multi-symbol queries.
// Each returned symbol keeps its own latest N candles; groups never mix histories.
export function createHistoricalCandleBatchLoader(store, beforeOpenTime, limit = HISTORY_CANDLES, timeframe = "Min15", timingMetrics = null) {
  const pending = [];
  let scheduled = false;

  async function flush() {
    scheduled = false;
    const requests = pending.splice(0);
    for (let offset = 0; offset < requests.length; offset += HISTORICAL_READ_BATCH_SIZE) {
      const group = requests.slice(offset, offset + HISTORICAL_READ_BATCH_SIZE);
      const symbols = group.map((request) => request.symbol);
      try {
        let histories;
        if (typeof store.getHistoricalCandlesBatch === "function") {
          const readStartedAt = scanTimer();
          try {
            histories = await store.getHistoricalCandlesBatch(
              symbols, beforeOpenTime, limit, timeframe
            );
          } finally {
            addScanTiming(timingMetrics, "sqliteHistoryReadMs", scanTimer() - readStartedAt, symbols.length);
          }
        } else {
          histories = Object.create(null);
          const readStartedAt = scanTimer();
          try {
            const values = await Promise.all(symbols.map((symbol) =>
              store.getHistoricalCandles(symbol, beforeOpenTime, limit, timeframe)
            ));
            for (let index = 0; index < symbols.length; index += 1) {
              histories[symbols[index]] = values[index];
            }
          } finally {
            addScanTiming(timingMetrics, "sqliteHistoryReadMs", scanTimer() - readStartedAt, symbols.length);
          }
        }
        for (const request of group) {
          request.resolve(histories?.[request.symbol] || []);
        }
      } catch (error) {
        for (const request of group) request.reject(error);
      }
    }
  }

  return (symbol) => new Promise((resolve, reject) => {
    pending.push({ symbol, resolve, reject });
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => { void flush(); });
    }
  });
}

export async function getLocalHistoricalCandles(store, mexc, symbol, currentOpen, signal, timeframe, candleSeconds, historicalLoader = null, timingMetrics = null) {
  if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
  const cached = historicalLoader
    ? await historicalLoader(symbol)
    : await store.getHistoricalCandles(
      symbol,
      new Date(currentOpen * 1000).toISOString(),
      HISTORY_CANDLES,
      timeframe
    );
  if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
  const intervalMs = candleSeconds * 1000;
  const expectedStartOpen = (currentOpen - HISTORY_CANDLES * candleSeconds) * 1000;
  const expectedLastOpen = (currentOpen - candleSeconds) * 1000;

  if (hasCompleteCandleWindow(cached, HISTORY_CANDLES, expectedLastOpen, intervalMs)) {
    addScanCount(timingMetrics, "historyExpectedCandles", HISTORY_CANDLES);
    addScanCount(timingMetrics, "historyCachedCandles", HISTORY_CANDLES);
    addScanCount(timingMetrics, "historyCompleteCacheSymbols");
    return { candles: cached, cacheHit: true };
  }

  // Backfill only absent open times; never redownload candles already in SQLite.
  const missingRanges = getMissingCandleRanges(
    cached,
    expectedStartOpen,
    HISTORY_CANDLES,
    intervalMs
  );
  const missingCandleCount = missingRanges.reduce((sum, range) =>
    sum + Math.floor((range.endOpenTime - range.startOpenTime) / intervalMs) + 1, 0);
  const cachedExpectedCount = HISTORY_CANDLES - missingCandleCount;
  addScanCount(timingMetrics, "historyExpectedCandles", HISTORY_CANDLES);
  addScanCount(timingMetrics, "historyCachedCandles", cachedExpectedCount);
  addScanCount(timingMetrics, "historyMissingCandles", missingCandleCount);
  addScanCount(timingMetrics, "historyMissingRanges", missingRanges.length);
  if (cachedExpectedCount === 0) addScanCount(timingMetrics, "historyEmptyCacheSymbols");
  else addScanCount(timingMetrics, "historyPartialCacheSymbols");
  const downloaded = [];
  let historyRequestMade = false;
  let symbolHistoryRequestCount = 0;

  // MEXC allows up to 2000 candles per kline request. Keep every
  // chunk aligned to candle opens so adjacent chunks neither overlap nor gap.
  for (const range of missingRanges) {
    const chunks = splitCandleRangeIntoChunks(
      range.startOpenTime,
      range.endOpenTime,
      intervalMs
    );
    for (const chunk of chunks) {
      let chunkStartOpen = chunk.startOpenTime;
      const chunkEndOpen = chunk.endOpenTime;
      if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
      const startSeconds = Math.floor(chunkStartOpen / 1000);
      const endSeconds = Math.floor((chunkEndOpen + intervalMs - 1000) / 1000);
      const expectedChunkCount = Math.floor((chunkEndOpen - chunkStartOpen) / intervalMs) + 1;
      let chunkCandles = [];
      // One shared budget spans the scanner's retries and MexcClient's retries,
      // including a possible direct/proxy fallback. Each missing range is capped
      // at three actual HTTP attempts in total.
      const requestBudget = { remaining: 3, used: 0 };
      let accountedNetworkAttempts = 0;
      for (let attempt = 0; attempt < 3 && requestBudget.remaining > 0; attempt += 1) {
        if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
        const missing = getMissingCandleRanges(
          chunkCandles, chunkStartOpen, expectedChunkCount, intervalMs
        );
        if (missing.length === 0) break;
        if (attempt > 0) addScanCount(timingMetrics, "historyRetryAttempts");
        let invalidResponse = false;
        for (const missingRange of missing) {
          const retryStartSeconds = Math.floor(missingRange.startOpenTime / 1000);
          const retryEndSeconds = Math.floor((missingRange.endOpenTime + intervalMs - 1000) / 1000);
          try {
            historyRequestMade = true;
            symbolHistoryRequestCount += 1;
            addScanCount(timingMetrics, "historyMexcRequests");
            if (symbolHistoryRequestCount === 1) {
              addScanCount(timingMetrics, "historySymbolsWithMexcRequest");
            }
            if (timingMetrics) {
              timingMetrics.historyMaxRequestsPerSymbol = Math.max(
                timingMetrics.historyMaxRequestsPerSymbol || 0,
                symbolHistoryRequestCount
              );
            }
            const requestStartedAt = scanTimer();
            let response;
            try {
              response = await mexc.getCandles(
                symbol, timeframe, retryStartSeconds, retryEndSeconds,
                { attemptBudget: requestBudget }
              );
            } catch (error) {
              addScanCount(timingMetrics, "historyMexcRequestFailures");
              throw error;
            } finally {
              addScanTiming(timingMetrics, "mexcCandleRequestMs", scanTimer() - requestStartedAt);
              const networkAttempts = Math.max(0, (Number(requestBudget.used) || 0) - accountedNetworkAttempts);
              if (networkAttempts > 0) {
                addScanCount(timingMetrics, "historyMexcNetworkAttempts", networkAttempts);
                timingMetrics.historyMaxNetworkAttemptsPerChunk = Math.max(
                  timingMetrics.historyMaxNetworkAttemptsPerChunk || 0,
                  requestBudget.used
                );
                accountedNetworkAttempts = requestBudget.used;
              }
            }
            if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
            const validResponseCandles = response.filter((candle) => {
              const openTime = Date.parse(candle.open_time);
              return openTime >= chunkStartOpen && openTime <= chunkEndOpen
                && hasValidCandleOhlc(candle);
            });
            addScanCount(timingMetrics, "historyDownloadedCandles", validResponseCandles.length);
            chunkCandles = mergeCandleHistory(chunkCandles, validResponseCandles, expectedChunkCount);
          } catch (error) {
            if (signal?.aborted || error?.name === "AbortError") throw error;
            if (isRetryableHistoryRequestError(error)) {
              const retryScheduled = attempt < 2 && requestBudget.remaining > 0;
              if (retryScheduled) {
                addScanCount(timingMetrics, "historyMexcRequestRetryAttempts");
              }
              log(retryScheduled ? "candle_history_request_retry" : "candle_history_request_failed", {
                symbol,
                timeframe,
                attempt: attempt + 1,
                maxAttempts: 3,
                retryScheduled,
                chunkStartOpenTime: chunkStartOpen,
                chunkEndOpenTime: chunkEndOpen,
                missingStartOpenTime: missingRange.startOpenTime,
                missingEndOpenTime: missingRange.endOpenTime,
                httpStatus: Number.isFinite(Number(error?.httpStatus)) ? Number(error.httpStatus) : null,
                errorName: error?.name || "Error",
                error: error?.message || String(error)
              });
              // The next bounded chunk attempt recomputes missing ranges from
              // candles already received, so successful ranges are never
              // downloaded again.
              if (requestBudget.remaining <= 0) break;
              continue;
            }
            if (!/invalid|malformed|non-numeric|missing .*candle|OHLC/i.test(String(error?.message || ""))) throw error;
            invalidResponse = true;
            log("invalid_candle_history_response", {
              symbol, timeframe, attempt: attempt + 1, error: error.message
            });
            break;
          }
        }
        if (invalidResponse) break;
        const stillMissing = getMissingCandleRanges(
          chunkCandles, chunkStartOpen, expectedChunkCount, intervalMs
        );
        if (stillMissing.length > 0 && attempt < 2) {
          log("candle_history_retry", {
            symbol, timeframe, attempt: attempt + 1, missingCandles: stillMissing
              .reduce((sum, range) => sum + Math.floor((range.endOpenTime - range.startOpenTime) / intervalMs) + 1, 0)
          });
        }
      }
      downloaded.push(...chunkCandles);
    }
  }

  const merged = mergeCandleHistory(cached, downloaded, HISTORY_CANDLES);
  const remainingMissingRanges = getMissingCandleRanges(
    merged, expectedStartOpen, HISTORY_CANDLES, intervalMs
  );
  const remainingMissingCandleCount = remainingMissingRanges.reduce((sum, range) =>
    sum + Math.floor((range.endOpenTime - range.startOpenTime) / intervalMs) + 1, 0);
  const cachedOpenTimes = new Set(cached.map((candle) => candle.open_time));
  const newCandles = merged.filter((candle) => !cachedOpenTimes.has(candle.open_time));
  if (timingMetrics) {
    timingMetrics.historyUniqueDownloadedCandles =
      (timingMetrics.historyUniqueDownloadedCandles || 0) + newCandles.length;
    timingMetrics.historyRemainingMissingCandles =
      (timingMetrics.historyRemainingMissingCandles || 0) + remainingMissingCandleCount;
    timingMetrics.historyRemainingMissingRanges =
      (timingMetrics.historyRemainingMissingRanges || 0) + remainingMissingRanges.length;
    if (remainingMissingCandleCount > 0) {
      timingMetrics.historySymbolsWithRemainingMissingCandles =
        (timingMetrics.historySymbolsWithRemainingMissingCandles || 0) + 1;
    }
  }
  // A full 2323-candle warmup is used to closely match TradingView; HARSI RSI(210) requires
  // 211 consecutive closed candles (210 price changes). Use the latest uninterrupted run.
  const consecutiveHistory = getConsecutiveCandleTail(merged, expectedLastOpen, intervalMs);
  if (consecutiveHistory.length < MIN_HARSI_HISTORY_CANDLES) {
    addScanCount(timingMetrics, "historyIncompleteSymbols");
    const latestEight = consecutiveHistory.slice(-8);
    const rollingWindowInvalid = timeframe === "Min60" && (
      !hasCompleteCandleWindow(latestEight, 8, expectedLastOpen, intervalMs)
      || aggregateRollingFourHourCandles(latestEight).length !== 2
    );
    throw new IncompleteCandleHistoryError(
      MIN_HARSI_HISTORY_CANDLES,
      consecutiveHistory.length,
      rollingWindowInvalid
    );
  }

  if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");

  // Newly downloaded history is returned with its symbol's pending batch and
  // written inside the scan-wide SQLite transaction. It remains uncommitted
  // until the full scan succeeds, so cancellation or failure rolls it back.
  return { candles: consecutiveHistory, newCandles, cacheHit: !historyRequestMade };
}

/**
 * Local scanner. The Android caller owns scan lifecycle and keeps a native
 * foreground service active for the duration of each user-started scan.
 */
export async function runLocalHarsiScan({ mexc, store, maxPrice, nowMs, eligibleContracts: suppliedContracts, onProgress, signal, timeframe = "Min15", workerCount = 5, minWorkerCount = 1, maxWorkerCount = 50, dailyVwapCache = new Map(), workerController = null, getRequestMetrics = null, onFatalError = null } = {}) {
  if (!mexc || !store) throw new TypeError("MEXC client and local store are required.");
  if (!Number.isFinite(maxPrice) || maxPrice <= 0) {
    throw new TypeError("The current scanner maxPrice setting must be provided.");
  }
  if (typeof mexc.getServerTimeMs !== "function"
      || typeof mexc.getEligibleUsdtContracts !== "function"
      || typeof mexc.getCandles !== "function") {
    throw new TypeError("The MEXC client does not implement the scanner interface.");
  }

  const candleSeconds = TIMEFRAME_SECONDS[timeframe];
  if (!candleSeconds) throw new TypeError(`Unsupported timeframe: ${timeframe}`);

  const timingMetrics = {
    startedAt: scanTimer(),
    historyUniqueDownloadedCandles: 0,
    historyRemainingMissingCandles: 0,
    historyRemainingMissingRanges: 0,
    historySymbolsWithRemainingMissingCandles: 0
  };
  const throwIfAborted = () => {
    if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
  };
  throwIfAborted();
  const sqliteInitializeStartedAt = scanTimer();
  try {
    await store.initialize();
  } finally {
    addScanTiming(timingMetrics, "sqliteInitializeMs", scanTimer() - sqliteInitializeStartedAt);
  }
  throwIfAborted();

  const serverTimeStartedAt = scanTimer();
  const serverNowMs = Number.isFinite(nowMs) ? nowMs : await mexc.getServerTimeMs();
  addScanTiming(timingMetrics, "mexcServerTimeMs", scanTimer() - serverTimeStartedAt);
  throwIfAborted();
  const pruneStartedAt = scanTimer();
  try {
    await store.pruneExpiredHarsi(new Date(serverNowMs), timeframe, signal);
  } finally {
    addScanTiming(timingMetrics, "sqliteHarsiPruneMs", scanTimer() - pruneStartedAt);
  }
  throwIfAborted();
  const liveWindow = getLiveCandleWindow(serverNowMs, timeframe, HISTORY_CANDLES);
  const { nowSeconds, currentOpen, candleCloseTime } = liveWindow;
  const contractsStartedAt = scanTimer();
  const contracts = Array.isArray(suppliedContracts)
    ? suppliedContracts
    : await mexc.getEligibleUsdtContracts(maxPrice);
  addScanTiming(timingMetrics, "mexcContractListMs", scanTimer() - contractsStartedAt);
  throwIfAborted();

  log("local_scan_started", {
    timeframe,
    eligibleContracts: contracts.length,
    historicalCandles: HISTORY_CANDLES,
    minimumHarsiHistoryCandles: MIN_HARSI_HISTORY_CANDLES,
    currentCandleOpen: currentOpen
  });

  const historicalLoader = createHistoricalCandleBatchLoader(
    store,
    new Date(currentOpen * 1000).toISOString(),
    HISTORY_CANDLES,
    timeframe,
    timingMetrics
  );

  let nextIndex = 0;
  let historyCacheHits = 0;
  let historyBackfills = 0;
  let failedContracts = 0;
  let skippedContracts = 0;
  let updatedContracts = 0;
  let processedContracts = 0;
  let validCurrentCandles = 0;
  const errors = [];

  const errorCounts = Object.create(null);
  // Progress snapshots change only when a new error is recorded. Reusing
  // immutable snapshots avoids copying these collections for every symbol.
  let progressErrorsSnapshot = Object.freeze([]);
  let progressErrorCountsSnapshot = Object.freeze({});
  function recordError(symbol, error, stage = "scan") {
    const message = String(error?.message || error || "Unknown error");
    const category = stage === "storage" ? "storage" : classifyScanError(error);
    errorCounts[category] = (errorCounts[category] || 0) + 1;
    if (errors.length < 100) {
      errors.push({ symbol, timeframe, category, message, stage });
      progressErrorsSnapshot = Object.freeze(
        errors.map((item) => Object.freeze({ ...item }))
      );
    }
    progressErrorCountsSnapshot = Object.freeze({ ...errorCounts });
  }
  const pending = [];
  const results = [];
  // Keep only today's closed 15m candle references until every symbol has
  // completed its main fetch/scan phase; VWAP is calculated in one later pass.
  const dailyVwapCandlesBySymbol = timeframe === "Min15" ? new Map() : null;
  // Retain only the newest eight closed hourly candles per successful symbol;
  // rolling 4h aggregation and SQLite writes happen once after all workers finish.
  const rollingFourHourCandlesBySymbol = timeframe === "Min60" ? new Map() : null;
  const rollingFourHourInvalidSymbols = timeframe === "Min60" ? new Set() : null;
  let persistQueue = Promise.resolve();
  let persistenceError = null;

  const requestedMinWorkers = Math.max(1, Math.floor(Number(minWorkerCount) || 1));
  const requestedMaxWorkers = Math.max(requestedMinWorkers, Math.min(50, Math.floor(Number(maxWorkerCount) || 50)));
  const concurrency = Math.max(
    requestedMinWorkers,
    Math.min(requestedMaxWorkers, Math.floor(Number(workerCount) || requestedMinWorkers))
  );
  let targetConcurrency = workerController?.getWorkerCount?.() ?? concurrency;
  const workerWaiters = new Set();
  function wakeWorkers() {
    for (const resolve of workerWaiters) resolve();
    workerWaiters.clear();
  }

  // Only newly persisted rows are sent to the live UI. The full results
  // array is retained for the final summary, not recopied on every symbol.
  const pendingProgressResults = [];
  function publishProgress(symbol, stage = "scanning") {
    onProgress?.({
      stage,
      processed: processedContracts,
      total: contracts.length,
      remaining: Math.max(0, contracts.length - processedContracts),
      updated: updatedContracts,
      failed: failedContracts,
      skipped: skippedContracts,
      errors: progressErrorsSnapshot,
      errorCounts: progressErrorCountsSnapshot,
      symbol,
      resultsDelta: pendingProgressResults.splice(0)
    });
  }

  function queuePersistence(batch) {
    const queuedAt = scanTimer();
    persistQueue = persistQueue.then(async () => {
      addScanTiming(timingMetrics, "sqlitePersistenceQueueWaitMs", scanTimer() - queuedAt);
      if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
      if (persistenceError) throw persistenceError;
      try {
        const persistenceStartedAt = scanTimer();
        try {
          await store.persistCurrentBatch(batch, timeframe, signal);
        } finally {
          addScanTiming(timingMetrics, "sqlitePersistenceMs", scanTimer() - persistenceStartedAt, batch.length);
        }
        if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
        updatedContracts += batch.length;
        for (const item of batch) {
          results.push({
            timeframe,
            symbol: item.contract.symbol,
            lastPrice: item.contract.lastPrice,
            candleClose: item.current.close_price,
            previousCandleClose: item.previous.close_price,
            haClose: item.currentHarsi?.ha_close ?? null,
            ...(timeframe === "Min15" ? { vwapDaily: null } : {}),
            candleOpenTime: item.current.open_time
          });
          if (timeframe !== "Min5") pendingProgressResults.push(results[results.length - 1]);
        }
      } catch (error) {
        if (signal?.aborted || error?.name === "AbortError") throw error;
        const failure = new Error("SQLite batch persistence failed: " + (error?.message || String(error)), { cause: error });
        failure.scanPersistenceFailure = true;
        persistenceError = failure;
        wakeWorkers();
        throw failure;
      }
    });
    return persistQueue;
  }

  // Publish the known market-universe size before the first candle request.
  // This keeps the UI from appearing frozen at 0/0 during initial processing.
  publishProgress(null);

  async function worker(workerIndex) {
    while (true) {
      // A worker above the adaptive concurrency target may wait only while
      // unclaimed contracts remain. Otherwise it can sleep forever after the
      // last contract has been assigned, keeping Promise.all from finalizing.
      while (workerIndex >= targetConcurrency
          && !signal?.aborted
          && !persistenceError
          && nextIndex < contracts.length) {
        await new Promise((resolve) => workerWaiters.add(resolve));
      }
      if (signal?.aborted || persistenceError) return;
      const index = nextIndex++;
      if (index >= contracts.length) return;
      // Wake parked workers when the final contract is claimed so they can
      // observe the exhausted queue and exit, allowing scan finalization.
      if (nextIndex >= contracts.length) wakeWorkers();
      const contract = contracts[index];
      try {
        const history = await getLocalHistoricalCandles(
          store, mexc, contract.symbol, currentOpen, signal, timeframe, candleSeconds,
          historicalLoader,
          timingMetrics
        );
        throwIfAborted();
        if (history.cacheHit) historyCacheHits += 1;
        else historyBackfills += 1;

        let current;
        let previous;
        let currentHarsi;

        // All supported HARSI scans use only fully closed candles.
        // history.candles ends at the last closed candle; never fetch or
        // include the currently forming candle in HARSI.
        current = history.candles.at(-1);
        previous = history.candles.at(-2);
        if (!current || !previous) {
          throw new Error("The last two closed candles are unavailable.");
        }

        if (timeframe === "Min5") {
          // Min5 HARSI is deliberately deferred until every symbol's candles
          // have been fetched and persisted inside the scan transaction.
          currentHarsi = null;
        } else {
          const harsiStartedAt = scanTimer();
          try {
            currentHarsi = calculateHarsiForOrderedCandle(history.candles, current.open_time);
          } finally {
            addScanTiming(timingMetrics, "harsiCalculationMs", scanTimer() - harsiStartedAt);
          }
          if (!currentHarsi) throw new Error("HARSI value is not ready for the last closed candle.");
        }

        validCurrentCandles += 1;
        if (timeframe === "Min15") {
          // The 2323-candle history is consecutive and ends at the last
          // closed 15m candle. Retain only today's rows, not the full history.
          const utcDayStart = new Date(serverNowMs);
          utcDayStart.setUTCHours(0, 0, 0, 0);
          const dayStartMs = utcDayStart.getTime();
          let firstDailyIndex = history.candles.length;
          while (firstDailyIndex > 0
              && Date.parse(history.candles[firstDailyIndex - 1].open_time) >= dayStartMs) {
            firstDailyIndex -= 1;
          }
          dailyVwapCandlesBySymbol.set(contract.symbol, history.candles.slice(firstDailyIndex));
        }
        throwIfAborted();

        if (timeframe === "Min60") {
          rollingFourHourCandlesBySymbol.set(contract.symbol, history.candles.slice(-8));
        }
        pending.push({
          contract, current, previous, currentHarsi,
          historicalCandles: history.newCandles || []
        });
        if (pending.length >= PERSISTENCE_BATCH_SIZE) {
          const batch = pending.splice(0, PERSISTENCE_BATCH_SIZE);
          await queuePersistence(batch);
        }
      } catch (error) {
        if (signal?.aborted || error.name === "AbortError") return;
        // A transport-level connectivity failure invalidates the whole scan:
        // stop the shared MEXC client so sibling workers cannot keep fetching,
        // then propagate the original error to the Android transaction owner.
        if (error?.name === "MexcNetworkError") {
          onFatalError?.(error);
          throw error;
        }
        if (error?.scanPersistenceFailure) {
          persistenceError = error;
          failedContracts += 1;
          recordError(contract.symbol, error, "storage");
          wakeWorkers();
          return;
        }
        if (timeframe === "Min60"
            && (
              (error?.code === "INCOMPLETE_CANDLE_HISTORY" && error.rollingWindowInvalid)
              || error?.code === "INVALID_ROLLING_4H_WINDOW"
            )) {
          rollingFourHourInvalidSymbols.add(contract.symbol);
          log("rolling_4h_marked_for_deferred_invalidation", { symbol: contract.symbol });
        }
        if (error?.code === "INCOMPLETE_CANDLE_HISTORY") {
          skippedContracts += 1;
          recordError(contract.symbol, error);
          log("local_contract_skipped_insufficient_history", { symbol: contract.symbol, timeframe, available: Number(/received (\\d+)/i.exec(error.message)?.[1]) || 0 });
        } else {
          failedContracts += 1;
          recordError(contract.symbol, error);
        }
        log("local_contract_failed", { symbol: contract.symbol, error: error.message });
      }
      if (workerController && typeof getRequestMetrics === "function") {
        const decision = workerController.observe(getRequestMetrics());
        if (decision?.changed) {
          targetConcurrency = decision.current;
          wakeWorkers();
          log("adaptive_worker_count_changed", {
            timeframe,
            previous: decision.previous,
            current: decision.current,
            reason: decision.reason
          });
        }
      }
      processedContracts += 1;
      publishProgress(contract.symbol);
    }
  }

  const workerPoolSize = Math.min(
    workerController ? requestedMaxWorkers : concurrency,
    contracts.length
  );
  signal?.addEventListener("abort", wakeWorkers, { once: true });
  try {
    // Wait until every worker has observed the shared abort and settled before
    // returning a fatal network error. This prevents rollback racing an active
    // worker or a queued persistence operation.
    const workerOutcomes = await Promise.allSettled(
      Array.from({ length: workerPoolSize }, (_, index) => worker(index))
    );
    const workerFailure = workerOutcomes.find((outcome) =>
      outcome.status === "rejected" && outcome.reason?.name === "MexcNetworkError"
    ) || workerOutcomes.find((outcome) => outcome.status === "rejected");
    if (workerFailure) throw workerFailure.reason;
  } finally {
    signal?.removeEventListener("abort", wakeWorkers);
  }
  throwIfAborted();

  // All symbol fetches and HARSI work are complete. Flush their pending rows
  // before entering the single deferred daily-VWAP calculation/persistence phase.
  publishProgress(null, "finalizing");

  throwIfAborted();
  if (pending.length) {
    const batch = pending.splice(0, pending.length);
    await queuePersistence(batch);
  }
  await persistQueue;
  if (persistenceError) throw persistenceError;
  throwIfAborted();

  if (timeframe === "Min5") {
    publishProgress(null, "calculating_harsi");
    const min5Results = results.filter((result) => result.timeframe === "Min5");
    const harsiRows = [];
    const intervalMs = candleSeconds * 1000;
    const expectedLastOpenTime = (currentOpen - candleSeconds) * 1000;
    let harsiCalculationElapsedMs = 0;

    // Read a bounded group from SQLite, calculate the target HARSI row, then
    // release that candle history before reading the next group. This avoids
    // retaining ~1.2M candle objects for a 520-symbol scan.
    for (let offset = 0; offset < min5Results.length; offset += HISTORICAL_READ_BATCH_SIZE) {
      throwIfAborted();
      const group = min5Results.slice(offset, offset + HISTORICAL_READ_BATCH_SIZE);
      const symbols = group.map((result) => result.symbol);
      const readStartedAt = scanTimer();
      let histories;
      try {
        if (typeof store.getHistoricalCandlesBatch === "function") {
          histories = await store.getHistoricalCandlesBatch(
            symbols, new Date(currentOpen * 1000).toISOString(), HISTORY_CANDLES, timeframe
          );
        } else if (typeof store.getHistoricalCandles === "function") {
          histories = Object.create(null);
          const values = await Promise.all(symbols.map((symbol) => store.getHistoricalCandles(
            symbol, new Date(currentOpen * 1000).toISOString(), HISTORY_CANDLES, timeframe
          )));
          for (let index = 0; index < symbols.length; index += 1) histories[symbols[index]] = values[index];
        } else {
          throw new Error("The local store does not support reading 5-minute history for deferred HARSI.");
        }
      } finally {
        addScanTiming(timingMetrics, "harsiHistoryReadMs", scanTimer() - readStartedAt, symbols.length);
      }

      for (const result of group) {
        throwIfAborted();
        const history = getConsecutiveCandleTail(
          histories?.[result.symbol] || [], expectedLastOpenTime, intervalMs
        );
        if (history.length < MIN_HARSI_HISTORY_CANDLES) {
          throw new Error(`Cannot calculate deferred 5-minute HARSI for ${result.symbol}: SQLite history is incomplete.`);
        }
        const calculationStartedAt = scanTimer();
        let harsi;
        try {
          harsi = calculateHarsiForOrderedCandle(history, result.candleOpenTime);
        } finally {
          harsiCalculationElapsedMs += scanTimer() - calculationStartedAt;
        }
        if (!harsi) {
          throw new Error(`Deferred 5-minute HARSI result is not ready for ${result.symbol}.`);
        }
        harsiRows.push(harsi);
        result.haClose = harsi.ha_close;
        pendingProgressResults.push({ ...result });
      }
    }
    timingMetrics.harsiCalculationMs = (timingMetrics.harsiCalculationMs || 0) + harsiCalculationElapsedMs;
    timingMetrics.harsiCalculationMsCount = (timingMetrics.harsiCalculationMsCount || 0) + harsiRows.length;
    throwIfAborted();

    publishProgress(null, "saving_harsi");
    if (harsiRows.length > 0) {
      if (typeof store.persistHarsiBatch !== "function") {
        throw new Error("The local store does not support deferred HARSI persistence.");
      }
      const persistenceStartedAt = scanTimer();
      await store.persistHarsiBatch(harsiRows, timeframe, signal);
      addScanTiming(timingMetrics, "harsiPersistenceMs", scanTimer() - persistenceStartedAt, harsiRows.length);
    }
    throwIfAborted();
    publishProgress(null, "harsi_completed");
  }

  if (timeframe === "Min60") {
    publishProgress(null, "calculating_4h");
    const calculationStartedAt = scanTimer();
    const rollingFourHourRows = [];
    for (const [symbol, candles] of rollingFourHourCandlesBySymbol) {
      throwIfAborted();
      const aggregates = aggregateRollingFourHourCandles(candles);
      if (aggregates.length === 2) rollingFourHourRows.push(...aggregates);
      else rollingFourHourInvalidSymbols.add(symbol);
    }
    addScanTiming(timingMetrics, "rollingFourHourCalculationMs", scanTimer() - calculationStartedAt, rollingFourHourCandlesBySymbol.size);
    throwIfAborted();

    publishProgress(null, "saving_4h");
    const symbolsToReplace = [...new Set([
      ...rollingFourHourCandlesBySymbol.keys(),
      ...rollingFourHourInvalidSymbols
    ])];
    if (symbolsToReplace.length > 0) {
      if (typeof store.persistRollingFourHourBatch !== "function") {
        throw new Error("The local store does not support deferred rolling 4-hour persistence.");
      }
      const persistenceStartedAt = scanTimer();
      await store.persistRollingFourHourBatch(rollingFourHourRows, symbolsToReplace, signal);
      addScanTiming(timingMetrics, "rollingFourHourPersistenceMs", scanTimer() - persistenceStartedAt, symbolsToReplace.length);
    }
    throwIfAborted();

    const fourHourRowsBySymbol = new Map();
    for (const row of rollingFourHourRows) {
      const pair = fourHourRowsBySymbol.get(row.symbol) || [];
      pair.push(row);
      fourHourRowsBySymbol.set(row.symbol, pair);
    }
    for (const symbol of symbolsToReplace) {
      const pair = fourHourRowsBySymbol.get(symbol) || [];
      const hasPair = pair.length === 2;
      const result = {
        timeframe: "Min240",
        symbol,
        candleClose: hasPair ? pair[1].close_price : null,
        previousCandleClose: hasPair ? pair[0].close_price : null,
        candleOpenTime: hasPair ? pair[1].open_time : null
      };
      results.push(result);
      pendingProgressResults.push({ ...result });
    }
    publishProgress(null, "four_hour_completed");
  }

  if (timeframe === "Min15") {
    publishProgress(null, "calculating_vwap");
    const calculationStartedAt = scanTimer();
    const dailyVwapRows = calculateDailyVwapBatch(
      [...dailyVwapCandlesBySymbol].map(([symbol, candles]) => ({ symbol, candles })),
      serverNowMs
    );
    addScanTiming(timingMetrics, "dailyVwapCalculationMs", scanTimer() - calculationStartedAt, dailyVwapRows.length);
    throwIfAborted();

    publishProgress(null, "saving_vwap");
    if (dailyVwapRows.length > 0) {
      if (typeof store.persistDailyVwapBatch !== "function") {
        throw new Error("The local store does not support batch daily VWAP persistence.");
      }
      const vwapPersistenceStartedAt = scanTimer();
      await store.persistDailyVwapBatch(dailyVwapRows, signal);
      addScanTiming(timingMetrics, "dailyVwapPersistenceMs", scanTimer() - vwapPersistenceStartedAt, dailyVwapRows.length);
    }
    throwIfAborted();

    const vwapBySymbol = new Map(dailyVwapRows.map((row) => [row.symbol, row.vwap_daily]));
    for (const result of results) {
      if (result.timeframe !== "Min15") continue;
      result.vwapDaily = vwapBySymbol.get(result.symbol) ?? null;
      pendingProgressResults.push({ ...result });
    }
    publishProgress(null, "vwap_completed");
  } else {
    publishProgress(null);
  }

  // Retention cleanup and refresh timestamps are finalized together by the
  // Android lifecycle before committing the scan-wide SQLite transaction.
  timingMetrics.totalScanMs = scanTimer() - timingMetrics.startedAt;
  const summary = {
    eligibleContracts: contracts.length,
    updatedContracts,
    failedContracts,
    skippedContracts,
    errors,
    errorCounts: { ...errorCounts },
    historyCacheHits,
    historyBackfills,
    candleOpenTime: new Date((currentOpen - candleSeconds) * 1000).toISOString(),
    candleCloseTime: new Date(currentOpen * 1000).toISOString(),
    validCurrentCandles,
    completedAt: new Date().toISOString(),
    results,
    timeframe,
    serverNowIso: new Date(serverNowMs).toISOString(),
    timingMetrics: { ...timingMetrics }
  };
  log("local_scan_completed", {
    timeframe,
    eligibleContracts: summary.eligibleContracts,
    updatedContracts: summary.updatedContracts,
    failedContracts: summary.failedContracts,
    historyCacheHits: summary.historyCacheHits,
    historyBackfills: summary.historyBackfills,
    candleOpenTime: summary.candleOpenTime,
    candleCloseTime: summary.candleCloseTime,
    validCurrentCandles: summary.validCurrentCandles,
    timingMetrics: summary.timingMetrics
  });
  return summary;
}
