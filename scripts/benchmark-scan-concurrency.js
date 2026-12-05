import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { runLocalHarsiScan } from "../src/local-scanner.js";
import { createLocalSqliteStore } from "../src/local-sqlite-store.js";

const WORKERS = [15, 24, 30];
const REQUEST_SPACINGS_MS = [110, 100];
const CONTRACT_COUNT = 520;
const SEEDED_HISTORY_CANDLES = 2000;
const NETWORK_LATENCY_MS = 180;
const HOUR_MS = 60 * 60 * 1000;
const TIMEFRAME = "Min60";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const serverNowMs = Math.floor(Date.now() / HOUR_MS) * HOUR_MS + 30 * 60 * 1000;
const currentOpenMs = Math.floor(serverNowMs / HOUR_MS) * HOUR_MS;
const expectedFirstOpenMs = currentOpenMs - 2323 * HOUR_MS;

function candle(symbol, openMs, index) {
  const base = 1 + index * 0.0002 + Math.sin(index / 13) * 0.08;
  return {
    symbol,
    open_time: new Date(openMs).toISOString(),
    close_time: new Date(openMs + HOUR_MS - 1).toISOString(),
    open_price: base,
    high_price: base + 0.025,
    low_price: base - 0.025,
    close_price: base + Math.sin(index / 7) * 0.012,
    volume: 100 + (index % 17),
    amount: 1000 + (index % 31)
  };
}

const contracts = Array.from({ length: CONTRACT_COUNT }, (_, index) => ({
  symbol: `BENCH${String(index + 1).padStart(3, "0")}_USDT`,
  lastPrice: 1 + index / 100
}));

function createSqliteAdapter(database) {
  return {
    async execute(statement) {
      database.exec(statement);
    },
    async query(statement, values = []) {
      return { values: database.prepare(statement).all(...values) };
    },
    async run(statement, values = []) {
      const result = database.prepare(statement).run(...values);
      return { changes: { changes: Number(result.changes) } };
    },
    async executeSet(operations) {
      for (const operation of operations) {
        database.prepare(operation.statement).run(...(operation.values || []));
      }
      return { changes: { changes: operations.length } };
    },
    async beginTransaction() {
      database.exec("BEGIN");
    },
    async commitTransaction() {
      database.exec("COMMIT");
    },
    async rollbackTransaction() {
      database.exec("ROLLBACK");
    }
  };
}

function seedPartialHistory(database) {
  const insert = database.prepare(`
    INSERT INTO mexc_futures_ohlcv_1h
      (symbol, open_time, close_time, open_price, high_price, low_price,
       close_price, volume, amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  database.exec("BEGIN");
  try {
    for (const contract of contracts) {
      for (let index = 2323 - SEEDED_HISTORY_CANDLES; index < 2323; index += 1) {
        const row = candle(contract.symbol, expectedFirstOpenMs + index * HOUR_MS, index);
        insert.run(
          row.symbol, row.open_time, row.close_time, row.open_price,
          row.high_price, row.low_price, row.close_price, row.volume, row.amount
        );
      }
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function createRateLimitedMockMexc(requestSpacingMs) {
  let nextRequestAt = performance.now();
  let requestCount = 0;
  let downloadedCandles = 0;

  async function requestSlot() {
    const current = performance.now();
    const slot = Math.max(current, nextRequestAt);
    nextRequestAt = slot + requestSpacingMs;
    await sleep(Math.max(0, slot - current));
    requestCount += 1;
    await sleep(NETWORK_LATENCY_MS);
  }

  return {
    get requestCount() { return requestCount; },
    get downloadedCandles() { return downloadedCandles; },
    async getServerTimeMs() { return serverNowMs; },
    async getEligibleUsdtContracts() { return contracts; },
    async getCandles(symbol, timeframe, startSeconds, endSeconds) {
      if (timeframe !== TIMEFRAME) {
        throw new Error(`Unexpected benchmark timeframe: ${timeframe}`);
      }
      await requestSlot();
      const startMs = startSeconds * 1000;
      const endMs = endSeconds * 1000;
      const rows = [];
      for (let openMs = startMs; openMs <= endMs; openMs += HOUR_MS) {
        const index = Math.round((openMs - expectedFirstOpenMs) / HOUR_MS);
        rows.push(candle(symbol, openMs, index));
      }
      downloadedCandles += rows.length;
      return rows;
    }
  };
}

function resetHistoryWindow(database) {
  // Retention keeps the newest 2323 rows, including the current candle.
  // Remove the next 322 oldest historical rows so the following run has
  // exactly 2000 cached candles and must backfill the same 323-candle prefix.
  const deleteOld = database.prepare(
    "DELETE FROM mexc_futures_ohlcv_1h WHERE symbol = ? AND open_time < ?"
  );
  const cutoff = new Date(expectedFirstOpenMs + 323 * HOUR_MS).toISOString();
  database.exec("BEGIN");
  try {
    for (const contract of contracts) deleteOld.run(contract.symbol, cutoff);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

async function runOne(database, store, workerCount, requestSpacingMs, reset) {
  if (reset) resetHistoryWindow(database);
  const mexc = createRateLimitedMockMexc(requestSpacingMs);
  const startedAt = performance.now();
  let scanSummary;
  let finalization;

  await store.beginScanTransaction();
  try {
    scanSummary = await runLocalHarsiScan({
      mexc,
      store,
      maxPrice: 10,
      nowMs: serverNowMs,
      eligibleContracts: contracts,
      timeframe: TIMEFRAME,
      workerCount,
      minWorkerCount: 15,
      maxWorkerCount: 30
    });
    finalization = await store.commitScan({
      timeframes: [TIMEFRAME],
      refreshEntries: [{
        timeframe: TIMEFRAME,
        candleCloseTime: scanSummary.candleCloseTime
      }],
      serverNowIso: scanSummary.serverNowIso
    });
  } catch (error) {
    await store.rollbackScanTransaction();
    throw error;
  }

  const wallElapsedMs = Math.round(performance.now() - startedAt);
  const candleRows = database.prepare(
    "SELECT COUNT(*) AS count FROM mexc_futures_ohlcv_1h"
  ).get().count;
  const harsiRows = database.prepare(
    "SELECT COUNT(*) AS count FROM mexc_harsi_results_1h"
  ).get().count;
  const rollingRows = database.prepare(
    "SELECT COUNT(*) AS count FROM mexc_futures_ohlcv_4h"
  ).get().count;

  const result = {
    workerCount,
    requestSpacingMs,
    wallElapsedMs,
    requests: mexc.requestCount,
    downloadedCandles: mexc.downloadedCandles,
    eligibleContracts: scanSummary.eligibleContracts,
    updatedContracts: scanSummary.updatedContracts,
    failedContracts: scanSummary.failedContracts,
    historyBackfills: scanSummary.historyBackfills,
    historyCacheHits: scanSummary.historyCacheHits,
    sqliteCandleRows: Number(candleRows),
    sqliteHarsiRows: Number(harsiRows),
    sqliteRolling4hRows: Number(rollingRows),
    scanTimingMs: {
      sqliteHistoryRead: scanSummary.timingMetrics.sqliteHistoryReadMs || 0,
      mexcCandleRequests: scanSummary.timingMetrics.mexcCandleRequestMs || 0,
      harsiCalculation: scanSummary.timingMetrics.harsiCalculationMs || 0,
      sqlitePersistence: scanSummary.timingMetrics.sqlitePersistenceMs || 0,
      sqlitePersistenceQueueWait: scanSummary.timingMetrics.sqlitePersistenceQueueWaitMs || 0,
      totalScan: scanSummary.timingMetrics.totalScanMs || 0
    },
    sqliteFinalizationMs: finalization.timingMetrics
  };

  if (result.requests !== CONTRACT_COUNT
      || result.downloadedCandles !== CONTRACT_COUNT * (2323 - SEEDED_HISTORY_CANDLES)
      || result.updatedContracts !== CONTRACT_COUNT
      || result.failedContracts !== 0
      || result.historyBackfills !== CONTRACT_COUNT
      || result.sqliteHarsiRows !== CONTRACT_COUNT
      || result.sqliteRolling4hRows !== CONTRACT_COUNT * 2) {
    throw new Error("Benchmark integrity check failed: " + JSON.stringify(result));
  }

  console.log(JSON.stringify({ event: "full_scan_benchmark_result", ...result }));
  return result;
}

async function main() {
  const database = new DatabaseSync(":memory:");
  const adapter = createSqliteAdapter(database);
  const store = createLocalSqliteStore(adapter);
  const results = [];

  try {
    await store.initialize();
    const seedStartedAt = performance.now();
    seedPartialHistory(database);
    const seedElapsedMs = Math.round(performance.now() - seedStartedAt);

    let reset = false;
    for (const requestSpacingMs of REQUEST_SPACINGS_MS) {
      for (const workerCount of WORKERS) {
        results.push(await runOne(
          database, store, workerCount, requestSpacingMs, reset
        ));
        reset = true;
      }
    }

    const pageStats = database.prepare("PRAGMA page_count").get();
    const pageSize = database.prepare("PRAGMA page_size").get();
    console.log(JSON.stringify({
      event: "full_scan_benchmark_summary",
      mode: "synthetic-rate-limited-network-with-real-in-memory-sqlite",
      timeframe: TIMEFRAME,
      contractCount: CONTRACT_COUNT,
      workers: WORKERS,
      requestSpacingMs: REQUEST_SPACINGS_MS,
      simulatedNetworkLatencyMs: NETWORK_LATENCY_MS,
      seededHistoryCandlesPerSymbol: SEEDED_HISTORY_CANDLES,
      missingHistoryCandlesPerSymbol: 2323 - SEEDED_HISTORY_CANDLES,
      seedElapsedMs,
      sqliteDatabaseBytes: Number(pageStats.page_count) * Number(pageSize.page_size),
      results
    }, null, 2));
  } finally {
    database.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
