const INTERVAL_SECONDS = Object.freeze({
  Min5: 5 * 60,
  Min15: 15 * 60,
  Min60: 60 * 60
});

export function validateKlineRange(interval, start, end) {
  if (!Object.hasOwn(INTERVAL_SECONDS, interval)) return "Invalid kline interval";
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return "Invalid kline time range";

  const maxRangeSeconds = (2000 - 1) * INTERVAL_SECONDS[interval];
  if (start <= 0 || end <= start || end - start > maxRangeSeconds) {
    return "Kline range exceeds the 2000-candle request limit";
  }

  return null;
}
