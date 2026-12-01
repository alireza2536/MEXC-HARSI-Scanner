import test from "node:test";
import assert from "node:assert/strict";
import { runLocalHarsiScan } from "../src/local-scanner.js";
import { createLocalSqliteStore } from "../src/local-sqlite-store.js";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("aborting a scan with several active workers stops them before taking more contracts", async () => {
  const controller = new AbortController();
  const activeHistoryReads = [];
  let persistenceCalls = 0;
  const store = {
    async initialize() {},
    async pruneExpiredHarsi() {},
    async getHistoricalCandles() {
      const gate = deferred();
      activeHistoryReads.push(gate);
      await gate.promise;
      return [];
    },
    async persistCurrentBatch() {
      persistenceCalls += 1;
    }
  };
  const mexc = {
    async getServerTimeMs() { return Date.parse("2026-01-01T12:00:00.000Z"); },
    async getEligibleUsdtContracts() { throw new Error("supplied contracts should be used"); },
    async getCandles() { throw new Error("candle requests must not start after cancellation"); }
  };
  const contracts = Array.from({ length: 12 }, (_, index) => ({
    symbol: `TEST${index}_USDT`,
    lastPrice: 1
  }));

  const scan = runLocalHarsiScan({
    mexc,
    store,
    maxPrice: 10,
    eligibleContracts: contracts,
    signal: controller.signal,
    timeframe: "Min15",
    workerCount: 3,
    minWorkerCount: 3,
    maxWorkerCount: 3
  });

  for (let attempt = 0; attempt < 30 && activeHistoryReads.length < 3; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(activeHistoryReads.length, 3, "expected three workers to be active before cancellation");

  controller.abort();
  for (const read of activeHistoryReads) read.resolve();

  await assert.rejects(scan, (error) => error?.name === "AbortError");
  assert.equal(activeHistoryReads.length, 3, "workers must not claim additional contracts after abort");
  assert.equal(persistenceCalls, 0, "cancelled work must not be persisted");
});

test("SQLite scan rollback discards completed batches and permits the next scan to commit", async () => {
  let transactionOpen = false;
  let pendingWrites = [];
  const committedWrites = [];
  const sqliteConnection = {
    async query() { return { values: [] }; },
    async execute() {},
    async run() {},
    async executeSet(operations) {
      assert.ok(transactionOpen, "scan writes must stay inside the open transaction");
      pendingWrites.push(...operations);
    },
    async beginTransaction() {
      assert.equal(transactionOpen, false, "a new transaction must be allowed after rollback");
      transactionOpen = true;
      pendingWrites = [];
    },
    async commitTransaction() {
      assert.equal(transactionOpen, true);
      committedWrites.push(...pendingWrites);
      pendingWrites = [];
      transactionOpen = false;
    },
    async rollbackTransaction() {
      assert.equal(transactionOpen, true);
      pendingWrites = [];
      transactionOpen = false;
    }
  };
  const store = createLocalSqliteStore(sqliteConnection);
  const openTime = "2026-01-01T11:45:00.000Z";
  const item = {
    contract: { symbol: "TEST_USDT", lastPrice: 1.5 },
    current: {
      symbol: "TEST_USDT", open_time: openTime,
      close_time: "2026-01-01T12:00:00.000Z",
      open_price: 1, high_price: 2, low_price: 0.9,
      close_price: 1.5, volume: 10, amount: 15
    },
    currentHarsi: {
      symbol: "TEST_USDT", open_time: openTime,
      close_time: "2026-01-01T12:00:00.000Z",
      rsi_open: 50, rsi_high: 51, rsi_low: 49, rsi_close: 50,
      ha_open: 1, ha_high: 2, ha_low: 0.9, ha_close: 1.5,
      scan_match: false, calculation_version: "test"
    },
    currentVwap: {
      utc_date: "2026-01-01", vwap_daily: 1.2, daily_candle_count: 1
    }
  };

  const cancelledScan = new AbortController();
  await store.beginScanTransaction(cancelledScan.signal);
  await store.persistCurrentBatch([item], "Min15", cancelledScan.signal);
  assert.ok(pendingWrites.length > 0, "the first scan should have uncommitted batch writes");
  assert.equal(committedWrites.length, 0);

  cancelledScan.abort();
  await store.rollbackScanTransaction();
  assert.equal(transactionOpen, false);
  assert.equal(pendingWrites.length, 0, "rollback must discard every uncommitted batch");
  assert.equal(committedWrites.length, 0, "cancelled scan data must never become committed");

  const nextScan = new AbortController();
  await store.beginScanTransaction(nextScan.signal);
  await store.persistCurrentBatch([item], "Min15", nextScan.signal);
  await store.commitScan({
    timeframes: ["Min15"],
    refreshEntries: [{
      timeframe: "Min15",
      candleCloseTime: "2026-01-01T12:00:00.000Z"
    }],
    serverNowIso: "2026-01-01T12:00:00.000Z"
  }, nextScan.signal);

  assert.equal(transactionOpen, false);
  assert.ok(
    committedWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_futures_ohlcv_15m")),
    "the following scan should be able to commit its candle batch"
  );
  assert.ok(
    committedWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_harsi_results_15m")),
    "the following scan should be able to commit its HARSI batch"
  );
});
