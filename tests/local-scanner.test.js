test("daily VWAP reuses complete cached 15m candles and falls back when any interval is missing", async () => {
  const serverNowMs = Date.parse("2026-12-02T03:05:00.000Z");
  const nowSeconds = Math.floor(serverNowMs / 1000);
  const dayStart = Date.parse("2026-12-02T00:00:00.000Z");
  const expectedCount = 12; // 00:00 through 02:45 UTC; 03:00 is still forming.
  const makeCandle = (index) => ({
    symbol: "VWAP_TEST_USDT",
    open_time: new Date(dayStart + index * 900000).toISOString(),
    open_price: 100 + index,
    high_price: 102 + index, low_price: 98 + index, close_price: 100 + index,
    volume: 10, amount: 1000
  });
  const complete = Array.from({ length: expectedCount }, (_, index) => makeCandle(index));
  let requests = 0;
  const mexc = {
    async getCandles() {
      requests += 1;
      return complete;
    }
  };

  const cachedResult = await getSharedDailyVwap({
    mexc, symbol: "VWAP_TEST_USDT", serverNowMs, nowSeconds,
    cachedCandles: complete, cache: new Map()
  });
  assert.equal(requests, 0);
  assert.equal(cachedResult.daily_candle_count, expectedCount);

  const withGap = complete.filter((_, index) => index !== 5);
  const fallbackResult = await getSharedDailyVwap({
    mexc, symbol: "VWAP_TEST_USDT", serverNowMs, nowSeconds,
    cachedCandles: withGap, cache: new Map()
  });
  assert.equal(requests, 1);
  assert.equal(fallbackResult.daily_candle_count, expectedCount);
});

test("scanner startup no longer prunes or reads historical HARSI result rows", async () => {
  const serverNowMs = Date.parse("2026-11-30T12:00:00.000Z");
  const calls = [];
  const store = {
    async initialize() { calls.push("initialize"); }
  };
  const mexc = {
    async getServerTimeMs() {
      calls.push("server-time");
      return serverNowMs;
    },
    async getEligibleUsdtContracts() { return []; },
    async getCandles() { assert.fail("No contracts means no candle requests."); }
  };

  await runLocalHarsiScan({ mexc, store, maxPrice: 30, eligibleContracts: [] });
  assert.deepEqual(calls, ["initialize", "server-time"]);
});

import test from "node:test";
import assert from "node:assert/strict";
import { createHistoricalCandleBatchLoader, getLocalHistoricalCandles, getSharedDailyVwap, runLocalHarsiScan } from "../src/local-scanner.js";
import { calculateDailyVwap } from "../src/vwap.js";
import { calculateHarsi, calculateHarsiWithState } from "../src/harsi.js";

const INTERVAL_SECONDS = 900;
const CURRENT_OPEN = 1_800_000_000;
const NOW_MS = (CURRENT_OPEN + 60) * 1000;

function candle(symbol, openSeconds, index) {
  const base = 100 + index * 0.01;
  return {
    symbol,
    open_time: new Date(openSeconds * 1000).toISOString(),
    close_time: new Date((openSeconds + INTERVAL_SECONDS) * 1000).toISOString(),
    open_price: base,
    high_price: base + 1,
    low_price: base - 1,
    close_price: base + 0.25,
    volume: 10,
    amount: 1000
  };
}

test("15-minute scanner uses only the last fully closed candle for HARSI and result time", async () => {
  const symbol = "TEST_USDT";
  const history = Array.from({ length: 4800 }, (_, index) =>
    candle(symbol, CURRENT_OPEN - (4800 - index) * INTERVAL_SECONDS, index)
  );
  const lastClosed = history.at(-1);
  const previousClosed = history.at(-2);
  history.push(candle(symbol, CURRENT_OPEN, 4800));
  const calls = { maxPrice: null, persist: [], persistVwap: [], pruneHistory: 0, pruneResults: 0, candleRequests: 0 };
  const store = {
    async initialize() {},
    async pruneExpiredHarsi() { calls.pruneResults += 1; },
    async getHistoricalCandles() { return history; },
    async persistCurrentBatch(items) { calls.persist.push(...items); },
    async persistDailyVwapBatch(rows) { calls.persistVwap.push(rows); },
    async pruneCandleHistory() { calls.pruneHistory += 1; },
    async upsertCandles() { assert.fail("A complete cache must not be backfilled."); }
  };
  const mexc = {
    async getServerTimeMs() { assert.fail("A supplied server time must be reused."); },
    async getEligibleUsdtContracts(maxPrice) {
      calls.maxPrice = maxPrice;
      return [{ symbol, lastPrice: 2 }];
    },
    async getCandles(requestedSymbol, timeframe, start, end) {
      calls.candleRequests += 1;
      assert.equal(requestedSymbol, symbol);
      assert.equal(timeframe, "Min15");
      const utcDayStart = Math.floor(CURRENT_OPEN / 86400) * 86400;
      const lastClosed15mOpen = Math.floor((NOW_MS / 1000) / 900) * 900 - 900;
      assert.equal(start, utcDayStart);
      assert.equal(end, lastClosed15mOpen);
      return [
        ...history.filter((row) => {
          const open = Date.parse(row.open_time) / 1000;
          return open >= start && open <= end;
        }),
        formingCandle
      ];
    }
  };

  const progress = [];
  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice: 30, nowMs: NOW_MS,
    eligibleContracts: [{ symbol, lastPrice: 2 }],
    onProgress: (value) => progress.push(value)
  });

  assert.equal(progress[0].processed, 0);
  assert.equal(progress[0].total, 1);
  assert.deepEqual(progress[0].resultsDelta, []);
  assert.equal(progress.at(-1).processed, 1);
  assert.equal(progress.filter((item) => item.stage === "vwap_completed").flatMap((item) => item.resultsDelta || []).length, summary.results.length);
  const vwapCompletedProgress = progress.find((item) => item.stage === "vwap_completed");
  assert.ok(vwapCompletedProgress, "VWAP must publish a single completion stage after symbol scanning");
  assert.deepEqual(vwapCompletedProgress.resultsDelta, summary.results);
  assert.equal(progress.filter((item) => item.stage === "calculating_vwap").length, 1);
  assert.equal(calls.persistVwap.length, 1);
  assert.equal(calls.persistVwap[0].length, 1);
  assert.equal(calls.persistVwap[0][0].symbol, symbol);
  assert.equal(typeof calls.persistVwap[0][0].vwap_daily, "number");
  assert.equal(progress.every((item) => !Object.hasOwn(item, "results")), true);
  assert.equal(progress[0].errors, progress.at(-1).errors);
  assert.equal(progress[0].errorCounts, progress.at(-1).errorCounts);
  assert.equal(Object.isFrozen(progress[0].errors), true);
  assert.equal(Object.isFrozen(progress[0].errorCounts), true);
  assert.equal(calls.maxPrice, null);
  assert.equal(calls.pruneResults, 0);
  assert.equal(calls.pruneHistory, 0);
  // The complete 15m history already includes today's closed candles, so VWAP reuses it.
  assert.equal(calls.candleRequests, 0);
  assert.equal(calls.persist.length, 1);
  assert.equal(summary.eligibleContracts, 1);
  assert.equal(summary.updatedContracts, 1);
  assert.equal(summary.failedContracts, 0);
  assert.equal(summary.historyCacheHits, 1);
  assert.equal(summary.historyBackfills, 0);
  assert.equal(summary.candleOpenTime, lastClosed.open_time);
  assert.equal(summary.candleCloseTime, lastClosed.close_time);
  assert.equal(summary.validCurrentCandles, 1);
  assert.equal(summary.results[0].symbol, symbol);
  assert.equal(summary.results[0].candleOpenTime, lastClosed.open_time);
  assert.equal(calls.persist[0].current.open_time, lastClosed.open_time);
  assert.equal(calls.persist[0].previous.open_time, previousClosed.open_time);
  assert.equal(calls.persist[0].currentHarsi.open_time, lastClosed.open_time);
  assert.notEqual(calls.persist[0].current.open_time, history.at(-1).open_time);
  assert.notEqual(calls.persist[0].previous.open_time, history.at(-1).open_time);
  assert.equal(typeof summary.results[0].haClose, "number");
  assert.equal(typeof summary.results[0].vwapDaily, "number");
  assert.equal(Object.hasOwn(calls.persist[0], "currentVwap"), false);
});

test("local scanner supports 1h independently without producing derived 4h results", async () => {
  const symbol = "TEST_USDT";
  const intervalSeconds = 3600;
  const currentOpen = 1_800_000_000;
  const nowMs = (currentOpen + 60) * 1000;
  const hourlyCandle = (openSeconds, index) => {
    const base = 100 + index * 0.01;
    return {
      symbol,
      open_time: new Date(openSeconds * 1000).toISOString(),
      close_time: new Date((openSeconds + intervalSeconds) * 1000).toISOString(),
      open_price: base, high_price: base + 1, low_price: base - 1,
      close_price: base + 0.25, volume: 10, amount: 1000
    };
  };
  const history = Array.from({ length: 4800 }, (_, index) =>
    hourlyCandle(currentOpen - (4800 - index) * intervalSeconds, index)
  );
  const lastClosed = history.at(-1);
  const previousClosed = history.at(-2);
  history.push(hourlyCandle(currentOpen, 4800));
  let persistedTimeframe = null;
  const store = {
    async initialize() {},
    async pruneExpiredHarsi() {},
    async getHistoricalCandles(_symbol, _before, _limit, timeframe) {
      assert.equal(timeframe, "Min60");
      return history;
    },
    async getDailyVwap() {
      assert.fail("Min60 scan must not read daily VWAP.");
    },
    async persistCurrentBatch(items, timeframe) {
      persistedTimeframe = timeframe;
      assert.equal(items.length, 1);
      assert.equal(items[0].current.open_time, lastClosed.open_time);
      assert.equal(items[0].previous.open_time, previousClosed.open_time);
      assert.notEqual(items[0].current.open_time, history.at(-1).open_time);
    },
    async pruneCandleHistory(timeframe) { assert.equal(timeframe, "Min60"); },
    async upsertCandles() { assert.fail("A complete hourly cache must not be backfilled."); }
  };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{ symbol, lastPrice: 2 }]; },
    async getCandles() {
      assert.fail("A complete Min60 history must not request additional candles.");
    }
  };

  const summary = await runLocalHarsiScan({ mexc, store, maxPrice: 30, nowMs, timeframe: "Min60" });
  assert.equal(persistedTimeframe, "Min60");
  assert.equal(summary.updatedContracts, 1);
  assert.equal(typeof summary.timingMetrics.sqlitePersistenceQueueWaitMs, "number");
  assert.ok(summary.timingMetrics.sqlitePersistenceQueueWaitMs >= 0);
  assert.equal(summary.failedContracts, 0);
  assert.equal(summary.historyCacheHits, 1);
  assert.equal(summary.historyBackfills, 0);
  assert.equal(summary.results[0].timeframe, "Min60");
  assert.equal(summary.results[0].candleOpenTime, lastClosed.open_time);
  assert.equal(Object.hasOwn(summary.results[0], "vwapDaily"), false);
  assert.equal(persistedTimeframe, "Min60");
  assert.equal(summary.candleOpenTime, lastClosed.open_time);
  assert.equal(summary.candleCloseTime, lastClosed.close_time);
  assert.equal(persistedTimeframe, "Min60");
  assert.equal(summary.results.length, 1);
  assert.equal(summary.results[0].timeframe, "Min60");
});

test("local scanner fetches and persists 4h candles directly from MEXC", async () => {
  const symbol = "DIRECT_4H_USDT";
  const intervalSeconds = 14400;
  const currentOpen = Math.floor(CURRENT_OPEN / intervalSeconds) * intervalSeconds;
  const nowMs = (currentOpen + 60) * 1000;
  const fourHourCandle = (openSeconds, index) => {
    const base = 100 + index * 0.01;
    return {
      symbol,
      open_time: new Date(openSeconds * 1000).toISOString(),
      close_time: new Date((openSeconds + intervalSeconds) * 1000).toISOString(),
      open_price: base, high_price: base + 1, low_price: base - 1,
      close_price: base + 0.25, volume: 10, amount: 1000
    };
  };
  const history = Array.from({ length: 4800 }, (_, index) =>
    fourHourCandle(currentOpen - (4800 - index) * intervalSeconds, index)
  );
  const lastClosed = history.at(-1);
  const previousClosed = history.at(-2);
  const formingCandle = fourHourCandle(currentOpen, 4800);
  let persistedTimeframe = null;
  let requestCount = 0;
  const store = {
    async initialize() {},
    async pruneExpiredHarsi() {},
    async getHistoricalCandles() { return []; },
    async persistCurrentBatch(items, timeframe) {
      persistedTimeframe = timeframe;
      assert.equal(items.length, 1);
      assert.equal(items[0].current.open_time, lastClosed.open_time);
      assert.equal(items[0].previous.open_time, previousClosed.open_time);
      assert.equal(items[0].currentHarsi.open_time, lastClosed.open_time);
      assert.notEqual(items[0].current.open_time, formingCandle.open_time);
    },
    async pruneCandleHistory(timeframe) { assert.equal(timeframe, "Min240"); },
    async upsertCandles() { assert.fail("Initial direct 4h history must be persisted in the scan transaction."); }
  };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{ symbol, lastPrice: 2 }]; },
    async getCandles(requestedSymbol, timeframe, start, end) {
      requestCount += 1;
      assert.equal(requestedSymbol, symbol);
      assert.equal(timeframe, "Min240");
      return history.filter((row) => {
        const open = Date.parse(row.open_time) / 1000;
        return open >= start && open <= end;
      });
    }
  };

  const summary = await runLocalHarsiScan({ mexc, store, maxPrice: 30, nowMs, timeframe: "Min240" });
  assert.equal(requestCount, 1);
  assert.equal(persistedTimeframe, "Min240");
  assert.equal(summary.updatedContracts, 1);
  assert.equal(summary.failedContracts, 0);
  assert.equal(summary.skippedContracts, 0);
  assert.equal(summary.results.length, 1);
  assert.equal(summary.results[0].timeframe, "Min240");
  assert.equal(summary.results[0].candleOpenTime, lastClosed.open_time);
  assert.equal(Object.hasOwn(summary.results[0], "vwapDaily"), false);
});

test("hourly scanner reports temporary MEXC network errors without affecting direct 4h data", async () => {
  const currentOpen = Math.floor(CURRENT_OPEN / 3600) * 3600;
  const nowMs = (currentOpen + 60) * 1000;
  const store = {
    async initialize() {},
    async pruneExpiredHarsi() {},
    async getHistoricalCandles() { return []; },
    async pruneCandleHistory() {},
    async upsertCandles() {}
  };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{ symbol: "NET_USDT", lastPrice: 1 }]; },
    async getCandles() { throw new Error("temporary network failure"); }
  };

  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice: 30, nowMs, timeframe: "Min60"
  });
  assert.equal(summary.failedContracts, 1);
});

test("SQLite batch persistence failure fails the scan so Android can roll back the open transaction", async () => {
  const symbol = "STORAGE_FAIL_USDT";
  const history = Array.from({ length: 4800 }, (_, index) =>
    candle(symbol, CURRENT_OPEN - (4800 - index) * INTERVAL_SECONDS, index)
  );
  const store = {
    async initialize() {},
    async pruneExpiredHarsi() {},
    async getHistoricalCandles() { return history; },
    async persistCurrentBatch() { throw new Error("forced SQLite write failure"); }
  };
  const mexc = {
    async getServerTimeMs() { return NOW_MS; },
    async getEligibleUsdtContracts() { return [{ symbol, lastPrice: 1 }]; },
    async getCandles() { return []; }
  };

  await assert.rejects(
    runLocalHarsiScan({
      mexc, store, maxPrice: 30, nowMs: NOW_MS,
      eligibleContracts: [{ symbol, lastPrice: 1 }]
    }),
    /SQLite batch persistence failed: forced SQLite write failure/
  );
});

test("local scanner requires explicit maxPrice to preserve active eligibility settings", async () => {
  await assert.rejects(
    runLocalHarsiScan({ mexc: {}, store: {} }),
    /maxPrice/
  );
});


test("local scanner aborts before opening or writing when app is backgrounded", async () => {
  const controller = new AbortController();
  controller.abort();
  let initialized = false;
  const store = {
    async initialize() { initialized = true; }
  };
  const mexc = {
    async getServerTimeMs() { return NOW_MS; },
    async getEligibleUsdtContracts() { return []; },
    async getCandles() { return []; }
  };

  await assert.rejects(
    runLocalHarsiScan({
      mexc,
      store,
      maxPrice: 30,
      signal: controller.signal
    }),
    { name: "AbortError" }
  );
  assert.equal(initialized, false);
});


test("5-minute scanner calculates HARSI incrementally during the fetch worker", async () => {
  const symbol = "TEST_USDT";
  const currentOpen = 1_800_000_000;
  const nowMs = (currentOpen + 60) * 1000;
  const intervalSeconds = 300;
  const makeCandle = (openSeconds, index, interval = intervalSeconds) => {
    const base = 100 + index * 0.01;
    return {
      symbol,
      open_time: new Date(openSeconds * 1000).toISOString(),
      close_time: new Date((openSeconds + interval) * 1000).toISOString(),
      open_price: base, high_price: base + 1, low_price: base - 1,
      close_price: base + 0.25, volume: 10, amount: 1000
    };
  };
  const history5m = Array.from({ length: 4800 }, (_, index) =>
    makeCandle(currentOpen - (4800 - index) * intervalSeconds, index)
  );
  const lastClosed = history5m.at(-1);
  const previousClosed = history5m.at(-2);
  history5m.push(makeCandle(currentOpen, 4800));
  const events = [];
  let batchHistoryReads = 0;
  let persisted;
  let persistedHarsi = [];
  const store = {
    async initialize() {}, async pruneExpiredHarsi() {},
    async getHistoricalCandles(_symbol, _before, _limit, timeframe) {
      assert.equal(timeframe, "Min5");
      return history5m;
    },
    async getHistoricalCandlesBatch(symbols, before, limit, timeframe) {
      batchHistoryReads += 1;
      events.push(batchHistoryReads === 1 ? "read-initial-history" : "read-history-from-sqlite");
      assert.deepEqual(symbols, [symbol]);
      assert.equal(before, new Date(currentOpen * 1000).toISOString());
      assert.equal(limit, 2000);
      assert.equal(timeframe, "Min5");
      return { [symbol]: history5m };
    },
    async getDailyVwap() {
      assert.fail("Min5 scan must not read daily VWAP per symbol.");
    },
    async persistCurrentBatch(items, timeframe) {
      events.push("persist-candles");
      assert.equal(timeframe, "Min5");
      assert.equal(items.length, 1);
      persisted = items[0];
    },
    async persistHarsiBatch(rows, timeframe) {
      events.push("persist-harsi");
      assert.equal(timeframe, "Min5");
      persistedHarsi = rows;
    },
    async pruneCandleHistory(timeframe) { assert.equal(timeframe, "Min5"); },
    async upsertCandles() { assert.fail("Complete cache must not be backfilled."); }
  };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{ symbol, lastPrice: 2 }]; },
    async getCandles() {
      assert.fail("A 5-minute scan must not request 15m VWAP candles.");
    }
  };

  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice: 30, nowMs, timeframe: "Min5"
  });
  assert.deepEqual(events, ["read-initial-history", "persist-candles"]);
  assert.equal(summary.updatedContracts, 1);
  assert.equal(summary.failedContracts, 0);
  assert.equal(summary.historyCacheHits, 1);
  assert.equal(summary.results[0].timeframe, "Min5");
  assert.equal(summary.results[0].candleOpenTime, lastClosed.open_time);
  assert.equal(summary.candleOpenTime, lastClosed.open_time);
  assert.equal(summary.candleCloseTime, lastClosed.close_time);
  assert.equal(persisted.current.open_time, lastClosed.open_time);
  assert.equal(persisted.previous.open_time, previousClosed.open_time);
  assert.equal(persisted.currentHarsi.open_time, lastClosed.open_time);
  assert.notEqual(persisted.current.open_time, history5m.at(-1).open_time);
  assert.equal(persistedHarsi.length, 0, "HARSI is no longer deferred to a second SQLite read"); 
  assert.equal(summary.results[0].haClose, persisted.currentHarsi.ha_close);
  assert.equal(typeof summary.results[0].haClose, "number");
  assert.equal(Object.hasOwn(persisted, "currentVwap"), false);
  assert.equal(Object.hasOwn(summary.results[0], "vwapDaily"), false);
  assert.equal(summary.results[0].candleClose, lastClosed.close_price);
  assert.equal(summary.results[0].previousCandleClose, previousClosed.close_price);
  assert.equal(typeof summary.timingMetrics.harsiCalculationMs, "number");
  assert.equal(typeof summary.timingMetrics.sqlitePersistenceMs, "number");
});

test("HARSI scanner accepts exactly 211 consecutive closed candles for RSI(210)", async () => {
  const symbol = "NEW_LISTING_USDT";
  const intervalSeconds = 3600;
  const currentOpen = 1_800_000_000;
  const expectedLastOpen = currentOpen - intervalSeconds;
  const history = Array.from({ length: 211 }, (_, index) => {
    const openSeconds = expectedLastOpen - (210 - index) * intervalSeconds;
    return {
      symbol,
      open_time: new Date(openSeconds * 1000).toISOString(),
      close_time: new Date((openSeconds + intervalSeconds) * 1000).toISOString(),
      open_price: 100 + index * 0.1,
      high_price: 102 + index * 0.1,
      low_price: 99 + index * 0.1,
      close_price: 101 + index * 0.1,
      volume: 10,
      amount: 100
    };
  });
  const store = {
    async getHistoricalCandles() { return []; },
    async upsertCandles() {}
  };
  const mexc = {
    async getCandles(_symbol, timeframe) {
      assert.equal(timeframe, "Min60");
      return history;
    }
  };

  const result = await getLocalHistoricalCandles(
    store, mexc, symbol, currentOpen, undefined, "Min60", intervalSeconds
  );
  assert.equal(result.candles.length, 211);
  assert.equal(result.candles.at(-1).open_time, new Date(expectedLastOpen * 1000).toISOString());
  assert.equal(result.cacheHit, false);
});

test("HARSI scanner accepts 210 closed candles with a fixed 210 RSI length", async () => {
  const symbol = "EDGE_200_USDT";
  const intervalSeconds = 3600;
  const currentOpen = 1_800_000_000;
  const expectedLastOpen = currentOpen - intervalSeconds;
  const history = Array.from({ length: 210 }, (_, index) => {
    const openSeconds = expectedLastOpen - (209 - index) * intervalSeconds;
    return {
      symbol,
      open_time: new Date(openSeconds * 1000).toISOString(),
      close_time: new Date((openSeconds + intervalSeconds) * 1000).toISOString(),
      open_price: 100 + index * 0.1,
      high_price: 102 + index * 0.1,
      low_price: 99 + index * 0.1,
      close_price: 101 + index * 0.1,
      volume: 10,
      amount: 100
    };
  });
  const store = {
    async getHistoricalCandles() { return []; },
    async upsertCandles() {}
  };
  const mexc = {
    async getCandles(_symbol, timeframe) {
      assert.equal(timeframe, "Min60");
      return history;
    }
  };

  const result = await getLocalHistoricalCandles(
    store, mexc, symbol, currentOpen, undefined, "Min60", intervalSeconds
  );
  assert.equal(result.candles.length, 210);
  assert.equal(result.candles.at(-1).open_time, new Date(expectedLastOpen * 1000).toISOString());
});

test("HARSI scanner accepts a new listing with only 101 available candles", async () => {
  const symbol = "FIONA_USDT";
  const intervalSeconds = 3600;
  const currentOpen = 1_800_000_000;
  const expectedLastOpen = currentOpen - intervalSeconds;
  const history = Array.from({ length: 101 }, (_, index) => {
    const openSeconds = expectedLastOpen - (100 - index) * intervalSeconds;
    return {
      symbol,
      open_time: new Date(openSeconds * 1000).toISOString(),
      close_time: new Date((openSeconds + intervalSeconds) * 1000).toISOString(),
      open_price: 100 + index,
      high_price: 102 + index,
      low_price: 99 + index,
      close_price: 101 + index,
      volume: 10,
      amount: 100
    };
  });
  const store = {
    async getHistoricalCandles() { return []; },
    async upsertCandles() {}
  };
  const mexc = { async getCandles() { return history; } };

  const result = await getLocalHistoricalCandles(
    store, mexc, symbol, currentOpen, undefined, "Min60", intervalSeconds
  );
  assert.equal(result.candles.length, 101);
  assert.equal(result.candles.at(-1).open_time, new Date(expectedLastOpen * 1000).toISOString());
});


test("historical backfill retries a missing candle and completes the window", async () => {
  const symbol = "RETRY_HISTORY_USDT";
  const currentOpen = 1_800_000_000;
  const intervalSeconds = 900;
  const history = Array.from({ length: 4800 }, (_, index) => {
    const openSeconds = currentOpen - (4800 - index) * intervalSeconds;
    return candle(symbol, openSeconds, index);
  }).filter((item, index) => index !== 3800);
  const missing = candle(symbol, currentOpen - (4800 - 3800) * intervalSeconds, 3800);
  let attempts = 0;
  const store = {
    async getHistoricalCandles() { return history; },
    async upsertCandles() { assert.fail("Historical backfill must remain in RAM until scan commit."); }
  };
  const mexc = {
    async getCandles(_symbol, timeframe, start, end) {
      assert.equal(timeframe, "Min15");
      assert.equal(end, start + intervalSeconds - 1);
      attempts += 1;
      return attempts === 1 ? [] : [missing];
    }
  };
  const timingMetrics = {};
  const result = await getLocalHistoricalCandles(
    store, mexc, symbol, currentOpen, undefined, "Min15", intervalSeconds, null, timingMetrics
  );
  assert.equal(attempts, 2);
  assert.equal(result.candles.length, 2000);
  assert.equal(result.candles[1000].open_time, missing.open_time);
  assert.ok(result.newCandles.some((item) => item.open_time === missing.open_time));
  assert.equal(timingMetrics.historyExpectedCandles, 2000);
  assert.equal(timingMetrics.historyCachedCandles, 1999);
  assert.equal(timingMetrics.historyMissingCandles, 1);
  assert.equal(timingMetrics.historyMissingRanges, 1);
  assert.equal(timingMetrics.historyPartialCacheSymbols, 1);
  assert.equal(timingMetrics.historyEmptyCacheSymbols || 0, 0);
  assert.equal(timingMetrics.historyMexcRequests, 2);
  assert.equal(timingMetrics.historySymbolsWithMexcRequest, 1);
  assert.equal(timingMetrics.historyMaxRequestsPerSymbol, 2);
  assert.equal(timingMetrics.historyRetryAttempts, 1);
  assert.equal(timingMetrics.historyDownloadedCandles, 1);
  assert.equal(timingMetrics.historyUniqueDownloadedCandles, 1);
  assert.equal(timingMetrics.historyRemainingMissingCandles, 0);
  assert.equal(timingMetrics.historyRemainingMissingRanges, 0);
  assert.equal(timingMetrics.historySymbolsWithRemainingMissingCandles || 0, 0);
});

test("historical backfill reports unresolved old gaps when HARSI tail remains usable", async () => {
  const symbol = "PARTIAL_HISTORY_USDT";
  const currentOpen = 1_800_000_000;
  const intervalSeconds = 900;
  const history = Array.from({ length: 4800 }, (_, index) => {
    const openSeconds = currentOpen - (4800 - index) * intervalSeconds;
    return candle(symbol, openSeconds, index);
  }).filter((item, index) => index !== 2900);
  let attempts = 0;
  const store = {
    async getHistoricalCandles() { return history; },
    async upsertCandles() { assert.fail("Historical backfill must remain in RAM until scan commit."); }
  };
  const mexc = {
    async getCandles(_symbol, timeframe) {
      assert.equal(timeframe, "Min15");
      attempts += 1;
      return [];
    }
  };
  const timingMetrics = {};
  const result = await getLocalHistoricalCandles(
    store, mexc, symbol, currentOpen, undefined, "Min15", intervalSeconds, null, timingMetrics
  );
  assert.equal(attempts, 3);
  assert.equal(result.candles.length, 1899);
  assert.equal(result.newCandles.length, 0);
  assert.equal(timingMetrics.historyUniqueDownloadedCandles, 0);
  assert.equal(timingMetrics.historyRemainingMissingCandles, 1);
  assert.equal(timingMetrics.historyRemainingMissingRanges, 1);
  assert.equal(timingMetrics.historySymbolsWithRemainingMissingCandles, 1);
});






test("HARSI calculation produces values from all available closed candles", () => {
  const symbol = "HARSI_AVAILABLE_HISTORY_USDT";
  const intervalSeconds = 3600;
  const startSeconds = 1_800_000_000;

  const makeCandles = (count) => Array.from({ length: count }, (_, index) => {
    const openSeconds = startSeconds + index * intervalSeconds;
    const base = 100 + index * 0.1;

    return {
      symbol,
      open_time: new Date(openSeconds * 1000).toISOString(),
      close_time: new Date((openSeconds + intervalSeconds) * 1000).toISOString(),
      open_price: base,
      high_price: base + 2,
      low_price: base - 1,
      close_price: base + 0.5,
      volume: 10,
      amount: 100
    };
  });

  const candles210 = makeCandles(210);
  const candles211 = makeCandles(211);

  const result210 = calculateHarsi(candles210);
  const result211 = calculateHarsi(candles211);

  assert.equal(result210.length, 209);

  assert.equal(result211.length, 210);
  assert.equal(result211.at(-1).open_time, candles211.at(-1).open_time);
  assert.equal(typeof result211.at(-1).ha_close, "number");
  assert.equal(typeof result211.at(-1).ha_open, "number");
  assert.equal(typeof result211.at(-1).rsi_close, "number");
});


test("historical candle loader groups reads into batches of at most 50 symbols", async () => {
  const calls = [];
  const store = {
    async getHistoricalCandlesBatch(symbols, beforeOpenTime, limit, timeframe) {
      calls.push({ symbols, beforeOpenTime, limit, timeframe });
      return Object.fromEntries(symbols.map((symbol) => [
        symbol,
        [{ symbol, open_time: beforeOpenTime }]
      ]));
    }
  };
  const loader = createHistoricalCandleBatchLoader(
    store, "2026-12-02T12:00:00.000Z", 500, "Min15"
  );
  const symbols = Array.from({ length: 53 }, (_, index) => `COIN${index}_USDT`);
  const histories = await Promise.all(symbols.map((symbol) => loader(symbol)));

  assert.deepEqual(calls.map((call) => call.symbols.length), [50, 3]);
  assert.ok(calls.every((call) => call.limit === 500 && call.timeframe === "Min15"));
  assert.equal(histories.length, 53);
  assert.deepEqual(histories[0], [{ symbol: symbols[0], open_time: "2026-12-02T12:00:00.000Z" }]);
  assert.deepEqual(histories[52], [{ symbol: symbols[52], open_time: "2026-12-02T12:00:00.000Z" }]);
});


test("daily VWAP single pass preserves UTC-day count and excludes invalid or future candles", () => {
  const nowMs = Date.parse("2026-12-02T03:05:00.000Z");
  const make = (openTime, high, low, close, volume) => ({
    open_time: openTime,
    high_price: high,
    low_price: low,
    close_price: close,
    volume
  });
  const candles = [
    make("2026-12-02T02:45:00.000Z", 12, 9, 10, 2),
    make("2026-12-01T23:45:00.000Z", 100, 90, 95, 10),
    make("2026-12-02T03:15:00.000Z", 50, 40, 45, 10),
    make("invalid-time", 20, 10, 15, 5),
    make("2026-12-02T00:00:00.000Z", 8, 6, 7, 0),
    make("2026-12-02T01:00:00.000Z", "bad", 6, 7, 3)
  ];
  const result = calculateDailyVwap(candles, nowMs);
  assert.equal(result.daily_candle_count, 3);
  assert.equal(result.vwap_daily, 10.333333333333334);
});

test("daily VWAP returns null when today's candles have no positive valid volume", () => {
  const nowMs = Date.parse("2026-12-02T03:05:00.000Z");
  const candles = [{
    open_time: "2026-12-02T00:00:00.000Z",
    high_price: 10, low_price: 8, close_price: 9, volume: 0
  }];
  assert.deepEqual(calculateDailyVwap(candles, nowMs), {
    vwap_daily: null,
    daily_candle_count: 1
  });
});


test("initial HARSI scan fetches available history into RAM and stores only compact state plus two filter candles", async () => {
  const symbol = "NEW_LISTING_RAM_USDT";
  const currentOpen = 1_800_000_000;
  const intervalSeconds = 300;
  const nowMs = (currentOpen + 60) * 1000;
  const makeCandle = (openSeconds, index) => {
    const base = 100 + index * 0.02;
    return {
      symbol,
      open_time: new Date(openSeconds * 1000).toISOString(),
      close_time: new Date((openSeconds + intervalSeconds) * 1000).toISOString(),
      open_price: base,
      high_price: base + 1,
      low_price: base - 1,
      close_price: base + 0.25,
      volume: 10,
      amount: 1000
    };
  };
  const available = Array.from({ length: 80 }, (_, index) =>
    makeCandle(currentOpen - (80 - index) * intervalSeconds, index)
  );
  const savedStates = [];
  const savedFilters = [];
  let candleRequests = 0;
  const store = {
    async initialize() {},
    async getIncrementalHarsiStatesBatch() { return {}; },
    async getPriceFilterCandlesBatch() { return {}; },
    async persistCurrentBatch() {
      assert.fail("Initial OHLCV history must remain in RAM and must not be archived.");
    },
    async persistIncrementalHarsiStates(items) { savedStates.push(...items); },
    async persistPriceFilterCandles(items) { savedFilters.push(...items); }
  };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{ symbol, lastPrice: 2 }]; },
    async getCandles(requestedSymbol, timeframe, start, end) {
      candleRequests += 1;
      assert.equal(requestedSymbol, symbol);
      assert.equal(timeframe, "Min5");
      return available.filter((row) => {
        const open = Date.parse(row.open_time) / 1000;
        return open >= start && open <= end;
      });
    }
  };

  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice: 30, nowMs, timeframe: "Min5"
  });

  assert.equal(summary.updatedContracts, 1);
  assert.equal(summary.failedContracts, 0);
  assert.equal(summary.results[0].candleOpenTime, available.at(-1).open_time);
  assert.equal(typeof summary.results[0].haClose, "number");
  assert.ok(candleRequests >= 1);
  assert.equal(savedStates.length, 1);
  assert.equal(savedStates[0].state.processedCandles, 80);
  assert.equal(savedFilters.length, 1);
  assert.deepEqual(savedFilters[0].candles, available.slice(-2));
});

test("valid HARSI checkpoint fetches and processes only newly closed candles", async () => {
  const symbol = "INCREMENTAL_ONLY_USDT";
  const currentOpen = 1_800_000_000;
  const intervalSeconds = 300;
  const nowMs = (currentOpen + 60) * 1000;
  const makeCandle = (openSeconds, index) => {
    const base = 100 + index * 0.02;
    return {
      symbol,
      open_time: new Date(openSeconds * 1000).toISOString(),
      close_time: new Date((openSeconds + intervalSeconds) * 1000).toISOString(),
      open_price: base,
      high_price: base + 1,
      low_price: base - 1,
      close_price: base + 0.25,
      volume: 10,
      amount: 1000
    };
  };
  const history = Array.from({ length: 80 }, (_, index) =>
    makeCandle(currentOpen - (81 - index) * intervalSeconds, index)
  );
  const newCandle = makeCandle(currentOpen - intervalSeconds, 80);
  const oldCalculation = calculateHarsiWithState(history);
  const savedState = {
    symbol,
    timeframe: "Min5",
    state: oldCalculation.state,
    processedCandles: oldCalculation.state.processedCandles,
    calculationVersion: oldCalculation.state.calculationVersion,
    lastCandleOpenTime: history.at(-1).open_time,
    pendingHourlyCandle: null
  };
  const savedStates = [];
  const savedFilters = [];
  let requests = 0;
  const store = {
    async initialize() {},
    async getIncrementalHarsiStatesBatch() { return { [symbol]: savedState }; },
    async getPriceFilterCandlesBatch() { return { [symbol]: history.slice(-2) }; },
    async persistCurrentBatch() {
      assert.fail("Incremental updates must not write OHLCV archive rows.");
    },
    async persistIncrementalHarsiStates(items) { savedStates.push(...items); },
    async persistPriceFilterCandles(items) { savedFilters.push(...items); }
  };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{ symbol, lastPrice: 2 }]; },
    async getCandles(requestedSymbol, timeframe, start, end) {
      requests += 1;
      assert.equal(requestedSymbol, symbol);
      assert.equal(timeframe, "Min5");
      assert.equal(start, currentOpen - intervalSeconds);
      assert.equal(end, currentOpen - intervalSeconds);
      return [newCandle];
    }
  };

  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice: 30, nowMs, timeframe: "Min5"
  });
  const expected = calculateHarsiWithState([...history, newCandle]).rows.at(-1);

  assert.equal(requests, 1);
  assert.equal(summary.failedContracts, 0);
  assert.equal(summary.results[0].candleOpenTime, newCandle.open_time);
  assert.equal(summary.results[0].haClose, expected.ha_close);
  assert.equal(savedStates.length, 1);
  assert.equal(savedStates[0].state.processedCandles, 81);
  assert.equal(savedFilters.length, 1);
  assert.deepEqual(savedFilters[0].candles, [history.at(-1), newCandle]);
});

test("5-minute scanner preserves incremental HARSI state when no new closed candle exists", async () => {
  const { calculateHarsiWithState } = await import("../src/harsi.js");
  const symbol = "NO_NEW_CLOSED_CANDLE_USDT";
  const currentOpen = 1_800_000_000;
  const nowMs = (currentOpen + 60) * 1000;
  const intervalSeconds = 300;
  const makeCandle = (openSeconds, index) => {
    const base = 100 + index * 0.01;
    return {
      symbol,
      open_time: new Date(openSeconds * 1000).toISOString(),
      close_time: new Date((openSeconds + intervalSeconds) * 1000).toISOString(),
      open_price: base,
      high_price: base + 1,
      low_price: base - 1,
      close_price: base + 0.25,
      volume: 10,
      amount: 1000
    };
  };
  const closedHistory = Array.from({ length: 2000 }, (_, index) =>
    makeCandle(currentOpen - (2000 - index) * intervalSeconds, index)
  );
  const previousCalculation = calculateHarsiWithState(closedHistory);
  const previousState = {
    symbol,
    timeframe: "Min5",
    state: previousCalculation.state,
    processedCandles: previousCalculation.state.processedCandles,
    calculationVersion: previousCalculation.state.calculationVersion,
    lastCandleOpenTime: closedHistory.at(-1).open_time,
    pendingHourlyCandle: null
  };
  const persistedStates = [];
  const persistedFilterCandles = [];
  let persistedBatch = null;
  const store = {
    async initialize() {},
    async pruneExpiredHarsi() {},
    async getHistoricalCandlesBatch() {
      assert.fail("A valid incremental checkpoint must not read the OHLCV history archive.");
    },
    async getIncrementalHarsiStatesBatch(symbols, timeframe) {
      assert.deepEqual(symbols, [symbol]);
      assert.equal(timeframe, "Min5");
      return { [symbol]: previousState };
    },
    async getPriceFilterCandlesBatch(symbols, timeframe) {
      assert.deepEqual(symbols, [symbol]);
      assert.equal(timeframe, "Min5");
      return { [symbol]: closedHistory.slice(-2) };
    },
    async persistCurrentBatch() {
      assert.fail("The incremental scanner must not persist OHLCV history.");
    },
    async persistIncrementalHarsiStates(items, timeframe) {
      persistedStates.push(...items);
      assert.equal(timeframe, undefined);
    },
    async persistPriceFilterCandles(items) {
      persistedFilterCandles.push(...items);
    },
    async pruneCandleHistory(timeframe) {
      assert.equal(timeframe, "Min5");
    },
    async upsertCandles() {
      assert.fail("A complete closed-candle history must not be backfilled.");
    }
  };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{ symbol, lastPrice: 2 }]; },
    async getCandles() {
      assert.fail("No new closed candle exists, so no candle request is expected.");
    }
  };

  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice: 30, nowMs, timeframe: "Min5"
  });

  assert.equal(summary.updatedContracts, 1);
  assert.equal(summary.failedContracts, 0);
  assert.equal(persistedBatch, null);
  assert.equal(persistedStates.length, 0, "No new candle means no HARSI state write.");
  assert.equal(persistedFilterCandles.length, 0, "No new candle means no price-filter write.");
  assert.equal(summary.results[0].candleOpenTime, closedHistory.at(-1).open_time);
  assert.equal(summary.results[0].haClose, previousState.state.harsiState.previousHaClose);
});
