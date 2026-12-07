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

test("Min15 calculates shared daily VWAP from fully closed 15m candles", async () => {
  const now = Date.parse("2026-11-26T12:30:00.000Z");
  const nowSeconds = Math.floor(now / 1000);
  const dayStart = Math.floor(Date.parse("2026-11-26T00:00:00.000Z") / 1000);
  const lastClosedOpen = Math.floor(Date.parse("2026-11-26T12:15:00.000Z") / 1000);
  const rows = Array.from({ length: 50 }, (_, index) =>
    candle(new Date(Date.parse("2026-11-26T00:00:00Z") + index * 900000).toISOString(),
      10, 10, 10, 0)
  );
  rows[0] = candle("2026-11-26T00:00:00Z", 10, 8, 9, 2);
  rows[49] = candle("2026-11-26T12:15:00Z", 20, 16, 18, 4);
  rows.push(candle("2026-11-26T12:30:00Z", 1000, 1000, 1000, 1000));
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
  assert.equal(fifteen.daily_candle_count, 50);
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
  assert.deepEqual(result, {
    utc_date: "2026-11-26", vwap_daily: null, daily_candle_count: 0,
    price_volume_sum: 0, volume_sum: 0, last_closed_candle_open_time: null
  });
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
      return Array.from({ length: 50 }, (_, index) =>
        candle(new Date(Date.parse("2026-11-26T00:00:00Z") + index * 900000).toISOString(),
          20, 16, 18, 4)
      );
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
  assert.equal(retry.daily_candle_count, 50);
  assert.ok(Math.abs(retry.vwap_daily - 18) < 1e-12);
});


test("daily VWAP adds only newly closed 15m candles to the saved cumulative state", async () => {
  const now = Date.parse("2026-11-26T00:30:00.000Z");
  const savedState = {
    symbol: "BTC_USDT",
    utc_date: "2026-11-26",
    vwap_daily: 9,
    price_volume_sum: 90,
    volume_sum: 10,
    daily_candle_count: 1,
    last_closed_candle_open_time: "2026-11-26T00:00:00.000Z"
  };
  let calls = 0;
  const result = await getSharedDailyVwap({
    mexc: {
      async getCandles(symbol, timeframe, start, end) {
        calls += 1;
        assert.equal(timeframe, "Min15");
        assert.equal(start, Math.floor(Date.parse("2026-11-26T00:15:00Z") / 1000));
        assert.equal(end, start);
        return [candle("2026-11-26T00:15:00Z", 20, 16, 18, 5)];
      }
    },
    symbol: "BTC_USDT",
    serverNowMs: now,
    nowSeconds: Math.floor(now / 1000),
    savedState,
    cache: new Map()
  });
  assert.equal(calls, 1);
  assert.equal(result.daily_candle_count, 2);
  assert.equal(result.price_volume_sum, 90 + 18 * 5);
  assert.equal(result.volume_sum, 15);
  assert.equal(result.vwap_daily, 12);
});

test("daily VWAP reuses a current checkpoint without another MEXC request", async () => {
  const now = Date.parse("2026-11-26T00:30:00.000Z");
  let calls = 0;
  const result = await getSharedDailyVwap({
    mexc: { async getCandles() { calls += 1; return []; } },
    symbol: "BTC_USDT",
    serverNowMs: now,
    nowSeconds: Math.floor(now / 1000),
    savedState: {
      symbol: "BTC_USDT", utc_date: "2026-11-26",
      price_volume_sum: 180, volume_sum: 10, daily_candle_count: 2,
      last_closed_candle_open_time: "2026-11-26T00:15:00.000Z"
    },
    cache: new Map()
  });
  assert.equal(calls, 0);
  assert.equal(result.vwap_daily, 18);
  assert.equal(result.daily_candle_count, 2);
});

test("a gap in incremental VWAP candles triggers a full-day rebuild", async () => {
  const now = Date.parse("2026-11-26T00:30:00.000Z");
  let calls = 0;
  const fullDay = [
    candle("2026-11-26T00:00:00Z", 10, 8, 9, 2),
    candle("2026-11-26T00:15:00Z", 20, 16, 18, 4)
  ];
  const result = await getSharedDailyVwap({
    mexc: {
      async getCandles(symbol, timeframe, start, end) {
        calls += 1;
        if (calls === 1) return [];
        assert.equal(start, Math.floor(Date.parse("2026-11-26T00:00:00Z") / 1000));
        return fullDay;
      }
    },
    symbol: "BTC_USDT",
    serverNowMs: now,
    nowSeconds: Math.floor(now / 1000),
    savedState: {
      symbol: "BTC_USDT", utc_date: "2026-11-26",
      price_volume_sum: 90, volume_sum: 10, daily_candle_count: 1,
      last_closed_candle_open_time: "2026-11-26T00:00:00.000Z"
    },
    cache: new Map()
  });
  assert.equal(calls, 2);
  assert.equal(result.daily_candle_count, 2);
  assert.equal(result.vwap_daily, 15);
});

test("an incomplete first-day history leaves VWAP unavailable without failing the scan", async () => {
  const now = Date.parse("2026-11-26T00:30:00.000Z");
  const result = await getSharedDailyVwap({
    mexc: {
      async getCandles() {
        return [candle("2026-11-26T00:15:00Z", 20, 16, 18, 4)];
      }
    },
    symbol: "NEW_SYMBOL_USDT",
    serverNowMs: now,
    nowSeconds: Math.floor(now / 1000),
    cache: new Map()
  });
  assert.equal(result.vwap_daily, null);
  assert.equal(result.daily_candle_count, 1);
  assert.equal(result.last_closed_candle_open_time, null);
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
