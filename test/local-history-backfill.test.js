import test from "node:test";
import assert from "node:assert/strict";
import { getConsecutiveCandleTail, getLocalHistoricalCandles } from "../src/local-scanner.js";

const INTERVALS = { Min5: 300, Min15: 900, Min60: 3600, Min240: 14400 };
const HISTORY_COUNTS = { Min5: 2000, Min15: 2000, Min60: 1000, Min240: 1000 };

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
  const state = [...initialCandles];
  const writes = [];
  return {
    state,
    writes,
    async getHistoricalCandles() {
      return [...state].sort((a, b) => Date.parse(a.open_time) - Date.parse(b.open_time));
    },
    async upsertCandles(rows, timeframe) {
      writes.push({ rows, timeframe });
      const byTime = new Map(state.map((row) => [row.open_time, row]));
      for (const row of rows) byTime.set(row.open_time, row);
      state.splice(0, state.length, ...[...byTime.values()].sort(
        (a, b) => Date.parse(a.open_time) - Date.parse(b.open_time)
      ));
    }
  };
}

for (const [timeframe, intervalSeconds] of Object.entries(INTERVALS)) {
  test(`${timeframe} Android history backfills only missing candles`, async () => {
    const symbol = "TEST_USDT";
    const startSeconds = 1_800_000_000;
    const currentOpen = startSeconds + HISTORY_COUNTS[timeframe] * intervalSeconds;
    const complete = makeCandles(symbol, startSeconds, HISTORY_COUNTS[timeframe], intervalSeconds);
    const cached = complete.filter((_, index) => index !== 100 && index !== 400);
    const store = createStore(cached);
    const requests = [];
    const mexc = {
      async getCandles(requestSymbol, requestTimeframe, start, end) {
        requests.push({ requestSymbol, requestTimeframe, start, end });
        return complete.filter((row) => {
          const open = Date.parse(row.open_time) / 1000;
          return open >= start && open <= end;
        });
      }
    };

    const result = await getLocalHistoricalCandles(
      store, mexc, symbol, currentOpen, undefined, timeframe, intervalSeconds
    );

    assert.equal(result.cacheHit, false);
    assert.equal(result.candles.length, HISTORY_COUNTS[timeframe]);
    assert.equal(store.state.length, HISTORY_COUNTS[timeframe] - 2, "SQLite cache must remain unchanged during scan");
    assert.equal(store.writes.length, 0);
    assert.equal(result.newCandles.length, 2, "missing candles must be staged in RAM");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map(({ start, end }) => [start, end]), [
      [startSeconds + 100 * intervalSeconds, startSeconds + 101 * intervalSeconds - 1],
      [startSeconds + 400 * intervalSeconds, startSeconds + 401 * intervalSeconds - 1]
    ]);
  });

  test(`${timeframe} Android history cache hit makes no MEXC history request`, async () => {
    const symbol = "TEST_USDT";
    const startSeconds = 1_800_000_000;
    const currentOpen = startSeconds + HISTORY_COUNTS[timeframe] * intervalSeconds;
    const complete = makeCandles(symbol, startSeconds, HISTORY_COUNTS[timeframe], intervalSeconds);
    const store = createStore(complete);
    let requests = 0;
    const mexc = {
      async getCandles() {
        requests += 1;
        return [];
      }
    };

    const result = await getLocalHistoricalCandles(
      store, mexc, symbol, currentOpen, undefined, timeframe, intervalSeconds
    );

    assert.equal(result.cacheHit, true);
    assert.equal(result.candles.length, HISTORY_COUNTS[timeframe]);
    assert.equal(requests, 0);
    assert.equal(store.writes.length, 0);
  });
}

test("Android history requests the full window only when SQLite is empty", async () => {
  const symbol = "EMPTY_USDT";
  const intervalSeconds = 900;
  const startSeconds = 1_800_000_000;
  const currentOpen = startSeconds + HISTORY_COUNTS.Min15 * intervalSeconds;
  const complete = makeCandles(symbol, startSeconds, HISTORY_COUNTS.Min15, intervalSeconds);
  const store = createStore([]);
  const requests = [];
  const mexc = {
    async getCandles(requestSymbol, timeframe, start, end) {
      requests.push({ requestSymbol, timeframe, start, end });
      return complete;
    }
  };

  const result = await getLocalHistoricalCandles(
    store, mexc, symbol, currentOpen, undefined, "Min15", intervalSeconds
  );

  assert.equal(result.candles.length, HISTORY_COUNTS.Min15);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].start, startSeconds);
  assert.equal(requests.at(-1).end, currentOpen - 1);
  assert.ok(requests.every(({ end, start }) => end - start < 2000 * intervalSeconds));
  assert.equal(store.state.length, 0, "SQLite must remain untouched until final commit");
  assert.equal(result.newCandles.length, HISTORY_COUNTS.Min15);
});

for (const [timeframe, intervalSeconds] of Object.entries(INTERVALS)) {
  test(`${timeframe} history splits a HISTORY_COUNTS[timeframe]-candle backfill into 2000, 2000 and 800 candle requests`, async () => {
    const symbol = `${timeframe}_USDT`;
    const startSeconds = 1_800_000_000;
    const currentOpen = startSeconds + HISTORY_COUNTS[timeframe] * intervalSeconds;
    const complete = makeCandles(symbol, startSeconds, HISTORY_COUNTS[timeframe], intervalSeconds);
    const store = createStore([]);
    const requests = [];
    const mexc = {
      async getCandles(requestSymbol, requestTimeframe, start, end) {
        requests.push({ requestSymbol, requestTimeframe, start, end });
        return complete.filter((row) => {
          const open = Date.parse(row.open_time) / 1000;
          return open >= start && open <= end;
        });
      }
    };

    const result = await getLocalHistoricalCandles(
      store, mexc, symbol, currentOpen, undefined, timeframe, intervalSeconds
    );

    assert.equal(result.candles.length, HISTORY_COUNTS[timeframe]);
    assert.equal(store.state.length, 0);
    assert.equal(result.newCandles.length, HISTORY_COUNTS[timeframe]);
    assert.equal(store.writes.length, 0);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests.map(({ end, start }) => Math.floor((end - start + 1) / intervalSeconds)), [HISTORY_COUNTS[timeframe]]);
    assert.ok(requests.every(({ end, start }) => end - start < 2000 * intervalSeconds));
    assert.equal(requests[0].start, startSeconds);
    assert.equal(requests.at(-1).end, currentOpen - 1);
    for (let index = 1; index < requests.length; index += 1) {
      assert.equal(requests[index].start, requests[index - 1].end + 1);
    }
  });
}
test("Android history reports a backfill attempt even when MEXC returns no missing candles", async () => {
  const symbol = "EMPTY_BACKFILL_USDT";
  const intervalSeconds = 900;
  const startSeconds = 1_800_000_000;
  const currentOpen = startSeconds + HISTORY_COUNTS.Min15 * intervalSeconds;
  const complete = makeCandles(symbol, startSeconds, HISTORY_COUNTS.Min15, intervalSeconds);
  // The latest 211 closed candles are cached, but the older part of the
  // requested HISTORY_COUNTS.Min15-candle window is missing. HARSI(210) needs 211 candles.
  const store = createStore(complete.slice(HISTORY_COUNTS.Min15 - 211));
  let requests = 0;
  const mexc = {
    async getCandles() {
      requests += 1;
      return [];
    }
  };

  const result = await getLocalHistoricalCandles(
    store, mexc, symbol, currentOpen, undefined, "Min15", intervalSeconds
  );

  assert.equal(result.candles.length, 211);
  assert.equal(result.candles.at(-1).open_time, complete.at(-1).open_time);
  assert.equal(result.cacheHit, false);
  assert.equal(requests, 3, "three missing chunks are each retried up to three times");
  assert.equal(store.writes.length, 0);
});

test("newly listed symbol accepts fewer than the maximum history candles", async () => {
  const symbol = "NEW_LISTING_USDT";
  const intervalSeconds = 300;
  const startSeconds = 1_800_000_000;
  const currentOpen = startSeconds + HISTORY_COUNTS.Min5 * intervalSeconds;
  const available = makeCandles(symbol, currentOpen - 80 * intervalSeconds, 80, intervalSeconds);
  const store = createStore(available);
  const mexc = {
    async getCandles() {
      return [];
    }
  };

  const result = await getLocalHistoricalCandles(
    store, mexc, symbol, currentOpen, undefined, "Min5", intervalSeconds
  );

  assert.equal(result.candles.length, 80);
  assert.equal(result.candles.at(-1).open_time, available.at(-1).open_time);
  assert.equal(result.cacheHit, false);
  assert.equal(result.newCandles.length, 0);
});

test("Android history fails rather than accepting an incomplete backfill", async () => {
  const intervalSeconds = 300;
  const startSeconds = 1_800_000_000;
  const currentOpen = startSeconds + HISTORY_COUNTS.Min5 * intervalSeconds;
  const complete = makeCandles("GAP_USDT", startSeconds, HISTORY_COUNTS.Min5, intervalSeconds);
  const store = createStore([]);
  const mexc = {
    async getCandles() {
      return complete.slice(0, -1);
    }
  };

  await assert.rejects(
    getLocalHistoricalCandles(
      store, mexc, "GAP_USDT", currentOpen, undefined, "Min5", intervalSeconds
    ),
    { code: "INCOMPLETE_CANDLE_HISTORY" }
  );
  assert.equal(store.writes.length, 0);
});



test("Android history retries a transient timeout for only the missing range", async () => {
  const symbol = "TIMEOUT_RETRY_USDT";
  const intervalSeconds = 3600;
  const startSeconds = 1_800_000_000;
  const currentOpen = startSeconds + HISTORY_COUNTS.Min60 * intervalSeconds;
  const complete = makeCandles(symbol, startSeconds, HISTORY_COUNTS.Min60, intervalSeconds);
  const missingIndex = 100;
  const store = createStore(complete.filter((_, index) => index !== missingIndex));
  const requests = [];
  const timingMetrics = {};
  const mexc = {
    async getCandles(requestSymbol, timeframe, start, end) {
      requests.push({ requestSymbol, timeframe, start, end });
      if (requests.length === 1) {
        const error = new Error("signal timed out");
        error.name = "TimeoutError";
        throw error;
      }
      return complete.filter((row) => {
        const open = Date.parse(row.open_time) / 1000;
        return open >= start && open <= end;
      });
    }
  };

  const result = await getLocalHistoricalCandles(
    store, mexc, symbol, currentOpen, undefined, "Min60", intervalSeconds, null, timingMetrics
  );

  assert.equal(requests.length, 2, "one transient failure must be retried once");
  assert.equal(result.candles.length, HISTORY_COUNTS.Min60);
  assert.equal(result.newCandles.length, 1);
  assert.equal(timingMetrics.historyMexcRequestFailures, 1);
  assert.equal(timingMetrics.historyMexcRequestRetryAttempts, 1);
  assert.equal(store.state.length, HISTORY_COUNTS.Min60 - 1, "history remains staged and SQLite is not changed");
});

test("Android history retries an invalid JSON response but does not redownload completed ranges", async () => {
  const symbol = "INVALID_JSON_RETRY_USDT";
  const intervalSeconds = 900;
  const startSeconds = 1_800_000_000;
  const currentOpen = startSeconds + HISTORY_COUNTS.Min15 * intervalSeconds;
  const complete = makeCandles(symbol, startSeconds, HISTORY_COUNTS.Min15, intervalSeconds);
  const missingIndex = 120;
  const store = createStore(complete.filter((_, index) => index !== missingIndex));
  const requests = [];
  const mexc = {
    async getCandles(requestSymbol, timeframe, start, end) {
      requests.push({ requestSymbol, timeframe, start, end });
      if (requests.length === 1) {
        const error = new Error("Invalid JSON response from MEXC");
        error.retryableMexcResponse = true;
        throw error;
      }
      return complete.filter((row) => {
        const open = Date.parse(row.open_time) / 1000;
        return open >= start && open <= end;
      });
    }
  };

  const result = await getLocalHistoricalCandles(
    store, mexc, symbol, currentOpen, undefined, "Min15", intervalSeconds
  );

  assert.equal(requests.length, 2);
  assert.equal(result.candles.length, HISTORY_COUNTS.Min15);
  assert.equal(result.newCandles.length, 1);
});


test("Android history retries transient HTTP 503 responses", async () => {
  const symbol = "HTTP_503_RETRY_USDT";
  const intervalSeconds = 300;
  const startSeconds = 1_800_000_000;
  const currentOpen = startSeconds + HISTORY_COUNTS.Min5 * intervalSeconds;
  const complete = makeCandles(symbol, startSeconds, HISTORY_COUNTS.Min5, intervalSeconds);
  const store = createStore(complete.filter((_, index) => index !== 200));
  let requests = 0;
  const mexc = {
    async getCandles(requestSymbol, timeframe, start, end) {
      requests += 1;
      if (requests === 1) {
        const error = new Error("MEXC HTTP 503 for kline");
        error.httpStatus = 503;
        throw error;
      }
      return complete.filter((row) => {
        const open = Date.parse(row.open_time) / 1000;
        return open >= start && open <= end;
      });
    }
  };

  const result = await getLocalHistoricalCandles(
    store, mexc, symbol, currentOpen, undefined, "Min5", intervalSeconds
  );

  assert.equal(requests, 2);
  assert.equal(result.candles.length, HISTORY_COUNTS.Min5);
  assert.equal(result.newCandles.length, 1);
});

test("Android history does not retry permanent HTTP client errors", async () => {
  const symbol = "HTTP_400_NO_RETRY_USDT";
  const intervalSeconds = 300;
  const startSeconds = 1_800_000_000;
  const currentOpen = startSeconds + HISTORY_COUNTS.Min5 * intervalSeconds;
  const complete = makeCandles(symbol, startSeconds, HISTORY_COUNTS.Min5, intervalSeconds);
  const store = createStore(complete.filter((_, index) => index !== 100));
  let requests = 0;
  const mexc = {
    async getCandles() {
      requests += 1;
      const error = new Error("MEXC HTTP 400 for kline");
      error.httpStatus = 400;
      throw error;
    }
  };

  await assert.rejects(
    getLocalHistoricalCandles(
      store, mexc, symbol, currentOpen, undefined, "Min5", intervalSeconds
    ),
    /MEXC HTTP 400/
  );
  assert.equal(requests, 1, "permanent client errors must not be retried");
  assert.equal(store.state.length, HISTORY_COUNTS.Min5 - 1);
});

test("consecutive candle tail detects the final continuous segment during ordered validation", () => {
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

test("consecutive candle tail preserves sorting fallback for out-of-order input", () => {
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

test("consecutive candle tail returns empty when the expected latest candle is absent", () => {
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
