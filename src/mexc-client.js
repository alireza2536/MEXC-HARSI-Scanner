import { config } from "./config.js";
import { splitCandleRangeIntoChunks, MAX_CANDLES_PER_REQUEST } from "./candle-history-cache.js";

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(new DOMException("Scan was stopped.", "AbortError"));
    return;
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    reject(new DOMException("Scan was stopped.", "AbortError"));
  };
  signal?.addEventListener("abort", onAbort, { once: true });
});

// Base-asset codes for fiat-pegged and other stable-value tokens.
export const STABLECOIN_BASE_ASSETS = new Set([
  "USDT", "USDC", "BUSD", "TUSD", "FDUSD", "USDP", "DAI", "USDS",
  "USDE", "USDD", "PYUSD", "GUSD", "FRAX", "LUSD", "CRVUSD", "SUSD",
  "USTC", "UST", "EUR", "EURT", "EURC", "AEUR", "EURI", "EUROC",
  "USD1", "RLUSD", "USD0", "USDQ", "USDX", "USDK"
]);

export function isStablecoinBaseAsset(baseCoin) {
  return STABLECOIN_BASE_ASSETS.has(String(baseCoin || "").trim().toUpperCase());
}

// Traditional-market instruments, fiat currencies, and gold-backed tokens are excluded.
export const TRADITIONAL_MARKET_BASE_ASSETS = new Set([
  "XAU", "XAG", "GOLD", "SILVER", "PLATINUM", "PALLADIUM",
  "OIL", "WTI", "BRENT", "USOIL", "UKOIL", "CRUDEOIL",
  "NG", "NGAS", "NATGAS", "GAS", "NATURALGAS", "COPPER", "PAXG", "XAUT",
  "DXY", "SPX", "SP500", "US500", "NAS100", "US100", "NASDAQ",
  "US30", "DJ30", "DOW", "GER40", "DE40", "DAX", "UK100",
  "FTSE", "JP225", "NIKKEI", "HK50", "HSI", "FRA40", "CAC40",
  "AUS200", "ASX200", "VIX",
  "USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD",
  "CNY", "CNH", "HKD", "SGD", "INR", "KRW", "TRY", "RUB",
  "BRL", "MXN", "ZAR", "AED", "SAR", "PLN", "SEK", "NOK",
  "DKK", "THB", "IDR", "PHP", "VND"
]);

export function isTraditionalMarketBaseAsset(baseCoin) {
  return TRADITIONAL_MARKET_BASE_ASSETS.has(String(baseCoin || "").trim().toUpperCase());
}

export function isStockInstrument(value) {
  return String(value || "").trim().toUpperCase().includes("STOCK");
}

// MEXC contract detail does not expose a universal asset-class field.
// Use all descriptive metadata it does provide to reject explicitly tagged
// equities, ETFs, indices, FX, and commodity instruments. Do not infer that
// an arbitrary ticker-shaped baseCoin is a stock: many crypto assets use that form.
const NON_CRYPTO_METADATA_PATTERN =
  /(?:^|[^A-Z0-9])(?:STOCKS?|EQUIT(?:Y|IES)|SHARES?|ETF|ETFS|INDEX|INDICES|INDUSTRIALS?|COMMODIT(?:Y|IES)|PRECIOUS\s+METALS?|FOREX|FX\s+PAIR|CURRENCY\s+PAIR|ENERGY\s+MARKET)(?:$|[^A-Z0-9])/i;

export function isNonCryptoInstrument(contract = {}) {
  const baseCoin = contract.baseCoin || String(contract.symbol || "").replace(/[_-]?USDT$/i, "");
  if (!isEligibleCryptoBaseAsset(baseCoin) || isStockInstrument(contract.symbol)) return true;

  const metadata = [
    contract.displayName,
    contract.displayNameEn,
    contract.baseCoinName,
    contract.conceptPlate,
    contract.conceptPlateName,
    contract.category,
    contract.assetType,
    contract.instrumentType
  ].flat(Infinity).filter(Boolean).join(" ");

  return NON_CRYPTO_METADATA_PATTERN.test(metadata)
    || /(?:^|[^A-Z0-9])(?:SPX|SP500|US500|NAS100|US100|NASDAQ|US30|DJ30|DAX|GER40|DE40|UK100|FTSE|JP225|NIKKEI|HK50|HSI|VIX)(?:$|[^A-Z0-9])/i.test(
      [contract.symbol, baseCoin].filter(Boolean).join(" ")
    );
}

export function isEligibleCryptoBaseAsset(baseCoin) {
  return !isStablecoinBaseAsset(baseCoin)
    && !isTraditionalMarketBaseAsset(baseCoin)
    && !isStockInstrument(baseCoin);
}

function parseCandlePayload(data, symbol, intervalSeconds) {
  const invalid = (message) => {
    throw new Error(message);
  };
  if (!data || !Array.isArray(data.time)) {
    invalid(`Invalid candle response for ${symbol}: missing time array`);
  }
  if (data.time.length === 0) {
    const error = new Error(`Empty candle response for ${symbol}`);
    error.emptyCandleResponse = true;
    throw error;
  }
  const fields = ["open", "high", "low", "close", "vol", "amount"];
  for (const field of fields) {
    if (!Array.isArray(data[field]) || data[field].length !== data.time.length) {
      invalid(`Malformed ${field} candle array for ${symbol}`);
    }
  }
  const numberAt = (value, field, index) => {
    if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
      invalid(`Missing ${field} candle value for ${symbol} at index ${index}`);
    }
    const number = Number(value);
    if (!Number.isFinite(number)) invalid(`Non-numeric ${field} candle value for ${symbol} at index ${index}`);
    return number;
  };
  return data.time.map((time, index) => {
    const openTime = numberAt(time, "time", index);
    const values = {
      open_price: numberAt(data.open[index], "open", index),
      high_price: numberAt(data.high[index], "high", index),
      low_price: numberAt(data.low[index], "low", index),
      close_price: numberAt(data.close[index], "close", index),
      volume: numberAt(data.vol[index], "volume", index),
      amount: numberAt(data.amount[index], "amount", index)
    };
    const { open_price: open, high_price: high, low_price: low, close_price: close, volume, amount } = values;
    if (openTime <= 0 || open <= 0 || high <= 0 || low <= 0 || close <= 0
        || high < Math.max(open, low, close) || low > Math.min(open, high, close)
        || volume < 0 || amount < 0) {
      invalid(`Invalid OHLC or volume values for ${symbol} at index ${index}`);
    }
    const openDate = new Date(openTime * 1000);
    const closeDate = new Date((openTime + intervalSeconds) * 1000);
    if (!Number.isFinite(openDate.getTime()) || !Number.isFinite(closeDate.getTime())) {
      invalid(`Invalid candle timestamp for ${symbol} at index ${index}`);
    }
    return {
      symbol,
      open_time: openDate.toISOString(),
      close_time: closeDate.toISOString(),
      ...values
    };
  });
}

function getMexcRouteGroup(requestPath) {
  const path = String(requestPath || "");
  if (path.includes("/contract/detail") || path.includes("/contract/ticker")) return "contracts";
  if (path.includes("/contract/ping")) return "server_time";
  if (path.includes("/contract/kline/")) return "candles";
  return "other";
}

function isDirectConnectivityFailure(error, timeoutSignal, requestStage, httpStatus) {
  if (timeoutSignal?.aborted || (Number(httpStatus) >= 500 && Number(httpStatus) <= 599)) return true;
  return requestStage === "fetch" && (
    error instanceof TypeError
    || /failed to fetch|network request failed|load failed|timed out|timeout/i.test(String(error?.message || ""))
  );
}

function getRetryAfterMs(response) {
  const retryAfter = response?.headers?.get?.("retry-after");
  if (!retryAfter) return 0;
  const parsed = /^[0-9]+(?:[.][0-9]+)?$/.test(retryAfter.trim())
    ? Number(retryAfter) * 1000
    : Date.parse(retryAfter) - Date.now();
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function classifyMexcRequestFailure(error, { stage, httpStatus, timeoutSignal, scanSignal, pauseSignal } = {}) {
  if (scanSignal?.aborted) return "cancelled";
  if (error?.emptyCandleResponse === true) return "empty_candle_response";
  if (pauseSignal?.aborted) return "network_pause";
  if (error?.name === "AbortError") return "cancelled";
  if (Number(httpStatus) === 429) return "http_429";
  if (Number(httpStatus) >= 500 && Number(httpStatus) <= 599) return "http_5xx";
  if (timeoutSignal?.aborted || error?.name === "TimeoutError"
      || /timed?\s*out|timeout|ETIMEDOUT|signal timed out/i.test(String(error?.message || ""))) return "timeout";
  if (stage === "response_json" || /invalid JSON|JSON parse|unexpected token/i.test(String(error?.message || ""))) return "json_parse";
  if (stage === "api_response" || /^MEXC API error/i.test(String(error?.message || ""))) return "api_error";
  // HTTP 200 confirms transport succeeded; failures after decoding belong to
  // payload validation, not the HTTP error bucket.
  if (stage === "response_validation") return "response_validation";
  if (stage === "fetch" && (
    error instanceof TypeError
    || /failed to fetch|network request failed|load failed|ECONN|ENOTFOUND|socket|network error/i.test(String(error?.message || ""))
  )) return "transport";
  if (httpStatus !== null && httpStatus !== undefined && Number.isInteger(Number(httpStatus))) return "http_error";
  return "validation_or_other";
}

export function createMexcRequestLimiter() {
  let nextRequestAt = 0;
  let nextProbeRequestAt = 0;
  let cooldownUntil = 0;
  let cooldownRevision = 0;
  let currentGlobalSpacingMs = 100;
  let scanInitialGlobalSpacingMs = currentGlobalSpacingMs;
  let minObservedGlobalSpacingMs = currentGlobalSpacingMs;
  let maxObservedGlobalSpacingMs = currentGlobalSpacingMs;
  let spacingChangeCount = 0;
  const spacingChanges = [];
  const scheduledSlotsBySpacingMs = Object.create(null);
  let lastRequestStartAt = null;
  let requestStartIntervalTotalMs = 0;
  let requestStartIntervalCount = 0;
  let requestStartIntervalMinMs = 0;
  let requestStartIntervalMaxMs = 0;
  let stableWindows = 0;
  let windowRequests = 0;
  let windowFailures = 0;
  let windowRateLimits = 0;
  let windowResponseTimeTotalMs = 0;
  const nextEndpointRequestAt = new Map();
  const directRouteHealth = new Map();
  const failureCategories = Object.create(null);
  const failureSamples = [];
  const retryAfterSamples = [];
  const routeStats = {
    direct: { attempts: 0, successes: 0, failures: 0, responseTimeTotalMs: 0, responseTimeMaxMs: 0 },
    proxy: { attempts: 0, successes: 0, failures: 0, responseTimeTotalMs: 0, responseTimeMaxMs: 0 }
  };
  const routeHealthFor = (group) => {
    if (!directRouteHealth.has(group)) {
      directRouteHealth.set(group, {
        directHealthy: false,
        preferredRoute: "proxy",
        nextProbeAt: 0,
        probeInFlight: false
      });
    }
    return directRouteHealth.get(group);
  };
  const metrics = {
    requestAttempts: 0,
    successfulRequests: 0,
    failedAttempts: 0,
    pressureFailures: 0,
    rateLimitResponses: 0,
    retryAfterHeaderCount: 0,
    retryAfterDelayTotalMs: 0,
    retryAfterDelayMaxMs: 0,
    retryAfterExtendedCooldownCount: 0,
    retryAfterExtraDelayTotalMs: 0,
    responseTimeTotalMs: 0,
    responseTimeMaxMs: 0,
    limiterWaitTotalMs: 0,
    limiterWaitMaxMs: 0,
    limiterWaitCount: 0,
    globalQueueWaitTotalMs: 0,
    globalQueueWaitMaxMs: 0,
    globalQueueWaitCount: 0,
    endpointPacingWaitTotalMs: 0,
    endpointPacingWaitMaxMs: 0,
    endpointPacingWaitCount: 0,
    cooldownWaitTotalMs: 0,
    cooldownWaitMaxMs: 0,
    cooldownWaitCount: 0,
    cooldownEvents: 0,
    limiterPlannedWaitTotalMs: 0,
    limiterPlannedWaitMaxMs: 0,
    limiterPlannedWaitCount: 0,
    unattributedWaitTotalMs: 0,
    unattributedWaitMaxMs: 0,
    unattributedWaitCount: 0,
    requestStartCount: 0
  };

  const endpointPolicy = (requestPath) => {
    const path = String(requestPath || "");
    if (path.includes("/contract/detail")) return { key: "detail", spacingMs: 5000 };
    if (path.includes("/contract/ticker")) return { key: "ticker", spacingMs: 200 };
    if (path.includes("/contract/ping")) return { key: "ping", spacingMs: 50 };
    if (path.includes("/contract/kline/")) return { key: "kline", spacingMs: 100 };
    return { key: "default", spacingMs: 50 };
  };

  const setGlobalSpacing = (nextSpacingMs, reason) => {
    const next = 100; // Keep the requested 100ms global spacing; cooldowns still protect against API pressure.
    if (next === currentGlobalSpacingMs) return;
    const previous = currentGlobalSpacingMs;
    currentGlobalSpacingMs = next;
    spacingChangeCount += 1;
    minObservedGlobalSpacingMs = Math.min(minObservedGlobalSpacingMs, next);
    maxObservedGlobalSpacingMs = Math.max(maxObservedGlobalSpacingMs, next);
    spacingChanges.push({
      fromMs: previous, toMs: next, reason,
      afterRequestAttempts: metrics.requestAttempts
    });
    if (spacingChanges.length > 20) spacingChanges.shift();
  };

  const finishWindowIfReady = () => {
    if (windowRequests < 20) return;
    const errorRate = windowFailures / windowRequests;
    const averageResponseMs = windowResponseTimeTotalMs / windowRequests;
    const underPressure = windowRateLimits > 0 || errorRate >= 0.10 || averageResponseMs > 1500;
    if (underPressure) {
      setGlobalSpacing(currentGlobalSpacingMs + 20, "pressure_increase");
      stableWindows = 0;
    } else if (errorRate < 0.02 && windowRateLimits === 0 && averageResponseMs < 800) {
      stableWindows += 1;
      if (stableWindows >= 3) {
        setGlobalSpacing(currentGlobalSpacingMs - 10, "stable_decrease");
        stableWindows = 0;
      }
    } else {
      stableWindows = 0;
    }
    windowRequests = 0;
    windowFailures = 0;
    windowRateLimits = 0;
    windowResponseTimeTotalMs = 0;
  };

  const recordWindowResult = (failed, responseTimeMs = null) => {
    windowRequests += 1;
    if (failed) windowFailures += 1;
    if (Number.isFinite(Number(responseTimeMs))) {
      windowResponseTimeTotalMs += Math.max(0, Number(responseTimeMs));
    }
    finishWindowIfReady();
  };

  const waitForRequestSlot = async function (signal, requestPath) {
    const endpoint = endpointPolicy(requestPath);
    while (true) {
      if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
      const now = Date.now();
      const endpointAt = nextEndpointRequestAt.get(endpoint.key) || 0;
      // Attribute the cooldown first, then queue and endpoint pacing.
      // Queue reservations may already be positioned after the cooldown; in
      // that case only the additional spacing belongs to the queue metric.
      const cooldownWaitMs = Math.max(0, cooldownUntil - now);
      const globalQueueWaitMs = Math.max(0, nextRequestAt - Math.max(now, cooldownUntil));
      const endpointPacingWaitMs = Math.max(
        0,
        endpointAt - Math.max(now, cooldownUntil, nextRequestAt)
      );
      const scheduledAt = Math.max(now, nextRequestAt, endpointAt, cooldownUntil);
      const reservationRevision = cooldownRevision;
      const reservedSpacingMs = currentGlobalSpacingMs;
      scheduledSlotsBySpacingMs[reservedSpacingMs] = (scheduledSlotsBySpacingMs[reservedSpacingMs] || 0) + 1;
      minObservedGlobalSpacingMs = Math.min(minObservedGlobalSpacingMs, reservedSpacingMs);
      maxObservedGlobalSpacingMs = Math.max(maxObservedGlobalSpacingMs, reservedSpacingMs);
      nextRequestAt = scheduledAt + reservedSpacingMs;
      nextEndpointRequestAt.set(endpoint.key, scheduledAt + endpoint.spacingMs);
      const wait = scheduledAt - now;
      if (wait > 0) {
        metrics.limiterPlannedWaitTotalMs += wait;
        metrics.limiterPlannedWaitMaxMs = Math.max(metrics.limiterPlannedWaitMaxMs, wait);
        metrics.limiterPlannedWaitCount += 1;
        const waitStartedAt = Date.now();
        let actualWaitMs = 0;
        try {
          await sleep(wait, signal);
        } finally {
          actualWaitMs = Math.max(0, Date.now() - waitStartedAt);
          metrics.limiterWaitTotalMs += actualWaitMs;
          metrics.limiterWaitMaxMs = Math.max(metrics.limiterWaitMaxMs, actualWaitMs);
          metrics.limiterWaitCount += 1;

          // Attribute only elapsed time, in the same incremental order used
          // to construct scheduledAt. A cancelled wait therefore records no
          // more than the time actually spent waiting.
          let remainingWaitMs = actualWaitMs;
          for (const [prefix, plannedDuration] of [
            ["cooldown", cooldownWaitMs],
            ["globalQueue", globalQueueWaitMs],
            ["endpointPacing", endpointPacingWaitMs]
          ]) {
            const duration = Math.min(remainingWaitMs, plannedDuration);
            if (duration <= 0) continue;
            const totalKey = `${prefix}WaitTotalMs`;
            const maxKey = `${prefix}WaitMaxMs`;
            const countKey = `${prefix}WaitCount`;
            metrics[totalKey] += duration;
            metrics[maxKey] = Math.max(metrics[maxKey], duration);
            metrics[countKey] += 1;
            remainingWaitMs -= duration;
          }
          if (remainingWaitMs > 0) {
            metrics.unattributedWaitTotalMs += remainingWaitMs;
            metrics.unattributedWaitMaxMs = Math.max(metrics.unattributedWaitMaxMs, remainingWaitMs);
            metrics.unattributedWaitCount += 1;
          }
          console.info(JSON.stringify({
            event: "mexc_limiter_wait_diagnostic",
            endpoint: endpoint.key,
            plannedGlobalQueueWaitMs: globalQueueWaitMs,
            plannedEndpointPacingWaitMs: endpointPacingWaitMs,
            plannedCooldownWaitMs: cooldownWaitMs,
            plannedTotalWaitMs: wait,
            actualWaitMs,
            unattributedWaitMs: remainingWaitMs,
            cancelled: Boolean(signal?.aborted)
          }));
        }
      }
      if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
      // A 429 may have invalidated this reservation while it was sleeping.
      // Re-enter the scheduler so pre-cooldown slots cannot burst together.
      if (reservationRevision !== cooldownRevision) continue;
      if (Date.now() >= cooldownUntil) return;
    }
  };
  waitForRequestSlot.waitForProbeSlot = async (signal) => {
    if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
    const now = Date.now();
    const scheduledAt = Math.max(now, nextProbeRequestAt);
    nextProbeRequestAt = scheduledAt + 1000;
    const wait = scheduledAt - now;
    if (wait > 0) await sleep(wait, signal);
    if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
  };
  waitForRequestSlot.deferFor = (milliseconds) => {
    const duration = Math.max(0, Number(milliseconds) || 0);
    const until = Date.now() + duration;
    cooldownUntil = Math.max(cooldownUntil, until);
    // Invalidate every slot reserved before this cooldown. Waiting callers
    // will re-enter the scheduler and receive fresh, spaced slots after it.
    cooldownRevision += 1;
    // Discard pre-cooldown queue reservations. Cooldown remains a separate
    // scheduling constraint and is accounted independently from queue delay.
    nextRequestAt = Date.now();
    nextEndpointRequestAt.clear();
    metrics.cooldownEvents += 1;
  };
  waitForRequestSlot.recordRequestStart = (startedAt = Date.now()) => {
    const currentStartAt = Number(startedAt) || Date.now();
    metrics.requestStartCount += 1;
    if (lastRequestStartAt !== null) {
      const intervalMs = Math.max(0, currentStartAt - lastRequestStartAt);
      requestStartIntervalTotalMs += intervalMs;
      requestStartIntervalCount += 1;
      requestStartIntervalMinMs = requestStartIntervalCount === 1
        ? intervalMs : Math.min(requestStartIntervalMinMs, intervalMs);
      requestStartIntervalMaxMs = Math.max(requestStartIntervalMaxMs, intervalMs);
    }
    lastRequestStartAt = currentStartAt;
  };
  waitForRequestSlot.recordAttempt = (route = null) => {
    metrics.requestAttempts += 1;
    if (routeStats[route]) routeStats[route].attempts += 1;
  };
  waitForRequestSlot.recordSuccess = (responseTimeMs = null, route = null) => {
    metrics.successfulRequests += 1;
    if (routeStats[route]) {
      routeStats[route].successes += 1;
      const elapsed = Math.max(0, Number(responseTimeMs) || 0);
      routeStats[route].responseTimeTotalMs += elapsed;
      routeStats[route].responseTimeMaxMs = Math.max(routeStats[route].responseTimeMaxMs, elapsed);
    }
    recordWindowResult(false, responseTimeMs);
  };
  waitForRequestSlot.recordDiagnosticFailure = ({ category = "validation_or_other", details = null } = {}) => {
    failureCategories[category] = (failureCategories[category] || 0) + 1;
    if (details) {
      failureSamples.push({ timestamp: Date.now(), category, ...details });
      if (failureSamples.length > 12) failureSamples.splice(0, failureSamples.length - 12);
    }
  };
  waitForRequestSlot.recordFailure = ({ pressure = false, responseTimeMs = null, category = "validation_or_other", details = null } = {}) => {
    // Keep failedAttempts backward-compatible while adding bounded, typed diagnostics.
    metrics.failedAttempts += 1;
    failureCategories[category] = (failureCategories[category] || 0) + 1;
    if (details) {
      failureSamples.push({ timestamp: Date.now(), category, ...details });
      if (failureSamples.length > 12) failureSamples.splice(0, failureSamples.length - 12);
      if (routeStats[details.route]) {
        routeStats[details.route].failures += 1;
        const elapsed = Math.max(0, Number(details.durationMs) || 0);
        routeStats[details.route].responseTimeTotalMs += elapsed;
        routeStats[details.route].responseTimeMaxMs = Math.max(routeStats[details.route].responseTimeMaxMs, elapsed);
      }
    }
    if (pressure) {
      metrics.pressureFailures += 1;
      recordWindowResult(true, responseTimeMs);
    }
  };
  waitForRequestSlot.recordRateLimit = () => {
    metrics.rateLimitResponses += 1;
    windowRateLimits += 1;
  };
  waitForRequestSlot.recordRetryAfter = ({ headerValue, delayMs, configuredCooldownMs, details = {} } = {}) => {
    if (headerValue === null || headerValue === undefined || String(headerValue).trim() === "") return;
    const delay = Math.max(0, Number(delayMs) || 0);
    const configured = Math.max(0, Number(configuredCooldownMs) || 0);
    const extra = Math.max(0, delay - configured);
    metrics.retryAfterHeaderCount += 1;
    metrics.retryAfterDelayTotalMs += delay;
    metrics.retryAfterDelayMaxMs = Math.max(metrics.retryAfterDelayMaxMs, delay);
    if (extra > 0) {
      metrics.retryAfterExtendedCooldownCount += 1;
      metrics.retryAfterExtraDelayTotalMs += extra;
    }
    retryAfterSamples.push({
      timestamp: Date.now(), headerValue: String(headerValue).slice(0, 80),
      delayMs: delay, configuredCooldownMs: configured, extraDelayMs: extra,
      ...details
    });
    if (retryAfterSamples.length > 12) retryAfterSamples.splice(0, retryAfterSamples.length - 12);
  };
  waitForRequestSlot.recordResponseTime = (milliseconds) => {
    const elapsed = Math.max(0, Number(milliseconds) || 0);
    metrics.responseTimeTotalMs += elapsed;
    metrics.responseTimeMaxMs = Math.max(metrics.responseTimeMaxMs, elapsed);
  };
  waitForRequestSlot.getMetrics = () => ({
    ...metrics,
    failureCategories: { ...failureCategories },
    failureSamples: failureSamples.map((sample) => ({ ...sample })),
    retryAfterSamples: retryAfterSamples.map((sample) => ({ ...sample })),
    routes: Object.fromEntries(Object.entries(routeStats).map(([route, values]) => [route, { ...values }])),
    currentGlobalSpacingMs,
    initialGlobalSpacingMs: scanInitialGlobalSpacingMs,
    minObservedGlobalSpacingMs,
    maxObservedGlobalSpacingMs,
    spacingChangeCount,
    spacingChanges: spacingChanges.map((change) => ({ ...change })),
    scheduledSlotsBySpacingMs: { ...scheduledSlotsBySpacingMs },
    requestStartIntervalCount,
    requestStartIntervalMinMs,
    requestStartIntervalMaxMs,
    requestStartIntervalAverageMs: requestStartIntervalCount > 0
      ? Number((requestStartIntervalTotalMs / requestStartIntervalCount).toFixed(1)) : 0,
    responseTimeAverageMs: metrics.successfulRequests + metrics.failedAttempts > 0
      ? Number((metrics.responseTimeTotalMs / (metrics.successfulRequests + metrics.failedAttempts)).toFixed(1))
      : 0
  });
  waitForRequestSlot.resetMetrics = () => {
    for (const key of Object.keys(metrics)) metrics[key] = 0;
    for (const key of Object.keys(failureCategories)) delete failureCategories[key];
    failureSamples.length = 0;
    retryAfterSamples.length = 0;
    for (const route of Object.values(routeStats)) {
      for (const key of Object.keys(route)) route[key] = 0;
    }
    windowRequests = 0;
    windowFailures = 0;
    windowRateLimits = 0;
    windowResponseTimeTotalMs = 0;
    stableWindows = 0;
    scanInitialGlobalSpacingMs = currentGlobalSpacingMs;
    minObservedGlobalSpacingMs = currentGlobalSpacingMs;
    maxObservedGlobalSpacingMs = currentGlobalSpacingMs;
    spacingChangeCount = 0;
    spacingChanges.length = 0;
    for (const key of Object.keys(scheduledSlotsBySpacingMs)) delete scheduledSlotsBySpacingMs[key];
    lastRequestStartAt = null;
    requestStartIntervalTotalMs = 0;
    requestStartIntervalCount = 0;
    requestStartIntervalMinMs = 0;
    requestStartIntervalMaxMs = 0;
  };
  waitForRequestSlot.isDirectRouteHealthy = (group) => routeHealthFor(group).directHealthy;
  waitForRequestSlot.getPreferredRoute = (group) => routeHealthFor(group).preferredRoute;
  waitForRequestSlot.setPreferredRoute = (group, route) => {
    if (route === "direct" || route === "proxy") routeHealthFor(group).preferredRoute = route;
  };
  waitForRequestSlot.isDirectRouteProbeInFlight = (group) => routeHealthFor(group).probeInFlight;
  waitForRequestSlot.beginDirectRouteProbe = (group) => {
    const state = routeHealthFor(group);
    if (state.directHealthy || state.probeInFlight || Date.now() < state.nextProbeAt) return false;
    state.probeInFlight = true;
    return true;
  };
  waitForRequestSlot.finishDirectRouteProbe = (group, healthy, retryDelayMs = 30_000) => {
    const state = routeHealthFor(group);
    // A real scan request may have superseded this probe while it was running.
    if (!state.probeInFlight) return;
    state.probeInFlight = false;
    state.directHealthy = Boolean(healthy);
    state.nextProbeAt = healthy ? 0 : Date.now() + Math.max(0, Number(retryDelayMs) || 0);
  };
  waitForRequestSlot.markDirectRouteHealthy = (group) => {
    const state = routeHealthFor(group);
    state.directHealthy = true;
    state.probeInFlight = false;
    state.nextProbeAt = 0;
  };
  waitForRequestSlot.markDirectRouteUnhealthy = (group) => {
    const state = routeHealthFor(group);
    state.directHealthy = false;
    state.probeInFlight = false;
    state.nextProbeAt = Date.now() + 30_000;
  };
  return waitForRequestSlot;
}
// One limiter for all clients in this WebView lifetime. Individual scans may
// still supply their own limiter when they need isolated cancellation queues.
let contractDetailsCache = null;
let contractDetailsExpiresAt = 0;

// Exposed for deterministic test isolation; the app does not need to call this.
export function clearMexcContractDetailsCache() {
  contractDetailsCache = null;
  contractDetailsExpiresAt = 0;
}

export class MexcClient {
  constructor({ signal, requestLimiter, onNetworkStatus, onRequestStatus, getDeviceNetworkStatus, networkRecoveryEnabled = true, networkRecoveryTimeoutMs = 30_000, networkProbeIntervalMs = 3_000 } = {}) {
    this.signal = signal;
    this.waitForRequestSlot = requestLimiter || createMexcRequestLimiter();
    this.onNetworkStatus = onNetworkStatus;
    this.onRequestStatus = typeof onRequestStatus === "function" ? onRequestStatus : null;
    this.getDeviceNetworkStatus = typeof getDeviceNetworkStatus === "function" ? getDeviceNetworkStatus : null;
    this.networkRecoveryEnabled = networkRecoveryEnabled !== false;
    this.networkRecoveryTimeoutMs = Math.max(0, Number(networkRecoveryTimeoutMs ?? 30_000));
    this.networkProbeIntervalMs = Math.max(250, Number(networkProbeIntervalMs ?? 3_000));
    this.networkRecoveryPromise = null;
    this.networkPauseController = new AbortController();
  }

  #reportRequest(path, state, details = {}) {
    if (!this.onRequestStatus) return;
    const labels = {
      "/api/v1/contract/ping": "دریافت ساعت سرور (Ping)",
      "/api/v1/contract/detail": "دریافت فهرست قراردادها",
      "/api/v1/contract/ticker": "دریافت قیمت‌های بازار"
    };
    this.onRequestStatus({ path, label: labels[path] || "دریافت اطلاعات کندل‌ها", state, ...details });
  }

  async #waitForNetworkRecovery(failedRequestError = null) {
    if (this.networkRecoveryPromise) return this.networkRecoveryPromise;
    const pauseController = this.networkPauseController;
    this.networkRecoveryPromise = (async () => {
      const deadline = Date.now() + this.networkRecoveryTimeoutMs;
      let lastStatus = null;
      const publishNetworkStatus = (status) => {
        if (status !== lastStatus) {
          lastStatus = status;
          this.onNetworkStatus?.(status);
        }
      };
      // Check Android's validated connectivity before pausing other workers.
      // A timeout or failed MEXC route does not mean the device is offline.
      if (this.getDeviceNetworkStatus) {
        try {
          const initialStatus = await this.getDeviceNetworkStatus();
          if (initialStatus?.validated === true) {
            publishNetworkStatus("online");
            return true;
          }
          if (initialStatus?.validated === false) {
            publishNetworkStatus(initialStatus.connected === true ? "weak" : "offline");
            if (!pauseController.signal.aborted) pauseController.abort();
          }
        } catch (statusError) {
          if (this.signal?.aborted || statusError?.name === "AbortError") {
            throw new DOMException("Scan was stopped.", "AbortError");
          }
        }
      } else {
        publishNetworkStatus("offline");
      }
      while (!this.signal?.aborted && Date.now() < deadline) {
        // Android's validated active-network capability is authoritative for
        // device connectivity. A connected-but-unvalidated network is weak or
        // has no usable internet; HTTP 429/5xx alone are never device-offline.
        if (this.getDeviceNetworkStatus) {
          try {
            const deviceStatus = await this.getDeviceNetworkStatus();
            if (deviceStatus && deviceStatus.validated === true) {
              // Device connectivity is independent of MEXC response latency.
              // A slow or timed-out exchange endpoint must not mark the phone offline.
              publishNetworkStatus("online");
              return true;
            }
            if (deviceStatus && deviceStatus.validated === false) {
              publishNetworkStatus(deviceStatus.connected === true ? "weak" : "offline");
              const remaining = deadline - Date.now();
              if (remaining > 0) await sleep(Math.min(this.networkProbeIntervalMs, remaining), this.signal);
              continue;
            }
          } catch (error) {
            if (this.signal?.aborted || error?.name === "AbortError") {
              throw new DOMException("Scan was stopped.", "AbortError");
            }
          }
        }
        try {
          const serverTime = await this.#get("/api/v1/contract/ping", {}, {
            timeoutMs: 2000,
            maxAttempts: 1,
            routeMode: "proxy",
            fallbackToProxy: false,
            fallbackToDirect: true,
            skipConnectivityRecovery: true,
            skipNetworkPause: true
          });
          if (Number.isFinite(Number(serverTime)) && Number(serverTime) > 0) {
            publishNetworkStatus("online");
            return true;
          }
        } catch (error) {
          if (this.signal?.aborted || error?.name === "AbortError") {
            throw new DOMException("Scan was stopped.", "AbortError");
          }
          // An HTTP response proves a working network path even if the
          // exchange is rate-limiting or temporarily unavailable.
          if (Number.isInteger(error?.httpStatus)) {
            publishNetworkStatus("online");
            return true;
          }
          // No validated device status and no reachable connectivity probe:
          // only now pause the shared scan requests.
          if (!pauseController.signal.aborted) pauseController.abort();
        }
        const remaining = deadline - Date.now();
        if (remaining > 0) await sleep(Math.min(this.networkProbeIntervalMs, remaining), this.signal);
      }
      if (this.signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
      publishNetworkStatus("timeout");
      return false;
    })().finally(() => {
      if (this.networkPauseController === pauseController) this.networkPauseController = new AbortController();
      this.networkRecoveryPromise = null;
    });
    return this.networkRecoveryPromise;
  }

  async #waitForRequestSlot(path, routeProbe = false) {
    if (routeProbe) {
      await this.waitForRequestSlot.waitForProbeSlot?.(this.signal, path);
      return;
    }
    await this.waitForRequestSlot(this.signal, path);
  }

  async #get(path, params = {}, {
    timeoutMs: requestedTimeoutMs,
    maxAttempts = 4,
    validateData,
    transformData,
    routeMode = "auto",
    routeProbe = false,
    fallbackToProxy = true,
    fallbackToDirect = false,
    skipConnectivityRecovery = false,
    skipNetworkPause = false,
    attemptBudget = null
  } = {}) {
    const routeGroup = getMexcRouteGroup(path);
    if (routeMode === "auto" && this.networkRecoveryPromise && !skipConnectivityRecovery) {
      const recovered = await this.networkRecoveryPromise;
      if (!recovered) {
        const offlineError = new Error("اینترنت دستگاه پس از ۳۰ ثانیه وصل نشد؛ تمام به‌روزرسانی‌ها لغو و تغییرات ذخیره‌نشده بازگردانی شدند.");
        offlineError.name = "MexcNetworkError";
        throw offlineError;
      }
    }
    if (routeMode === "auto") {
      const directHealthy = this.waitForRequestSlot.isDirectRouteHealthy?.(routeGroup) === true;
      const preferredRoute = this.waitForRequestSlot.getPreferredRoute?.(routeGroup);
      let routeRequest;
      if ((directHealthy || preferredRoute === "direct")
          && config.mexcDirectBaseUrl !== config.mexcProxyBaseUrl) {
        routeRequest = this.#get(path, params, {
          timeoutMs: requestedTimeoutMs,
          maxAttempts,
          validateData,
          transformData,
          attemptBudget,
          routeMode: "direct",
          fallbackToProxy: true,
          fallbackToDirect: false
        });
      } else {
        // The probe uses its own low-priority pacing lane and cannot reserve a
        // slot in the main scan queue.
        routeRequest = this.#get(path, params, {
          timeoutMs: requestedTimeoutMs,
          maxAttempts,
          validateData,
          transformData,
          attemptBudget,
          routeMode: "proxy",
          fallbackToProxy: false,
          fallbackToDirect: true
        });
        if (config.mexcDirectBaseUrl !== config.mexcProxyBaseUrl
            && this.waitForRequestSlot.beginDirectRouteProbe?.(routeGroup)) {
          const probeStartedAt = Date.now();
          void this.#get(path, params, {
            timeoutMs: 1000,
            maxAttempts: 1,
            validateData,
            transformData,
            routeMode: "direct",
            routeProbe: true,
            fallbackToProxy: false
          }).then(() => {
            this.waitForRequestSlot.finishDirectRouteProbe?.(routeGroup, true);
            this.waitForRequestSlot.setPreferredRoute?.(routeGroup, "direct");
            console.info(JSON.stringify({
              event: "mexc_route_health_probe",
              group: routeGroup,
              route: "direct",
              outcome: "success",
              timeoutMs: 1000,
              elapsedMs: Date.now() - probeStartedAt
            }));
          }).catch((error) => {
            this.waitForRequestSlot.finishDirectRouteProbe?.(
              routeGroup,
              false,
              this.signal?.aborted ? 0 : 30_000
            );
            const probeElapsedMs = Date.now() - probeStartedAt;
            const probeMessage = String(error?.message || error);
            const probeCategory = error?.name === "TimeoutError" || /timed?\s*out|timeout/i.test(probeMessage)
              ? "route_probe_timeout" : "route_probe_error";
            if (!this.signal?.aborted) {
              this.waitForRequestSlot.recordDiagnosticFailure?.({
                category: probeCategory,
                details: {
                  route: "direct", path, symbol: path.includes("/kline/") ? decodeURIComponent(path.split("/").at(-1) || "") : null,
                  timeframe: params.interval || null, attempt: 1, stage: "route_probe",
                  timeoutMs: 1000, durationMs: probeElapsedMs, message: probeMessage.slice(0, 180)
                }
              });
            }
            console.info(JSON.stringify({
              event: "mexc_route_health_probe",
              group: routeGroup,
              route: "direct",
              outcome: this.signal?.aborted ? "cancelled" : "failed",
              timeoutMs: 1000,
              elapsedMs: probeElapsedMs,
              error: error?.message || String(error)
            }));
          });
        }
      }
      if (skipConnectivityRecovery || !this.networkRecoveryEnabled) return routeRequest;
      return routeRequest.catch(async (error) => {
        const hasNetworkCause = (candidate, seen = new Set()) => {
          if (!candidate || seen.has(candidate)) return false;
          seen.add(candidate);
          if (candidate.name === "MexcNetworkError") return true;
          if (/failed to fetch|network request failed|load failed|timed out|timeout|time out/i.test(String(candidate.message || ""))) return true;
          return hasNetworkCause(candidate.cause, seen);
        };
        if (!hasNetworkCause(error)) throw error;
        const recovered = await this.#waitForNetworkRecovery(error);
        if (!recovered) {
          const offlineError = new Error("اینترنت دستگاه پس از ۳۰ ثانیه وصل نشد؛ تمام به‌روزرسانی‌ها لغو و تغییرات ذخیره‌نشده بازگردانی شدند.");
          offlineError.name = "MexcNetworkError";
          offlineError.cause = error;
          throw offlineError;
        }
        return this.#get(path, params, {
          timeoutMs: requestedTimeoutMs,
          maxAttempts,
          validateData,
          transformData,
          attemptBudget,
          routeMode: "auto",
          // Recovery is deliberately bounded to one retry. If the device is
          // online but this API route remains unavailable, surface that
          // endpoint failure instead of recursively retrying forever.
          skipConnectivityRecovery: true
        });
      });
    }
    // Preserve the caller's retry policy for route fallback. Direct uses a
    // bounded policy locally; Proxy must retain the original timeout/retries.
    const originalRequestedTimeoutMs = requestedTimeoutMs;
    const originalMaxAttempts = maxAttempts;
    const isServerTimePing = path.includes("/api/v1/contract/ping");
    let effectiveRequestedTimeoutMs = requestedTimeoutMs;
    let effectiveMaxAttempts = maxAttempts;

    // A previously healthy Direct route can fail without warning. Keep one
    // bounded Direct attempt, but allow candle history more time than lightweight
    // routes so large 4h responses do not fall back after an overly short timeout.
    if (routeMode === "direct" && !routeProbe && !isServerTimePing) {
      // Keep direct-route transport failures on the one-attempt fast fallback
      // path, while allowing one cautious same-route retry for malformed JSON
      // or a confirmed application-level rate limit.
      effectiveMaxAttempts = 2;
      const configuredTimeoutMs = Math.max(
        1000,
        Number(requestedTimeoutMs ?? config.requestTimeoutMs) || 25000
      );
      const directTimeoutCapMs = routeGroup === "candles"
        ? Math.max(1000, Number(config.directCandleTimeoutMs) || 12000)
        : 3000;
      effectiveRequestedTimeoutMs = Math.min(configuredTimeoutMs, directTimeoutCapMs);
    }

    const baseUrl = routeMode === "direct" ? config.mexcDirectBaseUrl : config.mexcProxyBaseUrl;
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }

    const timeoutMs = Math.max(1000, Number(effectiveRequestedTimeoutMs ?? config.requestTimeoutMs) || 25000);
    for (let attempt = 0; attempt < effectiveMaxAttempts && (!attemptBudget || attemptBudget.remaining > 0); attempt += 1) {
      const attemptTotalStartedAt = Date.now();
      const limiterWaitStartedAt = Date.now();
      this.#reportRequest(path, "waiting", { attempt: attempt + 1 });
      await this.#waitForRequestSlot(path, routeProbe);
      this.#reportRequest(path, "requesting", { attempt: attempt + 1 });
      const limiterWaitElapsedMs = Math.max(0, Date.now() - limiterWaitStartedAt);
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const requestPauseSignal = this.networkPauseController.signal;
      const requestSignals = [timeoutSignal];
      if (!skipNetworkPause) requestSignals.push(requestPauseSignal);
      if (this.signal) requestSignals.push(this.signal);
      const requestSignal = requestSignals.length > 1
        ? AbortSignal.any(requestSignals)
        : timeoutSignal;
      let requestStage = "fetch";
      const attemptStartedAt = Date.now();
      const requestRoute = routeMode;
      let httpStatus = null;
      let fetchElapsedMs = 0;
      let jsonElapsedMs = 0;
      let attemptOutcome = "in_progress";
      let attemptError = null;
      let responseTimeRecorded = false;
      let failureRecorded = false;
      if (attemptBudget) {
        if (attemptBudget.remaining <= 0) {
          const budgetError = new Error("MEXC request attempt budget exhausted for this candle range.");
          budgetError.code = "MEXC_ATTEMPT_BUDGET_EXHAUSTED";
          throw budgetError;
        }
        attemptBudget.remaining -= 1;
        attemptBudget.used = (Number(attemptBudget.used) || 0) + 1;
      }
      if (!routeProbe) {
        this.waitForRequestSlot.recordAttempt?.(requestRoute);
        this.waitForRequestSlot.recordRequestStart?.(attemptStartedAt);
      }
      try {
        const response = await fetch(url, {
          headers: { accept: "application/json" },
          signal: requestSignal
        });
        const requestElapsedMs = Date.now() - attemptStartedAt;
        fetchElapsedMs = requestElapsedMs;
        if (!routeProbe) {
          this.waitForRequestSlot.recordResponseTime?.(requestElapsedMs);
          responseTimeRecorded = true;
        }
        if (isServerTimePing) {
          console.info(JSON.stringify({
            event: "mexc_server_time_attempt",
            route: requestRoute,
            attempt: attempt + 1,
            elapsedMs: requestElapsedMs,
            httpStatus: response.status
          }));
        }
        requestStage = "http_response";
        httpStatus = response.status;
        if (!response.ok) {
          attemptOutcome = `http_error_${response.status}`;
          // Capture a bounded response-body sample for diagnosing HTTP errors.
          // Clone the response so the normal error/retry handling can proceed.
          let responseBodySample = "";
          try {
            responseBodySample = String(await response.clone().text()).slice(0, 500);
          } catch (bodyError) {
            responseBodySample = `<body-read-failed: ${String(bodyError?.message || bodyError).slice(0, 120)}>`;
          }
          console.warn(JSON.stringify({
            event: "mexc_http_error_body_diagnostic",
            route: requestRoute,
            path,
            symbol: path.includes("/kline/") ? decodeURIComponent(path.split("/").at(-1) || "") : null,
            timeframe: params.interval || null,
            httpStatus: response.status,
            durationMs: requestElapsedMs,
            responseBody: responseBodySample,
            routeProbe
          }));
          if (routeMode === "direct" && response.status >= 500 && response.status <= 599) {
            this.waitForRequestSlot.markDirectRouteUnhealthy?.(routeGroup);
          }
          if (!routeProbe) {
            this.waitForRequestSlot.recordFailure?.({
              pressure: response.status === 429 || (response.status >= 500 && response.status <= 599),
              responseTimeMs: requestElapsedMs,
              category: response.status === 429 ? "http_429"
                : response.status >= 500 && response.status <= 599 ? "http_5xx" : "http_error",
              details: {
                route: requestRoute, path, symbol: path.includes("/kline/") ? decodeURIComponent(path.split("/").at(-1) || "") : null,
                timeframe: params.interval || null, attempt: attempt + 1, stage: "http_response",
                httpStatus: response.status, durationMs: requestElapsedMs,
                responseBody: responseBodySample,
                queryParams: {
                  interval: params.interval || null,
                  start: params.start ?? null,
                  end: params.end ?? null
                }
              }
            });
            failureRecorded = true;
            if (response.status === 429) this.waitForRequestSlot.recordRateLimit?.();
          }
          if (response.status === 429 && !routeProbe) {
            const retryAfterHeader = response.headers?.get?.("retry-after") || null;
            const retryAfterMs = getRetryAfterMs(response);
            this.waitForRequestSlot.recordRetryAfter?.({
              headerValue: retryAfterHeader, delayMs: retryAfterMs,
              configuredCooldownMs: config.rateLimitCooldownMs,
              details: { route: requestRoute, path, status: response.status }
            });
            this.waitForRequestSlot.deferFor?.(
              Math.max(config.rateLimitCooldownMs, retryAfterMs)
            );
          }
          if (![429, 500, 502, 503, 504].includes(response.status) || attempt === effectiveMaxAttempts - 1) {
            const responseDetail = responseBodySample
              ? `: ${responseBodySample.replace(/\\s+/g, " ").slice(0, 300)}`
              : "";
            const queryDetail = params.interval && params.start != null && params.end != null
              ? ` [${params.interval} ${params.start}-${params.end} Δ=${Number(params.end) - Number(params.start)}s]`
              : "";
            const httpError = new Error(`MEXC HTTP ${response.status} for ${path}${queryDetail}${responseDetail}`);
            httpError.httpStatus = response.status;
            httpError.responseBody = responseBodySample;
            httpError.queryParams = { ...params };
            throw httpError;
          }
          if (response.status !== 429) await sleep(500 * (2 ** attempt), this.signal);
          continue;
        }

        let body;
        requestStage = "response_json";
        const jsonStartedAt = Date.now();
        try {
          body = await response.json();
          jsonElapsedMs = Math.max(0, Date.now() - jsonStartedAt);
        } catch {
          jsonElapsedMs = Math.max(0, Date.now() - jsonStartedAt);
          const error = new Error(`Invalid JSON response from MEXC for ${path}`);
          error.retryableMexcResponse = true;
          throw error;
        }
        requestStage = "api_response";
        if (body?.success === false || (body?.code !== undefined && Number(body.code) !== 0)) {
          const apiMessage = String(body.message || body.code || "unknown");
          if (/requests? are too frequent|too frequent|rate.?limit|too many requests/i.test(apiMessage)) {
            // MEXC can return an IP-scoped rate limit inside HTTP 200. Pause
            // every client and allow one cautious retry; repeated IP blocks
            // are surfaced instead of generating a long retry storm.
            if (!routeProbe) {
              this.waitForRequestSlot.recordRateLimit?.();
              const retryAfterHeader = response.headers?.get?.("retry-after") || null;
              const retryAfterMs = getRetryAfterMs(response);
              this.waitForRequestSlot.recordRetryAfter?.({
                headerValue: retryAfterHeader, delayMs: retryAfterMs,
                configuredCooldownMs: config.rateLimitCooldownMs,
                details: {
                  route: requestRoute, path, status: response.status,
                  symbol: path.includes("/kline/") ? decodeURIComponent(path.split("/").at(-1) || "") : null,
                  timeframe: params.interval || null
                }
              });
              this.waitForRequestSlot.deferFor?.(
                Math.max(config.rateLimitCooldownMs, retryAfterMs)
              );
            }
            if (!routeProbe && !failureRecorded) {
              // Count every explicit API-level rate-limit response, including the final
              // attempt that will be surfaced to the caller rather than retried.
              this.waitForRequestSlot.recordFailure?.({
                pressure: true, responseTimeMs: fetchElapsedMs, category: "api_rate_limit",
                details: {
                  route: requestRoute, path, symbol: path.includes("/kline/") ? decodeURIComponent(path.split("/").at(-1) || "") : null,
                  timeframe: params.interval || null, attempt: attempt + 1, stage: "api_response",
                  httpStatus: 200, durationMs: fetchElapsedMs, message: apiMessage.slice(0, 180)
                }
              });
              failureRecorded = true;
            }
            const ipScopedLimit = /scope\s*:\s*IP/i.test(apiMessage);
            if (attempt < effectiveMaxAttempts - 1 && !(ipScopedLimit && attempt >= 1)) {
              attemptOutcome = "api_rate_limit_retry";
              attemptError = apiMessage;
              continue;
            }
          }
          throw new Error(`MEXC API error for ${path}: ${apiMessage}`);
        }
        const data = body?.data;
        requestStage = "response_validation";
        if (validateData) validateData(data);
        const result = transformData ? transformData(data) : data;
        if (!routeProbe) this.waitForRequestSlot.recordSuccess?.(fetchElapsedMs, requestRoute);
        if (routeMode === "direct" && !routeProbe) {
          this.waitForRequestSlot.markDirectRouteHealthy?.(routeGroup);
          this.waitForRequestSlot.setPreferredRoute?.(routeGroup, "direct");
        }
        attemptOutcome = "success";
        this.#reportRequest(path, "success", { attempt: attempt + 1, durationMs: Date.now() - attemptTotalStartedAt });
        return result;
      } catch (error) {
        attemptError = error?.message || String(error);
        this.#reportRequest(path, error?.emptyCandleResponse === true ? "empty" : "failed", {
          attempt: attempt + 1, durationMs: Date.now() - attemptTotalStartedAt, error: attemptError
        });
        if (requestStage === "fetch" && fetchElapsedMs === 0) {
          fetchElapsedMs = Math.max(0, Date.now() - attemptStartedAt);
        }
        if (attemptOutcome === "in_progress") attemptOutcome = "failed";
        if (isServerTimePing) {
          console.warn(JSON.stringify({
            event: "mexc_server_time_attempt_failed",
            route: requestRoute,
            attempt: attempt + 1,
            elapsedMs: Math.max(0, Date.now() - attemptStartedAt),
            error: error?.message || String(error)
          }));
        }
        if (!routeProbe) {
          if (!responseTimeRecorded) {
            this.waitForRequestSlot.recordResponseTime?.(Date.now() - attemptStartedAt);
          }
          if (!failureRecorded && !this.signal?.aborted) {
            const details = {
              route: requestRoute, path, symbol: path.includes("/kline/") ? decodeURIComponent(path.split("/").at(-1) || "") : null,
              timeframe: params.interval || null, attempt: attempt + 1, stage: requestStage,
              httpStatus, durationMs: Math.max(0, Date.now() - attemptStartedAt),
              timeoutMs, message: String(error?.message || error).slice(0, 180)
            };
            if (error?.emptyCandleResponse === true) {
              // Empty history is a symbol classification, not a failed
              // transport/API attempt and must not affect worker pressure.
              this.waitForRequestSlot.recordDiagnosticFailure?.({
                category: "empty_candle_response", details
              });
            } else {
              this.waitForRequestSlot.recordFailure?.({
                pressure: Number(httpStatus) === 429 || (Number(httpStatus) >= 500 && Number(httpStatus) <= 599),
                category: classifyMexcRequestFailure(error, {
                  stage: requestStage, httpStatus, timeoutSignal, scanSignal: this.signal, pauseSignal: requestPauseSignal
                }),
                details
              });
            }
          }
        }
        if (requestStage === "response_json" && /Invalid JSON response/.test(String(error?.message || ""))) {
          // A malformed response is a failed attempt, but not a MEXC rate-limit event.
        }
        if (this.signal?.aborted) {
          throw new DOMException("Scan was stopped.", "AbortError");
        }
        if (!skipNetworkPause && requestPauseSignal.aborted) {
          const pausedError = new Error("درخواست به‌دلیل توقف سراسری اسکن هنگام بررسی اینترنت متوقف شد.");
          pausedError.name = "MexcNetworkError";
          pausedError.cause = error;
          throw pausedError;
        }
        // Server-time ping gets both configured direct attempts before proxy fallback.
        // Other direct failures continue to fall back immediately as before.
        if (isServerTimePing && timeoutSignal.aborted && attempt < effectiveMaxAttempts - 1) {
          continue;
        }
        // A failed direct route is demoted only for transport/server failures.
        // API validation errors and rate limits do not prove that the route is offline.
        if (routeMode === "direct" && isDirectConnectivityFailure(error, timeoutSignal, requestStage, httpStatus)) {
          this.waitForRequestSlot.markDirectRouteUnhealthy?.(routeGroup);
        }
        // If the proxy has a transport/server failure, try Direct once. The
        // fallback cannot recurse, so both unavailable routes remain bounded.
        if (routeMode === "proxy" && fallbackToDirect
            && isDirectConnectivityFailure(error, timeoutSignal, requestStage, httpStatus)
            && config.mexcDirectBaseUrl !== config.mexcProxyBaseUrl) {
          this.waitForRequestSlot.setPreferredRoute?.(routeGroup, "direct");
          try {
            return await this.#get(path, params, {
              timeoutMs: originalRequestedTimeoutMs,
              maxAttempts: originalMaxAttempts,
              validateData,
              transformData,
              attemptBudget,
              routeMode: "direct",
              fallbackToProxy: false,
              fallbackToDirect: false
            });
          } catch (directError) {
            if (this.signal?.aborted || directError?.name === "AbortError") {
              throw new DOMException("Scan was stopped.", "AbortError");
            }
            throw new Error(
              `Proxy MEXC request failed (${error?.message || String(error)}); direct fallback failed: ${directError?.message || String(directError)}`,
              { cause: directError }
            );
          }
        }
        // Direct failures fall back to Proxy. The fallback is one-way for this
        // request; when both routes fail, the next request starts on the other route.
        if (routeMode === "direct" && fallbackToProxy
            && isDirectConnectivityFailure(error, timeoutSignal, requestStage, httpStatus)
            && config.mexcDirectBaseUrl !== config.mexcProxyBaseUrl) {
          this.waitForRequestSlot.setPreferredRoute?.(routeGroup, "proxy");
          try {
            return await this.#get(path, params, {
              timeoutMs: originalRequestedTimeoutMs,
              maxAttempts: originalMaxAttempts,
              validateData,
              transformData,
              attemptBudget,
              routeMode: "proxy"
            });
          } catch (proxyError) {
            if (this.signal?.aborted || proxyError?.name === "AbortError") {
              throw new DOMException("Scan was stopped.", "AbortError");
            }
            const fallbackError = new Error(
              `Direct MEXC request failed (${error?.message || String(error)}); proxy fallback failed: ${proxyError?.message || String(proxyError)}`,
              { cause: proxyError }
            );
            throw fallbackError;
          }
        }
        if (error?.retryableMexcResponse && attempt < effectiveMaxAttempts - 1) {
          await sleep(500 * (2 ** attempt), this.signal);
          continue;
        }
        if (timeoutSignal.aborted) {
          if (attempt < effectiveMaxAttempts - 1) {
            // Server-time retries already have a strict one-second timeout;
            // do not add another backoff delay before the second ping attempt.
            const retryDelayMs = isServerTimePing ? 0 : 750 * (2 ** attempt);
            if (retryDelayMs > 0) await sleep(retryDelayMs, this.signal);
            continue;
          }
          throw new Error(`MEXC request timed out after ${timeoutMs} ms for ${path} (${effectiveMaxAttempts} attempts)`);
        }
        if (requestStage === "fetch" && (
          error instanceof TypeError
          || /failed to fetch|network request failed|load failed/i.test(String(error?.message || ""))
        )) {
          const origin = typeof location !== "undefined" ? location.origin : "unavailable";
          const detail = `Network request failed at ${requestStage}; URL=${url.href}; origin=${origin}; ${error?.name || "Error"}: ${error?.message || String(error)}`;
          const diagnosticError = new Error(detail);
          diagnosticError.name = "MexcNetworkError";
          diagnosticError.cause = error;
          throw diagnosticError;
        }
        throw error;
      } finally {
        console.info(JSON.stringify({
          event: "mexc_request_attempt_diagnostic",
          route: requestRoute,
          path,
          symbol: params?.symbol || null,
          attempt: attempt + 1,
          maxAttempts: effectiveMaxAttempts,
          stage: requestStage,
          outcome: attemptOutcome,
          httpStatus,
          limiterWaitMs: limiterWaitElapsedMs,
          fetchElapsedMs,
          jsonElapsedMs,
          totalElapsedMs: Math.max(0, Date.now() - attemptTotalStartedAt),
          timeoutMs,
          error: attemptError,
          routeProbe
        }));
      }
    }
    if (attemptBudget && attemptBudget.remaining <= 0) {
      const budgetError = new Error("MEXC request attempt budget exhausted for this candle range.");
      budgetError.code = "MEXC_ATTEMPT_BUDGET_EXHAUSTED";
      throw budgetError;
    }
    throw new Error(`MEXC request failed for ${path}`);
  }

  async getServerTimeMs() {
    // Refresh timestamps must be aligned to the exchange clock. If the server
    // clock cannot be read, fail the scan rather than silently using device time.
    const data = await this.#get("/api/v1/contract/ping", {}, {
      timeoutMs: 1000,
      maxAttempts: 2,
      validateData: (value) => {
        if (!Number.isFinite(Number(value)) || Number(value) <= 0) {
          throw new Error("Invalid MEXC server time response.");
        }
      }
    });
    return Number(data);
  }

  async getUsdtContractDetails() {
    const validateContracts = (data) => {
      if (!Array.isArray(data) || data.length === 0
          || data.some((item) => !item || typeof item !== "object"
            || typeof item.symbol !== "string" || !item.symbol.trim())
          || new Set(data.map((item) => item.symbol)).size !== data.length) {
        throw new Error("MEXC returned an invalid, incomplete or duplicate contract list.");
      }
      const activeUsdtContracts = data.filter((contract) => (
        contract.quoteCoin === "USDT" && contract.settleCoin === "USDT"
        && Number(contract.state) === 0 && !isNonCryptoInstrument(contract)
      ));
      if (activeUsdtContracts.length === 0) {
        throw new Error("MEXC returned no active USDT crypto contracts; inactive-symbol cleanup was refused.");
      }
    };
    // Always fetch the complete contract list: it is the source of truth for
    // new listings and state transitions, never the ticker or candle response.
    const startedAt = Date.now();
    const contractsData = await this.#get("/api/v1/contract/detail", {}, {
      validateData: validateContracts
    });
    contractDetailsCache = contractsData;
    contractDetailsExpiresAt = Date.now() + 10 * 60 * 1000;
    const contracts = contractsData
      .filter((contract) => contract.quoteCoin === "USDT"
        && contract.settleCoin === "USDT" && !isNonCryptoInstrument(contract))
      .map((contract) => ({
        symbol: contract.symbol,
        state: Number(contract.state),
        isNew: contract.isNew === true,
        createTime: Number.isFinite(Number(contract.createTime)) ? Number(contract.createTime) : null,
        openingTime: Number.isFinite(Number(contract.openingTime)) ? Number(contract.openingTime) : null,
        baseCoin: typeof contract.baseCoin === "string" ? contract.baseCoin : null
      }));
    console.info(JSON.stringify({
      event: "mexc_contract_universe",
      elapsedMs: Date.now() - startedAt,
      contractCount: contractsData.length,
      usdtCryptoCount: contracts.length,
      activeUsdtCryptoCount: contracts.filter((item) => item.state === 0).length,
      cacheBypassed: true
    }));
    return contracts;
  }

  async getActiveUsdtContractSymbols() {
    return (await this.getUsdtContractDetails())
      .filter((contract) => contract.state === 0)
      .map((contract) => contract.symbol);
  }

  async getEligibleUsdtContracts(maxPrice) {
    const validateContracts = (data) => {
      if (!Array.isArray(data) || data.length === 0
          || data.some((item) => !item || typeof item !== "object" || typeof item.symbol !== "string" || !item.symbol.trim())) {
        throw new Error("MEXC returned an invalid or empty contract list.");
      }
    };
    const validateTickers = (data) => {
      const items = Array.isArray(data) ? data : [data];
      if (items.length === 0 || items.some((item) => !item || typeof item !== "object"
          || typeof item.symbol !== "string" || !item.symbol.trim()
          || item.lastPrice === null || item.lastPrice === undefined
          || (typeof item.lastPrice === "string" && item.lastPrice.trim() === "")
          || !Number.isFinite(Number(item.lastPrice)) || Number(item.lastPrice) <= 0)) {
        throw new Error("MEXC returned an invalid ticker response for a symbol request.");
      }
    };
    // Contract metadata changes infrequently. Cache the validated contract
    // universe for ten minutes, while always refreshing live ticker prices.
    let contractsData = contractDetailsCache && Date.now() < contractDetailsExpiresAt
      ? contractDetailsCache
      : null;
    const shouldCacheContracts = !contractsData;
    const preparationStartedAt = Date.now();
    if (!contractsData) {
      const detailStartedAt = Date.now();
      contractsData = await this.#get("/api/v1/contract/detail", {}, { validateData: validateContracts });
      console.info(JSON.stringify({
        event: "mexc_contract_detail_timing",
        elapsedMs: Date.now() - detailStartedAt,
        contractCount: contractsData.length,
        cacheHit: false
      }));
    } else {
      console.info(JSON.stringify({
        event: "mexc_contract_detail_timing",
        elapsedMs: 0,
        contractCount: contractsData.length,
        cacheHit: true
      }));
    }
    const tickerStartedAt = Date.now();
    const tickerData = await this.#get("/api/v1/contract/ticker");
    const bulkTickerElapsedMs = Date.now() - tickerStartedAt;

    const contracts = contractsData;
    const eligibleContracts = contracts.filter((contract) => (
      contract.quoteCoin === "USDT"
      && contract.settleCoin === "USDT"
      && Number(contract.state) === 0
      && !isNonCryptoInstrument(contract)
    ));
    const initialTickers = Array.isArray(tickerData) ? tickerData : [tickerData];
    const isValidTicker = (item) => item && typeof item === "object"
      && typeof item.symbol === "string" && item.symbol.trim()
      && item.lastPrice !== null && item.lastPrice !== undefined
      && !(typeof item.lastPrice === "string" && item.lastPrice.trim() === "")
      && Number.isFinite(Number(item.lastPrice)) && Number(item.lastPrice) > 0;
    const tickerBySymbol = new Map(
      initialTickers.filter(isValidTicker).map((item) => [item.symbol, item])
    );
    const bulkTickerValidCount = tickerBySymbol.size;
    const missingTickerCount = eligibleContracts.filter((contract) => !tickerBySymbol.has(contract.symbol)).length;
    const fallbackStartedAt = Date.now();
    let fallbackRequestCount = 0;
    let fallbackFailureCount = 0;

    // Keep valid bulk/single-object tickers and request only missing eligible symbols.
    for (const contract of eligibleContracts) {
      if (tickerBySymbol.has(contract.symbol)) continue;
      try {
        fallbackRequestCount += 1;
        const ticker = await this.#get(
          "/api/v1/contract/ticker",
          { symbol: contract.symbol },
          { validateData: validateTickers }
        );
        const items = Array.isArray(ticker) ? ticker : [ticker];
        for (const item of items.filter(isValidTicker)) {
          if (!tickerBySymbol.has(item.symbol)) tickerBySymbol.set(item.symbol, item);
        }
      } catch (error) {
        if (this.signal?.aborted || error?.name === "AbortError") {
          throw new DOMException("Scan was stopped.", "AbortError");
        }
        fallbackFailureCount += 1;
        console.warn(JSON.stringify({ event: "ticker_fetch_failed", symbol: contract.symbol, error: error.message }));
      }
    }
    const fallbackElapsedMs = Date.now() - fallbackStartedAt;
    console.info(JSON.stringify({
      event: "mexc_contract_discovery_timing",
      totalElapsedMs: Date.now() - preparationStartedAt,
      contractCount: contracts.length,
      eligibleContractCount: eligibleContracts.length,
      bulkTickerElapsedMs,
      bulkTickerValidCount,
      missingTickerCount,
      fallbackRequestCount,
      fallbackFailureCount,
      fallbackElapsedMs,
      finalTickerCount: tickerBySymbol.size
    }));

    if (tickerBySymbol.size === 0) {
      throw new Error("MEXC returned no usable ticker data, including per-symbol fallback requests.");
    }

    const result = eligibleContracts
      .filter((contract) => tickerBySymbol.has(contract.symbol))
      .map((contract) => {
        const ticker = tickerBySymbol.get(contract.symbol);
        return { symbol: contract.symbol, lastPrice: Number(ticker.lastPrice) };
      })
      .filter((item) => Number.isFinite(item.lastPrice) && item.lastPrice > 0 && item.lastPrice < maxPrice);

    // Commit metadata to cache only after this discovery completed successfully.
    if (shouldCacheContracts) {
      contractDetailsCache = contractsData;
      contractDetailsExpiresAt = Date.now() + 10 * 60 * 1000;
    }
    return result;
  }

  async getCandles(symbol, interval, startSeconds, endSeconds, options = {}) {
    if (!["Min1", "Min5", "Min15", "Min60", "Min240"].includes(interval)) throw new Error(`Unsupported MEXC interval: ${interval}`);
    if (!Number.isSafeInteger(startSeconds) || !Number.isSafeInteger(endSeconds) || endSeconds < startSeconds) {
      throw new RangeError("MEXC candle request timestamps must be valid ordered integers.");
    }
    const apiInterval = interval === "Min240" ? "Hour4" : interval;
    const intervalSeconds = interval === "Min1" ? 60
      : interval === "Min5" ? 300
      : interval === "Min15" ? 900
      : interval === "Min60" ? 3600
      : 14400;

    // Enforce the exchange/proxy limit at the API boundary as well as in the
    // scanner. This protects every caller (including Android/legacy paths)
    // from accidentally sending a range larger than 2000 candles.
    const chunks = splitCandleRangeIntoChunks(
      startSeconds * 1000,
      endSeconds * 1000,
      intervalSeconds * 1000,
      MAX_CANDLES_PER_REQUEST
    );
    const attemptBudget = options?.attemptBudget || { remaining: 4, used: 0 };
    const candlesByOpenTime = new Map();

    for (const chunk of chunks) {
      if (this.signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
      const chunkStartSeconds = Math.floor(chunk.startOpenTime / 1000);
      const chunkEndSeconds = Math.floor(chunk.endOpenTime / 1000) + intervalSeconds - 1;
      const data = await this.#get(
        `/api/v1/contract/kline/${encodeURIComponent(symbol)}`,
        { interval: apiInterval, start: chunkStartSeconds, end: chunkEndSeconds },
        {
          maxAttempts: 3,
          attemptBudget,
          transformData: (payload) => parseCandlePayload(payload, symbol, intervalSeconds)
        }
      );
      for (const candle of data) candlesByOpenTime.set(candle.open_time, candle);
    }

    return [...candlesByOpenTime.values()]
      .sort((a, b) => Date.parse(a.open_time) - Date.parse(b.open_time));
  }

}
