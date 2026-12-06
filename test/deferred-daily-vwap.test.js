import test from "node:test";
import assert from "node:assert/strict";
import { calculateDailyVwapBatch } from "../src/vwap.js";

function candle(time, high, low, close, volume) {
  return {
    open_time: new Date(time).toISOString(),
    high_price: high,
    low_price: low,
    close_price: close,
    volume
  };
}

test("daily VWAP batch calculates every symbol from closed 15m candles in one deferred pass", () => {
  const now = Date.parse("2026-12-06T00:30:00.000Z");
  const rows = calculateDailyVwapBatch([
    {
      symbol: "AAA_USDT",
      candles: [
        candle("2026-12-06T00:00:00Z", 10, 8, 9, 2),
        candle("2026-12-06T00:15:00Z", 20, 16, 18, 4),
        candle("2026-12-06T00:30:00Z", 1000, 1000, 1000, 1000)
      ]
    },
    {
      symbol: "BBB_USDT",
      candles: [
        candle("2026-12-06T00:00:00Z", 4, 2, 3, 1),
        candle("2026-12-06T00:15:00Z", 8, 6, 7, 3)
      ]
    }
  ], now);

  assert.deepEqual(rows.map(({ symbol, utc_date, daily_candle_count }) =>
    ({ symbol, utc_date, daily_candle_count })), [
    { symbol: "AAA_USDT", utc_date: "2026-12-06", daily_candle_count: 2 },
    { symbol: "BBB_USDT", utc_date: "2026-12-06", daily_candle_count: 2 }
  ]);
  assert.ok(Math.abs(rows[0].vwap_daily - 15) < 1e-12);
  assert.ok(Math.abs(rows[1].vwap_daily - 6) < 1e-12);
});

test("daily VWAP batch returns null for symbols without usable closed-candle volume", () => {
  const now = Date.parse("2026-12-06T00:30:00.000Z");
  const rows = calculateDailyVwapBatch([{
    symbol: "EMPTY_USDT",
    candles: [candle("2026-12-06T00:15:00Z", 5, 4, 4.5, 0)]
  }], now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].vwap_daily, null);
  assert.equal(rows[0].daily_candle_count, 1);
});

test("daily VWAP batch refuses to calculate from a gapped daily candle set", () => {
  const now = Date.parse("2026-12-06T00:45:00.000Z");
  const rows = calculateDailyVwapBatch([{
    symbol: "GAPPED_USDT",
    candles: [
      candle("2026-12-06T00:00:00Z", 10, 8, 9, 2),
      candle("2026-12-06T00:30:00Z", 20, 16, 18, 4)
    ]
  }], now);
  assert.equal(rows[0].daily_candle_count, 2);
  assert.equal(rows[0].vwap_daily, null);
});
