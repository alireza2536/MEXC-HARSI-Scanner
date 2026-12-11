const TIMEFRAME_SECONDS = Object.freeze({
  Min1: 60,
  Min5: 300,
  Min15: 900,
  Min60: 3600,
  Min240: 14400
});

export function getLiveCandleWindow(serverNowMs, timeframe, historyCandles = 2323) {
  if (!Number.isFinite(serverNowMs)) {
    throw new TypeError("A valid server timestamp in milliseconds is required.");
  }
  const candleSeconds = TIMEFRAME_SECONDS[timeframe];
  if (!candleSeconds) {
    throw new TypeError(`Unsupported timeframe: ${timeframe}`);
  }
  if (!Number.isInteger(historyCandles) || historyCandles < 1) {
    throw new TypeError("historyCandles must be a positive integer.");
  }

  const nowSeconds = Math.floor(serverNowMs / 1000);
  const currentOpen = Math.floor(nowSeconds / candleSeconds) * candleSeconds;
  const candleCloseTime = new Date((currentOpen + candleSeconds) * 1000).toISOString();

  return {
    nowSeconds,
    currentOpen,
    historyStartSeconds: currentOpen - historyCandles * candleSeconds,
    candleCloseTime,
    candleCloseMs: Date.parse(candleCloseTime)
  };
}
