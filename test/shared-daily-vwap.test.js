import test from "node:test";
import assert from "node:assert/strict";
import { getSharedDailyVwap } from "../src/local-scanner.js";

function candle(time, high, low, close, volume) {
  return {
    open_time: new Date(time).toISOString(),
    high_price: high,
    low_price: low,
    close_price: close,
    volume
  };
}

test("Min15 calculates shared daily VWAP from fully closed 15m candles", async () => {
  const now = Date.parse("2026-11-26T12:30:00.000Z");
  const nowSeconds = Math.floor(now / 1000);
  const dayStart = Math.floor(Date.parse("2026-11-26T00:00:00.000Z") / 1000);
  const lastClosedOpen = Math.floor(Date.parse("2026-11-26T12:15:00.000Z") / 1000);
  const rows = [
    candle("2026-11-26T00:00:00Z", 10, 8, 9, 2),
    candle("2026-11-26T12:15:00Z", 20, 16, 18, 4),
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
  const fifteen = await getSharedDailyVwap({ ...args, timeframe: "Min15" });
  assert.equal(calls, 1);
  assert.equal(fifteen.utc_date, "2026-11-26");
  assert.equal(fifteen.daily_candle_count, 2);
  assert.ok(Math.abs(fifteen.vwap_daily - 15) < 1e-12);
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
  assert.deepEqual(result, { utc_date: "2026-11-26", vwap_daily: null, daily_candle_count: 0 });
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
    timeframe: "Min15",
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
  assert.equal(retry.utc_date, "2026-11-26");
  assert.equal(retry.daily_candle_count, 1);
  assert.ok(Math.abs(retry.vwap_daily - 18) < 1e-12);
});



test("daily VWAP follow-up adds only candles after the persisted accumulator", async () => {
  const now = Date.parse("2026-11-26T00:30:00.000Z");
  const dayStart = Math.floor(Date.parse("2026-11-26T00:00:00.000Z") / 1000);
  const previous = candle("2026-11-26T00:00:00Z", 10, 8, 9, 2);
  const next = candle("2026-11-26T00:15:00Z", 20, 16, 18, 4);
  const previousSum = ((10 + 8 + 9) / 3) * 2;
  let calls = 0;
  const requested = [];
  const result = await getSharedDailyVwap({
    mexc: {
      async getCandles(symbol, timeframe, start, end) {
        calls += 1;
        requested.push({ symbol, timeframe, start, end });
        return [next];
      }
    },
    symbol: "BTC_USDT",
    serverNowMs: now,
    nowSeconds: Math.floor(now / 1000),
    cache: new Map(),
    existingAccumulator: {
      utc_date: "2026-11-26",
      sum_price_volume: previousSum,
      sum_volume: 2,
      daily_candle_count: 1,
      last_open_time: previous.open_time,
      is_valid: true
    }
  });
  assert.equal(calls, 1);
  assert.deepEqual(requested, [{
    symbol: "BTC_USDT", timeframe: "Min15",
    start: dayStart + 900, end: dayStart + 900
  }]);
  assert.equal(result.daily_candle_count, 2);
  assert.equal(result.is_valid, true);
  assert.equal(result.last_open_time, next.open_time);
  assert.ok(Math.abs(result.vwap_daily - 15) < 1e-12);
});

test("daily VWAP rebuilds the full UTC day when the saved accumulator has a gap", async () => {
  const now = Date.parse("2026-11-26T00:45:00.000Z");
  const dayStart = Math.floor(Date.parse("2026-11-26T00:00:00.000Z") / 1000);
  const rows = [
    candle("2026-11-26T00:00:00Z", 10, 8, 9, 2),
    candle("2026-11-26T00:15:00Z", 20, 16, 18, 4),
    candle("2026-11-26T00:30:00Z", 30, 26, 28, 6)
  ];
  const requested = [];
  const result = await getSharedDailyVwap({
    mexc: {
      async getCandles(symbol, timeframe, start, end) {
        requested.push({ start, end });
        return rows;
      }
    },
    symbol: "BTC_USDT",
    serverNowMs: now,
    nowSeconds: Math.floor(now / 1000),
    cache: new Map(),
    existingAccumulator: {
      utc_date: "2026-11-26",
      sum_price_volume: 18,
      sum_volume: 2,
      daily_candle_count: 1,
      last_open_time: "2026-11-26T00:15:00.000Z",
      is_valid: true
    }
  });
  assert.deepEqual(requested, [{ start: dayStart, end: dayStart + 1800 }]);
  assert.equal(result.daily_candle_count, 3);
  assert.equal(result.is_valid, true);
  assert.equal(result.last_open_time, rows.at(-1).open_time);
});
