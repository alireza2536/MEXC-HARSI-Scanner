import test from "node:test";
import assert from "node:assert/strict";
import { getConsecutiveCandleTail, getLocalHistoricalCandles } from "../src/local-scanner.js";
import { splitCandleRangeIntoChunks } from "../src/candle-history-cache.js";

const LIMITS = { Min1: 4000, Min5: 4000, Min15: 4000, Min60: 4000, Min240: 4000 };
const SECONDS = { Min1: 60, Min5: 300, Min15: 900, Min60: 3600, Min240: 14400 };

function makeCandles(symbol, startSeconds, count, intervalSeconds) {
  return Array.from({ length: count }, (_, index) => {
    const open = startSeconds + index * intervalSeconds;
    const price = 100 + index * 0.01;
    return {
      symbol, open_time: new Date(open * 1000).toISOString(),
      close_time: new Date((open + intervalSeconds) * 1000).toISOString(),
      open_price: price, high_price: price + 1, low_price: price - 1,
      close_price: price + 0.25, volume: 10, amount: 1000
    };
  });
}

test("HARSI history is fetched directly into RAM with the configured per-timeframe cap", async () => {
  for (const timeframe of Object.keys(LIMITS)) {
    const interval = SECONDS[timeframe];
    const currentOpen = 1_800_000_000;
    const expectedLast = currentOpen - interval;
    const expectedStart = expectedLast - (LIMITS[timeframe] - 1) * interval;
    const expectedCandles = makeCandles("RAM_USDT", expectedStart, LIMITS[timeframe], interval);
    const calls = [];
    const mexc = {
      async getCandles(symbol, requestedTimeframe, start, end) {
        calls.push({ symbol, requestedTimeframe, start, end });
        return expectedCandles.filter((candle) => {
          const open = Date.parse(candle.open_time);
          return open >= start * 1000 && open <= end * 1000;
        });
      }
    };
    const result = await getLocalHistoricalCandles(
      mexc, "RAM_USDT", currentOpen, undefined, timeframe, interval
    );
    const expectedChunks = splitCandleRangeIntoChunks(expectedStart * 1000, expectedLast * 1000, interval * 1000).reverse();
    assert.equal(calls.length, expectedChunks.length, timeframe);
    assert.deepEqual(calls.map((call) => [call.start, call.end]), expectedChunks.map((chunk) => [chunk.startOpenTime / 1000, chunk.endOpenTime / 1000]));
    assert.ok(calls.every((call) => call.symbol === "RAM_USDT" && call.requestedTimeframe === timeframe));
    assert.equal(result.candles.length, LIMITS[timeframe], timeframe);
    assert.equal(result.availableCandles.length, LIMITS[timeframe], timeframe);
    assert.equal(result.candles[0].open_time, expectedCandles[0].open_time);
    assert.equal(result.candles.at(-1).open_time, expectedCandles.at(-1).open_time);
  }
});

test("newly listed symbols use fewer candles than the configured maximum", async () => {
  const interval = SECONDS.Min60;
  const currentOpen = 1_800_000_000;
  const latest = makeCandles("NEW_USDT", currentOpen - 2 * interval, 2, interval);
  const result = await getLocalHistoricalCandles(
    { async getCandles() { return latest; } },
    "NEW_USDT", currentOpen, undefined, "Min60", interval
  );
  assert.equal(result.candles.length, 2);
  assert.equal(result.availableCandles.length, 2);
});

test("backfill reports exact remaining missing candles and ranges for a partial new-symbol history", async () => {
  const interval = SECONDS.Min15;
  const currentOpen = 1_800_000_000;
  const latest = makeCandles("PARTIAL_USDT", currentOpen - interval, 1, interval);
  const metrics = {};
  const result = await getLocalHistoricalCandles(
    { async getCandles() { return latest; } },
    "PARTIAL_USDT", currentOpen, undefined, "Min15", interval, metrics
  );
  assert.equal(result.availableCandles.length, 1);
  assert.equal(metrics.historyExpectedCandles, 4000);
  assert.equal(metrics.historyMissingCandles, 3999);
  assert.equal(metrics.historyRemainingMissingCandles, 3999);
  assert.equal(metrics.historyRemainingMissingRanges, 1);
  assert.equal(metrics.historySymbolsWithRemainingMissingCandles, 1);
  assert.equal(metrics.historyIncompleteSymbols, 1);
});

test("one available candle is retained for single-candle HARSI calculation", async () => {
  const interval = SECONDS.Min5;
  const currentOpen = 1_800_000_000;
  const latest = makeCandles("ONE_USDT", currentOpen - interval, 1, interval);
  const result = await getLocalHistoricalCandles(
    { async getCandles() { return latest; } },
    "ONE_USDT", currentOpen, undefined, "Min5", interval
  );
  assert.equal(result.candles.length, 1);
  assert.equal(result.candles[0].open_time, latest[0].open_time);
});

test("history gaps retain only the latest consecutive closed tail", async () => {
  const interval = SECONDS.Min5;
  const currentOpen = 1_800_000_000;
  const start = currentOpen - 6 * interval;
  const candles = makeCandles("GAP_USDT", start, 6, interval).filter((_, i) => i !== 3);
  const result = await getLocalHistoricalCandles(
    { async getCandles() { return candles; } },
    "GAP_USDT", currentOpen, undefined, "Min5", interval
  );
  assert.equal(result.availableCandles.length, 5);
  assert.equal(result.candles.length, 2);
  assert.equal(result.candles.at(-1).open_time, new Date((currentOpen - interval) * 1000).toISOString());
});

test("consecutive candle tail detects the final continuous segment and rejects missing latest data", () => {
  const intervalMs = 300_000;
  const start = 1_800_000_000_000;
  const candles = [0,1,3,4].map((n) => ({
    open_time: new Date(start + n * intervalMs).toISOString(),
    open_price: 1, high_price: 2, low_price: 0.5, close_price: 1.5
  }));
  assert.equal(getConsecutiveCandleTail(candles, start + 4 * intervalMs, intervalMs).length, 2);
  assert.deepEqual(getConsecutiveCandleTail(candles.slice(0, -1), start + 4 * intervalMs, intervalMs), []);
});


test("empty older history chunk is tolerated when a later chunk contains candles", async () => {
  const interval = SECONDS.Min5;
  const currentOpen = 1_800_000_000;
  const expectedLast = currentOpen - interval;
  const expectedStart = expectedLast - (LIMITS.Min5 - 1) * interval;
  const chunks = splitCandleRangeIntoChunks(expectedStart * 1000, expectedLast * 1000, interval * 1000);
  const recent = makeCandles("RECENT_NEW_USDT", expectedLast - 2 * interval, 3, interval);
  let calls = 0;
  const result = await getLocalHistoricalCandles({
    async getCandles() {
      calls += 1;
      if (calls === 1) {
        const error = new Error("Empty candle response for RECENT_NEW_USDT");
        error.emptyCandleResponse = true;
        throw error;
      }
      return recent;
    }
  }, "RECENT_NEW_USDT", currentOpen, undefined, "Min5", interval);
  assert.equal(calls, 2);
  assert.equal(result.availableCandles.length, 3);
});

test("all empty history chunks report missing timeframe history without asserting a new listing", async () => {
  const interval = SECONDS.Min5;
  const currentOpen = 1_800_000_000;
  await assert.rejects(
    getLocalHistoricalCandles({
      async getCandles() {
        const error = new Error("Empty candle response for NEW_USDT");
        error.emptyCandleResponse = true;
        throw error;
      }
    }, "NEW_USDT", currentOpen, undefined, "Min5", interval),
    (error) => error.emptyCandleResponse === true && error.historyMissing === true
      && error.newlyListedSymbol !== true
  );
});
