import { calculateHarsiWithState, HARSI_MIN5_RSI_LENGTH, getHarsiCalculationVersion, isValidHarsiCalculationState } from "./harsi.js";
import { getLiveCandleWindow } from "./live-candle-window.js";
import {
  hasValidCandleOhlc,
  mergeCandleHistory,
  splitCandleRangeIntoChunks,
  getHistoryCandleLimit
} from "./candle-history-cache.js";
import { buildDailyVwapAccumulator } from "./vwap.js";

export async function getSharedDailyVwap({
  mexc, symbol, serverNowMs, nowSeconds, cache = new Map(),
  cachedCandles = null, incrementalCandles = null,
  existingAccumulator = null, timingMetrics = null
}) {
  const utcDayStart = new Date(serverNowMs);
  utcDayStart.setUTCHours(0, 0, 0, 0);
  const utcDate = utcDayStart.toISOString().slice(0, 10);
  const dayStartSeconds = Math.floor(utcDayStart.getTime() / 1000);
  const effectiveNowSeconds = Number.isFinite(nowSeconds)
    ? nowSeconds : Math.floor(serverNowMs / 1000);
  const lastClosed15mOpen = Math.floor(effectiveNowSeconds / 900) * 900 - 900;
  const cacheKey = `${symbol}|${utcDate}`;

  if (!cache.has(cacheKey)) {
    const request = (async () => {
      if (lastClosed15mOpen < dayStartSeconds) {
        return { utc_date: utcDate, vwap_daily: null, daily_candle_count: 0 };
      }

      const expectedCount = Math.floor((lastClosed15mOpen - dayStartSeconds) / 900) + 1;
      const lastClosedIso = new Date(lastClosed15mOpen * 1000).toISOString();
      const intervalMs = 900000;

      // Reuse a validated SQLite accumulator and request only candles after
      // its last committed 15m candle. Any mismatch triggers a full-day rebuild.
      if (existingAccumulator?.is_valid === true
          && Number.isFinite(existingAccumulator.sum_price_volume)
          && Number.isFinite(existingAccumulator.sum_volume)
          && existingAccumulator.sum_volume > 0
          && Number.isInteger(existingAccumulator.daily_candle_count)) {
        const previousCount = existingAccumulator.daily_candle_count;
        const previousLastMs = Date.parse(existingAccumulator.last_open_time || "");
        if (previousCount === expectedCount && previousLastMs === lastClosed15mOpen * 1000) {
          return {
            utc_date: utcDate,
            sum_price_volume: existingAccumulator.sum_price_volume,
            sum_volume: existingAccumulator.sum_volume,
            daily_candle_count: previousCount,
            last_open_time: lastClosedIso,
            is_valid: true,
            vwap_daily: existingAccumulator.sum_price_volume / existingAccumulator.sum_volume
          };
        }

        const nextCount = expectedCount - previousCount;
        const expectedPreviousLast = nextCount > 0
          ? lastClosed15mOpen * 1000 - nextCount * intervalMs
          : lastClosed15mOpen * 1000;
        if (nextCount > 0 && previousCount === expectedCount - nextCount
            && previousCount === Math.floor((previousLastMs - dayStartSeconds * 1000) / intervalMs) + 1
            && previousLastMs === expectedPreviousLast) {
          const startSeconds = Math.floor(previousLastMs / 1000) + 900;
          // The Min15 HARSI update already downloaded this exact delta. Reuse it
          // only when every expected candle is present, valid, ordered and has
          // positive volume; otherwise retain the network fallback below.
          const cachedDelta = Array.isArray(incrementalCandles)
            ? incrementalCandles.filter((candle) => {
              const open = Date.parse(candle?.open_time);
              return Number.isFinite(open) && open >= startSeconds * 1000
                && open <= lastClosed15mOpen * 1000;
            })
            : [];
          const cachedDeltaIsExact = cachedDelta.length === nextCount
            && cachedDelta.every((candle, index) =>
              hasValidCandleOhlc(candle)
              && Number(candleVolume(candle)) > 0
              && Date.parse(candle.open_time) === previousLastMs + (index + 1) * intervalMs
            );
          if (cachedDeltaIsExact) {
            const cachedDeltaAccumulator = buildDailyVwapAccumulator(
              cachedDelta, utcDate, nextCount
            );
            if (cachedDeltaAccumulator.is_valid
                && Date.parse(cachedDelta.at(-1).open_time) === lastClosed15mOpen * 1000) {
              const sumPriceVolume = existingAccumulator.sum_price_volume
                + cachedDeltaAccumulator.sum_price_volume;
              const sumVolume = existingAccumulator.sum_volume
                + cachedDeltaAccumulator.sum_volume;
              return {
                utc_date: utcDate,
                sum_price_volume: sumPriceVolume,
                sum_volume: sumVolume,
                daily_candle_count: expectedCount,
                last_open_time: lastClosedIso,
                is_valid: sumVolume > 0,
                vwap_daily: sumVolume > 0 ? sumPriceVolume / sumVolume : null
              };
            }
          }

          const requestStartedAt = scanTimer();
          let response;
          try {
            response = await mexc.getCandles(symbol, "Min15", startSeconds, lastClosed15mOpen);
          } finally {
            addScanTiming(timingMetrics, "mexcCandleRequestMs", scanTimer() - requestStartedAt);
          }
          const delta = (response || []).filter((candle) => {
            const open = Date.parse(candle?.open_time);
            return Number.isFinite(open) && open >= startSeconds * 1000
              && open <= lastClosed15mOpen * 1000;
          });
          const deltaAccumulator = buildDailyVwapAccumulator(delta, utcDate, nextCount);
          const expectedFirstOpen = previousLastMs + intervalMs;
          if (deltaAccumulator.is_valid && delta.length === nextCount
              && Date.parse(delta[0]?.open_time) === expectedFirstOpen
              && Date.parse(delta.at(-1)?.open_time) === lastClosed15mOpen * 1000) {
            const sumPriceVolume = existingAccumulator.sum_price_volume + deltaAccumulator.sum_price_volume;
            const sumVolume = existingAccumulator.sum_volume + deltaAccumulator.sum_volume;
            return {
              utc_date: utcDate,
              sum_price_volume: sumPriceVolume,
              sum_volume: sumVolume,
              daily_candle_count: expectedCount,
              last_open_time: lastClosedIso,
              is_valid: sumVolume > 0,
              vwap_daily: sumVolume > 0 ? sumPriceVolume / sumVolume : null
            };
          }
        }
      }

      // Initial build or any gap/corrupt accumulator: verify the whole UTC day.
      const dayStartMs = dayStartSeconds * 1000;
      const dayCandles = new Array(expectedCount);
      let cachedDayCount = 0;
      let completeCachedDay = Array.isArray(cachedCandles);
      if (completeCachedDay) {
        for (const candle of cachedCandles) {
          const openTime = Date.parse(candle?.open_time);
          if (!Number.isFinite(openTime) || openTime < dayStartMs
              || openTime > lastClosed15mOpen * 1000) continue;
          const offset = openTime - dayStartMs;
          if (offset % intervalMs !== 0) { completeCachedDay = false; break; }
          const index = offset / intervalMs;
          if (dayCandles[index] !== undefined) { completeCachedDay = false; break; }
          dayCandles[index] = candle;
          cachedDayCount += 1;
        }
      }
      completeCachedDay = completeCachedDay && cachedDayCount === expectedCount;
      if (completeCachedDay) {
        for (let index = 0; index < expectedCount; index += 1) {
          if (!dayCandles[index] || !hasValidCandleOhlc(dayCandles[index])
              || !(Number(candleVolume(dayCandles[index])) > 0)) {
            completeCachedDay = false;
            break;
          }
        }
      }
      if (completeCachedDay) return buildDailyVwapAccumulator(dayCandles, utcDate, expectedCount);

      const requestStartedAt = scanTimer();
      let response;
      try {
        response = await mexc.getCandles(symbol, "Min15", dayStartSeconds, lastClosed15mOpen);
      } finally {
        addScanTiming(timingMetrics, "mexcCandleRequestMs", scanTimer() - requestStartedAt);
      }
      const closedCandles = (response || []).filter((candle) => {
        const openTime = Date.parse(candle?.open_time);
        return Number.isFinite(openTime) && openTime >= dayStartMs
          && openTime <= lastClosed15mOpen * 1000;
      });
      return buildDailyVwapAccumulator(closedCandles, utcDate, expectedCount);
    })();
    cache.set(cacheKey, request);
    request.catch(() => {
      if (cache.get(cacheKey) === request) cache.delete(cacheKey);
    });
  }
  return cache.get(cacheKey);
}

function candleVolume(candle) { return Number(candle?.volume); }

const TIMEFRAME_SECONDS = Object.freeze({ Min1: 60, Min5: 300, Min15: 900, Min60: 3600, Min240: 14400 });
const PERSISTENCE_BATCH_SIZE = 50;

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

function hasValidStoredCandlePair(candles, symbol, lastOpenMs, intervalMs) {
  if (!Array.isArray(candles) || candles.length !== 2) return false;
  let previousOpenMs = null;
  for (const candle of candles) {
    const openMs = Date.parse(candle?.open_time || "");
    const closeMs = Date.parse(candle?.close_time || "");
    if (!Number.isFinite(openMs) || !Number.isFinite(closeMs) || closeMs <= openMs
        || (candle.symbol && candle.symbol !== symbol) || !hasValidCandleOhlc(candle)
        || (previousOpenMs !== null && openMs - previousOpenMs !== intervalMs)) return false;
    previousOpenMs = openMs;
  }
  return previousOpenMs === lastOpenMs;
}

function hasValidStoredHarsiRows(rows, symbol, lastOpenMs, intervalMs, processedCandles, rsiLength) {
  const expectedRowCount = Math.min(18, Math.max(0, processedCandles - rsiLength));
  if (!Array.isArray(rows) || rows.length !== expectedRowCount) return false;
  const numericFields = ["rsi_open", "rsi_high", "rsi_low", "rsi_close",
    "ha_open", "ha_high", "ha_low", "ha_close"];
  let previousOpenMs = null;
  for (const row of rows) {
    const openMs = Date.parse(row?.open_time || "");
    const closeMs = Date.parse(row?.close_time || "");
    if (!row || row.symbol !== symbol || !Number.isFinite(openMs) || !Number.isFinite(closeMs)
        || closeMs <= openMs || !numericFields.every((field) => Number.isFinite(row[field]))
        || !["rsi_open", "rsi_high", "rsi_low", "rsi_close"].every((field) => row[field] >= -50 && row[field] <= 50)
        || !["ha_open", "ha_high", "ha_low", "ha_close"].every((field) => row[field] >= -50 && row[field] <= 50)
        || row.rsi_high < row.rsi_low
        || row.ha_high < Math.max(row.ha_open, row.ha_close)
        || row.ha_low > Math.min(row.ha_open, row.ha_close)
        || (previousOpenMs !== null && openMs - previousOpenMs !== intervalMs)) return false;
    previousOpenMs = openMs;
  }
  return rows.length === 0 || previousOpenMs === lastOpenMs;
}

function log(event, details = {}) {
  console.info(JSON.stringify({ at: new Date().toISOString(), event, ...details }));
}

function classifyScanError(error) {
  const message = String(error?.message || error || "Unknown error");
  const code = String(error?.code || "");
  if (/HTTP\s*(?:429|510)|rate.?limit|too many requests|频率/i.test(message)) return "mexc_limit";
  if (/timed?\s*out|timeout|ETIMEDOUT/i.test(message)) return "timeout";
  if (/network|fetch failed|failed to fetch|ECONN|ENOTFOUND|socket|internet/i.test(message)) return "network";
  if (/INVALID_ROLLING_4H_WINDOW|did not return|not ready|OHLC|invalid response/i.test(code + " " + message)) return "invalid_data";
  if (/database|sqlite|SQLITE|storage|persist/i.test(message)) return "storage";
  if (/MEXC (?:HTTP|API)|request failed/i.test(message)) return "mexc_api";
  return "other";
}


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

function getMissingHistoryStats(candles, requiredStartOpen, intervalMs, historyLimit) {
  const availableOpenTimes = new Set((candles || [])
    .map((candle) => Date.parse(candle?.open_time))
    .filter(Number.isFinite));
  let missingCandles = 0;
  let missingRanges = 0;
  let inMissingRange = false;
  for (let index = 0; index < historyLimit; index += 1) {
    const expectedOpen = requiredStartOpen + index * intervalMs;
    const missing = !availableOpenTimes.has(expectedOpen);
    if (missing) {
      missingCandles += 1;
      if (!inMissingRange) missingRanges += 1;
    }
    inMissingRange = missing;
  }
  return { missingCandles, missingRanges };
}

function scanTimer() { return Date.now(); }

export async function getLocalHistoricalCandles(mexc, symbol, currentOpen, signal, timeframe, candleSeconds, timingMetrics = null) {
  if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
  const intervalMs = candleSeconds * 1000;
  const historyLimit = getHistoryCandleLimit(timeframe);
  const expectedLastOpen = (currentOpen - candleSeconds) * 1000;
  const requiredStartOpen = expectedLastOpen - (historyLimit - 1) * intervalMs;
  const downloaded = [];
  const chunks = splitCandleRangeIntoChunks(requiredStartOpen, expectedLastOpen, intervalMs).reverse();
  for (const chunk of chunks) {
    if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
    const startSeconds = Math.floor(chunk.startOpenTime / 1000);
    const endSeconds = Math.floor(chunk.endOpenTime / 1000);
    const startedAt = scanTimer();
    let response;
    try {
      response = await mexc.getCandles(symbol, timeframe, startSeconds, endSeconds);
    } catch (error) {
      // An empty MEXC range can be normal for a newly listed contract.
      // Continue through every history chunk: a later chunk may still contain
      // candles, so only classify it as new when the complete history is empty.
      if (error?.emptyCandleResponse !== true) throw error;
      response = [];
    } finally {
      addScanTiming(timingMetrics, "mexcCandleRequestMs", scanTimer() - startedAt);
    }
    if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
    const validResponse = [];
    for (const candle of response || []) {
      const openTime = Date.parse(candle?.open_time);
      if (Number.isFinite(openTime) && openTime >= requiredStartOpen
          && openTime <= expectedLastOpen && hasValidCandleOhlc(candle)) {
        downloaded.push(candle);
        validResponse.push(candle);
      }
    }
    const requestedCandles = Math.floor((chunk.endOpenTime - chunk.startOpenTime) / intervalMs) + 1;
    // A non-empty short response means the symbol began trading inside this
    // latest range. Older chunks cannot contain earlier listing history.
    if (validResponse.length > 0 && validResponse.length < requestedCandles) break;
  }
  if (downloaded.length === 0) {
    // Empty history is timeframe-specific evidence only. Listing status is
    // determined from the official contract registry during scan finalization.
    const error = new Error(`No candle history available for ${symbol} on ${timeframe}`);
    error.emptyCandleResponse = true;
    error.historyMissing = true;
    throw error;
  }
  const availableCandles = mergeCandleHistory([], downloaded, historyLimit);
  addScanCount(timingMetrics, "historyDuplicateDownloadedCandles",
    Math.max(0, downloaded.length - availableCandles.length));
  addScanCount(timingMetrics, "historyUniqueDownloadedCandles", availableCandles.length);
  const candles = getConsecutiveCandleTail(availableCandles, expectedLastOpen, intervalMs);
  if (candles.length < 1) throw new Error("No closed candles are available for this symbol and timeframe.");
  if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
  addScanCount(timingMetrics, "historyDownloadedCandles", availableCandles.length);
  const missingStats = getMissingHistoryStats(availableCandles, requiredStartOpen, intervalMs, historyLimit);
  addScanCount(timingMetrics, "historyExpectedCandles", historyLimit);
  addScanCount(timingMetrics, "historyMissingCandles", missingStats.missingCandles);
  addScanCount(timingMetrics, "historyRemainingMissingCandles", missingStats.missingCandles);
  addScanCount(timingMetrics, "historyRemainingMissingRanges", missingStats.missingRanges);
  if (missingStats.missingCandles > 0) {
    addScanCount(timingMetrics, "historySymbolsWithRemainingMissingCandles");
    addScanCount(timingMetrics, "historyIncompleteSymbols");
  }
  return { candles, availableCandles, newCandles: [], cacheHit: false,
    missingStats };
}

async function getIncrementalHistory(mexc, store, symbol, currentOpen, signal, timeframe, candleSeconds, timingMetrics, storedData = null) {
  const expectedLastOpenMs = (currentOpen - candleSeconds) * 1000;
  const intervalMs = candleSeconds * 1000;
  const rsiLength = HARSI_MIN5_RSI_LENGTH;
  const version = getHarsiCalculationVersion(rsiLength);
  if (typeof store.getHarsiCalculationState === "function"
      && typeof store.getPriceFilterCandles === "function"
      && typeof store.getHarsiRamRows === "function") {
    const [saved, savedCandles, savedRows] = storedData
      ? [storedData.saved, storedData.candles || [], storedData.rows || []]
      : await Promise.all([
        store.getHarsiCalculationState(symbol, timeframe),
        store.getPriceFilterCandles(symbol, timeframe),
        store.getHarsiRamRows(symbol, timeframe)
      ]);
    const state = saved?.state;
    const lastCandle = savedCandles.at(-1) || null;
    const lastOpenMs = Date.parse(saved?.lastOpenTime || "");
    const validState = saved?.calculationVersion === version
      && isValidHarsiCalculationState(state, rsiLength)
      && state.processedCandles > 0
      && Number.isFinite(lastOpenMs)
      && hasValidStoredCandlePair(savedCandles, symbol, lastOpenMs, intervalMs)
      && hasValidStoredHarsiRows(savedRows, symbol, lastOpenMs, intervalMs,
        state.processedCandles, rsiLength);
    if (validState && lastOpenMs <= expectedLastOpenMs) {
      if (lastOpenMs === expectedLastOpenMs) {
        return { candles: [], current: lastCandle, previous: savedCandles.at(-2) || null,
          state, existingRows: savedRows, backfill: false, unchanged: true,
          availableCandles: [] };
      }
      const updateCount = Math.round((expectedLastOpenMs - lastOpenMs) / intervalMs);
      if (updateCount > 0 && updateCount <= getHistoryCandleLimit(timeframe)
          && lastOpenMs + updateCount * intervalMs === expectedLastOpenMs) {
        const startOpenMs = lastOpenMs + intervalMs;
        const chunks = splitCandleRangeIntoChunks(startOpenMs, expectedLastOpenMs, intervalMs);
        const downloaded = [];
        let complete = true;
        for (const chunk of chunks) {
          if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
          const startedAt = scanTimer();
          let response;
          try {
            response = await mexc.getCandles(symbol, timeframe,
              Math.floor(chunk.startOpenTime / 1000), Math.floor(chunk.endOpenTime / 1000));
          } catch (error) {
            if (error?.emptyCandleResponse === true) {
              complete = false;
              break;
            }
            throw error;
          } finally {
            addScanTiming(timingMetrics, "mexcCandleRequestMs", scanTimer() - startedAt);
          }
          for (const candle of response || []) {
            const openTime = Date.parse(candle?.open_time);
            if (Number.isFinite(openTime) && openTime >= startOpenMs
                && openTime <= expectedLastOpenMs && hasValidCandleOhlc(candle)) downloaded.push(candle);
          }
        }
        const updates = complete ? mergeCandleHistory([], downloaded, updateCount) : [];
        if (updates.length === updateCount
            && getConsecutiveCandleTail(updates, expectedLastOpenMs, intervalMs).length === updateCount
            && Date.parse(updates[0].open_time) === startOpenMs) {
          addScanCount(timingMetrics, "historyDownloadedCandles", updates.length);
          addScanCount(timingMetrics, "historyIncrementalCandles", updates.length);
          addScanCount(timingMetrics, "historyUniqueDownloadedCandles", updates.length);
          addScanCount(timingMetrics, "historyDuplicateDownloadedCandles",
            Math.max(0, downloaded.length - updates.length));
          return { candles: updates, current: updates.at(-1),
            previous: updates.at(-2) || lastCandle, state, existingRows: savedRows,
            backfill: false, unchanged: false, availableCandles: updates };
        }
      }
    }
  }
  const history = await getLocalHistoricalCandles(
    mexc, symbol, currentOpen, signal, timeframe, candleSeconds, timingMetrics
  );
  return { candles: history.candles, current: history.candles.at(-1),
    previous: history.candles.at(-2) || null, state: null, existingRows: [],
    backfill: true, unchanged: false, availableCandles: history.availableCandles };
}
/**
 * Local scanner. The Android caller owns scan lifecycle and keeps a native
 * foreground service active for the duration of each user-started scan.
 */
export async function runLocalHarsiScan({ mexc, store, maxPrice, nowMs, eligibleContracts: suppliedContracts, onProgress, signal, timeframe = "Min15", workerCount = 7, minWorkerCount = 7, maxWorkerCount = 7, dailyVwapCache = new Map(), workerController = null, getRequestMetrics = null, onFatalError = null } = {}) {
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
    historyDuplicateDownloadedCandles: 0,
    historyIncrementalSymbols: 0,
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
  const liveWindow = getLiveCandleWindow(
    serverNowMs, timeframe, timeframe === "Min15" ? 96 : 2
  );
  const { nowSeconds, currentOpen, candleCloseTime } = liveWindow;
  const contractsStartedAt = scanTimer();
  const contracts = Array.isArray(suppliedContracts)
    ? suppliedContracts
    : await mexc.getEligibleUsdtContracts(maxPrice);
  addScanTiming(timingMetrics, "mexcContractListMs", scanTimer() - contractsStartedAt);
  throwIfAborted();

  // Load persisted HARSI state, the two filter candles, and retained HARSI rows
  // for the whole symbol universe before workers start. This replaces three
  // per-symbol SQLite reads with three bounded batch queries.
  let harsiHistoryBySymbol = null;
  if (typeof store.getHarsiIncrementalDataBatch === "function") {
    const harsiReadStartedAt = scanTimer();
    try {
      harsiHistoryBySymbol = await store.getHarsiIncrementalDataBatch(
        contracts.map((contract) => contract.symbol), timeframe
      );
    } catch (error) {
      log("local_harsi_history_batch_read_failed", {
        timeframe, message: String(error?.message || error)
      });
    } finally {
      addScanTiming(timingMetrics, "sqliteHarsiHistoryBatchReadMs", scanTimer() - harsiReadStartedAt);
    }
    throwIfAborted();
  }

  // Load today's persisted Daily VWAP values in one SQLite batch before
  // workers start. This avoids one SQLite round-trip per symbol and keeps
  // the existing per-symbol fallback for alternate store implementations.
  let dailyVwapResultsBySymbol = null;
  if (timeframe !== "Min15" && typeof store.getDailyVwapResultsBatch === "function") {
    const utcDate = new Date(serverNowMs).toISOString().slice(0, 10);
    const vwapReadStartedAt = scanTimer();
    try {
      dailyVwapResultsBySymbol = await store.getDailyVwapResultsBatch(
        contracts.map((contract) => contract.symbol), utcDate
      );
    } catch (error) {
      log("local_daily_vwap_batch_read_failed", {
        timeframe, message: String(error?.message || error)
      });
    } finally {
      addScanTiming(timingMetrics, "sqliteDailyVwapBatchReadMs", scanTimer() - vwapReadStartedAt);
    }
    throwIfAborted();
  }

  log("local_scan_started", {
    timeframe,
    eligibleContracts: contracts.length,
    cachedHistoryLimit: getHistoryCandleLimit(timeframe),
    currentCandleOpen: currentOpen
  });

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
  const dailyVwapRowsBySymbol = timeframe === "Min15" ? new Map() : null;
  const dailyVwapValuesBySymbol = timeframe === "Min15" ? new Map() : null;
  let persistQueue = Promise.resolve();
  let persistenceError = null;

  const requestedMinWorkers = Math.max(1, Math.floor(Number(minWorkerCount) || 1));
  const requestedMaxWorkers = Math.max(requestedMinWorkers, Math.min(30, Math.floor(Number(maxWorkerCount) || 30)));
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
          const harsiItems = batch.filter((item) => item.harsiRamRows.length > 0).map((item) => ({
            symbol: item.contract.symbol,
            timeframe,
            rows: item.harsiRamRows
          }));
          if (harsiItems.length) await store.persistHarsiRamBatch(harsiItems, signal);
          const stateItems = typeof store.persistHarsiCalculationStates === "function"
            ? batch.filter((item) => item.harsiCalculationState).map((item) => ({
              symbol: item.contract.symbol, timeframe, lastOpenTime: item.current.open_time,
              state: item.harsiCalculationState
            }))
            : [];
          if (stateItems.length) await store.persistHarsiCalculationStates(stateItems, signal);
          await store.persistPriceFilterCandles(batch.map((item) => ({
            symbol: item.contract.symbol,
            timeframe,
            candles: [item.previous, item.current].filter(Boolean)
          })), signal);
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
            previousCandleClose: item.previous?.close_price ?? null,
            haClose: item.currentHarsi?.ha_close ?? null,
            harsiProvisional: item.harsiProvisional === true,
            vwapDaily: timeframe === "Min15" ? null : item.dailyVwapForResult ?? null,
            candleOpenTime: item.current.open_time
          });
          pendingProgressResults.push(results[results.length - 1]);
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
        const incrementalHistory = await getIncrementalHistory(
          mexc, store, contract.symbol, currentOpen, signal, timeframe, candleSeconds, timingMetrics,
          harsiHistoryBySymbol?.[contract.symbol] ?? null
        );
        throwIfAborted();
        if (incrementalHistory.backfill) {
          historyBackfills += 1;
        } else if (incrementalHistory.unchanged) {
          historyCacheHits += 1;
        } else {
          addScanCount(timingMetrics, "historyIncrementalSymbols");
        }

        const calculationCandles = incrementalHistory.candles;
        const current = incrementalHistory.current;
        const previous = incrementalHistory.previous;
        if (!current) throw new Error("The latest closed candle is unavailable.");

        // Every timeframe's price-cross filter uses the one daily VWAP
        // calculated from 15m candles and persisted by the Min15 scan.
        // No other timeframe calculates a separate VWAP.
        let dailyVwapForResult = null;
        if (timeframe !== "Min15") {
          if (dailyVwapResultsBySymbol) {
            dailyVwapForResult = dailyVwapResultsBySymbol[contract.symbol]?.vwapDaily ?? null;
          } else if (typeof store.getDailyVwap === "function") {
            const utcDate = new Date(serverNowMs).toISOString().slice(0, 10);
            const savedVwap = await store.getDailyVwap(contract.symbol, utcDate);
            dailyVwapForResult = savedVwap?.vwap_daily ?? null;
          }
        }

        const rsiLength = HARSI_MIN5_RSI_LENGTH;
        const totalProcessedCandles = (incrementalHistory.state?.processedCandles || 0)
          + calculationCandles.length;
        const harsiProvisional = totalProcessedCandles <= rsiLength;
        const effectiveRsiLength = harsiProvisional
          ? Math.max(1, totalProcessedCandles - 1)
          : rsiLength;
        const harsiStartedAt = scanTimer();
        let harsiRows = [], currentHarsi = null, harsiRamRows = [], harsiCalculationState = null;
        try {
          if (incrementalHistory.unchanged) {
            currentHarsi = incrementalHistory.existingRows.at(-1) || null;
            harsiRamRows = incrementalHistory.existingRows;
            harsiCalculationState = incrementalHistory.state;
          } else {
            // Before 210 price changes exist, seed a provisional RSI from all
            // available changes. Once 211 candles exist, restart with the
            // configured RSI-210 period and continue incrementally thereafter.
            const calculated = calculateHarsiWithState(
              calculationCandles,
              harsiProvisional ? null : incrementalHistory.state,
              effectiveRsiLength
            );
            harsiRows = calculated.rows;
            currentHarsi = harsiRows.at(-1) || incrementalHistory.existingRows.at(-1) || null;
            harsiRamRows = [...incrementalHistory.existingRows, ...harsiRows].slice(-18);
            harsiCalculationState = calculated.state;
          }
        } finally {
          addScanTiming(timingMetrics, "harsiCalculationMs", scanTimer() - harsiStartedAt);
        }

        if (harsiProvisional) {
          const historyItem = {
            symbol: contract.symbol, timeframe, category: "history_missing",
            message: "Available candle history is insufficient for RSI-210; provisional HARSI is displayed.",
            stage: "history"
          };
          errorCounts.history_missing = (errorCounts.history_missing || 0) + 1;
          if (errors.length < 100) {
            errors.push(historyItem);
            progressErrorsSnapshot = Object.freeze(errors.map((entry) => Object.freeze({ ...entry })));
          }
          progressErrorCountsSnapshot = Object.freeze({ ...errorCounts });
          log("local_contract_history_incomplete", {
            symbol: contract.symbol, timeframe, availableCandles: totalProcessedCandles,
            requiredCandles: rsiLength + 1
          });
        }

        if (timeframe === "Min15") {
          const utcDate = new Date(serverNowMs).toISOString().slice(0, 10);
          let vwap = incrementalHistory.unchanged && typeof store.getDailyVwap === "function"
            ? await store.getDailyVwap(contract.symbol, utcDate)
            : null;
          if (!vwap) {
            const vwapStartedAt = scanTimer();
            const existingAccumulator = typeof store.getDailyVwapAccumulator === "function"
              ? await store.getDailyVwapAccumulator(contract.symbol, utcDate)
              : null;
            vwap = await getSharedDailyVwap({
              mexc, symbol: contract.symbol, serverNowMs, nowSeconds,
              cache: dailyVwapCache,
              cachedCandles: incrementalHistory.availableCandles,
              incrementalCandles: incrementalHistory.availableCandles,
              existingAccumulator,
              timingMetrics
            });
            addScanTiming(timingMetrics, "dailyVwapCalculationMs", scanTimer() - vwapStartedAt);
            if (vwap.last_open_time) {
              dailyVwapRowsBySymbol.set(contract.symbol, {
                symbol: contract.symbol, utc_date: vwap.utc_date,
                sum_price_volume: vwap.sum_price_volume, sum_volume: vwap.sum_volume,
                daily_candle_count: vwap.daily_candle_count, last_open_time: vwap.last_open_time,
                is_valid: vwap.is_valid
              });
            }
          }
          // A persisted row is returned only when its accumulator passed validation;
          // freshly built rows carry is_valid explicitly.
          dailyVwapValuesBySymbol.set(contract.symbol,
            vwap.is_valid === undefined ? vwap.vwap_daily ?? null
              : (vwap.is_valid ? vwap.vwap_daily ?? null : null));
        }

        if (incrementalHistory.unchanged) {
          validCurrentCandles += 1;
          updatedContracts += 1;
          results.push({ timeframe, symbol: contract.symbol, lastPrice: contract.lastPrice,
            candleClose: current.close_price, previousCandleClose: previous?.close_price ?? null,
            haClose: currentHarsi?.ha_close ?? null,
            harsiProvisional,
            vwapDaily: timeframe === "Min15" ? null : dailyVwapForResult ?? null,
            candleOpenTime: current.open_time });
          pendingProgressResults.push(results.at(-1));
          processedContracts += 1;
          publishProgress(contract.symbol);
          continue;
        }

        validCurrentCandles += 1;
        throwIfAborted();

        pending.push({
          contract, current, previous, currentHarsi, harsiRamRows,
          harsiCalculationState, harsiProvisional, dailyVwapForResult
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
        if (error?.historyMissing === true || error?.emptyCandleResponse === true) {
          // Missing candles in one timeframe do not prove a new listing.
          // Keep this separate from official new-listing events and real failures.
          skippedContracts += 1;
          const item = {
            symbol: contract.symbol, timeframe, category: "history_missing",
            message: "No candle history is available for this timeframe; listing status is unchanged.",
            stage: "history"
          };
          errorCounts.history_missing = (errorCounts.history_missing || 0) + 1;
          if (errors.length < 100) {
            errors.push(item);
            progressErrorsSnapshot = Object.freeze(errors.map((entry) => Object.freeze({ ...entry })));
          }
          progressErrorCountsSnapshot = Object.freeze({ ...errorCounts });
          log("local_contract_history_missing", { symbol: contract.symbol, timeframe });
        } else if (error?.scanPersistenceFailure) {
          persistenceError = error;
          failedContracts += 1;
          recordError(contract.symbol, error, "storage");
          wakeWorkers();
          return;
        } else {
          failedContracts += 1;
          recordError(contract.symbol, error);
          log("local_contract_failed", { symbol: contract.symbol, error: error.message });
        }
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

  if (timeframe !== "Min15") {
    publishProgress(null, "harsi_completed");
  }

  if (timeframe === "Min15") {
    publishProgress(null, "calculating_vwap");
    const calculationStartedAt = scanTimer();
    const dailyVwapRows = [...dailyVwapRowsBySymbol.values()];
    addScanTiming(timingMetrics, "dailyVwapRowsPreparedMs", scanTimer() - calculationStartedAt, dailyVwapRows.length);
    throwIfAborted();

    publishProgress(null, "saving_vwap");
    if (dailyVwapRows.length > 0) {
      if (typeof store.persistDailyVwapAccumulatorBatch !== "function") {
        throw new Error("The local store does not support daily VWAP accumulator persistence.");
      }
      const vwapPersistenceStartedAt = scanTimer();
      await store.persistDailyVwapAccumulatorBatch(dailyVwapRows, signal);
      addScanTiming(timingMetrics, "dailyVwapPersistenceMs", scanTimer() - vwapPersistenceStartedAt, dailyVwapRows.length);
    }
    throwIfAborted();

    const vwapBySymbol = dailyVwapValuesBySymbol;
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
    historyIncrementalSymbols: timingMetrics.historyIncrementalSymbols,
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
    historyIncrementalSymbols: summary.historyIncrementalSymbols,
    historyBackfills: summary.historyBackfills,
    candleOpenTime: summary.candleOpenTime,
    candleCloseTime: summary.candleCloseTime,
    validCurrentCandles: summary.validCurrentCandles,
    timingMetrics: summary.timingMetrics
  });
  return summary;
}
