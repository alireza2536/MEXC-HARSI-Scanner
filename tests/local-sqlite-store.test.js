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

test("SQLite history limit is 4800 candles for HARSI warmup and retention", async () => {
  assert.equal(LOCAL_STORE_LIMITS.historyCandles, 4800);
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();

  await store.getHistoricalCandlesBatch(
    ["BTC_USDT"], "2026-12-03T00:00:00.000Z", 9999, "Min15"
  );
  assert.equal(db.queries.at(-1).values.at(-1), 4800);

  await store.beginScanTransaction();
  await store.commitScan({
    timeframes: ["Min15"],
    refreshEntries: [],
    serverNowIso: "2026-12-03T00:00:00.000Z"
  });
  const cleanup = db.sets.flatMap(({ set }) => set)
    .find(({ statement }) => /DELETE FROM mexc_futures_ohlcv_15m/.test(statement));
  assert.match(cleanup.statement, /OFFSET 4799/);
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
  assert.doesNotMatch(sql, /mexc_harsi_results_/);
  assert.doesNotMatch(sql, /mexc_daily_vwap/, "VWAP must not be written with per-symbol candle batches");
  assert.equal(db.sets[0].set.length, 2);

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

test("Min5 candle batches persist candles only and never write daily VWAP", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const current = candle("BTC_USDT", "2026-11-24T00:00:00.000Z");
  await store.persistCurrentBatch([{
    current, currentHarsi: harsiRow(current),
    currentVwap: { utc_date: "2026-11-24", vwap_daily: 1.2, daily_candle_count: 20 }
  }], "Min5");
  const candleSql = db.sets[0].set.map((operation) => operation.statement).join("\\n");
  assert.match(candleSql, /mexc_futures_ohlcv_5m/);
  assert.doesNotMatch(candleSql, /mexc_harsi_results_/);
  assert.doesNotMatch(candleSql, /mexc_daily_vwap/);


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

  assert.deepEqual(stages, ["پاک‌سازی تاریخچه کندل‌ها"]);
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
  assert.equal(db.sets.length, 4, "initial batch plus three separately timed finalization stages");
  assert.ok(db.sets.every((batch) => batch.transaction === false));
  const candleCleanupSql = db.sets[1].set.map((operation) => operation.statement).join("\n");
  const vwapCleanup = db.sets[2].set;
  const refreshSql = db.sets[3].set.map((operation) => operation.statement).join("\n");
  assert.match(candleCleanupSql, /DELETE FROM mexc_futures_ohlcv_15m/);
  assert.match(vwapCleanup[0].statement, /DELETE FROM mexc_daily_vwap_state WHERE utc_date < \\??/);
  assert.deepEqual(vwapCleanup[0].values, ["2026-11-17"]);
  assert.match(refreshSql, /mexc_timeframe_refresh_state/);
  assert.deepEqual(result.timeframes, ["Min15"]);
  assert.ok(result.timingMetrics);
  for (const key of [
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

test("Min240 batch persists direct 4h candles without a historical HARSI table", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const current = candle("BTC_USDT", "2026-11-24T00:00:00.000Z", 14400000, 0);
  await store.persistCurrentBatch([{
    current,
    currentHarsi: harsiRow(current)
  }], "Min240");

  const operations = db.sets.flatMap((entry) => entry.set);
  const sql = operations.map((operation) => operation.statement).join("\n");
  assert.match(sql, /INSERT INTO mexc_futures_ohlcv_4h/);
  assert.doesNotMatch(sql, /mexc_harsi_results_/);
  assert.doesNotMatch(sql, /mexc_futures_ohlcv_1h/);
  assert.equal(db.sets.every((entry) => entry.transaction === false), true);
  await store.rollbackScanTransaction();
});

test("latest HARSI display reads the shared 15m daily VWAP for all four price-filter timeframes", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();

  for (const timeframe of ["Min5", "Min15", "Min60", "Min240"]) {
    await store.getIncrementalHarsiResultsBatch(["BTC_USDT"], timeframe, "2026-11-24");
    const query = db.queries.at(-1);
    assert.match(query.statement, /mexc_incremental_harsi_state/);
    assert.match(query.statement, /mexc_price_filter_candles/);
    assert.match(query.statement, /LEFT JOIN mexc_daily_vwap/);
    assert.match(query.statement, /vwap\.vwap_daily AS vwap_daily/);
    assert.doesNotMatch(query.statement, /mexc_harsi_results_/);
    assert.deepEqual(query.values, ["2026-11-24", timeframe, "BTC_USDT"]);
  }
});

test("compact HARSI checkpoint supplies the displayed HARSI and price-filter values", async () => {
  const db = fakeConnection();
  const originalQuery = db.query.bind(db);
  db.query = async (statement, values) => {
    if (statement.includes("FROM mexc_incremental_harsi_state state")) {
      db.queries.push({ statement, values });
      return {
        values: [{
          symbol: "BTC_USDT",
          last_candle_open_time: "2026-11-24T00:00:00.000Z",
          state_json: JSON.stringify({
            harsiState: { previousHaClose: 12.75 }
          }),
          close_price: 102.5,
          previous_close_price: 101.25,
          vwap_daily: 99.5
        }]
      };
    }
    return originalQuery(statement, values);
  };
  const store = createLocalSqliteStore(db);
  await store.initialize();
  const rows = await store.getIncrementalHarsiResultsBatch(
    ["BTC_USDT"], "Min15", "2026-11-24"
  );
  assert.deepEqual(rows.BTC_USDT, {
    symbol: "BTC_USDT",
    timeframe: "Min15",
    candleOpenTime: "2026-11-24T00:00:00.000Z",
    haClose: 12.75,
    candleClose: 102.5,
    previousCandleClose: 101.25,
    vwapDaily: 99.5
  });
});

test("initialization drops legacy historical HARSI result tables", async (t) => {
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

  database.exec("CREATE TABLE mexc_harsi_results_15m (symbol TEXT, open_time TEXT)");
  database.exec("CREATE TABLE mexc_harsi_results_5m (symbol TEXT, open_time TEXT)");
  database.exec("CREATE TABLE mexc_harsi_results_1h (symbol TEXT, open_time TEXT)");
  database.exec("CREATE TABLE mexc_harsi_results_4h (symbol TEXT, open_time TEXT)");
  const store = createLocalSqliteStore(connection);
  await store.initialize();
  const legacyTables = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mexc_harsi_results_%'"
  ).all();
  assert.deepEqual(legacyTables, []);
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

  const baseline = candle("BTC_USDT", "2026-11-24T00:00:00.000Z", 14400000);
  await store.upsertCandles([baseline], "Min240");

  const current = candle("BTC_USDT", "2026-11-25T00:00:00.000Z", 14400000, 1);
  await store.beginScanTransaction();
  await connection.execute(`CREATE TRIGGER force_4h_insert_failure
    BEFORE INSERT ON mexc_futures_ohlcv_4h
    BEGIN SELECT RAISE(ABORT, 'forced 4h insert failure'); END;`);
  await assert.rejects(
    store.persistCurrentBatch([{
      current,
      currentHarsi: harsiRow(current)
    }], "Min240"),
    /forced 4h insert failure/
  );
  await store.rollbackScanTransaction();

  const count = async (table) => Number((await connection.query(`SELECT COUNT(*) AS count FROM ${table}`)).values[0].count);
  assert.equal(await count("mexc_futures_ohlcv_1h"), 0);
  assert.equal(await count("mexc_daily_vwap"), 0);
  assert.equal(await count("mexc_futures_ohlcv_4h"), 1);
  assert.equal((await connection.query("SELECT symbol FROM mexc_futures_ohlcv_4h")).values[0].symbol, "BTC_USDT");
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

  assert.deepEqual(db.sets.map(({ set }) => set.length), [500, 2]);
  assert.ok(db.sets.every(({ transaction }) => transaction === false));
  assert.deepEqual(db.events, ["begin"]);
  await store.rollbackScanTransaction();
  assert.deepEqual(db.events, ["begin", "rollback"]);
});


test("Min60 final retention computes one cutoff per symbol and keeps exactly 4800 candles", async (t) => {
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
    for (let index = 0; index < 4803; index += 1) {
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
    assert.equal(rows.length, 4800);
    assert.equal(rows[0].open_time, new Date(base + 3 * 3600000).toISOString());
    assert.equal(rows.at(-1).open_time, new Date(base + 4802 * 3600000).toISOString());
  }
});


test("Min15 final retention computes one cutoff per symbol and keeps exactly 4800 candles", async (t) => {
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
    for (let index = 0; index < 4803; index += 1) {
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
    assert.equal(rows.length, 4800);
    assert.equal(rows[0].open_time, new Date(base + 3 * 900000).toISOString());
    assert.equal(rows.at(-1).open_time, new Date(base + 4802 * 900000).toISOString());
  }
});

test("batched history reads return each symbol's latest 4800 candles in chronological order", async (t) => {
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
    for (let index = 0; index < 4803; index += 1) {
      const openTime = new Date(base + index * 3600000).toISOString();
      const closeTime = new Date(base + (index + 1) * 3600000).toISOString();
      insert.run(symbol, openTime, closeTime, index, index + 2, index - 1, index + 1, 10, 100);
    }
  }
  database.exec("COMMIT");

  const beforeOpenTime = new Date(base + 4802 * 3600000).toISOString();
  const histories = await store.getHistoricalCandlesBatch(
    symbols, beforeOpenTime, 4800, "Min60"
  );

  for (const symbol of symbols) {
    assert.equal(histories[symbol].length, 4800);
    assert.equal(histories[symbol][0].open_time, new Date(base + 2 * 3600000).toISOString());
    assert.equal(histories[symbol].at(-1).open_time, new Date(base + 4801 * 3600000).toISOString());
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
  const plan = query.all("BTC_USDT", beforeOpenTime, 4800).map((row) => row.detail).join("\\n");
  assert.match(plan, /SEARCH .* USING INDEX/);
});


test("Min5 final retention computes one cutoff per symbol and keeps exactly 4800 candles", async (t) => {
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
    for (let index = 0; index < 4803; index += 1) {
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
    assert.equal(rows.length, 4800);
    assert.equal(rows[0].open_time, new Date(base + 3 * 300000).toISOString());
    assert.equal(rows.at(-1).open_time, new Date(base + 4802 * 300000).toISOString());
  }
});

test("batched history reads return each symbol's latest 4800 candles in chronological order", async (t) => {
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
    for (let index = 0; index < 4803; index += 1) {
      const openTime = new Date(base + index * 3600000).toISOString();
      const closeTime = new Date(base + (index + 1) * 3600000).toISOString();
      insert.run(symbol, openTime, closeTime, index, index + 2, index - 1, index + 1, 10, 100);
    }
  }
  database.exec("COMMIT");

  const beforeOpenTime = new Date(base + 4802 * 3600000).toISOString();
  const histories = await store.getHistoricalCandlesBatch(
    symbols, beforeOpenTime, 4800, "Min60"
  );

  for (const symbol of symbols) {
    assert.equal(histories[symbol].length, 4800);
    assert.equal(histories[symbol][0].open_time, new Date(base + 2 * 3600000).toISOString());
    assert.equal(histories[symbol].at(-1).open_time, new Date(base + 4801 * 3600000).toISOString());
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
  const plan = query.all("BTC_USDT", beforeOpenTime, 4800).map((row) => row.detail).join("\\n");
  assert.match(plan, /SEARCH .* USING INDEX/);
});


test("Min5 batched history uses bounded primary-key scans and preserves 4800 chronological candles", async (t) => {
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
    for (let index = 0; index < 4803; index += 1) {
      const openTime = new Date(base + index * 300000).toISOString();
      const closeTime = new Date(base + (index + 1) * 300000).toISOString();
      insert.run(symbol, openTime, closeTime, index, index + 2, index - 1, index + 1, 10, 100);
    }
  }
  database.exec("COMMIT");

  const beforeOpenTime = new Date(base + 4802 * 300000).toISOString();
  const histories = await store.getHistoricalCandlesBatch(
    symbols, beforeOpenTime, 4800, "Min5"
  );

  for (const symbol of symbols) {
    assert.equal(histories[symbol].length, 4800);
    assert.equal(histories[symbol][0].open_time, new Date(base + 2 * 300000).toISOString());
    assert.equal(histories[symbol].at(-1).open_time, new Date(base + 4801 * 300000).toISOString());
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
  const plan = query.all("BTC_USDT", beforeOpenTime, 4800).map((row) => row.detail).join("\\n");
  assert.match(plan, /SEARCH .* USING INDEX/);
});


test("real SQLite commits direct 4h candles without a historical HARSI result table", async (t) => {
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
  const old = candle("BTC_USDT", "2026-11-23T20:00:00.000Z", 14400000, 0);
  await store.upsertCandles([old], "Min240");
  const current = candle("BTC_USDT", "2026-11-24T00:00:00.000Z", 14400000, 1);

  await store.beginScanTransaction();
  await store.persistCurrentBatch([{ current }], "Min240");
  await store.commitScan({
    timeframes: ["Min240"],
    refreshEntries: [{ timeframe: "Min240", candleCloseTime: current.close_time }],
    serverNowIso: "2026-11-24T04:00:00.000Z"
  });

  const fourHourRows = database.prepare(
    "SELECT * FROM mexc_futures_ohlcv_4h WHERE symbol = ? ORDER BY open_time"
  ).all("BTC_USDT");
  assert.equal(fourHourRows.length, 2);
  assert.deepEqual(fourHourRows.map((row) => row.open_time), [old.open_time, current.open_time]);
  assert.equal(database.prepare(
    "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE 'mexc_harsi_results_%'"
  ).get().count, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM mexc_futures_ohlcv_1h").get().count, 0);
});

test("compact incremental HARSI state stores calculation state and only two filter candles", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  const schema = db.executed.join("\\n");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS mexc_incremental_harsi_state/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS mexc_price_filter_candles/);
  assert.doesNotMatch(schema, /filter_candles_json/);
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
    lastCandleOpenTime: candles[1].open_time
  }]);
  assert.equal(saved, 1);
  const stateWrites = db.sets.at(-1).set;
  const stateWrite = stateWrites[0];
  assert.match(stateWrite.statement, /INSERT INTO mexc_incremental_harsi_state/);
  assert.doesNotMatch(stateWrite.statement, /filter_candles_json|mexc_price_filter_candles/);
  assert.equal(stateWrite.values[0], "BTC_USDT");
  assert.equal(stateWrite.values[1], "Min5");
  assert.deepEqual(JSON.parse(stateWrite.values[2]), state);
  assert.equal(stateWrite.values[3], 4800);
  assert.equal(stateWrite.values[6], null);
  assert.equal(stateWrites.length, 1, "HARSI state writes must not write filter candles.");

  assert.equal(await store.persistPriceFilterCandles([{
    symbol: "BTC_USDT", timeframe: "Min5", candles
  }]), 1);
  const filterWrites = db.sets.at(-1).set;
  assert.equal(filterWrites.length, 3);
  assert.match(filterWrites[0].statement, /DELETE FROM mexc_price_filter_candles/);
  assert.deepEqual(
    filterWrites.slice(1).map((operation) => JSON.parse(operation.values[4])),
    candles
  );

  await store.persistIncrementalHarsiStates([{
    symbol: "BTC_USDT",
    timeframe: "Min120",
    state,
    lastCandleOpenTime: candles[1].open_time,
    pendingHourlyCandle: candle("BTC_USDT", "2026-12-05T23:00:00.000Z", 3600000, 3)
  }]);
  const pendingWrite = db.sets.at(-1).set.find((operation) =>
    operation.statement.includes("INSERT INTO mexc_incremental_harsi_state")
  );
  assert.equal(pendingWrite.values[1], "Min120");
  assert.ok(JSON.parse(pendingWrite.values[6]).open_time);

  const vwapRows = await store.persistDailyVwapStateBatch([{
    symbol: "BTC_USDT",
    utc_date: "2026-12-05",
    vwap_daily: 102.5,
    price_volume_sum: 41000,
    volume_sum: 400,
    daily_candle_count: 40,
    last_closed_candle_open_time: "2026-12-05T09:45:00.000Z"
  }]);
  assert.equal(vwapRows, 1);
  const vwapWrite = db.sets.at(-1).set[0];
  assert.match(vwapWrite.statement, /INSERT INTO mexc_daily_vwap_state/);
  assert.equal(vwapWrite.values[6], "2026-12-05T09:45:00.000Z");
  await store.rollbackScanTransaction();
  assert.deepEqual(db.events, ["begin", "rollback"]);
});

test("daily VWAP state batch reader uses bounded symbol groups", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  db.query = async (statement, values) => {
    db.queries.push({ statement, values });
    if (statement.includes("FROM mexc_daily_vwap_state")) {
      return { values: [{
        symbol: "BTC_USDT", utc_date: "2026-12-05",
        price_volume_sum: 1200, volume_sum: 12,
        vwap_daily: 100, daily_candle_count: 2,
        last_closed_candle_open_time: "2026-12-05T00:15:00.000Z"
      }] };
    }
    return { values: [] };
  };
  const states = await store.getDailyVwapStatesBatch(
    ["BTC_USDT", "ETH_USDT"], "2026-12-05"
  );
  assert.equal(states.BTC_USDT.vwap_daily, 100);
  assert.equal(states.ETH_USDT, undefined);
  assert.match(db.queries.at(-1).statement, /symbol IN \(\?, \?\)/);
  assert.deepEqual(db.queries.at(-1).values, ["2026-12-05", "BTC_USDT", "ETH_USDT"]);
});

test("price-filter reader restores the two closed candles per symbol in chronological order", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  const older = candle("BTC_USDT", "2026-12-05T22:00:00.000Z", 300000, 1);
  const newer = candle("BTC_USDT", "2026-12-05T22:05:00.000Z", 300000, 2);
  const other = candle("ETH_USDT", "2026-12-05T22:05:00.000Z", 300000, 3);
  db.query = async (statement, values) => {
    db.queries.push({ statement, values });
    if (statement.includes("FROM mexc_price_filter_candles")
        && statement.includes("candle_json")) {
      return { values: [
        { symbol: "BTC_USDT", open_time: older.open_time, candle_json: JSON.stringify(older) },
        { symbol: "BTC_USDT", open_time: newer.open_time, candle_json: JSON.stringify(newer) },
        { symbol: "ETH_USDT", open_time: other.open_time, candle_json: JSON.stringify(other) }
      ] };
    }
    return { values: [] };
  };

  const rows = await store.getPriceFilterCandlesBatch(
    ["BTC_USDT", "ETH_USDT", "SOL_USDT"], "Min5"
  );
  assert.deepEqual(rows.BTC_USDT, [older, newer]);
  assert.deepEqual(rows.ETH_USDT, [other]);
  assert.deepEqual(rows.SOL_USDT, []);
  assert.match(db.queries.at(-1).statement, /ORDER BY symbol ASC, open_time ASC/);
});

test("HARSI state and price-filter candles validate independently", async () => {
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
    lastCandleOpenTime: "2026-12-06T10:00:00.000Z"
  }]), /Invalid incremental HARSI state/);
  await assert.rejects(store.persistPriceFilterCandles([{
    symbol: "BTC_USDT", timeframe: "Min5", candles: [1, 2, 3]
  }]), /Invalid price-filter candle row/);
  await store.rollbackScanTransaction();
});
