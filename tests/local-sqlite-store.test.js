import test from "node:test";
import assert from "node:assert/strict";
import { createLocalSqliteStore, LOCAL_STORE_LIMITS } from "../src/local-sqlite-store.js";

function fakeConnection() {
  return {
    executed: [], queries: [], sets: [], events: [],
    async execute(statement) { this.executed.push(statement); },
    async query(statement, values) {
      this.queries.push({ statement, values });
      return { values: [] };
    },
    async run(statement, values) { return { changes: { changes: 1 } }; },
    async executeSet(set, transaction) {
      this.sets.push({ set, transaction });
      return { changes: { changes: set.length } };
    },
    async beginTransaction() { this.events.push("begin"); },
    async commitTransaction() { this.events.push("commit"); },
    async rollbackTransaction() { this.events.push("rollback"); }
  };
}

function candle(symbol, openTime, interval = 900000, index = 0) {
  const start = Date.parse(openTime);
  return {
    symbol,
    open_time: new Date(start).toISOString(),
    close_time: new Date(start + interval).toISOString(),
    open_price: 100 + index,
    high_price: 105 + index,
    low_price: 95 + index,
    close_price: 102 + index,
    volume: 10,
    amount: 1000
  };
}

function harsiRow(current) {
  return {
    symbol: current.symbol, open_time: current.open_time, close_time: current.close_time,
    rsi_open: 50, rsi_high: 55, rsi_low: 45, rsi_close: 52,
    ha_open: 50, ha_high: 55, ha_low: 45, ha_close: 52,
    scan_match: null, calculation_version: "test"
  };
}

test("SQLite history limit is 2323 candles for HARSI warmup and retention", async () => {
  assert.equal(LOCAL_STORE_LIMITS.historyCandles, 2323);
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();

  await store.getHistoricalCandlesBatch(
    ["BTC_USDT"], "2026-12-03T00:00:00.000Z", 9999, "Min15"
  );
  assert.equal(db.queries.at(-1).values.at(-1), 2323);

  await store.beginScanTransaction();
  await store.commitScan({
    timeframes: ["Min15"],
    refreshEntries: [],
    serverNowIso: "2026-12-03T00:00:00.000Z"
  });
  const cleanup = db.sets.flatMap(({ set }) => set)
    .find(({ statement }) => /DELETE FROM mexc_futures_ohlcv_15m/.test(statement));
  assert.match(cleanup.statement, /OFFSET 2322/);
  assert.match(cleanup.statement, /AS MATERIALIZED/);
  assert.match(cleanup.statement, /SELECT DISTINCT symbol/);
});

test("scan batches write directly inside one open SQLite transaction", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  const indexMigrationSql = db.executed.join("\n");
  for (const indexName of [
    "idx_local_ohlcv_symbol_time",
    "idx_local_ohlcv_5m_symbol_time",
    "idx_local_ohlcv_1h_symbol_time",
    "idx_local_ohlcv_4h_symbol_time"
  ]) assert.match(indexMigrationSql, new RegExp(`DROP INDEX IF EXISTS ${indexName}`));
  assert.doesNotMatch(indexMigrationSql, /CREATE INDEX IF NOT EXISTS idx_local_ohlcv/);
  await store.beginScanTransaction();
  const current = candle("BTC_USDT", "2026-11-24T00:00:00.000Z");
  const historical = candle("BTC_USDT", "2026-11-23T23:45:00.000Z");
  await store.persistCurrentBatch([{
    contract: { symbol: "BTC_USDT" },
    historicalCandles: [historical],
    current,
    currentHarsi: harsiRow(current)
  }], "Min15");

  assert.deepEqual(db.events, ["begin"]);
  assert.equal(db.sets.length, 1);
  assert.equal(db.sets[0].transaction, false, "batch must join the already-open transaction");
  const sql = db.sets[0].set.map((operation) => operation.statement).join("\n");
  assert.match(sql, /mexc_futures_ohlcv_15m/);
  assert.match(sql, /mexc_harsi_results_15m/);
  assert.doesNotMatch(sql, /mexc_daily_vwap/, "VWAP must not be written with per-symbol candle batches");
  assert.equal(db.sets[0].set.length, 3);

  const persistedCount = await store.persistDailyVwapBatch([{
    symbol: "BTC_USDT",
    utc_date: "2026-11-24",
    vwap_daily: 1.2,
    daily_candle_count: 20
  }]);
  assert.equal(persistedCount, 1);
  assert.equal(db.sets.length, 2);
  assert.equal(db.sets[1].transaction, false, "VWAP batch must join the same open scan transaction");
  const vwapSql = db.sets[1].set.map((operation) => operation.statement).join("\n");
  assert.match(vwapSql, /INSERT INTO mexc_daily_vwap/);
  assert.deepEqual(db.sets[1].set[0].values, ["BTC_USDT", "2026-11-24", 1.2, 20]);
  await store.rollbackScanTransaction();
  assert.deepEqual(db.events, ["begin", "rollback"]);
});

test("Min5 candle batches defer HARSI persistence and never write daily VWAP", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const current = candle("BTC_USDT", "2026-11-24T00:00:00.000Z");
  await store.persistCurrentBatch([{
    current, currentHarsi: null,
    currentVwap: { utc_date: "2026-11-24", vwap_daily: 1.2, daily_candle_count: 20 }
  }], "Min5");
  const candleSql = db.sets[0].set.map((operation) => operation.statement).join("\\n");
  assert.match(candleSql, /mexc_futures_ohlcv_5m/);
  assert.doesNotMatch(candleSql, /mexc_harsi_results_5m/);
  assert.doesNotMatch(candleSql, /mexc_daily_vwap/);

  const persistedCount = await store.persistHarsiBatch([harsiRow(current)], "Min5");
  assert.equal(persistedCount, 1);
  assert.equal(db.sets.length, 2);
  assert.equal(db.sets[1].transaction, false, "deferred HARSI must join the scan-wide transaction");
  const harsiSql = db.sets[1].set.map((operation) => operation.statement).join("\\n");
  assert.match(harsiSql, /mexc_harsi_results_5m/);
  assert.doesNotMatch(harsiSql, /mexc_daily_vwap/);

  await store.commitScan({
    timeframes: ["Min5"],
    serverNowIso: "2026-11-24T00:01:00.000Z",
    refreshEntries: [{ timeframe: "Min5", candleCloseTime: current.close_time }]
  });
  const allSql = db.sets.flatMap((batch) => batch.set).map((operation) => operation.statement).join("\\n");
  assert.match(allSql, /DELETE FROM mexc_daily_vwap/);
  assert.doesNotMatch(allSql, /INSERT INTO mexc_daily_vwap/);
  assert.deepEqual(db.events, ["begin", "commit"]);
});

test("scan can abort during finalization before the SQLite COMMIT boundary", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const controller = new AbortController();
  const stages = [];
  let beforeCommitCalled = false;

  await assert.rejects(
    store.commitScan({
      timeframes: ["Min15"],
      serverNowIso: "2026-11-24T00:01:00.000Z",
      refreshEntries: [{ timeframe: "Min15", candleCloseTime: "2026-11-24T00:15:00.000Z" }]
    }, controller.signal, {
      onStage(stage) {
        stages.push(stage);
        controller.abort();
      },
      onBeforeCommit() {
        beforeCommitCalled = true;
      }
    }),
    { name: "AbortError" }
  );

  assert.deepEqual(stages, ["پاک‌سازی نتایج HARSI"]);
  assert.equal(beforeCommitCalled, false);
  assert.deepEqual(db.events, ["begin"]);
  await store.rollbackScanTransaction();
  assert.deepEqual(db.events, ["begin", "rollback"]);
});

test("onBeforeCommit fires only after every cancellable finalization stage", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const events = [];

  await store.commitScan({
    timeframes: ["Min15"],
    serverNowIso: "2026-11-24T00:01:00.000Z",
    refreshEntries: [{ timeframe: "Min15", candleCloseTime: "2026-11-24T00:15:00.000Z" }]
  }, undefined, {
    onStage(stage) { events.push(stage); },
    onBeforeCommit() { events.push("COMMIT boundary"); }
  });

  assert.deepEqual(events, [
    "پاک‌سازی نتایج HARSI",
    "پاک‌سازی تاریخچه کندل‌ها",
    "پاک‌سازی تاریخچه VWAP روزانه",
    "ذخیره زمان‌های به‌روزرسانی",
    "COMMIT boundary"
  ]);
  assert.deepEqual(db.events, ["begin", "commit"]);
});

test("final cleanup and refresh metadata commit the scan transaction exactly once", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const current = candle("BTC_USDT", "2026-11-24T00:00:00.000Z");
  await store.persistCurrentBatch([{
    current, currentHarsi: harsiRow(current), currentVwap: { vwap_daily: 1.2, daily_candle_count: 20 }
  }], "Min15");
  const result = await store.commitScan({
    timeframes: ["Min15"],
    serverNowIso: "2026-11-24T00:01:00.000Z",
    refreshEntries: [{ timeframe: "Min15", candleCloseTime: current.close_time }]
  });

  assert.deepEqual(db.events, ["begin", "commit"]);
  assert.equal(db.sets.length, 5, "initial batch plus four separately timed finalization stages");
  assert.ok(db.sets.every((batch) => batch.transaction === false));
  const harsiCleanupSql = db.sets[1].set.map((operation) => operation.statement).join("\n");
  const candleCleanupSql = db.sets[2].set.map((operation) => operation.statement).join("\n");
  const vwapCleanup = db.sets[3].set;
  const refreshSql = db.sets[4].set.map((operation) => operation.statement).join("\n");
  assert.match(harsiCleanupSql, /DELETE FROM mexc_harsi_results_15m/);
  assert.match(candleCleanupSql, /DELETE FROM mexc_futures_ohlcv_15m/);
  assert.match(vwapCleanup[0].statement, /DELETE FROM mexc_daily_vwap WHERE utc_date < \?/);
  assert.deepEqual(vwapCleanup[0].values, ["2026-11-17"]);
  assert.match(refreshSql, /mexc_timeframe_refresh_state/);
  assert.deepEqual(result.timeframes, ["Min15"]);
  assert.ok(result.timingMetrics);
  for (const key of [
    "harsiCleanupMs",
    "candleCleanupMs",
    "dailyVwapCleanupMs",
    "refreshStateWriteMs",
    "sqliteCommitMs",
    "totalFinalizationMs",
    "scanTransactionOpenMs"
  ]) {
    assert.equal(typeof result.timingMetrics[key], "number", key);
    assert.ok(result.timingMetrics[key] >= 0, key);
  }
  assert.ok(result.timingMetrics.scanTransactionOpenMs >= result.timingMetrics.sqliteCommitMs);
});

test("Min60 batch persists rolling 4h rows in the same open transaction", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const start = Date.parse("2026-11-24T00:00:00.000Z");
  const rollingCandles = Array.from({ length: 8 }, (_, index) =>
    candle("BTC_USDT", new Date(start + index * 3600000).toISOString(), 3600000, index)
  );
  const current = rollingCandles.at(-1);
  const secondRollingCandles = rollingCandles.map((row) => ({ ...row, symbol: "ETH_USDT" }));
  const secondCurrent = secondRollingCandles.at(-1);
  await store.persistCurrentBatch([
    { current, currentHarsi: harsiRow(current) },
    { current: secondCurrent, currentHarsi: harsiRow(secondCurrent) }
  ], "Min60");

  const hourlyBatchSql = db.sets[0].set.map((operation) => operation.statement).join("\n");
  assert.doesNotMatch(hourlyBatchSql, /mexc_futures_ohlcv_4h/,
    "per-symbol 1h persistence must not calculate or write 4h rows");

  const aggregate = (symbol, candles, offset) => {
    const group = candles.slice(offset, offset + 4);
    return {
      symbol,
      open_time: group[0].open_time,
      close_time: group[3].close_time,
      open_price: group[0].open_price,
      high_price: Math.max(...group.map((row) => row.high_price)),
      low_price: Math.min(...group.map((row) => row.low_price)),
      close_price: group[3].close_price,
      volume: group.reduce((sum, row) => sum + row.volume, 0),
      amount: group.reduce((sum, row) => sum + row.amount, 0)
    };
  };
  const rows = [
    aggregate("BTC_USDT", rollingCandles, 0),
    aggregate("BTC_USDT", rollingCandles, 4),
    aggregate("ETH_USDT", secondRollingCandles, 0),
    aggregate("ETH_USDT", secondRollingCandles, 4)
  ];
  const persistedCount = await store.persistRollingFourHourBatch(
    rows, ["BTC_USDT", "ETH_USDT"]
  );
  assert.equal(persistedCount, 4);
  const operations = db.sets[1].set;
  const deletes = operations.filter((operation) => /DELETE FROM mexc_futures_ohlcv_4h/.test(operation.statement));
  assert.equal(deletes.length, 1, "one grouped delete is issued for the whole deferred batch");
  assert.match(deletes[0].statement, /WHERE symbol IN \(\?, \?\)/);
  assert.deepEqual(deletes[0].values, ["BTC_USDT", "ETH_USDT"]);
  const sql = operations.map((operation) => operation.statement).join("\n");
  assert.match(sql, /INSERT INTO mexc_futures_ohlcv_4h/);
  assert.equal(db.sets[1].transaction, false);
  await store.rollbackScanTransaction();
});

test("saved daily VWAP is joined to Min15 and Min5 results, but not Min60", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();

  await store.getLatestHarsiResults(100, "Min15", "2026-11-24");
  assert.match(db.queries.at(-1).statement, /LEFT JOIN mexc_daily_vwap/);
  assert.deepEqual(db.queries.at(-1).values, ["2026-11-24", 100]);

  await store.getLatestHarsiResults(100, "Min60", "2026-11-24");
  assert.doesNotMatch(db.queries.at(-1).statement, /mexc_daily_vwap/);
  assert.deepEqual(db.queries.at(-1).values, [100]);

  await store.getLatestHarsiResults(100, "Min5", "2026-11-24");
  assert.match(db.queries.at(-1).statement, /LEFT JOIN mexc_daily_vwap/);
  assert.deepEqual(db.queries.at(-1).values, ["2026-11-24", 100]);

  const latestResultsSql = db.queries.at(-1).statement;
  assert.match(latestResultsSql, /MAX\(open_time\) AS latest_open_time/);
  assert.match(latestResultsSql, /GROUP BY symbol/);
  assert.match(latestResultsSql, /latest_key\.latest_open_time = latest\.open_time/);
  assert.doesNotMatch(latestResultsSql, /ROW_NUMBER\(\) OVER/);
});

test("saved 4h results do not join daily VWAP", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();

  await store.getLatestFourHourResults(100);
  assert.doesNotMatch(db.queries.at(-1).statement, /mexc_daily_vwap/);
  assert.deepEqual(db.queries.at(-1).values, [100]);
});

test("commitScan rejects when a scan transaction was not started", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await assert.rejects(store.commitScan({ timeframes: [] }), /No active scan transaction/);
  assert.equal(db.events.length, 0);
});

test("real SQLite rolls back earlier 25-item batch writes when a later operation fails", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "harsi-open-tx-"));
  const filename = path.join(directory, "scanner.sqlite");
  const database = new DatabaseSync(filename);
  const connection = {
    async execute(statement) { database.exec(statement); },
    async query(statement, values = []) { return { values: database.prepare(statement).all(...values) }; },
    async run(statement, values = []) {
      const result = database.prepare(statement).run(...values);
      return { changes: { changes: Number(result.changes) } };
    },
    async executeSet(operations, transaction) {
      if (transaction) database.exec("BEGIN");
      try {
        for (const operation of operations) database.prepare(operation.statement).run(...(operation.values || []));
        if (transaction) database.exec("COMMIT");
        return { changes: { changes: operations.length } };
      } catch (error) {
        if (transaction) database.exec("ROLLBACK");
        throw error;
      }
    },
    async beginTransaction() { database.exec("BEGIN"); },
    async commitTransaction() { database.exec("COMMIT"); },
    async rollbackTransaction() { database.exec("ROLLBACK"); }
  };
  t.after(async () => {
    try { database.close(); } catch {}
    await fs.rm(directory, { recursive: true, force: true });
  });
  const store = createLocalSqliteStore(connection);
  await store.initialize();

  const baseline = candle("BTC_USDT", "2026-11-24T00:00:00.000Z", 3600000);
  await store.upsertCandles([baseline], "Min60");
  await connection.run(
    `INSERT INTO mexc_futures_ohlcv_4h
      (symbol, open_time, close_time, open_price, high_price, low_price,
       close_price, volume, amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ["BTC_USDT", "2026-11-23T20:00:00.000Z", "2026-11-24T00:00:00.000Z", 90, 95, 85, 92, 40, 3600]
  );

  const start = Date.parse("2026-11-25T00:00:00.000Z");
  const previousCandles = Array.from({ length: 7 }, (_, index) =>
    candle("BTC_USDT", new Date(start + index * 3600000).toISOString(), 3600000, index)
  );
  const current = candle("BTC_USDT", new Date(start + 7 * 3600000).toISOString(), 3600000, 7);
  const item = {
    current, previousCandles, currentHarsi: harsiRow(current),
    currentVwap: { vwap_daily: 103.5, daily_candle_count: 8 }
  };

  await store.beginScanTransaction();
  await store.persistCurrentBatch([item], "Min60");
  await connection.execute(`CREATE TRIGGER force_4h_insert_failure
    BEFORE INSERT ON mexc_futures_ohlcv_4h
    BEGIN SELECT RAISE(ABORT, 'forced 4h insert failure'); END;`);
  // The trigger is installed on the same connection while the transaction is open.
  // Force the deferred 4h batch to fail after the 1h candle/HARSI writes have run.
  await store.persistCurrentBatch([item], "Min60");
  await assert.rejects(
    store.persistRollingFourHourBatch([{
      symbol: "FAIL_USDT",
      open_time: "2026-11-25T00:00:00.000Z",
      close_time: "2026-11-25T04:00:00.000Z",
      open_price: 100, high_price: 105, low_price: 95,
      close_price: 103, volume: 40, amount: 4000
    }], ["FAIL_USDT"]),
    /forced 4h insert failure/
  );
  await store.rollbackScanTransaction();

  const count = async (table) => Number((await connection.query(`SELECT COUNT(*) AS count FROM ${table}`)).values[0].count);
  assert.equal(await count("mexc_futures_ohlcv_1h"), 1);
  assert.equal(await count("mexc_harsi_results_1h"), 0);
  assert.equal(await count("mexc_daily_vwap"), 0);
  assert.equal(await count("mexc_futures_ohlcv_4h"), 1);
  assert.equal((await connection.query("SELECT symbol FROM mexc_futures_ohlcv_1h")).values[0].symbol, "BTC_USDT");
});


test("persistCurrentBatch flushes SQLite operations in bounded 500-entry chunks", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();

  const start = Date.parse("2026-11-24T00:00:00.000Z");
  const historicalCandles = Array.from({ length: 501 }, (_, index) =>
    candle("BTC_USDT", new Date(start - (501 - index) * 900000).toISOString(), 900000, index)
  );
  const current = candle("BTC_USDT", new Date(start).toISOString());
  await store.persistCurrentBatch([{
    current,
    historicalCandles,
    currentHarsi: harsiRow(current)
  }], "Min15");

  assert.deepEqual(db.sets.map(({ set }) => set.length), [500, 3]);
  assert.ok(db.sets.every(({ transaction }) => transaction === false));
  assert.deepEqual(db.events, ["begin"]);
  await store.rollbackScanTransaction();
  assert.deepEqual(db.events, ["begin", "rollback"]);
});


test("Min60 final retention computes one cutoff per symbol and keeps exactly 2323 candles", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(":memory:");
  const connection = {
    async execute(statement) { database.exec(statement); },
    async query(statement, values = []) {
      return { values: database.prepare(statement).all(...values) };
    },
    async run(statement, values = []) {
      const result = database.prepare(statement).run(...values);
      return { changes: { changes: Number(result.changes) } };
    },
    async executeSet(operations, transaction) {
      if (transaction) database.exec("BEGIN");
      try {
        for (const operation of operations) {
          database.prepare(operation.statement).run(...(operation.values || []));
        }
        if (transaction) database.exec("COMMIT");
        return { changes: { changes: operations.length } };
      } catch (error) {
        if (transaction) database.exec("ROLLBACK");
        throw error;
      }
    },
    async beginTransaction() { database.exec("BEGIN"); },
    async commitTransaction() { database.exec("COMMIT"); },
    async rollbackTransaction() { database.exec("ROLLBACK"); }
  };
  t.after(() => database.close());

  const store = createLocalSqliteStore(connection);
  await store.initialize();
  const insert = database.prepare(`INSERT INTO mexc_futures_ohlcv_1h
    (symbol, open_time, close_time, open_price, high_price, low_price, close_price, volume, amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const symbols = ["BTC_USDT", "ONE_USDT"];
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  database.exec("BEGIN");
  for (const symbol of symbols) {
    for (let index = 0; index < 2326; index += 1) {
      const openTime = new Date(base + index * 3600000).toISOString();
      const closeTime = new Date(base + (index + 1) * 3600000).toISOString();
      insert.run(symbol, openTime, closeTime, index, index + 2, index - 1, index + 1, 10, 100);
    }
  }
  database.exec("COMMIT");

  await store.beginScanTransaction();
  await store.commitScan({
    timeframes: ["Min60"],
    refreshEntries: [],
    serverNowIso: "2026-02-01T00:00:00.000Z"
  });

  for (const symbol of symbols) {
    const rows = database.prepare(
      "SELECT open_time FROM mexc_futures_ohlcv_1h WHERE symbol = ? ORDER BY open_time"
    ).all(symbol);
    assert.equal(rows.length, 2323);
    assert.equal(rows[0].open_time, new Date(base + 3 * 3600000).toISOString());
    assert.equal(rows.at(-1).open_time, new Date(base + 2325 * 3600000).toISOString());
  }
});


test("Min15 final retention computes one cutoff per symbol and keeps exactly 2323 candles", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(":memory:");
  const connection = {
    async execute(statement) { database.exec(statement); },
    async query(statement, values = []) {
      return { values: database.prepare(statement).all(...values) };
    },
    async run(statement, values = []) {
      const result = database.prepare(statement).run(...values);
      return { changes: { changes: Number(result.changes) } };
    },
    async executeSet(operations, transaction) {
      if (transaction) database.exec("BEGIN");
      try {
        for (const operation of operations) {
          database.prepare(operation.statement).run(...(operation.values || []));
        }
        if (transaction) database.exec("COMMIT");
        return { changes: { changes: operations.length } };
      } catch (error) {
        if (transaction) database.exec("ROLLBACK");
        throw error;
      }
    },
    async beginTransaction() { database.exec("BEGIN"); },
    async commitTransaction() { database.exec("COMMIT"); },
    async rollbackTransaction() { database.exec("ROLLBACK"); }
  };
  t.after(() => database.close());

  const store = createLocalSqliteStore(connection);
  await store.initialize();
  const insert = database.prepare(`INSERT INTO mexc_futures_ohlcv_15m
    (symbol, open_time, close_time, open_price, high_price, low_price, close_price, volume, amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const symbols = ["BTC_USDT", "ONE_USDT"];
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  database.exec("BEGIN");
  for (const symbol of symbols) {
    for (let index = 0; index < 2326; index += 1) {
      const openTime = new Date(base + index * 900000).toISOString();
      const closeTime = new Date(base + (index + 1) * 900000).toISOString();
      insert.run(symbol, openTime, closeTime, index, index + 2, index - 1, index + 1, 10, 100);
    }
  }
  database.exec("COMMIT");

  await store.beginScanTransaction();
  await store.commitScan({
    timeframes: ["Min15"],
    refreshEntries: [],
    serverNowIso: "2026-02-01T00:00:00.000Z"
  });

  for (const symbol of symbols) {
    const rows = database.prepare(
      "SELECT open_time FROM mexc_futures_ohlcv_15m WHERE symbol = ? ORDER BY open_time"
    ).all(symbol);
    assert.equal(rows.length, 2323);
    assert.equal(rows[0].open_time, new Date(base + 3 * 900000).toISOString());
    assert.equal(rows.at(-1).open_time, new Date(base + 2325 * 900000).toISOString());
  }
});

test("batched history reads return each symbol's latest 2323 candles in chronological order", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(":memory:");
  const connection = {
    async execute(statement) { database.exec(statement); },
    async query(statement, values = []) {
      return { values: database.prepare(statement).all(...values) };
    },
    async run(statement, values = []) {
      const result = database.prepare(statement).run(...values);
      return { changes: { changes: Number(result.changes) } };
    },
    async executeSet(operations, transaction) {
      if (transaction) database.exec("BEGIN");
      try {
        for (const operation of operations) database.prepare(operation.statement).run(...(operation.values || []));
        if (transaction) database.exec("COMMIT");
        return { changes: { changes: operations.length } };
      } catch (error) {
        if (transaction) database.exec("ROLLBACK");
        throw error;
      }
    },
    async beginTransaction() { database.exec("BEGIN"); },
    async commitTransaction() { database.exec("COMMIT"); },
    async rollbackTransaction() { database.exec("ROLLBACK"); }
  };
  t.after(() => database.close());

  const store = createLocalSqliteStore(connection);
  await store.initialize();
  const insert = database.prepare(`INSERT INTO mexc_futures_ohlcv_1h
    (symbol, open_time, close_time, open_price, high_price, low_price, close_price, volume, amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const symbols = ["BTC_USDT", "ETH_USDT", "ONE_USDT"];
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  database.exec("BEGIN");
  for (const symbol of symbols) {
    for (let index = 0; index < 2326; index += 1) {
      const openTime = new Date(base + index * 3600000).toISOString();
      const closeTime = new Date(base + (index + 1) * 3600000).toISOString();
      insert.run(symbol, openTime, closeTime, index, index + 2, index - 1, index + 1, 10, 100);
    }
  }
  database.exec("COMMIT");

  const beforeOpenTime = new Date(base + 2325 * 3600000).toISOString();
  const histories = await store.getHistoricalCandlesBatch(
    symbols, beforeOpenTime, 2323, "Min60"
  );

  for (const symbol of symbols) {
    assert.equal(histories[symbol].length, 2323);
    assert.equal(histories[symbol][0].open_time, new Date(base + 2 * 3600000).toISOString());
    assert.equal(histories[symbol].at(-1).open_time, new Date(base + 2324 * 3600000).toISOString());
    assert.deepEqual(
      histories[symbol].map((row) => row.open_time),
      [...histories[symbol]].map((row) => row.open_time).sort()
    );
    assert.ok(histories[symbol].every((row) => row.open_time < beforeOpenTime));
  }

  const query = database.prepare(`EXPLAIN QUERY PLAN
    SELECT symbol, open_time, close_time, open_price, high_price, low_price, close_price, volume, amount
    FROM mexc_futures_ohlcv_1h
    WHERE symbol = ? AND open_time < ?
    ORDER BY open_time DESC LIMIT ?`);
  const plan = query.all("BTC_USDT", beforeOpenTime, 2323).map((row) => row.detail).join("\\n");
  assert.match(plan, /SEARCH .* USING INDEX/);
});


test("Min5 final retention computes one cutoff per symbol and keeps exactly 2323 candles", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(":memory:");
  const connection = {
    async execute(statement) { database.exec(statement); },
    async query(statement, values = []) {
      return { values: database.prepare(statement).all(...values) };
    },
    async run(statement, values = []) {
      const result = database.prepare(statement).run(...values);
      return { changes: { changes: Number(result.changes) } };
    },
    async executeSet(operations, transaction) {
      if (transaction) database.exec("BEGIN");
      try {
        for (const operation of operations) {
          database.prepare(operation.statement).run(...(operation.values || []));
        }
        if (transaction) database.exec("COMMIT");
        return { changes: { changes: operations.length } };
      } catch (error) {
        if (transaction) database.exec("ROLLBACK");
        throw error;
      }
    },
    async beginTransaction() { database.exec("BEGIN"); },
    async commitTransaction() { database.exec("COMMIT"); },
    async rollbackTransaction() { database.exec("ROLLBACK"); }
  };
  t.after(() => database.close());

  const store = createLocalSqliteStore(connection);
  await store.initialize();
  const insert = database.prepare(`INSERT INTO mexc_futures_ohlcv_5m
    (symbol, open_time, close_time, open_price, high_price, low_price, close_price, volume, amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const symbols = ["BTC_USDT", "ONE_USDT"];
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  database.exec("BEGIN");
  for (const symbol of symbols) {
    for (let index = 0; index < 2326; index += 1) {
      const openTime = new Date(base + index * 300000).toISOString();
      const closeTime = new Date(base + (index + 1) * 300000).toISOString();
      insert.run(symbol, openTime, closeTime, index, index + 2, index - 1, index + 1, 10, 100);
    }
  }
  database.exec("COMMIT");

  await store.beginScanTransaction();
  await store.commitScan({
    timeframes: ["Min5"],
    refreshEntries: [],
    serverNowIso: "2026-02-01T00:00:00.000Z"
  });

  for (const symbol of symbols) {
    const rows = database.prepare(
      "SELECT open_time FROM mexc_futures_ohlcv_5m WHERE symbol = ? ORDER BY open_time"
    ).all(symbol);
    assert.equal(rows.length, 2323);
    assert.equal(rows[0].open_time, new Date(base + 3 * 300000).toISOString());
    assert.equal(rows.at(-1).open_time, new Date(base + 2325 * 300000).toISOString());
  }
});

test("batched history reads return each symbol's latest 2323 candles in chronological order", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(":memory:");
  const connection = {
    async execute(statement) { database.exec(statement); },
    async query(statement, values = []) {
      return { values: database.prepare(statement).all(...values) };
    },
    async run(statement, values = []) {
      const result = database.prepare(statement).run(...values);
      return { changes: { changes: Number(result.changes) } };
    },
    async executeSet(operations, transaction) {
      if (transaction) database.exec("BEGIN");
      try {
        for (const operation of operations) database.prepare(operation.statement).run(...(operation.values || []));
        if (transaction) database.exec("COMMIT");
        return { changes: { changes: operations.length } };
      } catch (error) {
        if (transaction) database.exec("ROLLBACK");
        throw error;
      }
    },
    async beginTransaction() { database.exec("BEGIN"); },
    async commitTransaction() { database.exec("COMMIT"); },
    async rollbackTransaction() { database.exec("ROLLBACK"); }
  };
  t.after(() => database.close());

  const store = createLocalSqliteStore(connection);
  await store.initialize();
  const insert = database.prepare(`INSERT INTO mexc_futures_ohlcv_1h
    (symbol, open_time, close_time, open_price, high_price, low_price, close_price, volume, amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const symbols = ["BTC_USDT", "ETH_USDT", "ONE_USDT"];
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  database.exec("BEGIN");
  for (const symbol of symbols) {
    for (let index = 0; index < 2326; index += 1) {
      const openTime = new Date(base + index * 3600000).toISOString();
      const closeTime = new Date(base + (index + 1) * 3600000).toISOString();
      insert.run(symbol, openTime, closeTime, index, index + 2, index - 1, index + 1, 10, 100);
    }
  }
  database.exec("COMMIT");

  const beforeOpenTime = new Date(base + 2325 * 3600000).toISOString();
  const histories = await store.getHistoricalCandlesBatch(
    symbols, beforeOpenTime, 2323, "Min60"
  );

  for (const symbol of symbols) {
    assert.equal(histories[symbol].length, 2323);
    assert.equal(histories[symbol][0].open_time, new Date(base + 2 * 3600000).toISOString());
    assert.equal(histories[symbol].at(-1).open_time, new Date(base + 2324 * 3600000).toISOString());
    assert.deepEqual(
      histories[symbol].map((row) => row.open_time),
      [...histories[symbol]].map((row) => row.open_time).sort()
    );
    assert.ok(histories[symbol].every((row) => row.open_time < beforeOpenTime));
  }

  const query = database.prepare(`EXPLAIN QUERY PLAN
    SELECT symbol, open_time, close_time, open_price, high_price, low_price, close_price, volume, amount
    FROM mexc_futures_ohlcv_1h
    WHERE symbol = ? AND open_time < ?
    ORDER BY open_time DESC LIMIT ?`);
  const plan = query.all("BTC_USDT", beforeOpenTime, 2323).map((row) => row.detail).join("\\n");
  assert.match(plan, /SEARCH .* USING INDEX/);
});


test("Min5 batched history uses bounded primary-key scans and preserves 2323 chronological candles", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(":memory:");
  const connection = {
    async execute(statement) { database.exec(statement); },
    async query(statement, values = []) {
      return { values: database.prepare(statement).all(...values) };
    },
    async run(statement, values = []) {
      const result = database.prepare(statement).run(...values);
      return { changes: { changes: Number(result.changes) } };
    },
    async executeSet(operations, transaction) {
      if (transaction) database.exec("BEGIN");
      try {
        for (const operation of operations) database.prepare(operation.statement).run(...(operation.values || []));
        if (transaction) database.exec("COMMIT");
        return { changes: { changes: operations.length } };
      } catch (error) {
        if (transaction) database.exec("ROLLBACK");
        throw error;
      }
    },
    async beginTransaction() { database.exec("BEGIN"); },
    async commitTransaction() { database.exec("COMMIT"); },
    async rollbackTransaction() { database.exec("ROLLBACK"); }
  };
  t.after(() => database.close());

  const store = createLocalSqliteStore(connection);
  await store.initialize();
  const insert = database.prepare(`INSERT INTO mexc_futures_ohlcv_5m
    (symbol, open_time, close_time, open_price, high_price, low_price, close_price, volume, amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const symbols = ["BTC_USDT", "ETH_USDT", "ONE_USDT"];
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  database.exec("BEGIN");
  for (const symbol of symbols) {
    for (let index = 0; index < 2326; index += 1) {
      const openTime = new Date(base + index * 300000).toISOString();
      const closeTime = new Date(base + (index + 1) * 300000).toISOString();
      insert.run(symbol, openTime, closeTime, index, index + 2, index - 1, index + 1, 10, 100);
    }
  }
  database.exec("COMMIT");

  const beforeOpenTime = new Date(base + 2325 * 300000).toISOString();
  const histories = await store.getHistoricalCandlesBatch(
    symbols, beforeOpenTime, 2323, "Min5"
  );

  for (const symbol of symbols) {
    assert.equal(histories[symbol].length, 2323);
    assert.equal(histories[symbol][0].open_time, new Date(base + 2 * 300000).toISOString());
    assert.equal(histories[symbol].at(-1).open_time, new Date(base + 2324 * 300000).toISOString());
    assert.deepEqual(
      histories[symbol].map((row) => row.open_time),
      [...histories[symbol]].map((row) => row.open_time).sort()
    );
    assert.ok(histories[symbol].every((row) => row.open_time < beforeOpenTime));
  }

  const query = database.prepare(`EXPLAIN QUERY PLAN
    SELECT symbol, open_time, close_time, open_price, high_price, low_price, close_price, volume, amount
    FROM mexc_futures_ohlcv_5m
    WHERE symbol = ? AND open_time < ?
    ORDER BY open_time DESC LIMIT ?`);
  const plan = query.all("BTC_USDT", beforeOpenTime, 2323).map((row) => row.detail).join("\\n");
  assert.match(plan, /SEARCH .* USING INDEX/);
});


test("real SQLite replaces stale 4h rows with exactly two fresh rolling aggregates", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(":memory:");
  const connection = {
    async execute(statement) { database.exec(statement); },
    async query(statement, values = []) {
      return { values: database.prepare(statement).all(...values) };
    },
    async run(statement, values = []) {
      const result = database.prepare(statement).run(...values);
      return { changes: { changes: Number(result.changes) } };
    },
    async executeSet(operations, transaction) {
      if (transaction) database.exec("BEGIN");
      try {
        for (const operation of operations) {
          database.prepare(operation.statement).run(...(operation.values || []));
        }
        if (transaction) database.exec("COMMIT");
        return { changes: { changes: operations.length } };
      } catch (error) {
        if (transaction) database.exec("ROLLBACK");
        throw error;
      }
    },
    async beginTransaction() { database.exec("BEGIN"); },
    async commitTransaction() { database.exec("COMMIT"); },
    async rollbackTransaction() { database.exec("ROLLBACK"); }
  };
  t.after(() => database.close());

  const store = createLocalSqliteStore(connection);
  await store.initialize();
  const insert4h = database.prepare(`INSERT INTO mexc_futures_ohlcv_4h
    (symbol, open_time, close_time, open_price, high_price, low_price,
     close_price, volume, amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insert4h.run("BTC_USDT", "2026-11-23T12:00:00.000Z", "2026-11-23T16:00:00.000Z", 80, 90, 75, 85, 40, 3400);
  insert4h.run("BTC_USDT", "2026-11-23T16:00:00.000Z", "2026-11-23T20:00:00.000Z", 85, 95, 80, 90, 40, 3500);
  insert4h.run("ETH_USDT", "2026-11-23T12:00:00.000Z", "2026-11-23T16:00:00.000Z", 50, 55, 45, 52, 20, 1000);

  const start = Date.parse("2026-11-24T00:00:00.000Z");
  const rollingCandles = Array.from({ length: 8 }, (_, index) =>
    candle("BTC_USDT", new Date(start + index * 3600000).toISOString(), 3600000, index)
  );
  const current = rollingCandles.at(-1);

  await store.beginScanTransaction();
  await store.persistCurrentBatch([{
    current,
    currentHarsi: harsiRow(current)
  }], "Min60");
  const aggregate = (offset) => {
    const group = rollingCandles.slice(offset, offset + 4);
    return {
      symbol: "BTC_USDT",
      open_time: group[0].open_time,
      close_time: group[3].close_time,
      open_price: group[0].open_price,
      high_price: Math.max(...group.map((row) => row.high_price)),
      low_price: Math.min(...group.map((row) => row.low_price)),
      close_price: group[3].close_price,
      volume: group.reduce((sum, row) => sum + row.volume, 0),
      amount: group.reduce((sum, row) => sum + row.amount, 0)
    };
  };
  const aggregates = [aggregate(0), aggregate(4)];
  await store.persistRollingFourHourBatch(aggregates, ["BTC_USDT"]);
  await store.commitScan({
    timeframes: ["Min60"],
    refreshEntries: [],
    serverNowIso: "2026-11-25T00:00:00.000Z"
  });

  assert.equal(aggregates.length, 2);
  const btcRows = database.prepare(
    "SELECT * FROM mexc_futures_ohlcv_4h WHERE symbol = ? ORDER BY open_time"
  ).all("BTC_USDT");
  assert.equal(btcRows.length, 2, "old BTC 4h rows must be replaced, not retained");
  assert.deepEqual(btcRows.map((row) => row.open_time), [
    new Date(start).toISOString(),
    new Date(start + 4 * 3600000).toISOString()
  ]);
  assert.deepEqual(btcRows.map((row) => row.close_time), [
    new Date(start + 4 * 3600000).toISOString(),
    new Date(start + 8 * 3600000).toISOString()
  ]);
  assert.deepEqual(btcRows.map((row) => [
    row.open_price, row.high_price, row.low_price, row.close_price, row.volume, row.amount
  ]), [
    [100, 108, 95, 105, 40, 4000],
    [104, 112, 99, 109, 40, 4000]
  ]);

  const ethRows = database.prepare(
    "SELECT * FROM mexc_futures_ohlcv_4h WHERE symbol = ?"
  ).all("ETH_USDT");
  assert.equal(ethRows.length, 1, "other symbols must remain untouched");
  assert.equal(ethRows[0].open_time, "2026-11-23T12:00:00.000Z");
});


test("compact incremental HARSI state stores calculation state and only two filter candles", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  const schema = db.executed.join("\\n");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS mexc_incremental_harsi_state/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS mexc_daily_vwap_state/);

  await store.beginScanTransaction();
  const candles = [
    candle("BTC_USDT", "2026-12-05T22:00:00.000Z", 300000, 1),
    candle("BTC_USDT", "2026-12-05T22:05:00.000Z", 300000, 2)
  ];
  const state = {
    harsiState: {
      closeState: { previousValue: 102, previousAverageGain: 1, previousAverageLoss: 2, initialGainTotal: 0, initialLossTotal: 0 },
      highState: { previousValue: 105, previousAverageGain: 1, previousAverageLoss: 2, initialGainTotal: 0, initialLossTotal: 0 },
      lowState: { previousValue: 95, previousAverageGain: 1, previousAverageLoss: 2, initialGainTotal: 0, initialLossTotal: 0 },
      previousCloseRsi: 45,
      previousHaOpen: -1,
      previousHaClose: 2
    },
    processedCandles: 4800,
    calculationVersion: "jayrogers-pine-v4-length-210-smoothing-1"
  };
  const saved = await store.persistIncrementalHarsiStates([{
    symbol: "BTC_USDT",
    timeframe: "Min5",
    state,
    lastCandleOpenTime: candles[1].open_time,
    filterCandles: candles
  }]);
  assert.equal(saved, 1);
  const write = db.sets.at(-1).set[0];
  assert.match(write.statement, /INSERT INTO mexc_incremental_harsi_state/);
  assert.equal(write.values[0], "BTC_USDT");
  assert.equal(write.values[1], "Min5");
  assert.deepEqual(JSON.parse(write.values[2]), state);
  assert.equal(write.values[3], 4800);
  assert.deepEqual(JSON.parse(write.values[6]), candles);
  assert.equal(write.values[7], null);

  await store.persistIncrementalHarsiStates([{
    symbol: "BTC_USDT",
    timeframe: "Min120",
    state,
    lastCandleOpenTime: candles[1].open_time,
    filterCandles: candles,
    pendingHourlyCandle: candle("BTC_USDT", "2026-12-05T23:00:00.000Z", 3600000, 3)
  }]);
  const pendingWrite = db.sets.at(-1).set[0];
  assert.equal(pendingWrite.values[1], "Min120");
  assert.ok(JSON.parse(pendingWrite.values[7]).open_time);

  const vwapRows = await store.persistDailyVwapStateBatch([{
    symbol: "BTC_USDT",
    utc_date: "2026-12-05",
    vwap_daily: 102.5,
    daily_candle_count: 40,
    last_closed_candle_open_time: "2026-12-05T09:45:00.000Z"
  }]);
  assert.equal(vwapRows, 1);
  const vwapWrite = db.sets.at(-1).set[0];
  assert.match(vwapWrite.statement, /INSERT INTO mexc_daily_vwap_state/);
  assert.equal(vwapWrite.values[4], "2026-12-05T09:45:00.000Z");
  await store.rollbackScanTransaction();
  assert.deepEqual(db.events, ["begin", "rollback"]);
});

test("compact incremental HARSI state rejects unsupported timeframes and excess filter candles", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const state = {
    harsiState: {},
    processedCandles: 1,
    calculationVersion: "jayrogers-pine-v4-length-210-smoothing-1"
  };
  await assert.rejects(store.persistIncrementalHarsiStates([{
    symbol: "BTC_USDT", timeframe: "Min30", state,
    lastCandleOpenTime: null, filterCandles: []
  }]), /Invalid incremental HARSI state/);
  await assert.rejects(store.persistIncrementalHarsiStates([{
    symbol: "BTC_USDT", timeframe: "Min5", state,
    lastCandleOpenTime: null, filterCandles: [1, 2, 3]
  }]), /Invalid incremental HARSI state/);
  await store.rollbackScanTransaction();
});
