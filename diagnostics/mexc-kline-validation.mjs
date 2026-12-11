const INTERVAL_SECONDS = Object.freeze({
  Min1: 60,
  Min5: 5 * 60,
  Min15: 15 * 60,
  Min60: 60 * 60,
  Hour4: 4 * 60 * 60
});

export function validateKlineRange(interval, start, end) {
  if (!Object.hasOwn(INTERVAL_SECONDS, interval)) return "Invalid kline interval";
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return "Invalid kline time range";

  // MEXC's end parameter is inclusive through the candle's final second.
  // Thus 2000 candles span 2000 * intervalSeconds - 1 seconds.
  const maxRangeSeconds = 2000 * INTERVAL_SECONDS[interval] - 1;
  if (start <= 0 || end <= start || end - start > maxRangeSeconds) {
    return "Kline range exceeds the 2000-candle request limit";
  }

  return null;
}
