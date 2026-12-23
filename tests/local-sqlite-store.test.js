import test from "node:test";
import assert from "node:assert/strict";
import { createLocalSqliteStore, LOCAL_STORE_LIMITS } from "../src/local-sqlite-store.js";

function fakeConnection() {
  return {
    executed: [], queries: [], sets: [], events: [], queryRows: [], migrationIds: [],
    async execute(statement) { this.executed.push(statement); },
    async query(statement, values) {
      this.queries.push({ statement, values });
      if (statement.includes("FROM mexc_schema_migrations")) {
        return { values: this.migrationIds.filter((id) => id === values?.[0]).map((migration_id) => ({ migration_id })) };
      }
      return { values: this.queryRows };
    },
    async run(statement, values) {
      if (statement.includes("INSERT INTO mexc_schema_migrations") || statement.includes("INSERT OR IGNORE INTO mexc_schema_migrations")) this.migrationIds.push(values[0]);
      return { changes: { changes: 1 } };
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

function outputRow(index) {
  const open = Date.parse("2026-12-01T00:00:00.000Z") + index * 300_000;
  return {
    open_time: new Date(open).toISOString(),
    close_time: new Date(open + 300_000).toISOString(),
    rsi_open: 50 + index, rsi_high: 55 + index, rsi_low: 45 + index, rsi_close: 52 + index,
    ha_open: 50 + index, ha_high: 55 + index, ha_low: 45 + index, ha_close: 52 + index
  };
}

test("timeframe history caps are maximums and do not imply database candle retention", () => {
  assert.deepEqual(LOCAL_STORE_LIMITS.historyCandlesByTimeframe, {
    Min1: 4000, Min5: 4000, Min15: 4000, Min60: 4000, Min240: 4000
  });
  assert.equal(LOCAL_STORE_LIMITS.historyCandles, 4000);
});

test("schema creates the three data tables and performs legacy cleanup only once", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  const sql = db.executed.join("\n");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS mexc_harsi_ram/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS mexc_harsi_calculation_state/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS mexc_daily_vwap_accumulator/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS mexc_price_filter_candles/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS mexc_timeframe_refresh_state/);
  assert.match(sql, /timeframe IN \('Min1','Min5','Min15','Min60','Min240'\)/);
  assert.ok(db.executed.includes("DROP TABLE IF EXISTS mexc_daily_vwap_state"));
  for (const oldTable of [
    "mexc_harsi_results_15m", "mexc_harsi_results_5m",
    "mexc_harsi_results_1h", "mexc_harsi_results_4h",
    "mexc_futures_ohlcv_5m", "mexc_futures_ohlcv_15m",
    "mexc_futures_ohlcv_1h", "mexc_futures_ohlcv_4h",
    "mexc_incremental_harsi_state", "mexc_test_ohlcv_5m"
  ]) {
    assert.ok(db.executed.includes("DROP TABLE IF EXISTS " + oldTable), oldTable);
  }
  assert.equal(db.migrationIds.length, 4);
  assert.ok(db.executed.includes("ALTER TABLE mexc_harsi_calculation_state RENAME TO mexc_harsi_calculation_state_legacy"));
  assert.ok(db.executed.some((statement) => statement.includes("INSERT INTO mexc_harsi_calculation_state")
    && statement.includes("FROM mexc_harsi_calculation_state_legacy")));
  assert.equal(db.executed.filter((statement) => statement.startsWith("DROP TABLE IF EXISTS")).length, 12);

  const secondStore = createLocalSqliteStore(db);
  await secondStore.initialize();
  assert.equal(db.executed.filter((statement) => statement.startsWith("DROP TABLE IF EXISTS")).length, 12,
    "legacy cleanup must not run again on a later app initialization");
  assert.doesNotMatch(sql, /CREATE TABLE IF NOT EXISTS mexc_daily_vwap_state/);
});

test("legacy price-filter table without close_time is recreated once with the current schema", async () => {
  const db = fakeConnection();
  const legacyColumns = [
    "symbol", "timeframe", "open_time", "open_price",
    "high_price", "low_price", "close_price", "updated_at"
  ];
  db.query = async function(statement, values) {
    this.queries.push({ statement, values });
    if (statement.includes("PRAGMA table_info(mexc_price_filter_candles)")) {
      return { values: legacyColumns.map((name) => ({ name })) };
    }
    if (statement.includes("sqlite_master")) {
      return { values: [{ sql: "CREATE TABLE mexc_price_filter_candles (timeframe TEXT CHECK(timeframe IN ('Min15','Min60','Min240')))" }] };
    }
    return { values: this.queryRows };
  };
  const store = createLocalSqliteStore(db);
  await store.initialize();
  const dropIndex = db.executed.indexOf("DROP TABLE IF EXISTS mexc_price_filter_candles");
  const createIndex = db.executed.findIndex((statement) =>
    statement.includes("CREATE TABLE IF NOT EXISTS mexc_price_filter_candles")
  );
  assert.ok(dropIndex >= 0, "incompatible legacy table is removed");
  assert.ok(createIndex > dropIndex, "new table is created after removing the old one");
  assert.match(db.executed[createIndex], /close_time TEXT NOT NULL/);
});

test("compatible price-filter table is preserved on subsequent app initialization", async () => {
  const db = fakeConnection();
  const currentColumns = [
    "symbol", "timeframe", "open_time", "close_time", "open_price",
    "high_price", "low_price", "close_price", "updated_at"
  ];
  db.query = async function(statement, values) {
    this.queries.push({ statement, values });
    if (statement.includes("PRAGMA table_info(mexc_price_filter_candles)")) {
      return { values: currentColumns.map((name) => ({ name })) };
    }
    if (statement.includes("sqlite_master")) {
      return { values: [{ sql: "CREATE TABLE mexc_price_filter_candles (timeframe TEXT CHECK(timeframe IN ('Min1','Min5','Min15','Min60','Min240')))" }] };
    }
    return { values: this.queryRows };
  };
  const store = createLocalSqliteStore(db);
  await store.initialize();
  assert.ok(!db.executed.includes("DROP TABLE IF EXISTS mexc_price_filter_candles"));
  assert.ok(!db.executed.some((statement) => statement.includes("RENAME TO mexc_price_filter_candles_legacy")));
});

test("Min1 migration repairs legacy CHECK constraints even when the earlier migration was already recorded", async () => {
  const db = fakeConnection();
  db.migrationIds.push("2026-12-11-add-min1-timeframe");
  db.migrationIds.push("2026-12-12-repair-min1-timeframe-check-constraints-v2");
  const legacyDefinitions = new Map([
    ["mexc_harsi_ram", "CREATE TABLE mexc_harsi_ram (timeframe TEXT CHECK(timeframe IN ('Min5','Min15','Min60','Min240')))"],
    ["mexc_harsi_calculation_state", "CREATE TABLE mexc_harsi_calculation_state (timeframe TEXT CHECK(timeframe IN ('Min5','Min15','Min60','Min240')))"],
    ["mexc_price_filter_candles", "CREATE TABLE mexc_price_filter_candles (timeframe TEXT CHECK(timeframe IN ('Min5','Min15','Min60','Min240')))"]
  ]);
  db.query = async function(statement, values) {
    this.queries.push({ statement, values });
    if (statement.includes("FROM mexc_schema_migrations")) {
      return { values: this.migrationIds.filter((id) => id === values?.[0]).map((migration_id) => ({ migration_id })) };
    }
    if (statement.includes("sqlite_master") && values?.[0]) {
      const sql = legacyDefinitions.get(values[0]);
      return { values: sql ? [{ sql }] : [] };
    }
    return { values: [] };
  };
  const store = createLocalSqliteStore(db);
  await store.initialize();
  for (const table of legacyDefinitions.keys()) {
    assert.ok(db.executed.includes(`ALTER TABLE ${table} RENAME TO ${table}_legacy_min1`), table);
    assert.ok(db.executed.some((sql) => sql.includes(`INSERT INTO ${table}`) && sql.includes(`FROM ${table}_legacy_min1`)), table);
    assert.ok(db.executed.includes(`DROP TABLE ${table}_legacy_min1`), table);
  }
  assert.ok(db.migrationIds.includes("2026-12-12-repair-min1-timeframe-check-constraints-v2"));
});

test("Min5 calculation state is persisted transactionally and can be restored", async () => {
  const db=fakeConnection();
  const state={
    calculationVersion:"jayrogers-harsi-wilder-rsi-210-v2",
    processedCandles:4000,
    harsiState:{
      closeState:{previousValue:100,previousAverageGain:1,previousAverageLoss:1,changeCount:3999,initialGainTotal:0,initialLossTotal:0},
      highState:{previousValue:101,previousAverageGain:1,previousAverageLoss:1,changeCount:3999,initialGainTotal:0,initialLossTotal:0},
      lowState:{previousValue:99,previousAverageGain:1,previousAverageLoss:1,changeCount:3999,initialGainTotal:0,initialLossTotal:0},
      previousCloseRsi:50,previousHaOpen:0,previousHaClose:0
    }
  };
  const store=createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  await store.persistHarsiCalculationStates([{symbol:"BTC_USDT",timeframe:"Min5",
    lastOpenTime:"2026-12-01T12:00:00.000Z",state}]);
  const op=db.sets.at(-1).set[0];
  assert.match(op.statement,/INSERT INTO mexc_harsi_calculation_state/);
  assert.deepEqual(JSON.parse(op.values[4]),state);
  db.query=async function(statement,values){
    this.queries.push({statement,values});
    if(statement.includes("mexc_harsi_calculation_state"))return {values:[{
      last_open_time:"2026-12-01T12:00:00.000Z",
      calculation_version:state.calculationVersion,state_json:JSON.stringify(state)
    }]};
    return {values:[]};
  };
  const restored=await store.getHarsiCalculationState("BTC_USDT","Min5");
  assert.equal(restored.lastOpenTime,"2026-12-01T12:00:00.000Z");
  assert.deepEqual(restored.state,state);
  await store.rollbackScanTransaction();
});

test("HARSI RAM persistence replaces prior values with the latest eighteen calculated outputs", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const rows = Array.from({ length: 18 }, (_, i) => outputRow(i));
  const count = await store.persistHarsiRamBatch([{
    symbol: "BTC_USDT", timeframe: "Min5", rows
  }]);
  assert.equal(count, 1);
  assert.equal(db.sets.length, 1);
  assert.equal(db.sets[0].transaction, false);
  const operations = db.sets[0].set;
  assert.equal(operations.length, 2, "one delete plus one multi-row insert");
  assert.match(operations[0].statement, /DELETE FROM mexc_harsi_ram/);
  const inserts = operations.slice(1);
  assert.equal(inserts.length, 1);
  assert.match(inserts[0].statement, /INSERT INTO mexc_harsi_ram/);
  assert.equal((inserts[0].statement.match(/\(\?,\?,\?,\?,\?,\?,\?,\?,\?,\?,\?,\?\)/g) || []).length, 18);
  assert.deepEqual(inserts[0].values.slice(0, 4), ["BTC_USDT", "Min5", rows[0].open_time, rows[0].close_time]);
  assert.equal(inserts[0].values.at(-1), 69);
  assert.equal(inserts[0].values.length, 18 * 12);
  await store.rollbackScanTransaction();
  assert.deepEqual(db.events, ["begin", "rollback"]);
});

test("HARSI RAM accepts fewer than eighteen rows for newly listed symbols", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  await store.persistHarsiRamBatch([{
    symbol: "NEW_USDT", timeframe: "Min240", rows: [outputRow(0), outputRow(1)]
  }]);
  assert.equal(db.sets[0].set.length, 2, "one delete plus one multi-row insert for the available rows");
  await store.rollbackScanTransaction();
});

test("HARSI RAM rejects invalid timeframes, empty rows and more than eighteen rows", async () => {
  const store = createLocalSqliteStore(fakeConnection());
  await store.initialize();
  await store.beginScanTransaction();
  await assert.rejects(store.persistHarsiRamBatch([{
    symbol: "BTC_USDT", timeframe: "Min120", rows: [outputRow(0)]
  }]), /Invalid HARSI RAM result/);
  await assert.rejects(store.persistHarsiRamBatch([{
    symbol: "BTC_USDT", timeframe: "Min5", rows: []
  }]), /Invalid HARSI RAM result/);
  await assert.rejects(store.persistHarsiRamBatch([{
    symbol: "BTC_USDT", timeframe: "Min5", rows: Array.from({length:19},(_,i)=>outputRow(i))
  }]), /Invalid HARSI RAM result/);
  await store.rollbackScanTransaction();
});

test("HARSI RAM result lookup returns only HARSI output and daily VWAP is read separately", async () => {
  const db = fakeConnection();
  db.queryRows = [{
    symbol: "BTC_USDT", last_candle_open_time: "2026-12-01T00:00:00.000Z",
    ha_close: 51.2
  }];
  const store = createLocalSqliteStore(db);
  const harsiRows = await store.getHarsiRamResultsBatch(["BTC_USDT"], "Min60");
  assert.deepEqual(harsiRows.BTC_USDT, {
    symbol: "BTC_USDT", timeframe: "Min60",
    candleOpenTime: "2026-12-01T00:00:00.000Z",
    haClose: 51.2
  });
  const harsiQuery = db.queries.find((query) => query.statement.includes("FROM mexc_harsi_ram"));
  assert.ok(harsiQuery);
  assert.doesNotMatch(harsiQuery.statement, /JOIN mexc_daily_vwap/);

  db.queryRows = [{ symbol: "BTC_USDT", sum_price_volume: 2400, sum_volume: 20 }];
  const vwapRows = await store.getDailyVwapResultsBatch(["BTC_USDT"], "2026-12-01");
  assert.deepEqual(vwapRows.BTC_USDT, { vwapDaily: 120 });
  const vwapQuery = db.queries.find((query) => query.statement.includes("FROM mexc_daily_vwap_accumulator"));
  assert.ok(vwapQuery);
  assert.deepEqual(vwapQuery.values, ["2026-12-01", "BTC_USDT"]);
});

test("price filter reads the latest two ordered candles in one batch query", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const candles = [outputRow(0), outputRow(1)].map((row, index) => ({
    ...row, open_price: 10 + index, high_price: 12 + index,
    low_price: 9 + index, close_price: 11 + index
  }));
  await store.persistPriceFilterCandles([{
    symbol: "BTC_USDT", timeframe: "Min5", candles
  }]);
  const ops = db.sets[0].set;
  assert.equal(ops.length, 2, "one multi-row upsert plus one cleanup per symbol");
  assert.match(ops[0].statement, /INSERT INTO mexc_price_filter_candles/);
  assert.match(ops[0].statement, /VALUES \(\?,\?,\?,\?,\?,\?,\?,\?\),\(\?,\?,\?,\?,\?,\?,\?,\?\)/);
  assert.match(ops[0].statement, /ON CONFLICT\(symbol,timeframe,open_time\) DO UPDATE SET/);
  assert.equal(ops[0].values.length, 16);
  assert.match(ops[1].statement, /DELETE FROM mexc_price_filter_candles/);
  assert.match(ops[1].statement, /open_time NOT IN \(\?,\?\)/);
  assert.deepEqual(ops[1].values, [
    "BTC_USDT", "Min5", candles[0].open_time, candles[1].open_time
  ]);

  db.queryRows = [
    { symbol: "BTC_USDT", open_time: "2026-12-01T00:10:00.000Z", close_price: 12 },
    { symbol: "BTC_USDT", open_time: "2026-12-01T00:05:00.000Z", close_price: 11 },
    { symbol: "BTC_USDT", open_time: "2026-12-01T00:00:00.000Z", close_price: 10 },
    { symbol: "ETH_USDT", open_time: "2026-12-01T00:10:00.000Z", close_price: 20 }
  ];
  const prices = await store.getPriceFilterResultsBatch(
    ["BTC_USDT", "BTC_USDT", "ETH_USDT", "LTC_USDT", " ", null],
    "Min5"
  );
  assert.deepEqual(prices.BTC_USDT, { candleClose: 12, previousCandleClose: 11 });
  assert.deepEqual(prices.ETH_USDT, { candleClose: 20, previousCandleClose: null });
  assert.equal(Object.hasOwn(prices, "LTC_USDT"), false);
  assert.equal(Object.keys(prices).length, 2);

  const lookup = db.queries.at(-1);
  assert.match(lookup.statement, /SELECT symbol,open_time,close_price/);
  assert.match(lookup.statement, /FROM mexc_price_filter_candles/);
  assert.match(lookup.statement, /ORDER BY symbol ASC,open_time DESC/);
  assert.doesNotMatch(lookup.statement, /SELECT close_price|OFFSET 1|DISTINCT symbol/);
  assert.deepEqual(lookup.values, ["Min5", "BTC_USDT", "ETH_USDT", "LTC_USDT"]);

  db.queryRows = [{ symbol: "BTC_USDT", open_time: "2026-12-01T00:10:00.000Z", close_price: null }];
  const oneCandle = await store.getPriceFilterResultsBatch(["BTC_USDT"], "Min15");
  assert.deepEqual(oneCandle.BTC_USDT, { candleClose: null, previousCandleClose: null });
  assert.deepEqual(db.queries.at(-1).values, ["Min15", "BTC_USDT"]);

  await store.persistPriceFilterCandles([{
    symbol: "ETH_USDT", timeframe: "Min15", candles: [{
      ...outputRow(2), open_price: 10, high_price: 12, low_price: 9, close_price: 11
    }]
  }]);
  const oneCandleWrites = db.sets.at(-1).set;
  assert.equal(oneCandleWrites.length, 2);
  assert.match(oneCandleWrites[0].statement, /ON CONFLICT\(symbol,timeframe,open_time\) DO UPDATE SET/);
  assert.match(oneCandleWrites[1].statement, /open_time NOT IN \(\?\)/);
  assert.deepEqual(oneCandleWrites[1].values, ["ETH_USDT", "Min15", outputRow(2).open_time]);

  const manySymbols = Array.from({ length: 520 }, (_, index) => ({
    symbol: `COIN${index}_USDT`, timeframe: "Min5",
    candles: [{
      ...outputRow(0), open_price: 1, high_price: 2, low_price: 0.5, close_price: 1.5
    }, {
      ...outputRow(1), open_price: 1.5, high_price: 2.5, low_price: 1, close_price: 2
    }]
  }));
  const beforeManySymbolWrite = db.sets.length;
  await store.persistPriceFilterCandles(manySymbols);
  const manySymbolOperations = db.sets.slice(beforeManySymbolWrite).flatMap((batch) => batch.set);
  assert.equal(manySymbolOperations.length, 1040,
    "520 symbols require two SQLite operations each instead of three");

  await assert.rejects(store.getPriceFilterResultsBatch(["BTC_USDT"], "Min120"), /supported price-filter timeframe/);
  await store.rollbackScanTransaction();
});
test("price-filter persistence keeps exactly the newest two candles after one or multiple new candles arrive", async () => {
  const db = fakeConnection();
  const rows = new Map();
  db.executeSet = async function(set, transaction) {
    this.sets.push({ set, transaction });
    for (const operation of set) {
      const values = operation.values;
      if (operation.statement.includes("INSERT INTO mexc_price_filter_candles")) {
        for (let offset = 0; offset < values.length; offset += 8) {
          const [symbol, timeframe, open_time, close_time, open_price, high_price, low_price, close_price] =
            values.slice(offset, offset + 8);
          rows.set([symbol, timeframe, open_time].join("|"), {
            symbol, timeframe, open_time, close_time, open_price, high_price, low_price, close_price
          });
        }
      } else if (operation.statement.includes("DELETE FROM mexc_price_filter_candles")) {
        const [symbol, timeframe, ...keepOpenTimes] = values;
        const keep = new Set(keepOpenTimes);
        for (const [key, row] of rows) {
          if (row.symbol === symbol && row.timeframe === timeframe && !keep.has(row.open_time)) {
            rows.delete(key);
          }
        }
      }
    }
    return { changes: { changes: set.length } };
  };
  db.query = async function(statement, values = []) {
    this.queries.push({ statement, values });
    if (statement.includes("FROM mexc_price_filter_candles")) {
      const [timeframe, ...symbols] = values;
      const wanted = new Set(symbols);
      return { values: [...rows.values()]
        .filter((row) => row.timeframe === timeframe && wanted.has(row.symbol))
        .sort((left, right) => left.symbol.localeCompare(right.symbol)
          || right.open_time.localeCompare(left.open_time))
        .map(({ symbol, open_time, close_price }) => ({ symbol, open_time, close_price })) };
    }
    return { values: [] };
  };

  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const candle = (minute, close) => {
    const open = new Date(Date.UTC(2026, 11, 1, 10, minute));
    const closeAt = new Date(open.getTime() + 5 * 60_000);
    return {
      open_time: open.toISOString(), close_time: closeAt.toISOString(),
      open_price: close - 1, high_price: close + 1, low_price: close - 2, close_price: close
    };
  };

  await store.persistPriceFilterCandles([{
    symbol: "BTC_USDT", timeframe: "Min5",
    candles: [candle(0, 100), candle(5, 101)]
  }]);
  assert.deepEqual((await store.getPriceFilterResultsBatch(["BTC_USDT"], "Min5")).BTC_USDT, {
    candleClose: 101, previousCandleClose: 100
  });

  // One new closed candle arrives: the former latest candle becomes previous.
  await store.persistPriceFilterCandles([{
    symbol: "BTC_USDT", timeframe: "Min5",
    candles: [candle(5, 101), candle(10, 102)]
  }]);
  assert.deepEqual((await store.getPriceFilterResultsBatch(["BTC_USDT"], "Min5")).BTC_USDT, {
    candleClose: 102, previousCandleClose: 101
  });
  assert.deepEqual([...rows.values()].map((row) => row.open_time).sort(), [
    "2026-12-01T10:05:00.000Z", "2026-12-01T10:10:00.000Z"
  ]);
  assert.equal(rows.size, 2, "only the latest two candles remain in the table");

  // Several closed candles arrive at once: keep only the newest two of the
  // newly available history and remove every older stored candle.
  await store.persistPriceFilterCandles([{
    symbol: "BTC_USDT", timeframe: "Min5",
    candles: [candle(20, 104), candle(25, 105)]
  }]);
  assert.deepEqual((await store.getPriceFilterResultsBatch(["BTC_USDT"], "Min5")).BTC_USDT, {
    candleClose: 105, previousCandleClose: 104
  });
  assert.deepEqual([...rows.values()].map((row) => row.open_time).sort(), [
    "2026-12-01T10:20:00.000Z", "2026-12-01T10:25:00.000Z"
  ]);
  assert.equal(rows.size, 2, "all candles older than the newest two are deleted");
  await store.rollbackScanTransaction();
});

test("scan finalization removes only inactive symbols from per-symbol tables transactionally", async () => {
  const db = fakeConnection();
  db.queryRows = [{ symbol: "DELISTED_USDT" }, { symbol: "ACTIVE_USDT" }];
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const result = await store.commitScan({
    timeframes: ["Min15"],
    refreshEntries: [{ timeframe: "Min15", candleCloseTime: "2026-12-01T12:00:00.000Z" }],
    serverNowIso: "2026-12-01T12:00:00.000Z",
    activeSymbols: ["ACTIVE_USDT"]
  });
  const operations = db.sets.flatMap((batch) => batch.set);
  const inactiveDeletes = operations.filter((operation) =>
    operation.statement.startsWith("DELETE FROM") && operation.values?.[0] === "DELISTED_USDT"
  );
  assert.equal(inactiveDeletes.length, 4);
  assert.deepEqual(inactiveDeletes.map((operation) => operation.statement.match(/DELETE FROM (\w+)/)?.[1]).sort(), [
    "mexc_daily_vwap_accumulator", "mexc_harsi_calculation_state", "mexc_harsi_ram", "mexc_price_filter_candles"
  ]);
  assert.deepEqual(result.removedSymbols, ["DELISTED_USDT"]);
  assert.ok(!operations.some((operation) => operation.statement.startsWith("DELETE FROM mexc_timeframe_refresh_state")));
  assert.deepEqual(db.events, ["begin", "commit"]);
});

test("scan finalization refuses missing or empty active symbol universes", async () => {
  const store = createLocalSqliteStore(fakeConnection());
  await store.initialize();
  await store.beginScanTransaction();
  await assert.rejects(store.commitScan({}), /validated active MEXC symbol universe/);
  await assert.rejects(store.commitScan({ activeSymbols: [] }), /validated active MEXC symbol universe/);
  await store.rollbackScanTransaction();
});

test("Daily VWAP and timeframe refresh metadata remain persisted independently", async () => {
  const db = fakeConnection();
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  await store.persistDailyVwapAccumulatorBatch([{
    symbol: "BTC_USDT", utc_date: "2026-12-01", sum_price_volume: 12050, sum_volume: 100,
    daily_candle_count: 96, last_open_time: "2026-12-01T23:45:00.000Z", is_valid: true
  }]);
  await store.commitScan({
    timeframes: ["Min15"],
    refreshEntries: [{ timeframe: "Min15", candleCloseTime: "2026-12-01T12:00:00.000Z" }],
    serverNowIso: "2026-12-01T12:00:00.000Z",
    activeSymbols: ["BTC_USDT"]
  });
  const sql = db.sets.flatMap((batch) => batch.set).map((op) => op.statement).join("\n");
  assert.match(sql, /INSERT INTO mexc_daily_vwap_accumulator/);
  assert.match(sql, /mexc_timeframe_refresh_state/);
  assert.doesNotMatch(sql, /mexc_futures_ohlcv/);
  assert.deepEqual(db.events, ["begin", "commit"]);
});


test("HARSI calculation state is persisted and restored for every supported timeframe", async () => {
  const versions = {
    Min1: "jayrogers-harsi-wilder-rsi-210-v2",
    Min5: "jayrogers-harsi-wilder-rsi-210-v2",
    Min15: "jayrogers-harsi-wilder-rsi-210-v2",
    Min60: "jayrogers-harsi-wilder-rsi-210-v2",
    Min240: "jayrogers-harsi-wilder-rsi-210-v2"
  };
  for (const [timeframe, calculationVersion] of Object.entries(versions)) {
    const db = fakeConnection();
    const state = {
      calculationVersion,
      processedCandles: 100,
      harsiState: {
        closeState: { previousValue: 100, previousAverageGain: null, previousAverageLoss: null,
          changeCount: 99, initialGainTotal: 0, initialLossTotal: 0 },
        highState: { previousValue: 101, previousAverageGain: null, previousAverageLoss: null,
          changeCount: 99, initialGainTotal: 0, initialLossTotal: 0 },
        lowState: { previousValue: 99, previousAverageGain: null, previousAverageLoss: null,
          changeCount: 99, initialGainTotal: 0, initialLossTotal: 0 },
        previousCloseRsi: null, previousHaOpen: null, previousHaClose: null
      }
    };
    const store = createLocalSqliteStore(db);
    await store.initialize();
    await store.beginScanTransaction();
    await store.persistHarsiCalculationStates([{
      symbol: "BTC_USDT", timeframe, lastOpenTime: "2026-12-01T12:00:00.000Z", state
    }]);
    const operation = db.sets.at(-1).set[0];
    assert.deepEqual(operation.values.slice(0, 4), [
      "BTC_USDT", timeframe, "2026-12-01T12:00:00.000Z", calculationVersion
    ]);
    db.query = async function(statement, values) {
      this.queries.push({ statement, values });
      if (statement.includes("mexc_harsi_calculation_state")) return { values: [{
        last_open_time: "2026-12-01T12:00:00.000Z",
        calculation_version: calculationVersion, state_json: JSON.stringify(state)
      }] };
      if (statement.includes("mexc_schema_migrations")) {
        return { values: this.migrationIds.filter((id) => id === values?.[0]).map((migration_id) => ({ migration_id })) };
      }
      return { values: [] };
    };
    const restored = await store.getHarsiCalculationState("BTC_USDT", timeframe);
    assert.equal(restored.lastOpenTime, "2026-12-01T12:00:00.000Z");
    assert.deepEqual(restored.state, state);
    await store.rollbackScanTransaction();
  }
});


test("saved daily VWAP can be read by symbol and UTC date", async () => {
  const db = fakeConnection();
  db.queryRows = [{ utc_date: "2026-12-01", sum_price_volume: 12345, sum_volume: 100, daily_candle_count: 48, last_open_time: "2026-12-01T11:45:00.000Z", is_valid: 1 }];
  const store = createLocalSqliteStore(db);
  const row = await store.getDailyVwap("BTC_USDT", "2026-12-01");
  assert.deepEqual(row, {
    utc_date: "2026-12-01", vwap_daily: 123.45, daily_candle_count: 48
  });
  assert.match(db.queries.at(-1).statement, /FROM mexc_daily_vwap_accumulator/);
  assert.deepEqual(db.queries.at(-1).values, ["BTC_USDT", "2026-12-01"]);
  assert.equal(await store.getDailyVwap("BTC_USDT", "invalid-date"), null);
});


test("contract registry reports first-seen listings, inactive states and disappeared symbols", async () => {
  const db = fakeConnection();
  let registryRows = [];
  let storedRows = [];
  const originalQuery = db.query.bind(db);
  db.query = async function(statement, values) {
    if (statement.includes("FROM mexc_contract_registry")) return { values: registryRows };
    if (statement.includes("stored_symbols")) return { values: storedRows };
    return originalQuery(statement, values);
  };
  const store = createLocalSqliteStore(db);
  await store.initialize();
  await store.beginScanTransaction();
  const first = await store.commitScan({
    activeSymbols: ["NEW_USDT"],
    contractDetails: [{
      symbol: "NEW_USDT", state: 0, isNew: true,
      createTime: Date.parse("2026-12-09T00:00:00.000Z"), openingTime: null
    }],
    serverNowIso: "2026-12-10T12:00:00.000Z"
  });
  assert.deepEqual(first.newListings, ["NEW_USDT"]);
  assert.deepEqual(first.inactiveContracts, []);

  registryRows = [
    { symbol: "NEW_USDT", state: 0, first_seen_at: "2026-12-10T12:00:00.000Z" },
    { symbol: "PAUSED_USDT", state: 0, first_seen_at: "2026-12-10T12:00:00.000Z" },
    { symbol: "REMOVED_USDT", state: 0, first_seen_at: "2026-12-10T12:00:00.000Z" }
  ];
  storedRows = [{ symbol: "PAUSED_USDT" }, { symbol: "REMOVED_USDT" }];
  await store.beginScanTransaction();
  const next = await store.commitScan({
    activeSymbols: ["NEW_USDT"],
    contractDetails: [
      { symbol: "NEW_USDT", state: 0 },
      { symbol: "PAUSED_USDT", state: 4 }
    ],
    serverNowIso: "2026-12-10T12:15:00.000Z"
  });
  assert.deepEqual(next.newListings, []);
  assert.deepEqual(next.inactiveContracts, [
    { symbol: "PAUSED_USDT", state: 4 },
    { symbol: "REMOVED_USDT", state: -1 }
  ]);
  assert.deepEqual(next.removedSymbols.sort(), ["PAUSED_USDT", "REMOVED_USDT"]);
});


test("HARSI incremental history is loaded in bounded batch queries", async () => {
  const db = fakeConnection();
  db.query = async function(statement, values) {
    this.queries.push({ statement, values });
    if (statement.includes("FROM mexc_schema_migrations")) {
      return { values: this.migrationIds.filter((id) => id === values?.[0]).map((migration_id) => ({ migration_id })) };
    }
    if (statement.includes("FROM mexc_harsi_calculation_state")) {
      return { values: [{
        symbol: "BTC_USDT", last_open_time: "2026-12-01T00:00:00.000Z",
        calculation_version: "jayrogers-harsi-wilder-rsi-210-v2",
        state_json: JSON.stringify({ processedCandles: 220, calculationVersion: "jayrogers-harsi-wilder-rsi-210-v2" })
      }] };
    }
    if (statement.includes("FROM mexc_price_filter_candles")) {
      return { values: [
        { symbol: "BTC_USDT", open_time: "2026-11-30T23:55:00.000Z", close_time: "2026-12-01T00:00:00.000Z",
          open_price: "10", high_price: "12", low_price: "9", close_price: "11" },
        { symbol: "BTC_USDT", open_time: "2026-12-01T00:00:00.000Z", close_time: "2026-12-01T00:05:00.000Z",
          open_price: "11", high_price: "13", low_price: "10", close_price: "12" }
      ] };
    }
    if (statement.includes("FROM mexc_harsi_ram")) {
      return { values: [{ symbol: "BTC_USDT", ...outputRow(0) }] };
    }
    return { values: [] };
  };
  const store = createLocalSqliteStore(db);
  const loaded = await store.getHarsiIncrementalDataBatch(["BTC_USDT", "ETH_USDT", "BTC_USDT"], "Min5");
  assert.deepEqual(Object.keys(loaded), ["BTC_USDT", "ETH_USDT"]);
  assert.equal(loaded.BTC_USDT.saved.lastOpenTime, "2026-12-01T00:00:00.000Z");
  assert.equal(loaded.BTC_USDT.saved.state.processedCandles, 220);
  assert.deepEqual(loaded.BTC_USDT.candles.map((row) => row.close_price), [11, 12]);
  assert.equal(loaded.BTC_USDT.rows.length, 1);
  assert.equal(loaded.BTC_USDT.rows[0].ha_close, 52);
  assert.deepEqual(loaded.ETH_USDT, { saved: null, candles: [], rows: [] });
  const dataQueries = db.queries.filter((query) => /FROM mexc_(harsi_calculation_state|price_filter_candles|harsi_ram)/.test(query.statement));
  assert.equal(dataQueries.length, 3);
  for (const query of dataQueries) assert.deepEqual(query.values, ["Min5", "BTC_USDT", "ETH_USDT"]);
});
