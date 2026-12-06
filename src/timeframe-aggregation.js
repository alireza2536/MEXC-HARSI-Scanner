const HOUR_MS = 60 * 60 * 1000;
const TWO_HOURS_MS = 2 * HOUR_MS;

function openTimeMs(candle) {
  const value = Date.parse(candle?.open_time);
  return Number.isFinite(value) ? value : NaN;
}

function isValidHourlyCandle(candle) {
  if (!candle || !Number.isFinite(openTimeMs(candle))) return false;
  const values = ["open_price", "high_price", "low_price", "close_price"]
    .map((key) => Number(candle[key]));
  return values.every(Number.isFinite)
    && values[1] >= values[2]
    && values[3] <= values[1]
    && values[3] >= values[2];
}

/**
 * Combine closed 1h candles into fixed UTC 2h candles.
 * A first-half candle is retained as pending until its matching second half
 * arrives. No partial 2h candle is emitted.
 */
export function aggregateTwoHourCandles(hourlyCandles, pendingHourlyCandle = null) {
  if (!Array.isArray(hourlyCandles)) {
    throw new TypeError("Hourly candles must be an array.");
  }
  if (pendingHourlyCandle !== null && !isValidHourlyCandle(pendingHourlyCandle)) {
    throw new TypeError("The pending hourly candle is invalid.");
  }

  const ordered = [...hourlyCandles].sort((a, b) => openTimeMs(a) - openTimeMs(b));
  const completed = [];
  let pending = pendingHourlyCandle;
  let previousInputTime = -Infinity;

  for (const candle of ordered) {
    if (!isValidHourlyCandle(candle)) continue;
    const timestamp = openTimeMs(candle);
    if (timestamp <= previousInputTime) continue;
    previousInputTime = timestamp;

    const bucketStart = Math.floor(timestamp / TWO_HOURS_MS) * TWO_HOURS_MS;
    const isFirstHalf = timestamp === bucketStart;
    const isSecondHalf = timestamp === bucketStart + HOUR_MS;

    if (!isFirstHalf && !isSecondHalf) continue;

    if (pending) {
      const pendingTime = openTimeMs(pending);
      if (timestamp === pendingTime) continue;
      if (isSecondHalf && pendingTime === bucketStart) {
        const first = pending;
        const second = candle;
        const firstHigh = Number(first.high_price);
        const secondHigh = Number(second.high_price);
        const firstLow = Number(first.low_price);
        const secondLow = Number(second.low_price);
        completed.push({
          symbol: first.symbol || second.symbol,
          open_time: first.open_time,
          close_time: second.close_time,
          open_price: Number(first.open_price),
          high_price: Math.max(firstHigh, secondHigh),
          low_price: Math.min(firstLow, secondLow),
          close_price: Number(second.close_price),
          volume: Number(first.volume ?? 0) + Number(second.volume ?? 0),
          amount: Number(first.amount ?? 0) + Number(second.amount ?? 0)
        });
        pending = null;
        continue;
      }
      // A gap or a new 2h bucket makes the old pending candle unusable.
      pending = null;
    }

    if (isFirstHalf) pending = candle;
  }

  return { candles: completed, pendingHourlyCandle: pending };
}
