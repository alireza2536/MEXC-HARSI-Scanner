import { HISTORY_CANDLES_BY_TIMEFRAME } from "./candle-history-cache.js";

const DATABASE_NAME = "harsi_local";
const DATABASE_VERSION = 1;
const RESULT_RETENTION_DAYS = 7;

const SCHEMA = [
  "DROP TABLE IF EXISTS mexc_harsi_results_15m",
  "DROP TABLE IF EXISTS mexc_harsi_results_5m",
  "DROP TABLE IF EXISTS mexc_harsi_results_1h",
  "DROP TABLE IF EXISTS mexc_harsi_results_4h",
  "DROP TABLE IF EXISTS mexc_futures_ohlcv_5m",
  "DROP TABLE IF EXISTS mexc_futures_ohlcv_15m",
  "DROP TABLE IF EXISTS mexc_futures_ohlcv_1h",
  "DROP TABLE IF EXISTS mexc_futures_ohlcv_4h",
  "DROP TABLE IF EXISTS mexc_incremental_harsi_state",





  `CREATE TABLE IF NOT EXISTS mexc_daily_vwap (
    symbol TEXT NOT NULL,
    utc_date TEXT NOT NULL,
    vwap_daily REAL,
    daily_candle_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, utc_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_local_daily_vwap_date
    ON mexc_daily_vwap(utc_date DESC, symbol)`,
  `CREATE TABLE IF NOT EXISTS mexc_harsi_ram (
    symbol TEXT NOT NULL,
    timeframe TEXT NOT NULL CHECK(timeframe IN ('Min5','Min15','Min60','Min240')),
    open_time TEXT NOT NULL,
    close_time TEXT NOT NULL,
    rsi_open REAL, rsi_high REAL, rsi_low REAL, rsi_close REAL,
    ha_open REAL, ha_high REAL, ha_low REAL, ha_close REAL,
    candle_close REAL,
    previous_candle_close REAL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, timeframe, open_time)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mexc_harsi_ram_latest
    ON mexc_harsi_ram(timeframe, symbol, open_time DESC)`,
  `CREATE TABLE IF NOT EXISTS mexc_price_filter_candles (
    symbol TEXT NOT NULL,
    timeframe TEXT NOT NULL CHECK(timeframe IN ('Min5','Min15','Min60','Min240')),
    open_time TEXT NOT NULL,
    close_time TEXT NOT NULL,
    open_price REAL NOT NULL,
    high_price REAL NOT NULL,
    low_price REAL NOT NULL,
    close_price REAL NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, timeframe, open_time)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_price_filter_candles_latest
    ON mexc_price_filter_candles(timeframe, symbol, open_time DESC)`,
  `CREATE TABLE IF NOT EXISTS mexc_daily_vwap_state (
    symbol TEXT NOT NULL,
    utc_date TEXT NOT NULL,
    vwap_daily REAL,
    daily_candle_count INTEGER NOT NULL DEFAULT 0,
    last_closed_candle_open_time TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, utc_date)
  )`,
  `DROP TABLE IF EXISTS mexc_test_ohlcv_5m`,
  `CREATE TABLE IF NOT EXISTS mexc_schema_migrations (
    migration_id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS mexc_timeframe_refresh_state (
    timeframe TEXT PRIMARY KEY,
    candle_open_time TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`
];

export function createLocalSqliteStore(sqliteConnection) {
  if (!sqliteConnection || typeof sqliteConnection.execute !== "function"
      || typeof sqliteConnection.run !== "function"
      || typeof sqliteConnection.query !== "function"
      || typeof sqliteConnection.executeSet !== "function"
      || typeof sqliteConnection.beginTransaction !== "function"
      || typeof sqliteConnection.commitTransaction !== "function"
      || typeof sqliteConnection.rollbackTransaction !== "function") {
    throw new TypeError("A Capacitor SQLite connection is required.");
  }

  let initialized = false;
  let initializationPromise = null;
  let writeQueue = Promise.resolve();
  let scanTransactionActive = false;
  let scanTransactionStartedAt = null;

  function throwIfAborted(signal) {
    if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
  }

  function serializeWrite(operation, signal) {
    const run = async () => {
      throwIfAborted(signal);
      return operation();
    };
    const result = writeQueue.then(run, run);
    writeQueue = result.catch(() => {});
    return result;
  }

  async function initialize() {
    if (initialized) return;
    if (!initializationPromise) {
      initializationPromise = (async () => {
        await sqliteConnection.query("PRAGMA foreign_keys = ON;");
        for (const statement of SCHEMA) await sqliteConnection.execute(statement);
        initialized = true;
      })().catch((error) => {
        initializationPromise = null;
        throw error;
      });
    }
    await initializationPromise;
  }

  async function upsertMany(statement, rows, columns, batchSize = 500, signal) {
    for (let offset = 0; offset < rows.length; offset += batchSize) {
      throwIfAborted(signal);
      const batch = rows.slice(offset, offset + batchSize);
      const operations = batch.map((row) => ({ statement, values: valuesFor(row, columns) }));
      if (operations.length) await sqliteConnection.executeSet(operations, true);
    }
  }

  async function executeScanOperations(operations, signal) {
    throwIfAborted(signal);
    if (!scanTransactionActive) throw new Error("No active scan transaction.");
    for (let offset = 0; offset < operations.length; offset += 500) {
      throwIfAborted(signal);
      await sqliteConnection.executeSet(operations.slice(offset, offset + 500), false);
    }
  }

  async function executeTimedStage(name, operation) {
    const startedAt = Date.now();
    try {
      return await operation();
    } finally {
      console.info(`[SQLite commitScan] ${name}: ${Date.now() - startedAt} ms`);
    }
  }

  function candleRetentionStatement(table, timeframe) {
    if (timeframe === "Min5" || timeframe === "Min15" || timeframe === "Min60" || timeframe === "Min240") {
      // Materialize one retention boundary per symbol. This avoids recalculating
      // the 2323rd-newest timestamp for every old candle in either scan.
      return `WITH retention_cutoffs AS MATERIALIZED (
        SELECT symbols.symbol,
          (
            SELECT keep.open_time
            FROM ${table} AS keep
            WHERE keep.symbol = symbols.symbol
            ORDER BY keep.open_time DESC
            LIMIT 1 OFFSET ${getHistoryCandleLimit(timeframe) - 1}
          ) AS cutoff
        FROM (SELECT DISTINCT symbol FROM ${table}) AS symbols
      )
      DELETE FROM ${table}
      WHERE EXISTS (
        SELECT 1
        FROM retention_cutoffs AS cutoff
        WHERE cutoff.symbol = ${table}.symbol
          AND cutoff.cutoff IS NOT NULL
          AND ${table}.open_time < cutoff.cutoff
      )`;
    }

    return `DELETE FROM ${table}
      WHERE rowid IN (
        SELECT old.rowid
        FROM ${table} AS old
        WHERE old.open_time < (
          SELECT keep.open_time
          FROM ${table} AS keep
          WHERE keep.symbol = old.symbol
          ORDER BY keep.open_time DESC
          LIMIT 1 OFFSET ${getHistoryCandleLimit(timeframe) - 1}
        )
      )`;
  }

  return {
    databaseName: DATABASE_NAME,
    databaseVersion: DATABASE_VERSION,
    async initialize() {
      await initialize();
    },
    async beginScanTransaction(signal) {
      throwIfAborted(signal);
      await initialize();
      await serializeWrite(async () => {
        throwIfAborted(signal);
        if (scanTransactionActive) throw new Error("A scan transaction is already active.");
        await sqliteConnection.beginTransaction();
        scanTransactionStartedAt = Date.now();
        scanTransactionActive = true;
      }, signal);
    },
    async rollbackScanTransaction() {
      await serializeWrite(async () => {
        if (!scanTransactionActive) return;
        try {
          await sqliteConnection.rollbackTransaction();
        } finally {
          scanTransactionActive = false;
          scanTransactionStartedAt = null;
        }
      });
    },
    async persistDailyVwapBatch(rows, signal) {
      throwIfAborted(signal);
      if (!Array.isArray(rows)) throw new TypeError("Daily VWAP rows must be an array.");
      if (rows.length === 0) return 0;
      await initialize();
      return serializeWrite(async () => {
        throwIfAborted(signal);
        if (!scanTransactionActive) throw new Error("Daily VWAP persistence requires an active scan transaction.");
        const statement = `INSERT INTO mexc_daily_vwap
          (symbol, utc_date, vwap_daily, daily_candle_count)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(symbol, utc_date) DO UPDATE SET
            vwap_daily = excluded.vwap_daily,
            daily_candle_count = excluded.daily_candle_count,
            updated_at = CURRENT_TIMESTAMP`;
        const operations = rows.map((row) => {
          if (typeof row.symbol !== "string" || !row.symbol
              || typeof row.utc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.utc_date)
              || !Number.isInteger(row.daily_candle_count) || row.daily_candle_count < 0
              || (row.vwap_daily !== null && !Number.isFinite(row.vwap_daily))) {
            throw new TypeError("Invalid daily VWAP row.");
          }
          return {
            statement,
            values: [row.symbol, row.utc_date, row.vwap_daily, row.daily_candle_count]
          };
        });
        await executeScanOperations(operations, signal);
        return operations.length;
      }, signal);
    },
    async commitScan(
      { timeframes = [], refreshEntries = [], serverNowIso = new Date().toISOString() } = {},
      signal,
      { onStage = null, onBeforeCommit = null } = {}
    ) {
      throwIfAborted(signal);
      await initialize();
      if (!scanTransactionActive) throw new Error("No active scan transaction to commit.");
      const touchedTimeframes = new Set(timeframes);
      const dailyVwapCleanupOperations = [];
      const refreshOperations = [];

      for (const { timeframe, candleCloseTime } of refreshEntries) {
        if (!touchedTimeframes.has(timeframe)) {
          throw new Error(`Refresh timestamp supplied without scan data for ${timeframe}.`);
        }
        refreshOperations.push({
          statement: `INSERT INTO mexc_timeframe_refresh_state (timeframe, candle_open_time, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(timeframe) DO UPDATE SET
              candle_open_time = excluded.candle_open_time,
              updated_at = excluded.updated_at`,
          values: [timeframe, candleCloseTime, candleCloseTime]
        });
      }

      const vwapCutoffDate = new Date(Date.parse(serverNowIso) - RESULT_RETENTION_DAYS * 86400000)
        .toISOString().slice(0, 10);
      dailyVwapCleanupOperations.push({
        statement: "DELETE FROM mexc_daily_vwap WHERE utc_date < ?",
        values: [vwapCutoffDate]
      });
      const totalOperationCount = dailyVwapCleanupOperations.length + refreshOperations.length;
      const finalizationStartedAt = Date.now();
      const timingMetrics = {};
      try {
        await serializeWrite(async () => {
          const runFinalizationStage = async (name, metricKey, operations) => {
            throwIfAborted(signal);
            onStage?.(name);
            const stageStartedAt = Date.now();
            try {
              await executeTimedStage(name, () => executeScanOperations(operations, signal));
            } finally {
              timingMetrics[metricKey] = Date.now() - stageStartedAt;
            }
          };
          await runFinalizationStage("پاک‌سازی تاریخچه VWAP روزانه", "dailyVwapCleanupMs", dailyVwapCleanupOperations);
          await runFinalizationStage("ذخیره زمان‌های به‌روزرسانی", "refreshStateWriteMs", refreshOperations);
          throwIfAborted(signal);
          // This is the single point after which rollback is no longer safe:
          // all cancellable cleanup has completed and COMMIT is about to begin.
          onBeforeCommit?.();
          throwIfAborted(signal);
          const commitStartedAt = Date.now();
          try {
            await executeTimedStage("COMMIT تراکنش", () => sqliteConnection.commitTransaction());
          } finally {
            timingMetrics.sqliteCommitMs = Date.now() - commitStartedAt;
          }
          timingMetrics.scanTransactionOpenMs = Date.now()
            - (scanTransactionStartedAt ?? finalizationStartedAt);
          scanTransactionActive = false;
          scanTransactionStartedAt = null;
        }, signal);
      } finally {
        timingMetrics.totalFinalizationMs = Date.now() - finalizationStartedAt;
      }
      return {
        operationCount: totalOperationCount,
        timeframes: [...touchedTimeframes],
        timingMetrics: { ...timingMetrics }
      };
    },
    async getDailyVwap(symbol, utcDate) {
      await initialize();
      if (typeof symbol !== "string" || !symbol.trim()
          || typeof utcDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) {
        throw new TypeError("A symbol and UTC date are required to read daily VWAP.");
      }
      const result = await sqliteConnection.query(
        `SELECT vwap_daily, daily_candle_count
         FROM mexc_daily_vwap
         WHERE symbol = ? AND utc_date = ?
         LIMIT 1`,
        [symbol, utcDate]
      );
      return result.values?.[0] || { vwap_daily: null, daily_candle_count: 0 };
    },
    async getTimeframeRefreshTimes() {
      await initialize();
      const result = await sqliteConnection.query(
        `SELECT timeframe, candle_open_time AS refreshed_at
         FROM mexc_timeframe_refresh_state`
      );
      return Object.fromEntries((result.values || []).map((row) => [row.timeframe, row.refreshed_at]));
    },
    async setTimeframeRefreshTimes(entries, signal) {
      throwIfAborted(signal);
      if (!Array.isArray(entries) || entries.some(({ timeframe, candleCloseTime }) =>
        !["Min5", "Min15", "Min60", "Min240"].includes(timeframe)
        || typeof candleCloseTime !== "string"
        || !Number.isFinite(Date.parse(candleCloseTime))
      )) {
        throw new TypeError("Valid timeframe refresh entries are required.");
      }
      if (!entries.length) return;
      await initialize();
      throwIfAborted(signal);
      const operations = entries.map(({ timeframe, candleCloseTime }) => ({
        statement: `INSERT INTO mexc_timeframe_refresh_state (timeframe, candle_open_time, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(timeframe) DO UPDATE SET
            candle_open_time = excluded.candle_open_time,
            updated_at = excluded.updated_at`,
        values: [timeframe, candleCloseTime, candleCloseTime]
      }));
      await serializeWrite(() => sqliteConnection.executeSet(operations, true), signal);
    },
    async setTimeframeRefreshTime(timeframe, candleCloseTime, signal) {
      if (!["Min5", "Min15", "Min60", "Min240"].includes(timeframe)) {
        throw new TypeError("Unsupported timeframe refresh state.");
      }
      if (typeof candleCloseTime !== "string" || !Number.isFinite(Date.parse(candleCloseTime))) {
        throw new TypeError("A valid candle close time is required.");
      }
      return this.setTimeframeRefreshTimes([{ timeframe, candleCloseTime }], signal);
    },
    async persistHarsiRamBatch(items, signal) {
      throwIfAborted(signal);
      if (!Array.isArray(items)) throw new TypeError("HARSI RAM batches must be an array.");
      if (!items.length) return 0;
      await initialize();
      return serializeWrite(async () => {
        throwIfAborted(signal);
        if (!scanTransactionActive) throw new Error("HARSI RAM writes require an active scan transaction.");
        const operations = [];
        for (const item of items) {
          if (!item || typeof item.symbol !== "string" || !item.symbol.trim()
              || !["Min5", "Min15", "Min60", "Min240"].includes(item.timeframe)
              || !Array.isArray(item.rows) || item.rows.length < 1 || item.rows.length > 18) {
            throw new TypeError("Invalid HARSI RAM result; one to eighteen calculated rows are required.");
          }
          operations.push({ statement: "DELETE FROM mexc_harsi_ram WHERE symbol = ? AND timeframe = ?", values: [item.symbol, item.timeframe] });
          for (const row of item.rows) {
            const numeric = ["rsi_open","rsi_high","rsi_low","rsi_close","ha_open","ha_high","ha_low","ha_close"];
            if (!row || typeof row.open_time !== "string" || typeof row.close_time !== "string"
                || !numeric.every((key) => Number.isFinite(Number(row[key])))) throw new TypeError("Invalid calculated HARSI output row.");
            operations.push({
              statement: `INSERT INTO mexc_harsi_ram
                (symbol,timeframe,open_time,close_time,rsi_open,rsi_high,rsi_low,rsi_close,
                 ha_open,ha_high,ha_low,ha_close)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
              values: [item.symbol,item.timeframe,row.open_time,row.close_time,row.rsi_open,row.rsi_high,row.rsi_low,row.rsi_close,
                row.ha_open,row.ha_high,row.ha_low,row.ha_close,item.candleClose ?? null,item.previousCandleClose ?? null]
            });
          }
        }
        await executeScanOperations(operations, signal);
        return items.length;
      }, signal);
    },
    async persistPriceFilterCandles(items, signal) {
      throwIfAborted(signal);
      if (!Array.isArray(items)) throw new TypeError("Price-filter candle batches must be an array.");
      if (!items.length) return 0;
      await initialize();
      return serializeWrite(async () => {
        throwIfAborted(signal);
        if (!scanTransactionActive) throw new Error("Price-filter writes require an active scan transaction.");
        const operations = [];
        for (const item of items) {
          if (!item || typeof item.symbol !== "string" || !item.symbol.trim()
              || !["Min5","Min15","Min60","Min240"].includes(item.timeframe)
              || !Array.isArray(item.candles) || item.candles.length < 1 || item.candles.length > 2) {
            throw new TypeError("Each price-filter result must contain one or two candles.");
          }
          operations.push({statement:"DELETE FROM mexc_price_filter_candles WHERE symbol=? AND timeframe=?",
            values:[item.symbol,item.timeframe]});
          for (const candle of item.candles) {
            const openTime=candle?.open_time, closeTime=candle?.close_time;
            const fields=["open_price","high_price","low_price","close_price"];
            if (typeof openTime!=="string" || !Number.isFinite(Date.parse(openTime))
                || typeof closeTime!=="string" || !Number.isFinite(Date.parse(closeTime))
                || !fields.every((field)=>Number.isFinite(Number(candle[field])))) {
              throw new TypeError("Invalid price-filter candle.");
            }
            operations.push({statement:`INSERT INTO mexc_price_filter_candles
              (symbol,timeframe,open_time,close_time,open_price,high_price,low_price,close_price)
              VALUES (?,?,?,?,?,?,?,?)`,
              values:[item.symbol,item.timeframe,openTime,closeTime,candle.open_price,candle.high_price,candle.low_price,candle.close_price]});
          }
        }
        await executeScanOperations(operations,signal);
        return items.length;
      },signal);
    },
    async getPriceFilterResultsBatch(symbols,timeframe) {
      await initialize();
      const uniqueSymbols=[...new Set((symbols||[]).filter((value)=>typeof value==="string"&&value.trim()))];
      if(!uniqueSymbols.length)return Object.create(null);
      if(!["Min5","Min15","Min60","Min240"].includes(timeframe))throw new TypeError("A supported timeframe is required.");
      const placeholders=uniqueSymbols.map(()=>"?").join(", ");
      const result=await sqliteConnection.query(
        `SELECT symbols.symbol,
          (SELECT close_price FROM mexc_price_filter_candles c
           WHERE c.symbol=symbols.symbol AND c.timeframe=? ORDER BY c.open_time DESC LIMIT 1) AS candle_close,
          (SELECT close_price FROM mexc_price_filter_candles p
           WHERE p.symbol=symbols.symbol AND p.timeframe=? ORDER BY p.open_time DESC LIMIT 1 OFFSET 1) AS previous_candle_close
         FROM (SELECT DISTINCT symbol FROM mexc_price_filter_candles
               WHERE timeframe=? AND symbol IN (${placeholders})) symbols`,
        [timeframe,timeframe,timeframe,...uniqueSymbols]
      );
      const rows=Object.create(null);
      for(const row of result.values||[])rows[row.symbol]={
        candleClose:row.candle_close==null?null:Number(row.candle_close),
        previousCandleClose:row.previous_candle_close==null?null:Number(row.previous_candle_close)
      };
      return rows;
    },
    async getHarsiRamResultsBatch(symbols, timeframe, utcDate = new Date().toISOString().slice(0, 10)) {
      await initialize();
      const uniqueSymbols = [...new Set((symbols || []).filter((value) => typeof value === "string" && value.trim()))];
      if (!uniqueSymbols.length) return Object.create(null);
      if (!["Min5", "Min15", "Min60", "Min240"].includes(timeframe)
          || typeof utcDate !== "string" || !/^\\d{4}-\\d{2}-\\d{2}$/.test(utcDate)) throw new TypeError("A supported timeframe and UTC date are required.");
      const placeholders = uniqueSymbols.map(() => "?").join(", ");
      const result = await sqliteConnection.query(
        `SELECT h.symbol,h.open_time AS last_candle_open_time,h.ha_close,h.candle_close,h.previous_candle_close,v.vwap_daily
         FROM mexc_harsi_ram h
         LEFT JOIN mexc_daily_vwap v ON v.symbol=h.symbol AND v.utc_date=?
         WHERE h.timeframe=? AND h.symbol IN (${placeholders})
           AND h.open_time=(SELECT MAX(latest.open_time) FROM mexc_harsi_ram latest
             WHERE latest.symbol=h.symbol AND latest.timeframe=h.timeframe)`,
        [utcDate,timeframe,...uniqueSymbols]
      );
      const rows = Object.create(null);
      for (const row of result.values || []) rows[row.symbol] = {
        symbol: row.symbol, timeframe, candleOpenTime: row.last_candle_open_time || null,
        haClose: row.ha_close == null ? null : Number(row.ha_close),
        vwapDaily: row.vwap_daily == null ? null : Number(row.vwap_daily)
      };
      return rows;
    },
    async getDailyVwapState(symbol, utcDate) {
      await initialize();
      if (typeof symbol !== "string" || !symbol.trim()
          || typeof utcDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) {
        throw new TypeError("A symbol and UTC date are required to read daily VWAP state.");
      }
      const result = await sqliteConnection.query(
        `SELECT symbol, utc_date, vwap_daily, daily_candle_count,
                last_closed_candle_open_time, updated_at
         FROM mexc_daily_vwap_state
         WHERE symbol = ? AND utc_date = ? LIMIT 1`,
        [symbol, utcDate]
      );
      return result.values?.[0] || null;
    },
    async persistDailyVwapStateBatch(rows, signal) {
      throwIfAborted(signal);
      if (!Array.isArray(rows)) throw new TypeError("Daily VWAP state rows must be an array.");
      if (!rows.length) return 0;
      await initialize();
      return serializeWrite(async () => {
        throwIfAborted(signal);
        if (!scanTransactionActive) throw new Error("Daily VWAP state writes require an active scan transaction.");
        const statement = `INSERT INTO mexc_daily_vwap_state
          (symbol, utc_date, vwap_daily, daily_candle_count, last_closed_candle_open_time)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(symbol, utc_date) DO UPDATE SET
            vwap_daily = excluded.vwap_daily,
            daily_candle_count = excluded.daily_candle_count,
            last_closed_candle_open_time = excluded.last_closed_candle_open_time,
            updated_at = CURRENT_TIMESTAMP`;
        const operations = rows.map((row) => {
          if (!row || typeof row.symbol !== "string" || !row.symbol.trim()
              || typeof row.utc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.utc_date)
              || !Number.isInteger(row.daily_candle_count) || row.daily_candle_count < 0
              || (row.vwap_daily !== null && !Number.isFinite(Number(row.vwap_daily)))
              || (row.last_closed_candle_open_time !== null
                && row.last_closed_candle_open_time !== undefined
                && !Number.isFinite(Date.parse(row.last_closed_candle_open_time)))) {
            throw new TypeError("Invalid daily VWAP state row.");
          }
          return {
            statement,
            values: [
              row.symbol, row.utc_date,
              row.vwap_daily === null ? null : Number(row.vwap_daily),
              row.daily_candle_count,
              row.last_closed_candle_open_time || null
            ]
          };
        });
        await executeScanOperations(operations, signal);
        return operations.length;
      }, signal);
    },
    async close() {
      // Connection lifecycle is owned by the Android bridge, not this store.
    }
  };
}

export const LOCAL_STORE_LIMITS = Object.freeze({
  historyCandles: HISTORY_CANDLES_BY_TIMEFRAME.Min15,
  historyCandlesByTimeframe: HISTORY_CANDLES_BY_TIMEFRAME,
  resultRetentionDays: RESULT_RETENTION_DAYS
});
