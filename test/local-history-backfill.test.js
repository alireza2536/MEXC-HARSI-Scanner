import test from "node:test";
import assert from "node:assert/strict";
import { getConsecutiveCandleTail, getLocalHistoricalCandles } from "../src/local-scanner.js";

function makeCandles(symbol, startSeconds, count, intervalSeconds) {
  return Array.from({ length: count }, (_, index) => {
    const open = startSeconds + index * intervalSeconds;
    return {
      symbol,
      open_time: new Date(open * 1000).toISOString(),
      close_time: new Date((open + intervalSeconds) * 1000).toISOString(),
      open_price: 100 + index,
      high_price: 102 + index,
      low_price: 99 + index,
      close_price: 101 + index,
      volume: 10,
      amount: 1000
    };
  });
}

function createStore(initialCandles) {
  return {
    async getHistoricalCandles() {
      return [...initialCandles].sort((a, b) =>
        Date.parse(a.open_time) - Date.parse(b.open_time)
      );
    }
  };
}

test("initial HARSI history fetch uses only the latest two candles on non-15m timeframes", async () => {
  for (const [timeframe, intervalSeconds] of [["Min5", 300], ["Min60", 3600], ["Min240", 14400]]) {
    const symbol = timeframe + "_INITIAL_USDT";
    const currentOpen = 1_800_000_000;
    const startSeconds = currentOpen - 2 * intervalSeconds;
    const fullResponse = makeCandles(symbol, startSeconds, 2, intervalSeconds);
    const requests = [];
    const result = await getLocalHistoricalCandles(
      createStore([]),
      {
        async getCandles(_symbol, requestedTimeframe, start, end) {
          requests.push({ requestedTimeframe, start, end });
          return fullResponse;
        }
      },
      symbol, currentOpen, undefined, timeframe, intervalSeconds
    );

    assert.equal(result.candles.length, 2, timeframe);
    assert.equal(result.availableCandles.length, 2, timeframe);
    assert.equal(requests.length, 1, timeframe);
    assert.equal(requests[0].requestedTimeframe, timeframe);
    assert.equal(requests[0].start, startSeconds);
    assert.equal(requests[0].end, currentOpen - 1);
  }
});

test("one available closed candle is accepted as an initial HARSI seed", async () => {
  const symbol = "ONE_CANDLE_USDT";
  const intervalSeconds = 300;
  const currentOpen = 1_800_000_000;
  const latest = makeCandles(symbol, currentOpen - intervalSeconds, 1, intervalSeconds)[0];

  const result = await getLocalHistoricalCandles(
    createStore([]),
    { async getCandles() { return [latest]; } },
    symbol, currentOpen, undefined, "Min5", intervalSeconds
  );

  assert.equal(result.candles.length, 1);
  assert.equal(result.candles[0].open_time, latest.open_time);
  assert.equal(result.newCandles.length, 1);
});

test("15m initial backfill covers the current UTC day, not a 4800-candle HARSI warm-up", async () => {
  const symbol = "MIN15_INITIAL_USDT";
  const intervalSeconds = 900;
  const currentOpen = 1_800_000_000;
  const expectedLastOpen = currentOpen - intervalSeconds;
  const dayStart = Math.floor(expectedLastOpen / 86400) * 86400;
  const expectedCount = Math.floor((expectedLastOpen - dayStart) / intervalSeconds) + 1;
  const history = makeCandles(symbol, dayStart, expectedCount, intervalSeconds);
  const requests = [];

  const result = await getLocalHistoricalCandles(
    createStore([]),
    {
      async getCandles(_symbol, timeframe, start, end) {
        requests.push({ timeframe, start, end });
        return history;
      }
    },
    symbol, currentOpen, undefined, "Min15", intervalSeconds
  );

  assert.equal(result.candles.length, expectedCount);
  assert.equal(result.availableCandles.length, expectedCount);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].timeframe, "Min15");
  assert.equal(requests[0].start, dayStart);
  assert.equal(requests[0].end, expectedLastOpen + intervalSeconds - 1);
});

test("older gaps in cached history do not trigger a 4800-candle network backfill", async () => {
  const symbol = "OLD_GAP_USDT";
  const intervalSeconds = 3600;
  const currentOpen = 1_800_000_000;
  const startSeconds = currentOpen - 4800 * intervalSeconds;
  const cached = makeCandles(symbol, startSeconds, 4800, intervalSeconds)
    .filter((_, index) => index !== 100);
  let requests = 0;

  const result = await getLocalHistoricalCandles(
    createStore(cached),
    { async getCandles() { requests += 1; return []; } },
    symbol, currentOpen, undefined, "Min60", intervalSeconds
  );

  assert.equal(requests, 0);
  assert.equal(result.cacheHit, true);
  assert.equal(result.availableCandles.length, 4799);
  assert.equal(result.candles.length, 4699);
  assert.equal(result.candles.at(-1).open_time, cached.at(-1).open_time);
});

test("a missing recent candle is retried and only the missing current-window candle is downloaded", async () => {
  const symbol = "RECENT_GAP_USDT";
  const intervalSeconds = 3600;
  const currentOpen = 1_800_000_000;
  const full = makeCandles(symbol, currentOpen - 2 * intervalSeconds, 2, intervalSeconds);
  const cached = [full[0]];
  let attempts = 0;

  const result = await getLocalHistoricalCandles(
    createStore(cached),
    {
      async getCandles(_symbol, timeframe, start, end) {
        assert.equal(timeframe, "Min60");
        assert.equal(start, currentOpen - intervalSeconds);
        assert.equal(end, currentOpen - 1);
        attempts += 1;
        return attempts === 1 ? [] : [full[1]];
      }
    },
    symbol, currentOpen, undefined, "Min60", intervalSeconds
  );

  assert.equal(attempts, 2);
  assert.equal(result.candles.length, 2);
  assert.equal(result.newCandles.length, 1);
  assert.equal(result.newCandles[0].open_time, full[1].open_time);
  assert.equal(result.cacheHit, false);
});

test("scan history fails only when no closed candle is available to initialize state", async () => {
  const symbol = "MISSING_LATEST_USDT";
  const intervalSeconds = 300;
  const currentOpen = 1_800_000_000;
  const full = makeCandles(symbol, currentOpen - 2 * intervalSeconds, 2, intervalSeconds);
  let attempts = 0;

  await assert.rejects(
    getLocalHistoricalCandles(
      createStore([]),
      { async getCandles() { attempts += 1; return []; } },
      symbol, currentOpen, undefined, "Min5", intervalSeconds
    ),
    /At least one closed candle is required/
  );
  assert.equal(attempts, 3);
});

test("consecutive candle tail detects the final continuous segment", () => {
  const intervalSeconds = 300;
  const startSeconds = 1_800_000_000;
  const candles = makeCandles("TAIL_USDT", startSeconds, 6, intervalSeconds)
    .filter((_, index) => index !== 3);

  const tail = getConsecutiveCandleTail(
    candles,
    (startSeconds + 5 * intervalSeconds) * 1000,
    intervalSeconds * 1000
  );

  assert.deepEqual(tail.map((candle) => Date.parse(candle.open_time)), [
    (startSeconds + 4 * intervalSeconds) * 1000,
    (startSeconds + 5 * intervalSeconds) * 1000
  ]);
});

test("consecutive candle tail sorts out-of-order input", () => {
  const intervalSeconds = 300;
  const startSeconds = 1_800_000_000;
  const candles = makeCandles("TAIL_SORT_USDT", startSeconds, 6, intervalSeconds);
  const outOfOrder = [candles[0], candles[2], candles[1], ...candles.slice(3)];

  const tail = getConsecutiveCandleTail(
    outOfOrder,
    (startSeconds + 5 * intervalSeconds) * 1000,
    intervalSeconds * 1000
  );

  assert.equal(tail.length, 6);
  assert.deepEqual(tail.map((candle) => Date.parse(candle.open_time)), candles.map(
    (candle) => Date.parse(candle.open_time)
  ));
});

test("consecutive candle tail returns empty when the latest closed candle is absent", () => {
  const intervalSeconds = 300;
  const startSeconds = 1_800_000_000;
  const candles = makeCandles("TAIL_MISSING_USDT", startSeconds, 6, intervalSeconds);

  assert.deepEqual(
    getConsecutiveCandleTail(
      candles,
      (startSeconds + 6 * intervalSeconds) * 1000,
      intervalSeconds * 1000
    ),
    []
  );
});
