export function hasValidCandleOhlc(candle) {
  const openValue = candle?.open_price;
  const highValue = candle?.high_price;
  const lowValue = candle?.low_price;
  const closeValue = candle?.close_price;

  if (
    openValue === null || openValue === undefined || (typeof openValue === "string" && openValue.trim() === "")
    || highValue === null || highValue === undefined || (typeof highValue === "string" && highValue.trim() === "")
    || lowValue === null || lowValue === undefined || (typeof lowValue === "string" && lowValue.trim() === "")
    || closeValue === null || closeValue === undefined || (typeof closeValue === "string" && closeValue.trim() === "")
  ) return false;

  const open = Number(openValue);
  const high = Number(highValue);
  const low = Number(lowValue);
  const close = Number(closeValue);

  if (
    !Number.isFinite(open) || open <= 0
    || !Number.isFinite(high) || high <= 0
    || !Number.isFinite(low) || low <= 0
    || !Number.isFinite(close) || close <= 0
  ) return false;

  return high >= open && high >= low && high >= close
    && low <= open && low <= high && low <= close;
}

export function mergeCandleHistory(existing, incoming, maxCandles) {
  if (!Array.isArray(existing) || !Array.isArray(incoming)) {
    throw new TypeError("Candle history inputs must be arrays.");
  }
  if (!Number.isInteger(maxCandles) || maxCandles < 1) {
    throw new RangeError("maxCandles must be a positive integer.");
  }

  const byOpenTime = new Map();
  // Insert cached candles first, then incoming candles so fresh data continues
  // to replace cached rows with the same open_time without a combined array.
  for (const candle of existing) {
    byOpenTime.set(candle.open_time, candle);
  }
  for (const candle of incoming) {
    byOpenTime.set(candle.open_time, candle);
  }

  return [...byOpenTime.values()]
    .sort((a, b) => Date.parse(a.open_time) - Date.parse(b.open_time))
    .slice(-maxCandles);
}

export const MAX_CANDLES_PER_REQUEST = 2000;

export function splitCandleRangeIntoChunks(startOpenTime, endOpenTime, intervalMs, maxCandles = MAX_CANDLES_PER_REQUEST) {
  if (!Number.isSafeInteger(startOpenTime) || !Number.isSafeInteger(endOpenTime)
      || endOpenTime < startOpenTime) {
    throw new RangeError("Candle range timestamps must be valid ordered integers.");
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0
      || (endOpenTime - startOpenTime) % intervalMs !== 0) {
    throw new RangeError("Candle range must align to a positive interval.");
  }
  if (!Number.isInteger(maxCandles) || maxCandles < 1) {
    throw new RangeError("maxCandles must be a positive integer.");
  }

  const chunks = [];
  for (let chunkStart = startOpenTime; chunkStart <= endOpenTime;) {
    const chunkEnd = Math.min(
      endOpenTime,
      chunkStart + (maxCandles - 1) * intervalMs
    );
    chunks.push({ startOpenTime: chunkStart, endOpenTime: chunkEnd });
    chunkStart = chunkEnd + intervalMs;
  }
  return chunks;
}

export function getMissingCandleRanges(candles, expectedStartOpenTime, expectedCount, intervalMs) {
  if (!Array.isArray(candles)) {
    throw new TypeError("candles must be an array.");
  }
  if (!Number.isFinite(expectedStartOpenTime)) {
    throw new TypeError("expectedStartOpenTime must be a valid timestamp.");
  }
  if (!Number.isInteger(expectedCount) || expectedCount < 1) {
    throw new RangeError("expectedCount must be a positive integer.");
  }
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError("intervalMs must be a positive number.");
  }

  const existingOpenTimes = new Set();
  for (const candle of candles) {
    if (!hasValidCandleOhlc(candle)) continue;
    const openTime = Date.parse(candle.open_time);
    if (Number.isFinite(openTime)) existingOpenTimes.add(openTime);
  }
  const ranges = [];
  let rangeStart = null;
  let rangeEnd = null;

  const finishRange = () => {
    if (rangeStart !== null) {
      ranges.push({ startOpenTime: rangeStart, endOpenTime: rangeEnd });
      rangeStart = null;
      rangeEnd = null;
    }
  };

  for (let index = 0; index < expectedCount; index += 1) {
    const expectedOpenTime = expectedStartOpenTime + index * intervalMs;
    if (existingOpenTimes.has(expectedOpenTime)) {
      finishRange();
      continue;
    }

    if (rangeStart === null) rangeStart = expectedOpenTime;
    rangeEnd = expectedOpenTime;
  }

  finishRange();
  return ranges;
}

export function hasCompleteCandleWindow(candles, expectedCount, expectedLastOpenTime, intervalMs) {
  if (!Array.isArray(candles) || candles.length !== expectedCount || candles.length === 0) return false;
  if (!Number.isFinite(expectedLastOpenTime) || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    return false;
  }

  let previousOpenTime = null;
  for (let index = 0; index < candles.length; index += 1) {
    const candle = candles[index];
    if (!hasValidCandleOhlc(candle)) return false;

    const openTime = Date.parse(candle?.open_time);
    if (!Number.isFinite(openTime)) return false;
    if (index > 0 && openTime - previousOpenTime !== intervalMs) return false;
    if (index === candles.length - 1 && openTime !== expectedLastOpenTime) return false;

    previousOpenTime = openTime;
  }

  return true;
}


// Maximum locally retained OHLCV history per scanner timeframe.
export const HISTORY_CANDLES_BY_TIMEFRAME = Object.freeze({
  Min5: 2323,
  Min15: 2000,
  Min60: 1000,
  Min240: 1000
});

export function getHistoryCandleLimit(timeframe) {
  const limit = HISTORY_CANDLES_BY_TIMEFRAME[timeframe];
  if (!limit) throw new RangeError(`Unsupported history timeframe: ${timeframe}`);
  return limit;
}
