import test from "node:test";
import assert from "node:assert/strict";
import { createLocalSqliteStore, LOCAL_STORE_LIMITS } from "../src/local-sqlite-store.js";

function fakeConnection() {
  return {
    executed: [], queries: [], runs: [], sets: [],
    async execute(statement) { this.executed.push(statement); },
    async query(statement, values) {
      this.queries.push({ statement, values });
      return { values: [] };
    },
    async run(statement, values) {
      this.runs.push({ statement, values });
      return { changes: { changes: 1 } };
    },
    async executeSet(set, transaction) {
      this.sets.push({ set, transaction });
      return { changes: { changes: set.length } };
    }
  };
}

function candle(symbol, openTime, interval = 3600000, index = 0) {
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

test("scan preparation performs no database writes before final commit", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  const current = candle("BTC_USDT", "2026-11-24T00:00:00.000Z", 900000);
  const item = { current, currentHarsi: harsiRow(current), currentVwap: { vwap_daily: 1.2, daily_candle_count: 20 } };

  const prepared = await store.persistCurrentBatch([item], "Min15");
  await store.pruneExpiredHarsi(new Date("2026-11-24T00:00:00.000Z"), "Min15");
  await store.invalidateRollingFourHour("BTC_USDT");

  assert.deepEqual(prepared, []);
  assert.equal(db.sets.length, 0);
  assert.equal(db.runs.length, 0);
  assert.equal(LOCAL_STORE_LIMITS.historyCandles, 2000);
  assert.equal(LOCAL_STORE_LIMITS.resultRetentionDays, 7);
});

test("commitScan writes all staged rows, cleanup and refresh state in one transaction", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  const current = candle("BTC_USDT", "2026-11-24T00:00:00.000Z", 900000);
  const historical = candle("BTC_USDT", "2026-11-23T23:45:00.000Z", 900000);
  const staged = {
    timeframe: "Min15",
    serverNowIso: "2026-11-24T00:01:00.000Z",
    historicalCandles: [historical],
    currentItems: [{ current, currentHarsi: harsiRow(current), currentVwap: { vwap_daily: 1.2, daily_candle_count: 20 } }],
    rollingRows: [],
    invalidRollingSymbols: []
  };

  const result = await store.commitScan({
    timeframes: [staged],
    refreshEntries: [{ timeframe: "Min15", candleCloseTime: current.close_time }]
  });

  assert.equal(db.sets.length, 1);
  assert.equal(db.sets[0].transaction, true);
  const sql = db.sets[0].set.map((operation) => operation.statement).join("\n");
  assert.match(sql, /mexc_futures_ohlcv_15m/);
  assert.match(sql, /mexc_harsi_results_15m/);
  assert.match(sql, /mexc_vwap_values/);
  assert.match(sql, /mexc_timeframe_refresh_state/);
  assert.match(sql, /DELETE FROM mexc_harsi_results_15m/);
  assert.match(sql, /DELETE FROM mexc_futures_ohlcv_15m/);
  assert.equal(result.timeframes[0], "Min15");
  assert.equal(result.operationCount, db.sets[0].set.length);
});

test("commitScan does not start when cancellation has already been requested", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(store.commitScan({ timeframes: [] }, controller.signal), { name: "AbortError" });
  assert.equal(db.sets.length, 0);
});

test("hourly rolling 4h values are prepared in memory without database writes", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  const start = Date.parse("2026-11-24T00:00:00.000Z");
  const previousCandles = Array.from({ length: 7 }, (_, index) =>
    candle("BTC_USDT", new Date(start + index * 3600000).toISOString(), 3600000, index)
  );
  const current = candle("BTC_USDT", new Date(start + 7 * 3600000).toISOString(), 3600000, 7);
  const rows = await store.persistCurrentBatch([{
    current, previousCandles, currentHarsi: harsiRow(current),
    currentVwap: { vwap_daily: 103.5, daily_candle_count: 20 }
  }], "Min60");

  assert.equal(rows.length, 2);
  assert.equal(rows[0].open_time, previousCandles[0].open_time);
  assert.equal(rows[1].open_time, previousCandles[4].open_time);
  assert.equal(rows[0].vwap_daily, 103.5);
  assert.equal(db.sets.length, 0);
});

test("invalid rolling symbols and valid 4h rows are applied only in final commit", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  const current = candle("BTC_USDT", "2026-11-24T07:00:00.000Z");
  const rolling = {
    ...candle("BTC_USDT", "2026-11-24T04:00:00.000Z", 4 * 3600000),
    vwap_daily: 2,
    daily_candle_count: 8
  };
  await store.commitScan({
    timeframes: [{
      timeframe: "Min60",
      serverNowIso: "2026-11-24T08:00:00.000Z",
      historicalCandles: [],
      currentItems: [{ current, currentHarsi: harsiRow(current), currentVwap: { vwap_daily: 2, daily_candle_count: 8 } }],
      rollingRows: [rolling],
      invalidRollingSymbols: ["OLD_USDT"]
    }]
  });
  const operations = db.sets[0].set;
  assert.equal(db.sets.length, 1);
  assert.equal(db.sets[0].transaction, true);
  assert.ok(operations.some((operation) => /DELETE FROM mexc_futures_ohlcv_4h/.test(operation.statement)
    && operation.values[0] === "OLD_USDT"));
  assert.ok(operations.some((operation) => /INSERT INTO mexc_futures_ohlcv_4h/.test(operation.statement)));
});

test("existing read and bounded candle-write APIs remain available", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.getHistoricalCandles("BTC_USDT", "2026-11-24T01:00:00.000Z", 2000, "Min60");
  assert.match(db.queries.at(-1).statement, /mexc_futures_ohlcv_1h/);
  const candles = Array.from({ length: 1200 }, (_, index) =>
    candle("ETH_USDT", new Date(index * 900000).toISOString(), 900000, index)
  );
  await store.upsertCandles(candles);
  assert.deepEqual(db.sets.map((batch) => batch.set.length), [500, 500, 200]);
  assert.ok(db.sets.every((batch) => batch.transaction === true));
});

test("latest HA and 4h queries retain their joins and ranking", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.getLatestHarsiResults(1000, "Min5");
  assert.match(db.queries.at(-1).statement, /mexc_harsi_results_5m/);
  assert.match(db.queries.at(-1).statement, /LEFT JOIN mexc_futures_ohlcv_5m current_candle/);
  await store.getLatestVwap4hResults();
  assert.match(db.queries.at(-1).statement, /ROW_NUMBER\(\) OVER/);
  assert.match(db.queries.at(-1).statement, /previous\.position = 2/);
});

test("commitScan rolls back every staged table if one operation fails", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "harsi-staged-sqlite-"));
  const filename = path.join(directory, "scanner.sqlite");

  function openConnection() {
    const database = new DatabaseSync(filename);
    return {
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
      close() { database.close(); }
    };
  }

  let connection = openConnection();
  t.after(async () => {
    try { connection?.close(); } catch {}
    await fs.rm(directory, { recursive: true, force: true });
  });
  const store = createLocalSqliteStore(connection);
  await store.initialize();

  const start = Date.parse("2026-11-25T00:00:00.000Z");
  const previousCandles = Array.from({ length: 7 }, (_, index) =>
    candle("BTC_USDT", new Date(start + index * 3600000).toISOString(), 3600000, index)
  );
  await store.upsertCandles(previousCandles, "Min60");
  await connection.run(
    `INSERT INTO mexc_futures_ohlcv_4h
      (symbol, open_time, close_time, open_price, high_price, low_price,
       close_price, volume, amount, vwap_daily, daily_candle_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ["BTC_USDT", "2026-11-24T00:00:00.000Z", "2026-11-24T04:00:00.000Z", 90, 95, 85, 92, 40, 3600, 91, 4]
  );

  const current = candle("BTC_USDT", new Date(start + 7 * 3600000).toISOString());
  const item = {
    current,
    currentHarsi: harsiRow(current),
    currentVwap: { vwap_daily: 103.5, daily_candle_count: 8 },
    previousCandles
  };
  const rollingRows = await store.persistCurrentBatch([item], "Min60");
  const staged = {
    timeframe: "Min60",
    serverNowIso: "2026-11-25T08:01:00.000Z",
    historicalCandles: [],
    currentItems: [item],
    rollingRows,
    invalidRollingSymbols: []
  };

  await connection.execute(`CREATE TRIGGER force_4h_insert_failure
    BEFORE INSERT ON mexc_futures_ohlcv_4h
    BEGIN SELECT RAISE(ABORT, 'forced 4h insert failure'); END;`);

  await assert.rejects(store.commitScan({ timeframes: [staged] }), /forced 4h insert failure/);
  const count = async (table) => Number((await connection.query(`SELECT COUNT(*) AS count FROM ${table}`)).values[0].count);
  assert.equal(await count("mexc_futures_ohlcv_1h"), 7);
  assert.equal(await count("mexc_harsi_results_1h"), 0);
  assert.equal(await count("mexc_vwap_values"), 0);
  assert.equal(await count("mexc_futures_ohlcv_4h"), 1);

  await connection.execute("DROP TRIGGER force_4h_insert_failure;");
  await store.commitScan({ timeframes: [staged] });
  assert.equal(await count("mexc_futures_ohlcv_1h"), 8);
  assert.equal(await count("mexc_harsi_results_1h"), 1);
  assert.equal(await count("mexc_vwap_values"), 1);
  assert.equal(await count("mexc_futures_ohlcv_4h"), 2);
});
