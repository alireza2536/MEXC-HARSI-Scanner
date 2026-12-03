export const MAX_KLINE_CANDLES_PER_REQUEST = 2000;

const INTERVAL_SECONDS = Object.freeze({
  Min5: 5 * 60,
  Min15: 15 * 60,
  Min60: 60 * 60
});

export function validateKlineRange(interval, start, end) {
  const intervalSeconds = INTERVAL_SECONDS[interval];
  if (!intervalSeconds) return "Invalid kline interval";
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    return "Invalid kline time range";
  }
  if (start <= 0 || end <= start) return "Kline range exceeds allowed limits";

  // MEXC's start/end timestamps are inclusive. The last candle's open time
  // is intervalSeconds * (count - 1) after the first; app requests end at
  // one second before the final candle closes.
  const maximumSpanSeconds = MAX_KLINE_CANDLES_PER_REQUEST * intervalSeconds - 1;
  if (end - start > maximumSpanSeconds) return "Kline range exceeds allowed limits";
  return null;
}
