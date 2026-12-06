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

test("scanner prunes expired HARSI using MEXC server time rather than the device clock", async () => {
  const serverNowMs = Date.parse("2026-11-30T12:00:00.000Z");
  const calls = [];
  const store = {
    async initialize() { calls.push("initialize"); },
    async pruneExpiredHarsi(now, timeframe) {
      calls.push("prune");
      assert.equal(now.toISOString(), "2026-11-30T12:00:00.000Z");
      assert.equal(timeframe, "Min15");
    }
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
  assert.deepEqual(calls, ["initialize", "server-time", "prune"]);
});

import test from "node:test";
import assert from "node:assert/strict";
import { createHistoricalCandleBatchLoader, getLocalHistoricalCandles, getSharedDailyVwap, runLocalHarsiScan } from "../src/local-scanner.js";
import { aggregateRollingFourHourCandles, calculateDailyVwap } from "../src/vwap.js";
import { calculateHarsi } from "../src/harsi.js";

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
  const history = Array.from({ length: 2323 }, (_, index) =>
    candle(symbol, CURRENT_OPEN - (2323 - index) * INTERVAL_SECONDS, index)
  );
  const lastClosed = history.at(-1);
  const previousClosed = history.at(-2);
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
      return history.filter((row) => {
        const open = Date.parse(row.open_time) / 1000;
        return open >= start && open <= end;
      });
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
  assert.equal(calls.pruneResults, 1);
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
  assert.equal(typeof summary.results[0].haClose, "number");
  assert.equal(typeof summary.results[0].vwapDaily, "number");
  assert.equal(Object.hasOwn(calls.persist[0], "currentVwap"), false);
});

test("local scanner supports the 1-hour timeframe with hourly candle spacing", async () => {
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
  const history = Array.from({ length: 2323 }, (_, index) =>
    hourlyCandle(currentOpen - (2323 - index) * intervalSeconds, index)
  );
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
    },
    async persistRollingFourHourBatch(rows, symbols) {
      assert.equal(symbols.length, 1);
      assert.equal(symbols[0], symbol);
      assert.equal(rows.length, 2);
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
  assert.equal(summary.results[0].candleOpenTime, history.at(-1).open_time);
  assert.equal(Object.hasOwn(summary.results[0], "vwapDaily"), false);
  assert.equal(persistedTimeframe, "Min60");
  assert.equal(summary.candleOpenTime, history.at(-1).open_time);
  assert.equal(summary.candleCloseTime, history.at(-1).close_time);
  assert.equal(persistedTimeframe, "Min60");
  const fourHour = summary.results.find((row) => row.timeframe === "Min240");
  assert.ok(fourHour);
  assert.equal(fourHour.previousCandleClose, history.at(-5).close_price);
  assert.equal(fourHour.candleClose, history.at(-1).close_price);
  assert.equal(Object.hasOwn(fourHour, "vwapDaily"), false);
});

test("hourly scanner invalidates stale 4h rows when backfilled history is incomplete", async () => {
  const currentOpen = Math.floor(CURRENT_OPEN / 3600) * 3600;
  const nowMs = (currentOpen + 60) * 1000;
  const invalidated = [];
  const store = {
    async initialize() {},
    async pruneExpiredHarsi() {},
    async getHistoricalCandles() { return []; },
    async persistRollingFourHourBatch(rows, symbols) { invalidated.push(...symbols); assert.equal(rows.length, 0); },
    async pruneCandleHistory() {},
    async upsertCandles() {}
  };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{ symbol: "GAP_USDT", lastPrice: 1 }]; },
    async getCandles(_symbol, timeframe) {
      assert.equal(timeframe, "Min60");
      return [];
    }
  };

  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice: 30, nowMs, timeframe: "Min60"
  });
  assert.deepEqual(invalidated, ["GAP_USDT"]);
  assert.equal(summary.failedContracts, 0);
  assert.equal(summary.skippedContracts, 1);
  assert.equal(summary.errorCounts.insufficient_history, 1);
  assert.equal(summary.updatedContracts, 0);
});

test("hourly scanner preserves 4h rows when available history is below HARSI warmup and latest candles are valid", async () => {
  const currentOpen = Math.floor(CURRENT_OPEN / 3600) * 3600;
  const nowMs = (currentOpen + 60) * 1000;
  const invalidated = [];
  const hourly = (openSeconds, index) => ({
    symbol: "OLDER_GAP_USDT",
    open_time: new Date(openSeconds * 1000).toISOString(),
    close_time: new Date((openSeconds + 3600) * 1000).toISOString(),
    open_price: 100 + index, high_price: 102 + index,
    low_price: 99 + index, close_price: 101 + index,
    volume: 10, amount: 100
  });
  const partialHistory = Array.from({ length: 101 }, (_, index) =>
    hourly(currentOpen - (101 - index) * 3600, index)
  );
  const store = {
    async initialize() {},
    async pruneExpiredHarsi() {},
    async getHistoricalCandles() { return []; },
    async persistRollingFourHourBatch(_rows, symbols) { invalidated.push(...symbols); },
    async pruneCandleHistory() {},
    async upsertCandles() {}
  };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{ symbol: "OLDER_GAP_USDT", lastPrice: 1 }]; },
    async getCandles(_symbol, timeframe) {
      assert.equal(timeframe, "Min60");
      return partialHistory;
    }
  };

  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice: 30, nowMs, timeframe: "Min60"
  });
  assert.deepEqual(invalidated, []);
  assert.equal(summary.failedContracts, 0);
  assert.equal(summary.skippedContracts, 1);
  assert.equal(summary.errorCounts.insufficient_history, 1);
});

test("hourly scanner does not invalidate 4h rows for a temporary MEXC network error", async () => {
  const currentOpen = Math.floor(CURRENT_OPEN / 3600) * 3600;
  const nowMs = (currentOpen + 60) * 1000;
  let invalidationCount = 0;
  const store = {
    async initialize() {},
    async pruneExpiredHarsi() {},
    async getHistoricalCandles() { return []; },
    async persistRollingFourHourBatch() { invalidationCount += 1; },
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
  assert.equal(invalidationCount, 0);
  assert.equal(summary.failedContracts, 1);
});

test("SQLite batch persistence failure fails the scan so Android can roll back the open transaction", async () => {
  const symbol = "STORAGE_FAIL_USDT";
  const history = Array.from({ length: 2323 }, (_, index) =>
    candle(symbol, CURRENT_OPEN - (2323 - index) * INTERVAL_SECONDS, index)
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


test("5-minute scanner defers HARSI until candle persistence and SQLite history read complete", async () => {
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
  const history5m = Array.from({ length: 2323 }, (_, index) =>
    makeCandle(currentOpen - (2323 - index) * intervalSeconds, index)
  );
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
      assert.equal(limit, 2323);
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
  const lastClosed = history5m.at(-1);
  const previousClosed = history5m.at(-2);
  assert.deepEqual(events, ["read-initial-history", "persist-candles", "read-history-from-sqlite", "persist-harsi"]);
  assert.equal(summary.updatedContracts, 1);
  assert.equal(summary.failedContracts, 0);
  assert.equal(summary.historyCacheHits, 1);
  assert.equal(summary.results[0].timeframe, "Min5");
  assert.equal(summary.results[0].candleOpenTime, lastClosed.open_time);
  assert.equal(summary.candleOpenTime, lastClosed.open_time);
  assert.equal(summary.candleCloseTime, lastClosed.close_time);
  assert.equal(persisted.current.open_time, lastClosed.open_time);
  assert.equal(persisted.previous.open_time, previousClosed.open_time);
  assert.equal(persisted.currentHarsi, null, "HARSI must not be calculated in the fetch worker");
  assert.equal(persistedHarsi.length, 1);
  assert.equal(persistedHarsi[0].open_time, lastClosed.open_time);
  assert.equal(summary.results[0].haClose, persistedHarsi[0].ha_close);
  assert.equal(typeof summary.results[0].haClose, "number");
  assert.equal(Object.hasOwn(persisted, "currentVwap"), false);
  assert.equal(Object.hasOwn(summary.results[0], "vwapDaily"), false);
  assert.equal(summary.results[0].candleClose, lastClosed.close_price);
  assert.equal(summary.results[0].previousCandleClose, previousClosed.close_price);
  assert.equal(typeof summary.timingMetrics.harsiHistoryReadMs, "number");
  assert.equal(typeof summary.timingMetrics.harsiCalculationMs, "number");
  assert.equal(typeof summary.timingMetrics.harsiPersistenceMs, "number");
});

test("rolling 4-hour aggregation builds two overlapping-window source candles", () => {
  const start = Date.parse("2026-11-26T00:00:00.000Z");
  const hourly = Array.from({ length: 8 }, (_, index) => ({
    symbol: "BTC_USDT",
    open_time: new Date(start + index * 3600000).toISOString(),
    close_time: new Date(start + (index + 1) * 3600000).toISOString(),
    open_price: 100 + index,
    high_price: 105 + index,
    low_price: 95 + index,
    close_price: 102 + index,
    volume: 10 + index,
    amount: 1000 + index
  }));
  const first = aggregateRollingFourHourCandles(hourly);
  assert.equal(first.length, 2);
  assert.equal(first[0].open_time, hourly[0].open_time);
  assert.equal(first[0].close_time, hourly[3].close_time);
  assert.equal(first[0].open_price, hourly[0].open_price);
  assert.equal(first[0].high_price, hourly[3].high_price);
  assert.equal(first[0].low_price, hourly[0].low_price);
  assert.equal(first[0].close_price, hourly[3].close_price);
  assert.equal(first[0].volume, 46);
  assert.equal(first[0].amount, 4006);
  assert.equal(first[1].open_time, hourly[4].open_time);
  assert.equal(first[1].close_time, hourly[7].close_time);

  const shifted = aggregateRollingFourHourCandles(hourly.slice(1).concat([{
    ...hourly[7],
    open_time: new Date(start + 8 * 3600000).toISOString(),
    close_time: new Date(start + 9 * 3600000).toISOString(),
    open_price: 108, high_price: 113, low_price: 103, close_price: 110
  }]));
  assert.equal(shifted.length, 2);
  assert.equal(shifted[0].open_time, hourly[1].open_time);
  assert.equal(shifted[1].open_time, hourly[5].open_time);

  const reversed = aggregateRollingFourHourCandles([...hourly].reverse());
  assert.deepEqual(reversed, first);
});

test("rolling 4-hour aggregation rejects missing or non-consecutive hourly candles", () => {
  const start = Date.parse("2026-11-26T00:00:00.000Z");
  const hourly = Array.from({ length: 8 }, (_, index) => ({
    symbol: "BTC_USDT",
    open_time: new Date(start + index * 3600000).toISOString(),
    close_time: new Date(start + (index + 1) * 3600000).toISOString(),
    open_price: 100, high_price: 101, low_price: 99, close_price: 100,
    volume: 1, amount: 100
  }));
  assert.deepEqual(aggregateRollingFourHourCandles(hourly.slice(0, 7)), []);
  const gap = hourly.map((candle, index) => index === 4
    ? { ...candle, open_time: new Date(start + 5 * 3600000).toISOString() }
    : candle);
  assert.deepEqual(aggregateRollingFourHourCandles(gap), []);
  const missingPrice = hourly.map((candle, index) => index === 6
    ? { ...candle, close_price: null }
    : candle);
  assert.deepEqual(aggregateRollingFourHourCandles(missingPrice), []);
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

test("HARSI scanner rejects exactly 210 closed candles because RSI(210) needs 211", async () => {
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

  await assert.rejects(
    getLocalHistoricalCandles(store, mexc, symbol, currentOpen, undefined, "Min60", intervalSeconds),
    /expected at least 211 consecutive closed candles for HARSI, received 210 valid candles/
  );
});

test("HARSI scanner still rejects a new listing with only 101 candles because RSI(210) is not ready", async () => {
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

  await assert.rejects(
    getLocalHistoricalCandles(store, mexc, symbol, currentOpen, undefined, "Min60", intervalSeconds),
    /expected at least 211 consecutive closed candles for HARSI, received 101 valid candles/
  );
});


test("historical backfill retries a missing candle and completes the window", async () => {
  const symbol = "RETRY_HISTORY_USDT";
  const currentOpen = 1_800_000_000;
  const intervalSeconds = 900;
  const history = Array.from({ length: 2323 }, (_, index) => {
    const openSeconds = currentOpen - (2323 - index) * intervalSeconds;
    return candle(symbol, openSeconds, index);
  }).filter((item, index) => index !== 1161);
  const missing = candle(symbol, currentOpen - (2323 - 1161) * intervalSeconds, 1161);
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
  assert.equal(result.candles.length, 2323);
  assert.equal(result.candles[1161].open_time, missing.open_time);
  assert.ok(result.newCandles.some((item) => item.open_time === missing.open_time));
  assert.equal(timingMetrics.historyExpectedCandles, 2323);
  assert.equal(timingMetrics.historyCachedCandles, 2322);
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
  const history = Array.from({ length: 2323 }, (_, index) => {
    const openSeconds = currentOpen - (2323 - index) * intervalSeconds;
    return candle(symbol, openSeconds, index);
  }).filter((item, index) => index !== 100);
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
  assert.equal(result.candles.length, 2222);
  assert.equal(result.newCandles.length, 0);
  assert.equal(timingMetrics.historyUniqueDownloadedCandles, 0);
  assert.equal(timingMetrics.historyRemainingMissingCandles, 1);
  assert.equal(timingMetrics.historyRemainingMissingRanges, 1);
  assert.equal(timingMetrics.historySymbolsWithRemainingMissingCandles, 1);
});






test("HARSI calculation produces the last closed candle value with 211 candles, but not 210", () => {
  const symbol = "HARSI_WARMUP_USDT";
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

  assert.equal(result210.length, 0);

  assert.equal(result211.length, 1);
  assert.equal(result211[0].open_time, candles211.at(-1).open_time);
  assert.equal(typeof result211[0].ha_close, "number");
  assert.equal(typeof result211[0].ha_open, "number");
  assert.equal(typeof result211[0].rsi_close, "number");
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


test("rolling 4-hour aggregation preserves zero defaults and rejects non-finite totals", () => {
  const start = Date.parse("2026-11-26T00:00:00.000Z");
  const hourly = Array.from({ length: 8 }, (_, index) => ({
    symbol: "BTC_USDT",
    open_time: new Date(start + index * 3600000).toISOString(),
    close_time: new Date(start + (index + 1) * 3600000).toISOString(),
    open_price: 100, high_price: 101, low_price: 99, close_price: 100,
    volume: 1, amount: 10
  }));
  hourly[0] = { ...hourly[0], volume: null, amount: null };
  const aggregated = aggregateRollingFourHourCandles(hourly);
  assert.equal(aggregated.length, 2);
  assert.equal(aggregated[0].volume, 3);
  assert.equal(aggregated[0].amount, 30);

  const invalidVolume = hourly.map((item, index) => index === 2
    ? { ...item, volume: Number.NaN }
    : item);
  assert.deepEqual(aggregateRollingFourHourCandles(invalidVolume), []);
});
