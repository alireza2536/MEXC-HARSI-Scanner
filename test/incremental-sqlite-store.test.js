import test from "node:test";
import assert from "node:assert/strict";
import { createIncrementalSqliteStore } from "../src/incremental-sqlite-store.js";

function fakeConnection() {
  return {
    executed: [], queries: [], sets: [], events: [],
    async execute(statement) { this.executed.push(statement); },
    async query(statement, values = []) {
      this.queries.push({ statement, values });
      return { values: [] };
    },
    async executeSet(set, transaction) {
      this.sets.push({ set, transaction });
      return { changes: { changes: set.length } };
    },
    async beginTransaction() { this.events.push("begin"); },
    async commitTransaction() { this.events.push("commit"); },
    async rollbackTransaction() { this.events.push("rollback"); }
  };
}

function compactState(processedCandles = 4800) {
  return {
    harsiState: {
      closeState: { previousValue: 102, previousAverageGain: 1, previousAverageLoss: 2, initialGainTotal: 0, initialLossTotal: 0 },
      highState: { previousValue: 105, previousAverageGain: 1, previousAverageLoss: 2, initialGainTotal: 0, initialLossTotal: 0 },
      lowState: { previousValue: 95, previousAverageGain: 1, previousAverageLoss: 2, initialGainTotal: 0, initialLossTotal: 0 },
      previousCloseRsi: 45,
      previousHaOpen: -1,
      previousHaClose: 2
    },
    processedCandles,
    calculationVersion: "jayrogers-pine-v4-length-210-smoothing-1-partial-output"
  };
}

function candle(openTime, interval = 300000) {
  const start = Date.parse(openTime);
  return {
    symbol: "BTC_USDT",
    open_time: new Date(start).toISOString(),
    close_time: new Date(start + interval).toISOString(),
    open_price: 100, high_price: 102, low_price: 98, close_price: 101,
    volume: 10, amount: 1000
  };
}

test("new incremental database contains only compact state, VWAP and refresh tables", async () => {
  const db = fakeConnection();
  const store = createIncrementalSqliteStore(db);
  await store.initialize();
  const schema = db.executed.join("\\n");
  assert.match(schema, /mexc_incremental_harsi_state/);
  assert.match(schema, /mexc_daily_vwap_state/);
  assert.match(schema, /mexc_timeframe_refresh_state/);
  assert.doesNotMatch(schema, /mexc_futures_ohlcv|mexc_harsi_results/);
});

test("incremental state, two-candle filter window and pending 1h candle persist in one transaction", async () => {
  const db = fakeConnection();
  const store = createIncrementalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const candles = [
    candle("2026-12-06T10:00:00.000Z"),
    candle("2026-12-06T10:05:00.000Z")
  ];
  const state = compactState();
  assert.equal(await store.persistIncrementalHarsiStates([{
    symbol: "BTC_USDT", timeframe: "Min5", state,
    lastCandleOpenTime: candles[1].open_time, filterCandles: candles
  }]), 1);
  const write = db.sets.at(-1);
  assert.equal(write.transaction, false);
  assert.match(write.set[0].statement, /INSERT INTO mexc_incremental_harsi_state/);
  assert.deepEqual(JSON.parse(write.set[0].values[2]), state);
  assert.deepEqual(JSON.parse(write.set[0].values[4]), candles);

  const pending = candle("2026-12-06T10:00:00.000Z", 3600000);
  await store.persistIncrementalHarsiStates([{
    symbol: "BTC_USDT", timeframe: "Min120", state,
    lastCandleOpenTime: null, filterCandles: [], pendingHourlyCandle: pending
  }]);
  assert.deepEqual(JSON.parse(db.sets.at(-1).set[0].values[5]), pending);
  await store.rollbackScanTransaction();
  assert.deepEqual(db.events, ["begin", "rollback"]);
});

test("daily VWAP state retains sums and the exact last closed 15m candle timestamp", async () => {
  const db = fakeConnection();
  const store = createIncrementalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  assert.equal(await store.persistDailyVwapStateBatch([{
    symbol: "BTC_USDT",
    utc_date: "2026-12-06",
    vwap_daily: 102.5,
    daily_candle_count: 40,
    price_volume_sum: 4100,
    volume_sum: 40,
    last_closed_candle_open_time: "2026-12-06T10:45:00.000Z"
  }]), 1);
  const write = db.sets.at(-1).set[0];
  assert.match(write.statement, /INSERT INTO mexc_daily_vwap_state/);
  assert.deepEqual(write.values, [
    "BTC_USDT", "2026-12-06", 102.5, 40, 4100, 40, "2026-12-06T10:45:00.000Z"
  ]);
  await store.rollbackScanTransaction();
});

test("commit writes successful timeframe timestamps and commits atomically", async () => {
  const db = fakeConnection();
  const store = createIncrementalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  await store.persistIncrementalHarsiStates([{
    symbol: "BTC_USDT", timeframe: "Min5", state: compactState(),
    lastCandleOpenTime: "2026-12-06T10:00:00.000Z",
    filterCandles: [candle("2026-12-06T09:55:00.000Z"), candle("2026-12-06T10:00:00.000Z")]
  }]);
  await store.commitScan({
    refreshEntries: [{ timeframe: "Min5", candleCloseTime: "2026-12-06T10:05:00.000Z" }]
  });
  assert.deepEqual(db.events, ["begin", "commit"]);
  assert.match(db.sets.at(-1).set[0].statement, /mexc_timeframe_refresh_state/);
});
