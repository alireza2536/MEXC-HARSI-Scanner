import test from "node:test";
import assert from "node:assert/strict";
import { runLocalHarsiScan } from "../src/local-scanner.js";
import { calculateHarsiWithState } from "../src/harsi.js";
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

  const stateItem = {
    symbol: "TEST_USDT",
    timeframe: "Min15",
    state: {
      processedCandles: 2323,
      calculationVersion: "test",
      harsiState: { previousHaClose: 1.5 }
    },
    lastCandleOpenTime: openTime,
    pendingHourlyCandle: null
  };
  const filterCandles = [
    {
      symbol: "TEST_USDT",
      open_time: "2026-01-01T11:30:00.000Z",
      close_time: openTime,
      open_price: 1, high_price: 2, low_price: 0.9,
      close_price: 1.4, volume: 10, amount: 14
    },
    item.current
  ];
  async function persistCheckpoint(signal) {
    await store.persistIncrementalHarsiStates([stateItem], signal);
    await store.persistPriceFilterCandles([{
      symbol: "TEST_USDT", timeframe: "Min15", candles: filterCandles
    }], signal);
  }

  const cancelledScan = new AbortController();
  await store.beginScanTransaction(cancelledScan.signal);
  await store.persistCurrentBatch([item], "Min15", cancelledScan.signal);
  await persistCheckpoint(cancelledScan.signal);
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
  await persistCheckpoint(nextScan.signal);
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
    committedWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_incremental_harsi_state")),
    "the following scan should be able to commit its candle batch"
  );
  assert.ok(
    committedWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_incremental_harsi_state")),
    "the following scan should be able to commit its compact HARSI checkpoint"
  );
  assert.ok(
    committedWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_price_filter_candles")),
    "the following scan should be able to commit the independent price-filter candles"
  );
  assert.equal(
    committedWrites.some((operation) => operation.statement.includes("mexc_harsi_results_")),
    false,
    "historical HARSI result tables must not be written"
  );
});


test("cancelling runLocalHarsiScan rolls back its SQLite batch and allows the next scan", async () => {
  const serverNowMs = Date.parse("2026-01-01T12:07:00.000Z");
  const currentOpenSeconds = Math.floor(serverNowMs / 1000 / 900) * 900;
  const history = Array.from({ length: 2323 }, (_, index) => {
    const openMs = (currentOpenSeconds - (2323 - index) * 900) * 1000;
    const base = 100 + index * 0.01;
    return {
      symbol: "",
      open_time: new Date(openMs).toISOString(),
      close_time: new Date(openMs + 900000).toISOString(),
      open_price: base,
      high_price: base + 1,
      low_price: base - 1,
      close_price: base + 0.25,
      volume: 10,
      amount: (base + 0.25) * 10
    };
  });

  let transactionOpen = false;
  let pendingWrites = [];
  const committedWrites = [];
  let batchWriteStartedResolve;
  const batchWriteStarted = new Promise((resolve) => { batchWriteStartedResolve = resolve; });
  let releaseBatchWrite;
  const batchWriteGate = new Promise((resolve) => { releaseBatchWrite = resolve; });
  let firstBatch = true;
  const sqliteConnection = {
    async execute() {},
    async run() {},
    async query() { return { values: [] }; },
    async executeSet(operations) {
      assert.equal(transactionOpen, true, "scanner writes must be inside the scan transaction");
      pendingWrites.push(...operations);
      if (firstBatch) {
        firstBatch = false;
        batchWriteStartedResolve();
        await batchWriteGate;
      }
    },
    async beginTransaction() {
      assert.equal(transactionOpen, false);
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
  // Seed a compact checkpoint one candle behind so this scan exercises the
  // incremental fetch and the real transactional state/filter writes.
  const symbol = "INTEGRATION0_USDT";
  const seedCandles = history.slice(-2000, -1).map((row) => ({ ...row, symbol }));
  const seedCalculation = calculateHarsiWithState(seedCandles);
  const seededState = {
    symbol,
    timeframe: "Min15",
    state: seedCalculation.state,
    processedCandles: seedCalculation.state.processedCandles,
    calculationVersion: seedCalculation.state.calculationVersion,
    lastCandleOpenTime: seedCandles.at(-1).open_time,
    pendingHourlyCandle: null
  };
  store.getIncrementalHarsiStatesBatch = async (symbols) =>
    Object.fromEntries(symbols.filter((item) => item === symbol).map((item) => [item, seededState]));
  store.getPriceFilterCandlesBatch = async (symbols) =>
    Object.fromEntries(symbols.filter((item) => item === symbol).map((item) => [item, seedCandles.slice(-2)]));
  const controller = new AbortController();
  const contracts = Array.from({ length: 1 }, (_, index) => ({
    symbol: `INTEGRATION${index}_USDT`,
    lastPrice: 1
  }));

  await store.beginScanTransaction(controller.signal);
  const scan = runLocalHarsiScan({
    mexc: {
      async getServerTimeMs() { return serverNowMs; },
      async getEligibleUsdtContracts() { return contracts; },
      async getCandles(requestedSymbol) {
        assert.equal(requestedSymbol, symbol);
        return [{ ...history.at(-1), symbol }];
      }
    },
    store,
    maxPrice: 10,
    eligibleContracts: contracts,
    signal: controller.signal,
    timeframe: "Min15",
    workerCount: 1,
    minWorkerCount: 1,
    maxWorkerCount: 1
  });

  try {
    await batchWriteStarted;
    assert.ok(
      pendingWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_futures_ohlcv_15m")),
      "the scanner's compact checkpoint must reach the real SQLite store"
    );
    assert.equal(committedWrites.length, 0, "batch writes must remain uncommitted during the scan");

    controller.abort();
    releaseBatchWrite();
    await assert.rejects(scan, (error) => error?.name === "AbortError");
  } finally {
    releaseBatchWrite();
    if (transactionOpen) await store.rollbackScanTransaction();
  }

  assert.equal(transactionOpen, false);
  assert.equal(pendingWrites.length, 0, "cancellation must roll back the completed batch");
  assert.equal(committedWrites.length, 0, "cancelled scan data must not be committed");

  const nextScanController = new AbortController();
  await store.beginScanTransaction(nextScanController.signal);
  await store.persistCurrentBatch([{
    contract: { symbol: "NEXT_SCAN_USDT", lastPrice: 2 },
    current: {
      symbol: "NEXT_SCAN_USDT", open_time: history.at(-1).open_time,
      close_time: history.at(-1).close_time, open_price: 1, high_price: 2,
      low_price: 0.9, close_price: 1.5, volume: 10, amount: 15
    },
    currentHarsi: {
      symbol: "NEXT_SCAN_USDT", open_time: history.at(-1).open_time,
      close_time: history.at(-1).close_time, rsi_open: 50, rsi_high: 51,
      rsi_low: 49, rsi_close: 50, ha_open: 1, ha_high: 2, ha_low: 0.9,
      ha_close: 1.5, scan_match: false, calculation_version: "test"
    },
    currentVwap: { utc_date: "2026-01-01", vwap_daily: 1.2, daily_candle_count: 1 }
  }], "Min15", nextScanController.signal);
  await store.commitScan({
    timeframes: ["Min15"],
    refreshEntries: [{ timeframe: "Min15", candleCloseTime: history.at(-1).close_time }],
    serverNowIso: "2026-01-01T12:07:00.000Z"
  }, nextScanController.signal);

  assert.equal(transactionOpen, false);
  assert.ok(
    committedWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_futures_ohlcv_15m")
      && operation.values.includes("NEXT_SCAN_USDT")),
    "a fresh scan must be able to persist and commit after cancellation"
  );
});
