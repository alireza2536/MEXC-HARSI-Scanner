import test from "node:test";
import assert from "node:assert/strict";
import { aggregateTwoHourCandles } from "../src/timeframe-aggregation.js";

function hourly(openTime, index = 0, symbol = "BTC_USDT") {
  const start = Date.parse(openTime);
  const open = 100 + index;
  const close = open + 0.5;
  return {
    symbol,
    open_time: new Date(start).toISOString(),
    close_time: new Date(start + 3_600_000).toISOString(),
    open_price: open,
    high_price: open + 2,
    low_price: open - 1,
    close_price: close,
    volume: 10 + index,
    amount: 1000 + index
  };
}

test("two-hour aggregation combines fixed UTC pairs and calculates OHLCV correctly", () => {
  const candles = [
    hourly("2026-12-06T00:00:00.000Z", 0),
    hourly("2026-12-06T01:00:00.000Z", 1),
    hourly("2026-12-06T02:00:00.000Z", 2),
    hourly("2026-12-06T03:00:00.000Z", 3)
  ];
  const result = aggregateTwoHourCandles(candles);
  assert.equal(result.candles.length, 2);
  assert.equal(result.pendingHourlyCandle, null);
  assert.deepEqual(result.candles[0], {
    symbol: "BTC_USDT",
    open_time: "2026-12-06T00:00:00.000Z",
    close_time: "2026-12-06T02:00:00.000Z",
    open_price: 100,
    high_price: 103,
    low_price: 99,
    close_price: 101.5,
    volume: 21,
    amount: 2001
  });
});

test("one new hourly candle waits, and the next matching candle completes it", () => {
  const first = hourly("2026-12-06T00:00:00.000Z", 0);
  const second = hourly("2026-12-06T01:00:00.000Z", 1);
  const initial = aggregateTwoHourCandles([first]);
  assert.equal(initial.candles.length, 0);
  assert.equal(initial.pendingHourlyCandle.open_time, first.open_time);

  const update = aggregateTwoHourCandles([second], initial.pendingHourlyCandle);
  assert.equal(update.candles.length, 1);
  assert.equal(update.pendingHourlyCandle, null);
  assert.equal(update.candles[0].open_time, first.open_time);
});

test("14 new hourly candles plus one pending candle produce seven 2h candles and retain one pending", () => {
  const previous = hourly("2026-12-05T22:00:00.000Z", 0);
  const updates = Array.from({ length: 14 }, (_, index) =>
    hourly(new Date(Date.parse("2026-12-05T23:00:00.000Z") + index * 3_600_000).toISOString(), index + 1)
  );
  const result = aggregateTwoHourCandles(updates, previous);
  assert.equal(result.candles.length, 7);
  assert.ok(result.pendingHourlyCandle);
  assert.equal(result.pendingHourlyCandle.open_time, updates.at(-1).open_time);
});

test("a missing first half never creates a misaligned two-hour candle", () => {
  const secondHalfOnly = hourly("2026-12-06T01:00:00.000Z");
  const result = aggregateTwoHourCandles([secondHalfOnly]);
  assert.deepEqual(result.candles, []);
  assert.equal(result.pendingHourlyCandle, null);
});

test("a gap discards an incomplete pending candle instead of joining different buckets", () => {
  const first = hourly("2026-12-06T00:00:00.000Z");
  const nextBucket = hourly("2026-12-06T02:00:00.000Z", 2);
  const result = aggregateTwoHourCandles([nextBucket], first);
  assert.deepEqual(result.candles, []);
  assert.equal(result.pendingHourlyCandle.open_time, nextBucket.open_time);
});
