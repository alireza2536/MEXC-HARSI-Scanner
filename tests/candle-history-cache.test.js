import test from "node:test";
import assert from "node:assert/strict";
import { hasValidCandleOhlc, mergeCandleHistory } from "../src/candle-history-cache.js";

test("hasValidCandleOhlc accepts valid numeric and numeric-string OHLC values", () => {
  assert.equal(hasValidCandleOhlc({
    open_price: 10, high_price: 12, low_price: 9, close_price: 11
  }), true);
  assert.equal(hasValidCandleOhlc({
    open_price: "10", high_price: "12", low_price: "9", close_price: "11"
  }), true);
});

test("hasValidCandleOhlc rejects missing, blank, non-finite, zero, and negative values", () => {
  for (const invalid of [undefined, null, "", "   ", "abc", NaN, Infinity, 0, -1]) {
    assert.equal(hasValidCandleOhlc({
      open_price: invalid, high_price: 12, low_price: 9, close_price: 11
    }), false);
  }
  assert.equal(hasValidCandleOhlc(null), false);
  assert.equal(hasValidCandleOhlc({ high_price: 12, low_price: 9, close_price: 11 }), false);
});

test("hasValidCandleOhlc rejects inconsistent high and low bounds", () => {
  assert.equal(hasValidCandleOhlc({
    open_price: 10, high_price: 9, low_price: 8, close_price: 9
  }), false);
  assert.equal(hasValidCandleOhlc({
    open_price: 10, high_price: 12, low_price: 11, close_price: 9
  }), false);
});

test("mergeCandleHistory inserts new rows without changing duplicate precedence or ordering", () => {
  const existing = [
    { open_time: "2026-01-01T00:00:00.000Z", close_price: 10, source: "cached" },
    { open_time: "2026-01-01T00:15:00.000Z", close_price: 11, source: "cached" }
  ];
  const incoming = [
    { open_time: "2026-01-01T00:15:00.000Z", close_price: 12, source: "fresh" },
    { open_time: "2026-01-01T00:30:00.000Z", close_price: 13, source: "fresh" }
  ];

  const merged = mergeCandleHistory(existing, incoming, 10);
  assert.deepEqual(merged.map((candle) => candle.open_time), [
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:15:00.000Z",
    "2026-01-01T00:30:00.000Z"
  ]);
  assert.equal(merged[1].close_price, 12);
  assert.equal(merged[1].source, "fresh");
});

test("mergeCandleHistory retains only the newest maxCandles entries", () => {
  const candles = Array.from({ length: 5 }, (_, index) => ({
    open_time: new Date(Date.UTC(2026, 0, 1, 0, index * 15)).toISOString(),
    close_price: index + 1
  }));
  assert.deepEqual(
    mergeCandleHistory(candles.slice(0, 3), candles.slice(3), 3).map((candle) => candle.close_price),
    [3, 4, 5]
  );
});
