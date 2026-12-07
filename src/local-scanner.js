import {
  calculateHarsiWithState,
  HARSI_CALCULATION_VERSION,
  HARSI_LENGTH
} from "./harsi.js";
import { getLiveCandleWindow } from "./live-candle-window.js";
import {
  getMissingCandleRanges,
  hasCompleteCandleWindow,
  hasValidCandleOhlc,
  mergeCandleHistory,
  splitCandleRangeIntoChunks
} from "./candle-history-cache.js";

function dailyVwapSums(candles) {
  let priceVolumeSum = 0;
  let volumeSum = 0;
  for (const candle of candles) {
    const high = Number(candle.high_price);
    const low = Number(candle.low_price);
    const close = Number(candle.close_price);
    const volume = Number(candle.volume);
    if (![high, low, close, volume].every(Number.isFinite)
        || high < low || volume < 0) {
      throw new Error("Invalid 15m candle in daily VWAP input.");
    }
    if (volume > 0) {
      priceVolumeSum += ((high + low + close) / 3) * volume;
      volumeSum += volume;
    }
  }
  return { price_volume_sum: priceVolumeSum, volume_sum: volumeSum };
}

function validateDailyVwapCandles(candles, dayStartMs, lastClosedOpenMs) {
  const intervalMs = 900000;
  const expectedCount = lastClosedOpenMs < dayStartMs
    ? 0
    : Math.floor((lastClosedOpenMs - dayStartMs) / intervalMs) + 1;
  if (!Array.isArray(candles) || candles.length !== expectedCount) return false;
  for (let index = 0; index < expectedCount; index += 1) {
    const candle = candles[index];
    const expectedOpen = dayStartMs + index * intervalMs;
    const openTime = Date.parse(candle?.open_time);
    const high = Number(candle?.high_price);
    const low = Number(candle?.low_price);
    const close = Number(candle?.close_price);
    const volume = Number(candle?.volume);
    if (openTime !== expectedOpen
        || ![high, low, close, volume].every(Number.isFinite)
        || high < low || volume < 0) return false;
  }
  return true;
}

export async function getSharedDailyVwap({
  mexc, store = null, symbol, serverNowMs, nowSeconds,
  cache = new Map(), cachedCandles = null, savedState = undefined, timingMetrics = null
}) {
  const utcDayStart = new Date(serverNowMs);
  utcDayStart.setUTCHours(0, 0, 0, 0);
  const utcDate = utcDayStart.toISOString().slice(0, 10);
  const dayStartSeconds = Math.floor(utcDayStart.getTime() / 1000);
  const dayStartMs = dayStartSeconds * 1000;
  const effectiveNowSeconds = Number.isFinite(nowSeconds)
    ? nowSeconds
    : Math.floor(serverNowMs / 1000);
  const lastClosed15mOpen = Math.floor(effectiveNowSeconds / 900) * 900 - 900;
  const lastClosedOpenMs = lastClosed15mOpen * 1000;
  const cacheKey = `${symbol}|${utcDate}|${lastClosed15mOpen}`;

  if (!cache.has(cacheKey)) {
    const request = (async () => {
      if (lastClosed15mOpen < dayStartSeconds) {
        return {
          utc_date: utcDate, vwap_daily: null, daily_candle_count: 0,
          price_volume_sum: 0, volume_sum: 0,
          last_closed_candle_open_time: null
        };
      }

      let state = savedState;
      if (state === undefined && store && typeof store.getDailyVwapState === "function") {
        state = await store.getDailyVwapState(symbol, utcDate);
      }

      let candles = null;
      let priceVolumeSum = 0;
      let volumeSum = 0;
      let dailyCandleCount = 0;
      let lastProcessedOpenMs = null;

      const stateLastOpenMs = Date.parse(state?.last_closed_candle_open_time || "");
      const stateIsUsable = Boolean(
        state
        && Number.isFinite(stateLastOpenMs)
        && stateLastOpenMs >= dayStartMs
        && stateLastOpenMs <= lastClosedOpenMs
        && (stateLastOpenMs - dayStartMs) % 900000 === 0
        && Number(state.daily_candle_count) === Math.floor((stateLastOpenMs - dayStartMs) / 900000) + 1
        && Number.isFinite(Number(state.price_volume_sum))
        && Number(state.price_volume_sum) >= 0
        && Number.isFinite(Number(state.volume_sum))
        && Number(state.volume_sum) >= 0
      );

      if (stateIsUsable) {
        priceVolumeSum = Number(state.price_volume_sum);
        volumeSum = Number(state.volume_sum);
        dailyCandleCount = Number(state.daily_candle_count);
        lastProcessedOpenMs = stateLastOpenMs;

        if (stateLastOpenMs === lastClosedOpenMs) {
          return {
            utc_date: utcDate,
            vwap_daily: volumeSum > 0 ? priceVolumeSum / volumeSum : null,
            price_volume_sum: priceVolumeSum,
            volume_sum: volumeSum,
            daily_candle_count: dailyCandleCount,
            last_closed_candle_open_time: new Date(lastProcessedOpenMs).toISOString()
          };
        }

        const nextOpenSeconds = Math.floor((stateLastOpenMs + 900000) / 1000);
        const requestStartedAt = scanTimer();
        let response;
        try {
          response = await mexc.getCandles(
            symbol, "Min15", nextOpenSeconds, lastClosed15mOpen
          );
        } finally {
          addScanTiming(timingMetrics, "mexcCandleRequestMs", scanTimer() - requestStartedAt);
        }
        candles = (Array.isArray(response) ? response : [])
          .filter((candle) => {
            const openTime = Date.parse(candle?.open_time);
            return Number.isFinite(openTime)
              && openTime > stateLastOpenMs
              && openTime <= lastClosedOpenMs;
          })
          .sort((left, right) => Date.parse(left.open_time) - Date.parse(right.open_time));

        const expectedNewCount = Math.floor((lastClosedOpenMs - stateLastOpenMs) / 900000);
        if (candles.length !== expectedNewCount) candles = null;
        if (candles) {
          for (let index = 0; index < candles.length; index += 1) {
            const candle = candles[index];
            const expectedOpenMs = stateLastOpenMs + (index + 1) * 900000;
            const openTime = Date.parse(candle.open_time);
            const high = Number(candle.high_price);
            const low = Number(candle.low_price);
            const close = Number(candle.close_price);
            const volume = Number(candle.volume);
            if (openTime !== expectedOpenMs
                || ![high, low, close, volume].every(Number.isFinite)
                || high < low || volume < 0) {
              candles = null;
              break;
            }
          }
        }
        if (candles) {
          const sums = dailyVwapSums(candles);
          priceVolumeSum += sums.price_volume_sum;
          volumeSum += sums.volume_sum;
          dailyCandleCount += candles.length;
          lastProcessedOpenMs = lastClosedOpenMs;
        }
      }

      if (!stateIsUsable || !candles) {
        // First run, UTC-date rollover, or a gap: rebuild from the full
        // current-day 15m sequence rather than carrying a questionable sum.
        const cachedDay = Array.isArray(cachedCandles)
          ? cachedCandles.filter((candle) => {
              const openTime = Date.parse(candle?.open_time);
              return Number.isFinite(openTime)
                && openTime >= dayStartMs && openTime <= lastClosedOpenMs;
            }).sort((left, right) => Date.parse(left.open_time) - Date.parse(right.open_time))
          : [];
        if (validateDailyVwapCandles(cachedDay, dayStartMs, lastClosedOpenMs)) {
          candles = cachedDay;
        } else {
          const requestStartedAt = scanTimer();
          let response;
          try {
            response = await mexc.getCandles(
              symbol, "Min15", dayStartSeconds, lastClosed15mOpen
            );
          } finally {
            addScanTiming(timingMetrics, "mexcCandleRequestMs", scanTimer() - requestStartedAt);
          }
          candles = (Array.isArray(response) ? response : [])
            .filter((candle) => {
              const openTime = Date.parse(candle?.open_time);
              return Number.isFinite(openTime)
                && openTime >= dayStartMs && openTime <= lastClosedOpenMs;
            })
            .sort((left, right) => Date.parse(left.open_time) - Date.parse(right.open_time));
        }
        if (!validateDailyVwapCandles(candles, dayStartMs, lastClosedOpenMs)) {
          // A newly listed symbol may not have a candle for every slot since
          // 00:00 UTC. Do not invent a partial VWAP or fail the entire market
          // scan; leave its checkpoint unadvanced so the next scan can retry.
          return {
            utc_date: utcDate,
            vwap_daily: null,
            price_volume_sum: 0,
            volume_sum: 0,
            daily_candle_count: candles.length,
            last_closed_candle_open_time: null
          };
        }
        const sums = dailyVwapSums(candles);
        priceVolumeSum = sums.price_volume_sum;
        volumeSum = sums.volume_sum;
        dailyCandleCount = candles.length;
        lastProcessedOpenMs = lastClosedOpenMs;
      }

      return {
        utc_date: utcDate,
        vwap_daily: volumeSum > 0 ? priceVolumeSum / volumeSum : null,
        price_volume_sum: priceVolumeSum,
        volume_sum: volumeSum,
        daily_candle_count: dailyCandleCount,
        last_closed_candle_open_time: new Date(lastProcessedOpenMs).toISOString()
      };
    })();
    cache.set(cacheKey, request);
    request.catch(() => {
      if (cache.get(cacheKey) === request) cache.delete(cacheKey);
    });
  }
  return cache.get(cacheKey);
}

const TIMEFRAME_SECONDS = Object.freeze({ Min5: 300, Min15: 900, Min60: 3600, Min240: 14400 });
const INITIAL_HARSI_HISTORY_CANDLES = Object.freeze({
  Min5: 2000,
  Min15: 2000,
  Min60: 1000,
  Min240: 1000
});
function historyLimitFor(timeframe) {
  const limit = INITIAL_HARSI_HISTORY_CANDLES[timeframe];
  if (!limit) throw new TypeError(`Unsupported HARSI history timeframe: ${timeframe}`);
  return limit;
}
// HARSI accepts short history; only the two-candle price filter needs two.
const MIN_PRICE_FILTER_CANDLES = 2;
const PERSISTENCE_BATCH_SIZE = 50;

class IncompleteCandleHistoryError extends Error {
  constructor(expected, received) {
    super(`The latest two consecutive closed candles required by the price filter are unavailable: expected at least ${expected}, received ${received}`);
    this.name = "IncompleteCandleHistoryError";
    this.code = "INCOMPLETE_CANDLE_HISTORY";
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
export function createHistoricalCandleBatchLoader(store, beforeOpenTime, limit = null, timeframe = "Min15", timingMetrics = null) {
  limit = Number.isInteger(limit) && limit > 0 ? limit : historyLimitFor(timeframe);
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
  const historyCandles = historyLimitFor(timeframe);
  const intervalMs = candleSeconds * 1000;
  const expectedStartOpen = (currentOpen - historyCandles * candleSeconds) * 1000;
  const expectedLastOpen = (currentOpen - candleSeconds) * 1000;
  const cachedRaw = historicalLoader
    ? await historicalLoader(symbol)
    : await store.getHistoricalCandles(
      symbol,
      new Date(currentOpen * 1000).toISOString(),
      historyCandles,
      timeframe
    );
  if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
  // A local cache may also contain the currently-forming candle. It is never
  // part of HARSI history or the two-candle price-filter window.
  const cached = (Array.isArray(cachedRaw) ? cachedRaw : []).filter((candle) =>
    Number.isFinite(Date.parse(candle?.open_time))
    && Date.parse(candle.open_time) <= expectedLastOpen
  );

  if (hasCompleteCandleWindow(cached, historyCandles, expectedLastOpen, intervalMs)) {
    addScanCount(timingMetrics, "historyExpectedCandles", historyCandles);
    addScanCount(timingMetrics, "historyCachedCandles", historyCandles);
    addScanCount(timingMetrics, "historyCompleteCacheSymbols");
    return { candles: cached, cacheHit: true };
  }

  // Backfill only absent open times; never redownload candles already in SQLite.
  const missingRanges = getMissingCandleRanges(
    cached,
    expectedStartOpen,
    historyCandles,
    intervalMs
  );
  const missingCandleCount = missingRanges.reduce((sum, range) =>
    sum + Math.floor((range.endOpenTime - range.startOpenTime) / intervalMs) + 1, 0);
  const cachedExpectedCount = historyCandles - missingCandleCount;
  addScanCount(timingMetrics, "historyExpectedCandles", historyCandles);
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

  const merged = mergeCandleHistory(cached, downloaded, historyCandles);
  const remainingMissingRanges = getMissingCandleRanges(
    merged, expectedStartOpen, historyCandles, intervalMs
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
  // The configured history count is a maximum, not a minimum. A newly
  // listed symbol may have fewer candles; HARSI can calculate from those.
  // Only the two-candle price-cross filter requires two closed candles.
  const consecutiveHistory = getConsecutiveCandleTail(merged, expectedLastOpen, intervalMs);
  if (consecutiveHistory.length < MIN_PRICE_FILTER_CANDLES) {
    addScanCount(timingMetrics, "historyIncompleteSymbols");
    throw new IncompleteCandleHistoryError(
      MIN_PRICE_FILTER_CANDLES,
      consecutiveHistory.length
    );
  }

  if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");

  // Newly downloaded history is returned with its symbol's pending batch and
  // written inside the scan-wide SQLite transaction. It remains uncommitted
  // until the full scan succeeds, so cancellation or failure rolls it back.
  return { candles: consecutiveHistory, newCandles, cacheHit: !historyRequestMade };
}


/**
 * Fetch only the requested closed-candle range from MEXC. Unlike the legacy
 * history-cache path, this helper never reads or writes an OHLCV archive.
 */
export async function fetchClosedCandleRangeFromMexc(
  mexc, symbol, timeframe, startOpenMs, endOpenMs, candleSeconds, signal, timingMetrics = null
) {
  const intervalMs = candleSeconds * 1000;
  if (!Number.isSafeInteger(startOpenMs) || !Number.isSafeInteger(endOpenMs)
      || endOpenMs < startOpenMs || (endOpenMs - startOpenMs) % intervalMs !== 0) {
    throw new RangeError("Incremental candle range must align to the timeframe.");
  }
  const expectedCount = Math.floor((endOpenMs - startOpenMs) / intervalMs) + 1;
  const chunks = splitCandleRangeIntoChunks(startOpenMs, endOpenMs, intervalMs);
  const downloaded = [];

  for (const chunk of chunks) {
    if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
    const requestBudget = { remaining: 3, used: 0 };
    let chunkCandles = [];
    let completed = false;
    for (let attempt = 0; attempt < 3 && requestBudget.remaining > 0; attempt += 1) {
      if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
      if (attempt > 0) addScanCount(timingMetrics, "incrementalCandleRetryAttempts");
      const startedAt = scanTimer();
      try {
        const response = await mexc.getCandles(
          symbol,
          timeframe,
          Math.floor(chunk.startOpenTime / 1000),
          Math.floor((chunk.endOpenTime + intervalMs - 1000) / 1000),
          { attemptBudget: requestBudget }
        );
        if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
        const valid = (Array.isArray(response) ? response : []).filter((candle) => {
          const openTime = Date.parse(candle?.open_time);
          return openTime >= chunk.startOpenTime
            && openTime <= chunk.endOpenTime
            && hasValidCandleOhlc(candle);
        });
        chunkCandles = mergeCandleHistory(chunkCandles, valid, Math.max(1, valid.length));
        completed = true;
        addScanCount(timingMetrics, "incrementalMexcRequests");
        addScanCount(timingMetrics, "incrementalDownloadedCandles", valid.length);
        break;
      } catch (error) {
        if (signal?.aborted || error?.name === "AbortError") throw error;
        if (!isRetryableHistoryRequestError(error) || requestBudget.remaining <= 0 || attempt === 2) {
          throw error;
        }
      } finally {
        addScanTiming(timingMetrics, "mexcCandleRequestMs", scanTimer() - startedAt);
      }
    }
    if (!completed) throw new Error(`MEXC did not return the requested incremental candles for ${symbol}.`);
    downloaded.push(...chunkCandles);
  }
  return mergeCandleHistory([], downloaded, expectedCount);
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
  throwIfAborted();
  const historyCandles = historyLimitFor(timeframe);
  const liveWindow = getLiveCandleWindow(serverNowMs, timeframe, historyCandles);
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
    historicalCandles: historyCandles,
    minimumPriceFilterCandles: MIN_PRICE_FILTER_CANDLES,
    currentCandleOpen: currentOpen
  });

  // Stores with compact HARSI checkpoints use RAM-only history fetches;
  // the legacy loader remains solely for compatibility with older store adapters.
  const supportsIncrementalState =
    typeof store.getIncrementalHarsiStatesBatch === "function"
    && typeof store.persistIncrementalHarsiStates === "function";
  const historicalLoader = supportsIncrementalState
    ? null
    : createHistoricalCandleBatchLoader(
      store,
      new Date(currentOpen * 1000).toISOString(),
      historyCandles,
      timeframe,
      timingMetrics
    );

  // Load compact continuation states and the two price-filter candles before workers start.
  const incrementalStates = Object.create(null);
  const priceFilterCandlesBySymbol = Object.create(null);
  if (supportsIncrementalState) {
    const stateReadStartedAt = scanTimer();
    for (let offset = 0; offset < contracts.length; offset += 400) {
      throwIfAborted();
      const symbols = contracts.slice(offset, offset + 400).map((contract) => contract.symbol);
      const states = await store.getIncrementalHarsiStatesBatch(symbols, timeframe);
      Object.assign(incrementalStates, states);
    }
    addScanTiming(timingMetrics, "incrementalHarsiStateReadMs", scanTimer() - stateReadStartedAt, contracts.length);
  }
  if (supportsIncrementalState && typeof store.getPriceFilterCandlesBatch === "function") {
    const filterReadStartedAt = scanTimer();
    for (let offset = 0; offset < contracts.length; offset += 400) {
      throwIfAborted();
      const symbols = contracts.slice(offset, offset + 400).map((contract) => contract.symbol);
      const rows = await store.getPriceFilterCandlesBatch(symbols, timeframe);
      Object.assign(priceFilterCandlesBySymbol, rows);
    }
    addScanTiming(timingMetrics, "priceFilterCandleReadMs", scanTimer() - filterReadStartedAt, contracts.length);
  }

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
          const changedItems = batch.filter((item) => item.persist !== false);
          if (!supportsIncrementalState && changedItems.length > 0) {
            await store.persistCurrentBatch(changedItems, timeframe, signal);
          }
          if (supportsIncrementalState && changedItems.length > 0) {
            await store.persistIncrementalHarsiStates(
              changedItems.map((item) => item.incrementalState),
              signal
            );
          }
          if (typeof store.persistPriceFilterCandles === "function" && changedItems.length > 0) {
            await store.persistPriceFilterCandles(
              changedItems.map((item) => ({
                symbol: item.contract.symbol,
                timeframe,
                candles: item.priceFilterCandles
              })),
              signal
            );
          }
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
        let current;
        let previous;
        let currentHarsi;
        let incrementalState;
        let priceFilterCandles;
        let shouldPersist = true;
        let initialHistory = null;
        const expectedLastOpenMs = (currentOpen - candleSeconds) * 1000;
        const intervalMs = candleSeconds * 1000;
        const savedState = supportsIncrementalState ? (incrementalStates[contract.symbol] || null) : null;

        const harsiStartedAt = scanTimer();
        if (!supportsIncrementalState) {
          initialHistory = await getLocalHistoricalCandles(
            store, mexc, contract.symbol, currentOpen, signal, timeframe, candleSeconds,
            historicalLoader, timingMetrics
          );
          current = initialHistory.candles.at(-1);
          previous = initialHistory.candles.at(-2);
          if (initialHistory.cacheHit) historyCacheHits += 1;
          else historyBackfills += 1;
          const calculation = calculateHarsiWithState(initialHistory.candles, null);
          currentHarsi = calculation.rows.at(-1);
          incrementalState = {
            symbol: contract.symbol, timeframe, state: calculation.state,
            lastCandleOpenTime: current?.open_time, pendingHourlyCandle: null
          };
          priceFilterCandles = initialHistory.candles.slice(-2);
        } else {
          const savedCalculation = savedState?.state;
          const savedOpenMs = Date.parse(savedState?.lastCandleOpenTime || "");
          const savedFilter = getConsecutiveCandleTail(
            priceFilterCandlesBySymbol[contract.symbol] || [],
            savedOpenMs,
            intervalMs
          );
          const savedStateValid = Boolean(
            savedState
            && savedState.symbol === contract.symbol
            && savedState.timeframe === timeframe
            && Number.isFinite(savedOpenMs)
            && savedCalculation
            && savedCalculation.calculationVersion === HARSI_CALCULATION_VERSION
            && savedState.calculationVersion === HARSI_CALCULATION_VERSION
            && savedCalculation.calculationVersion === savedState.calculationVersion
            && Number.isSafeInteger(savedCalculation.processedCandles)
            && savedCalculation.processedCandles > 0
            && savedCalculation.processedCandles === savedState.processedCandles
            && savedCalculation.harsiState
            && typeof savedCalculation.harsiState === "object"
            && Number.isFinite(savedCalculation.harsiState.previousCloseRsi)
            && Number.isFinite(savedCalculation.harsiState.previousHaOpen)
            && Number.isFinite(savedCalculation.harsiState.previousHaClose)
            && ["closeState", "highState", "lowState"].every((key) => {
              const rsi = savedCalculation.harsiState[key];
              if (!rsi || !Number.isFinite(rsi.previousValue)
                  || !Number.isFinite(rsi.previousAverageGain)
                  || !Number.isFinite(rsi.previousAverageLoss)) return false;
              return savedCalculation.processedCandles >= HARSI_LENGTH + 1
                || (Number.isFinite(rsi.initialGainTotal)
                  && Number.isFinite(rsi.initialLossTotal));
            })
            && savedFilter.length === 2
            && Date.parse(savedFilter[1].open_time) === savedOpenMs
          );

          let incrementalCandles = null;
          if (savedStateValid && savedOpenMs === expectedLastOpenMs) {
            // Nothing new closed: reuse the two saved price candles and HARSI value.
            current = savedFilter[1];
            previous = savedFilter[0];
            currentHarsi = { ha_close: savedCalculation.harsiState.previousHaClose };
            incrementalState = savedState;
            priceFilterCandles = savedFilter;
            shouldPersist = false;
            historyCacheHits += 1;
          } else if (savedStateValid && savedOpenMs < expectedLastOpenMs) {
            const nextOpenMs = savedOpenMs + intervalMs;
            incrementalCandles = await fetchClosedCandleRangeFromMexc(
              mexc, contract.symbol, timeframe, nextOpenMs, expectedLastOpenMs,
              candleSeconds, signal, timingMetrics
            );
            const expectedNewCount = Math.floor((expectedLastOpenMs - nextOpenMs) / intervalMs) + 1;
            const newTail = getConsecutiveCandleTail(
              incrementalCandles, expectedLastOpenMs, intervalMs
            );
            if (newTail.length === expectedNewCount
                && Date.parse(newTail[0].open_time) === nextOpenMs) {
              const combined = [...savedFilter, ...newTail];
              const latestTwo = getConsecutiveCandleTail(combined, expectedLastOpenMs, intervalMs);
              current = latestTwo.at(-1);
              previous = latestTwo.at(-2);
              const calculation = calculateHarsiWithState(newTail, savedCalculation);
              currentHarsi = calculation.rows.at(-1);
              incrementalState = {
                symbol: contract.symbol, timeframe, state: calculation.state,
                lastCandleOpenTime: current?.open_time, pendingHourlyCandle: null
              };
              priceFilterCandles = latestTwo.slice(-2);
              historyBackfills += 1;
            }
          }

          if (!current || !previous || !priceFilterCandles || !currentHarsi) {
            // Missing, corrupt, outdated, or discontinuous checkpoints are rebuilt
            // from the configured maximum history, held in RAM only.
            const initialStartOpenMs = (currentOpen - historyCandles * candleSeconds) * 1000;
            const downloadedHistory = await fetchClosedCandleRangeFromMexc(
              mexc, contract.symbol, timeframe, initialStartOpenMs, expectedLastOpenMs,
              candleSeconds, signal, timingMetrics
            );
            const initialTail = getConsecutiveCandleTail(
              downloadedHistory, expectedLastOpenMs, intervalMs
            );
            if (initialTail.length < MIN_PRICE_FILTER_CANDLES) {
              throw new IncompleteCandleHistoryError(
                MIN_PRICE_FILTER_CANDLES, initialTail.length
              );
            }
            initialHistory = { candles: initialTail };
            current = initialHistory.candles.at(-1);
            previous = initialHistory.candles.at(-2);
            const calculation = calculateHarsiWithState(initialHistory.candles, null);
            currentHarsi = calculation.rows.at(-1);
            incrementalState = {
              symbol: contract.symbol, timeframe, state: calculation.state,
              lastCandleOpenTime: current?.open_time, pendingHourlyCandle: null
            };
            priceFilterCandles = initialHistory.candles.slice(-2);
            shouldPersist = true;
            historyBackfills += 1;
          }
        }

        addScanTiming(timingMetrics, "harsiCalculationMs", scanTimer() - harsiStartedAt);
        if (!current || !previous || priceFilterCandles?.length !== 2) {
          throw new Error("The two latest closed candles required by the price filter are unavailable.");
        }
        if (!currentHarsi || typeof currentHarsi.ha_close !== "number" || !Number.isFinite(currentHarsi.ha_close)) {
          throw new Error("HARSI value is unavailable for the latest closed candle.");
        }
        if (Date.parse(current.open_time) !== expectedLastOpenMs
            || Date.parse(previous.open_time) !== expectedLastOpenMs - intervalMs) {
          throw new Error("The latest two closed candles are not consecutive or current.");
        }

        validCurrentCandles += 1;
        if (timeframe === "Min15" && initialHistory) {
          const utcDayStart = new Date(serverNowMs);
          utcDayStart.setUTCHours(0, 0, 0, 0);
          const dayStartMs = utcDayStart.getTime();
          let firstDailyIndex = initialHistory.candles.length;
          while (firstDailyIndex > 0
              && Date.parse(initialHistory.candles[firstDailyIndex - 1].open_time) >= dayStartMs) {
            firstDailyIndex -= 1;
          }
          dailyVwapCandlesBySymbol.set(contract.symbol, initialHistory.candles.slice(firstDailyIndex));
        }
        throwIfAborted();

        pending.push({
          contract, current, previous, currentHarsi, incrementalState,
          priceFilterCandles,
          historicalCandles: [],
          persist: shouldPersist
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
    publishProgress(null, "harsi_completed");
  }

  if (timeframe === "Min15") {
    publishProgress(null, "calculating_vwap");
    const calculationStartedAt = scanTimer();
    const utcDate = new Date(serverNowMs).toISOString().slice(0, 10);
    const dailyVwapStates = Object.create(null);
    const hasBatchedVwapStates = typeof store.getDailyVwapStatesBatch === "function";
    if (hasBatchedVwapStates) {
      const stateReadStartedAt = scanTimer();
      const symbols = results.map((result) => result.symbol);
      for (let offset = 0; offset < symbols.length; offset += 400) {
        throwIfAborted();
        Object.assign(
          dailyVwapStates,
          await store.getDailyVwapStatesBatch(symbols.slice(offset, offset + 400), utcDate)
        );
      }
      addScanTiming(timingMetrics, "dailyVwapStateReadMs", scanTimer() - stateReadStartedAt, symbols.length);
    }
    const dailyVwapRows = await Promise.all(results.map(async (result) => {
      const vwap = await getSharedDailyVwap({
        mexc,
        store,
        symbol: result.symbol,
        serverNowMs,
        nowSeconds,
        cache: dailyVwapCache,
        cachedCandles: dailyVwapCandlesBySymbol.get(result.symbol) || null,
        savedState: hasBatchedVwapStates
          ? (dailyVwapStates[result.symbol] || null) : undefined,
        timingMetrics
      });
      return {
        symbol: result.symbol,
        utc_date: vwap.utc_date,
        vwap_daily: vwap.vwap_daily,
        price_volume_sum: vwap.price_volume_sum,
        volume_sum: vwap.volume_sum,
        daily_candle_count: vwap.daily_candle_count,
        last_closed_candle_open_time: vwap.last_closed_candle_open_time
      };
    }));
    addScanTiming(timingMetrics, "dailyVwapCalculationMs", scanTimer() - calculationStartedAt, dailyVwapRows.length);
    throwIfAborted();

    publishProgress(null, "saving_vwap");
    if (dailyVwapRows.length > 0) {
      if (typeof store.persistDailyVwapStateBatch !== "function") {
        throw new Error("The local store does not support cumulative daily VWAP state persistence.");
      }
      const vwapPersistenceStartedAt = scanTimer();
      await store.persistDailyVwapStateBatch(dailyVwapRows, signal);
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
