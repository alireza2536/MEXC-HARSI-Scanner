import test from "node:test";
import assert from "node:assert/strict";
import { getConsecutiveCandleTail } from "../src/local-scanner.js";
import {
  mergeCandleHistory,
  splitCandleRangeIntoChunks
} from "../src/candle-history-cache.js";

function candle(openTime, closePrice) {
  return {
    symbol: "AKE_USDT",
    open_time: new Date(openTime).toISOString(),
    open_price: Math.max(closePrice, 0.0001),
    high_price: Math.max(closePrice, 0.0001),
    low_price: Math.max(closePrice, 0.0001),
    close_price: Math.max(closePrice, 0.0001)
  };
}

test("incremental candle updates replace the same open time and append new candles", () => {
  const first = candle(Date.UTC(2026, 0, 1, 0, 0), 1);
  const second = candle(Date.UTC(2026, 0, 1, 0, 15), 2);
  const revisedSecond = candle(Date.UTC(2026, 0, 1, 0, 15), 2.5);
  const third = candle(Date.UTC(2026, 0, 1, 0, 30), 3);

  const merged = mergeCandleHistory([first, second], [revisedSecond, third], 10);

  assert.equal(merged.length, 3);
  assert.equal(merged[1].close_price, 2.5);
  assert.equal(merged[2].close_price, 3);
});

test("incremental candle history remains chronological and keeps only the newest limit", () => {
  const candles = Array.from({ length: 5 }, (_, index) =>
    candle(Date.UTC(2026, 0, 1, 0, index * 15), index)
  );

  const merged = mergeCandleHistory(candles.slice(0, 3), candles.slice(3), 3);

  assert.deepEqual(
    merged.map((item) => item.close_price),
    [2, 3, 4]
  );
});

test("OHLC validation rejects empty, zero, and impossible price ranges", async () => {
  const { hasValidCandleOhlc } = await import("../src/candle-history-cache.js");
  const valid = candle(Date.UTC(2026, 0, 1, 0, 0), 10);
  assert.equal(hasValidCandleOhlc(valid), true);
  assert.equal(hasValidCandleOhlc({ ...valid, open_price: null }), false);
  assert.equal(hasValidCandleOhlc({ ...valid, close_price: "" }), false);
  assert.equal(hasValidCandleOhlc({ ...valid, low_price: 0 }), false);
  assert.equal(hasValidCandleOhlc({ ...valid, high_price: 9 }), false);
});


function tailCandle(openTime, closePrice, overrides = {}) {
  const price = Math.max(closePrice, 0.0001);
  return {
    open_time: new Date(openTime).toISOString(),
    open_price: price,
    high_price: price,
    low_price: price,
    close_price: price,
    ...overrides
  };
}

test("consecutive candle tail keeps the ordered valid fast path and returns the expected continuous tail", () => {
  const start = Date.UTC(2026, 0, 1, 0, 0);
  const interval = 15 * 60 * 1000;
  const candles = Array.from({ length: 5 }, (_, index) => tailCandle(start + index * interval, index + 1));
  const result = getConsecutiveCandleTail(candles, start + 4 * interval, interval);

  assert.deepEqual(result, candles);
  assert.notEqual(result, candles);
});

test("consecutive candle tail preserves fallback behavior for unordered and invalid rows", () => {
  const start = Date.UTC(2026, 0, 1, 0, 0);
  const interval = 15 * 60 * 1000;
  const first = tailCandle(start, 1);
  const invalid = tailCandle(start + interval, 2, { high_price: null });
  const third = tailCandle(start + 2 * interval, 3);
  const second = tailCandle(start + interval, 2);
  const unordered = [third, invalid, first, second];

  const result = getConsecutiveCandleTail(unordered, start + 2 * interval, interval);
  assert.deepEqual(result.map((candle) => candle.open_time), [
    first.open_time, second.open_time, third.open_time
  ]);
});

test("consecutive candle tail returns empty when the expected latest candle is absent", () => {
  const start = Date.UTC(2026, 0, 1, 0, 0);
  const interval = 15 * 60 * 1000;
  const candles = [tailCandle(start, 1), tailCandle(start + interval, 2)];

  assert.deepEqual(getConsecutiveCandleTail(candles, start + 2 * interval, interval), []);
});


test("4000 Min60 history candles split into exactly two 2000 candle requests", () => {
  const intervalMs = 60 * 60 * 1000;
  const start = Date.UTC(2026, 0, 1, 0, 0);
  const end = start + (4000 - 1) * intervalMs;
  const chunks = splitCandleRangeIntoChunks(start, end, intervalMs);

  assert.deepEqual(
    chunks.map((chunk) => Math.floor((chunk.endOpenTime - chunk.startOpenTime) / intervalMs) + 1),
    [2000, 2000]
  );
  assert.equal(chunks[0].startOpenTime, start);
  assert.equal(chunks[0].endOpenTime + intervalMs, chunks[1].startOpenTime);
  assert.equal(chunks[1].endOpenTime, end);
  assert.equal(
    chunks.reduce((sum, chunk) => sum + Math.floor((chunk.endOpenTime - chunk.startOpenTime) / intervalMs) + 1, 0),
    4000
  );
});
