import test from "node:test";
import assert from "node:assert/strict";
import { getSharedDailyVwap } from "../src/local-scanner.js";
import { isCrossUp } from "../src/vwap.js";

function candle(time, high, low, close, volume) {
  return {
    open_time: new Date(time).toISOString(),
    high_price: high,
    low_price: low,
    close_price: close,
    volume
  };
}

test("5m, 15m and 1h share one VWAP built only from fully closed 15m candles", async () => {
  const now = Date.parse("2026-11-26T12:30:00.000Z");
  const nowSeconds = Math.floor(now / 1000);
  const dayStart = Math.floor(Date.parse("2026-11-26T00:00:00.000Z") / 1000);
  const lastClosedOpen = Math.floor(Date.parse("2026-11-26T12:15:00.000Z") / 1000);
  const rows = [
    candle("2026-11-26T00:00:00Z", 10, 8, 9, 2),
    candle("2026-11-26T12:15:00Z", 20, 16, 18, 4),
    // Deliberately extreme forming candle: it must not affect VWAP.
    candle("2026-11-26T12:30:00Z", 1000, 1000, 1000, 1000)
  ];
  let calls = 0;
  const mexc = {
    async getCandles(symbol, timeframe, start, end) {
      calls += 1;
      assert.equal(symbol, "BTC_USDT");
      assert.equal(timeframe, "Min15");
      assert.equal(start, dayStart);
      assert.equal(end, lastClosedOpen);
      return rows;
    }
  };
  const cache = new Map();
  const args = { mexc, symbol: "BTC_USDT", serverNowMs: now, nowSeconds, cache };
  const [five, fifteen, hour] = await Promise.all([
    getSharedDailyVwap({ ...args, timeframe: "Min5", candles: [] }),
    getSharedDailyVwap({ ...args, timeframe: "Min15", candles: [rows[2]] }),
    getSharedDailyVwap({ ...args, timeframe: "Min60", candles: [] })
  ]);

  assert.deepEqual(five, fifteen);
  assert.deepEqual(fifteen, hour);
  assert.equal(calls, 1);
  assert.equal(five.daily_candle_count, 2);
  assert.ok(Math.abs(five.vwap_daily - 15) < 1e-12);
});

test("before the first closed 15m candle of a UTC day returns an empty VWAP without an API call", async () => {
  const now = Date.parse("2026-11-26T00:10:00.000Z");
  let calls = 0;
  const cache = new Map();
  const result = await getSharedDailyVwap({
    mexc: { async getCandles() { calls += 1; return []; } },
    symbol: "BTC_USDT",
    timeframe: "Min15",
    candles: [],
    serverNowMs: now,
    nowSeconds: Math.floor(now / 1000),
    cache
  });
  assert.deepEqual(result, { vwap_daily: null, daily_candle_count: 0 });
  assert.equal(calls, 0);
});

test("a failed shared VWAP request clears its cache entry so a later call can retry", async () => {
  const now = Date.parse("2026-11-26T12:30:00.000Z");
  const cache = new Map();
  let calls = 0;
  const mexc = {
    async getCandles() {
      calls += 1;
      if (calls === 1) throw new Error("temporary API failure");
      return [candle("2026-11-26T12:15:00Z", 20, 16, 18, 4)];
    }
  };
  const args = {
    mexc,
    symbol: "BTC_USDT",
    timeframe: "Min5",
    candles: [],
    serverNowMs: now,
    nowSeconds: Math.floor(now / 1000),
    cache
  };
  await assert.rejects(getSharedDailyVwap(args), /temporary API failure/);
  // Let the rejection cleanup handler remove the failed Promise.
  await Promise.resolve();
  const retry = await getSharedDailyVwap(args);
  assert.equal(calls, 2);
  assert.equal(retry.daily_candle_count, 1);
  assert.ok(Math.abs(retry.vwap_daily - 18) < 1e-12);
});

test("Cross Up requires previous close at/below VWAP and current close above", () => {
  assert.equal(isCrossUp(99, 101, 100), true);
  assert.equal(isCrossUp(100, 100.01, 100), true);
  assert.equal(isCrossUp(100.01, 101, 100), false);
  assert.equal(isCrossUp(99, 100, 100), false);
  assert.equal(isCrossUp(null, 101, 100), false);
  assert.equal(isCrossUp(undefined, 101, 100), false);
  assert.equal(isCrossUp("", 101, 100), false);
  assert.equal(isCrossUp(99, NaN, 100), false);
});
