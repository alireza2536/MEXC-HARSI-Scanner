import test from "node:test";
import assert from "node:assert/strict";
import { getConsecutiveCandleTail } from "../src/local-scanner.js";
import {
  getMissingCandleRanges,
  hasCompleteCandleWindow,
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

test("a cached window is accepted only when it has the exact size and expected latest candle", () => {
  const candles = Array.from({ length: 4 }, (_, index) =>
    candle(Date.UTC(2026, 0, 1, 0, index * 15), index)
  );

  assert.equal(
    hasCompleteCandleWindow(candles, 4, Date.parse(candles[3].open_time), 15 * 60 * 1000),
    true
  );
  assert.equal(
    hasCompleteCandleWindow(candles.slice(1), 4, Date.parse(candles[3].open_time), 15 * 60 * 1000),
    false
  );
  assert.equal(
    hasCompleteCandleWindow(candles, 4, Date.parse(candles[3].open_time) + 15 * 60 * 1000, 15 * 60 * 1000),
    false
  );
});

test("a cached window rejects an empty zero-length window", () => {
  assert.equal(hasCompleteCandleWindow([], 0, Date.UTC(2026, 0, 1, 0, 0), 15 * 60 * 1000), false);
});

test("a cached window rejects an invalid open timestamp", () => {
  const invalidTimestamp = { ...candle(Date.UTC(2026, 0, 1, 0, 0), 1), open_time: "not-a-date" };
  assert.equal(
    hasCompleteCandleWindow([invalidTimestamp], 1, Date.UTC(2026, 0, 1, 0, 0), 15 * 60 * 1000),
    false
  );
});

test("a cached window with a missing interval is rejected", () => {
  const candles = [
    candle(Date.UTC(2026, 0, 1, 0, 0), 1),
    candle(Date.UTC(2026, 0, 1, 0, 15), 2),
    candle(Date.UTC(2026, 0, 1, 0, 45), 4)
  ];

  assert.equal(
    hasCompleteCandleWindow(candles, 3, Date.parse(candles[2].open_time), 15 * 60 * 1000),
    false
  );
});

test("missing candle detection returns only contiguous missing ranges", () => {
  const start = Date.UTC(2026, 0, 1, 0, 0);
  const interval = 15 * 60 * 1000;
  const cached = [0, 1, 4, 5, 8].map((index) => candle(start + index * interval, index));

  assert.deepEqual(
    getMissingCandleRanges(cached, start, 10, interval),
    [
      { startOpenTime: start + 2 * interval, endOpenTime: start + 3 * interval },
      { startOpenTime: start + 6 * interval, endOpenTime: start + 7 * interval },
      { startOpenTime: start + 9 * interval, endOpenTime: start + 9 * interval }
    ]
  );
});

test("missing candle detection requests the full window only when the cache is empty", () => {
  const start = Date.UTC(2026, 0, 1, 0, 0);
  const interval = 15 * 60 * 1000;

  assert.deepEqual(
    getMissingCandleRanges([], start, 3, interval),
    [{ startOpenTime: start, endOpenTime: start + 2 * interval }]
  );
});

test("missing candle detection returns no ranges for a complete window", () => {
  const start = Date.UTC(2026, 0, 1, 0, 0);
  const interval = 15 * 60 * 1000;
  const cached = Array.from({ length: 3 }, (_, index) => candle(start + index * interval, index));

  assert.deepEqual(getMissingCandleRanges(cached, start, 3, interval), []);
});

test("invalid OHLC candles are treated as missing even when their timestamps exist", () => {
  const start = Date.UTC(2026, 0, 1, 0, 0);
  const interval = 15 * 60 * 1000;
  const valid = candle(start, 1);
  const invalid = { ...candle(start + interval, 2), high_price: null };
  const last = candle(start + 2 * interval, 3);

  assert.deepEqual(
    getMissingCandleRanges([valid, invalid, last], start, 3, interval),
    [{ startOpenTime: start + interval, endOpenTime: start + interval }]
  );
  assert.equal(
    hasCompleteCandleWindow([valid, invalid, last], 3, start + 2 * interval, interval),
    false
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


test("2323 Min60 history candles split into exactly 2000 and 323 without gaps or duplicates", () => {
  const intervalMs = 60 * 60 * 1000;
  const start = Date.UTC(2026, 0, 1, 0, 0);
  const end = start + (2323 - 1) * intervalMs;
  const chunks = splitCandleRangeIntoChunks(start, end, intervalMs);

  assert.deepEqual(
    chunks.map((chunk) => Math.floor((chunk.endOpenTime - chunk.startOpenTime) / intervalMs) + 1),
    [2000, 323]
  );
  assert.equal(chunks[0].startOpenTime, start);
  assert.equal(chunks[0].endOpenTime + intervalMs, chunks[1].startOpenTime);
  assert.equal(chunks[1].endOpenTime, end);
  assert.equal(
    chunks.reduce((sum, chunk) => sum + Math.floor((chunk.endOpenTime - chunk.startOpenTime) / intervalMs) + 1, 0),
    2323
  );
});
