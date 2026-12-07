import { getHistoryCandleLimit, HISTORY_CANDLES_BY_TIMEFRAME } from "./candle-history-cache.js";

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
  "DROP TABLE IF EXISTS mexc_price_filter_candles",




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

const CANDLE_COLUMNS = [
  "symbol", "open_time", "close_time", "open_price", "high_price",
  "low_price", "close_price", "volume", "amount"
];
function tablesFor(timeframe = "Min15") {
  if (timeframe === "Min5") return { candles: "mexc_futures_ohlcv_5m" };
  if (timeframe === "Min15") return { candles: "mexc_futures_ohlcv_15m" };
  if (timeframe === "Min60") return { candles: "mexc_futures_ohlcv_1h" };
  if (timeframe === "Min240") return { candles: "mexc_futures_ohlcv_4h" };
  throw new Error(`Unsupported timeframe: ${timeframe}`);
}

function valuesFor(row, columns) {
  return columns.map((column) => row[column] ?? null);
}

function upsertStatement(table, columns) {
  const placeholders = columns.map(() => "?").join(", ");
  const updates = columns
    .filter((column) => column !== "symbol" && column !== "open_time")
    .map((column) => column + " = excluded." + column)
    .concat("updated_at = CURRENT_TIMESTAMP");
  return `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})
    ON CONFLICT(symbol, open_time) DO UPDATE SET ${updates.join(", ")}`;
}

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
    async getHistoricalCandles(symbol, beforeOpenTime, limit = null, timeframe = "Min15") {
      const histories = await this.getHistoricalCandlesBatch(
        [symbol], beforeOpenTime, limit, timeframe
      );
      return histories[symbol] || [];
    },
    async getHistoricalCandlesBatch(symbols, beforeOpenTime, limit = null, timeframe = "Min15") {
      await initialize();
      const uniqueSymbols = [...new Set((symbols || []).filter((symbol) => typeof symbol === "string" && symbol))];
      if (uniqueSymbols.length === 0) return Object.create(null);
      const tables = tablesFor(timeframe);
      const timeframeLimit = getHistoryCandleLimit(timeframe);
      const requestedLimit = Number.isFinite(Number(limit)) && Number(limit) > 0
        ? Math.floor(Number(limit))
        : timeframeLimit;
      const safeLimit = Math.max(1, Math.min(timeframeLimit, requestedLimit));
      let result;
      let compactHistories = null;
      if (timeframe === "Min5") {
        // Compact JSON rows reduce repeated object keys and native-to-JS
        // marshalling across the Capacitor bridge for the 1.2M-row HARSI read.
        // Each inner query remains a bounded primary-key range scan.
        const compactQueries = uniqueSymbols.map(() =>
          `SELECT ? AS symbol,
             (SELECT json_group_array(json_array(
                open_time, close_time, open_price, high_price, low_price,
                close_price, volume, amount
              ))
              FROM (
                SELECT open_time, close_time, open_price, high_price, low_price,
                       close_price, volume, amount
                FROM (
                  SELECT open_time, close_time, open_price, high_price, low_price,
                         close_price, volume, amount
                  FROM ${tables.candles}
                  WHERE symbol = ? AND open_time < ?
                  ORDER BY open_time DESC
                  LIMIT ?
                ) AS newest
                ORDER BY open_time ASC
              )) AS candles_json`
        );
        try {
          result = await sqliteConnection.query(
            compactQueries.join("\nUNION ALL\n"),
            uniqueSymbols.flatMap((symbol) => [symbol, symbol, beforeOpenTime, safeLimit])
          );
          compactHistories = Object.create(null);
          for (const row of result.values || []) {
            const candles = JSON.parse(row.candles_json || "[]");
            compactHistories[row.symbol] = candles.map((values) => ({
              symbol: row.symbol,
              open_time: values[0],
              close_time: values[1],
              open_price: values[2],
              high_price: values[3],
              low_price: values[4],
              close_price: values[5],
              volume: values[6],
              amount: values[7]
            }));
          }
        } catch (error) {
          const message = String(error?.message || error).toLowerCase();
          if (!message.includes("json")) throw error;
          // Compatibility fallback for older SQLite builds without JSON1.
          compactHistories = null;
          result = null;
        }
      }
      if (!compactHistories) {
        if (timeframe === "Min5" || timeframe === "Min60") {
          // Bounded primary-key range scans; one UNION ALL query per 50 symbols.
          const perSymbolQueries = uniqueSymbols.map(() =>
            `SELECT * FROM (
               SELECT ${CANDLE_COLUMNS.join(", ")}
               FROM ${tables.candles}
               WHERE symbol = ? AND open_time < ?
               ORDER BY open_time DESC
               LIMIT ?
             )`
          );
          result = await sqliteConnection.query(
            `SELECT ${CANDLE_COLUMNS.join(", ")}
             FROM (${perSymbolQueries.join("\nUNION ALL\n")}) AS recent_history`,
            uniqueSymbols.flatMap((symbol) => [symbol, beforeOpenTime, safeLimit])
          );
        } else {
          const placeholders = uniqueSymbols.map(() => "?").join(", ");
          result = await sqliteConnection.query(
            `WITH ranked_history AS (
               SELECT ${CANDLE_COLUMNS.join(", ")},
                      ROW_NUMBER() OVER (
                        PARTITION BY symbol ORDER BY open_time DESC
                      ) AS history_rank
               FROM ${tables.candles}
               WHERE symbol IN (${placeholders}) AND open_time < ?
             )
             SELECT ${CANDLE_COLUMNS.join(", ")}
             FROM ranked_history
             WHERE history_rank <= ?
             ORDER BY symbol ASC, open_time DESC`,
            [...uniqueSymbols, beforeOpenTime, safeLimit]
          );
        }
      }
      const histories = Object.create(null);
      for (const symbol of uniqueSymbols) {
        histories[symbol] = compactHistories?.[symbol] || [];
      }
      if (!compactHistories) {
        for (const candle of result.values || []) {
          histories[candle.symbol]?.push(candle);
        }
      }
      for (const symbol of uniqueSymbols) {
        if (timeframe === "Min5" && compactHistories) continue;
        if (timeframe === "Min5" || timeframe === "Min60") {
          histories[symbol].sort((a, b) => a.open_time.localeCompare(b.open_time));
        } else {
          histories[symbol].reverse();
        }
      }
      return histories;
    },
    async upsertCandles(rows, timeframe = "Min15", signal) {
      throwIfAborted(signal);
      await initialize();
      await serializeWrite(() => upsertMany(
        upsertStatement(tablesFor(timeframe).candles, CANDLE_COLUMNS),
        rows,
        CANDLE_COLUMNS,
        500,
        signal
      ), signal);
    },
    // Persist each completed 50-contract batch inside the scan-wide open transaction.
    async persistCurrentBatch(items, timeframe = "Min15", signal) {
      throwIfAborted(signal);
      await initialize();
      return serializeWrite(async () => {
        throwIfAborted(signal);
        if (!scanTransactionActive) throw new Error("No active scan transaction.");
        let operations = [];
        const tables = tablesFor(timeframe);
        const candleStatement = upsertStatement(tables.candles, CANDLE_COLUMNS);

        // Keep only one bounded SQLite executeSet chunk in memory at a time.
        async function flushOperations() {
          if (!operations.length) return;
          const batch = operations;
          operations = [];
          await executeScanOperations(batch, signal);
        }
        // Queue synchronously; only cross the async boundary when a native
        // SQLite chunk is full. This avoids one Promise/await per SQL row.
        function queueOperation(operation) {
          throwIfAborted(signal);
          operations.push(operation);
        }

        for (const item of items) {
          throwIfAborted(signal);
          for (const candle of item.historicalCandles || []) {
            queueOperation({ statement: candleStatement, values: valuesFor(candle, CANDLE_COLUMNS) });
            if (operations.length >= 500) await flushOperations();
          }
          queueOperation({ statement: candleStatement, values: valuesFor(item.current, CANDLE_COLUMNS) });
          if (operations.length >= 500) await flushOperations();

        }

        await flushOperations();
        return items.length;
      }, signal);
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
      const candleCleanupOperations = [];
      const dailyVwapCleanupOperations = [];
      const refreshOperations = [];

      for (const timeframe of touchedTimeframes) {
        const tables = tablesFor(timeframe);
        candleCleanupOperations.push({
          statement: candleRetentionStatement(tables.candles, timeframe),
          values: []
        });
        // Shared daily VWAP is cleaned once below, not once per scanner timeframe.
      }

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
      const totalOperationCount = candleCleanupOperations.length
        + dailyVwapCleanupOperations.length + refreshOperations.length;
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
          await runFinalizationStage("پاک‌سازی تاریخچه کندل‌ها", "candleCleanupMs", candleCleanupOperations);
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
    async pruneCandleHistory(timeframe = "Min15") {
      await initialize();
      const tables = tablesFor(timeframe);
      await serializeWrite(() => sqliteConnection.execute(
        candleRetentionStatement(tables.candles)
      ));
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
                 ha_open,ha_high,ha_low,ha_close,candle_close,previous_candle_close)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              values: [item.symbol,item.timeframe,row.open_time,row.close_time,row.rsi_open,row.rsi_high,row.rsi_low,row.rsi_close,
                row.ha_open,row.ha_high,row.ha_low,row.ha_close,item.candleClose ?? null,item.previousCandleClose ?? null]
            });
          }
        }
        await executeScanOperations(operations, signal);
        return items.length;
      }, signal);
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
        candleClose: row.candle_close == null ? null : Number(row.candle_close),
        previousCandleClose: row.previous_candle_close == null ? null : Number(row.previous_candle_close),
        vwapDaily: row.vwap_daily == null ? null : Number(row.vwap_daily)
      };
      return rows;
    },
    async getIncrementalHarsiState(symbol, timeframe) {
      await initialize();
      if (typeof symbol !== "string" || !symbol.trim()
          || !["Min5", "Min15", "Min60", "Min120", "Min240"].includes(timeframe)) {
        throw new TypeError("A valid symbol and incremental HARSI timeframe are required.");
      }
      const result = await sqliteConnection.query(
        `SELECT symbol, timeframe, state_json, processed_candles, calculation_version,
                last_candle_open_time, pending_1h_candle_json
         FROM mexc_incremental_harsi_state
         WHERE symbol = ? AND timeframe = ? LIMIT 1`,
        [symbol, timeframe]
      );
      const row = result.values?.[0];
      if (!row) return null;
      const lastCandleOpenTime = row.last_candle_open_time || null;
      return {
        symbol: row.symbol,
        timeframe: row.timeframe,
        state: JSON.parse(row.state_json),
        processedCandles: Number(row.processed_candles) || 0,
        calculationVersion: row.calculation_version,
        lastCandleOpenTime,
        pendingHourlyCandle: row.pending_1h_candle_json
          ? JSON.parse(row.pending_1h_candle_json)
          : null
      };
    },
    async getIncrementalHarsiStatesBatch(symbols, timeframe) {
      await initialize();
      const uniqueSymbols = [...new Set((symbols || []).filter((value) =>
        typeof value === "string" && value.trim()
      ))];
      if (!uniqueSymbols.length) return Object.create(null);
      if (!["Min5", "Min15", "Min60", "Min120", "Min240"].includes(timeframe)) {
        throw new TypeError("Unsupported incremental HARSI timeframe.");
      }
      const placeholders = uniqueSymbols.map(() => "?").join(", ");
      const result = await sqliteConnection.query(
        `SELECT symbol, timeframe, state_json, processed_candles, calculation_version,
                last_candle_open_time, pending_1h_candle_json
         FROM mexc_incremental_harsi_state
         WHERE timeframe = ? AND symbol IN (${placeholders})`,
        [timeframe, ...uniqueSymbols]
      );
      const states = Object.create(null);
      for (const row of result.values || []) {
        const lastCandleOpenTime = row.last_candle_open_time || null;
        let state = null;
        let pendingHourlyCandle = null;
        try {
          state = JSON.parse(row.state_json || "null");
        } catch {
          // A malformed checkpoint is returned as invalid so the scanner can
          // rebuild it from the available consecutive OHLCV history.
        }
        try {
          pendingHourlyCandle = row.pending_1h_candle_json
            ? JSON.parse(row.pending_1h_candle_json)
            : null;
        } catch {
          // Pending legacy data is not used by the current HARSI calculation.
        }
        states[row.symbol] = {
          symbol: row.symbol,
          timeframe: row.timeframe,
          state,
          processedCandles: Number(row.processed_candles) || 0,
          calculationVersion: row.calculation_version,
          lastCandleOpenTime,
          pendingHourlyCandle
        };
      }
      return states;
    },
    async getIncrementalHarsiResultsBatch(symbols, timeframe, utcDate = new Date().toISOString().slice(0, 10)) {
      await initialize();
      const uniqueSymbols = [...new Set((symbols || []).filter((value) =>
        typeof value === "string" && value.trim()
      ))];
      if (!uniqueSymbols.length) return Object.create(null);
      if (!["Min5", "Min15", "Min60", "Min240"].includes(timeframe)
          || typeof utcDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) {
        throw new TypeError("A supported timeframe and UTC date are required to read incremental HARSI results.");
      }
      const placeholders = uniqueSymbols.map(() => "?").join(", ");
      const result = await sqliteConnection.query(
        `SELECT state.symbol, state.last_candle_open_time,
                state.state_json,
                current_filter.close_price AS close_price,
                (
                  SELECT previous_filter.close_price
                  FROM mexc_price_filter_candles previous_filter
                  WHERE previous_filter.symbol = state.symbol
                    AND previous_filter.timeframe = state.timeframe
                    AND previous_filter.open_time < state.last_candle_open_time
                  ORDER BY previous_filter.open_time DESC
                  LIMIT 1
                ) AS previous_close_price,
                vwap.vwap_daily AS vwap_daily
         FROM mexc_incremental_harsi_state state
         LEFT JOIN mexc_price_filter_candles current_filter
           ON current_filter.symbol = state.symbol
          AND current_filter.timeframe = state.timeframe
          AND current_filter.open_time = state.last_candle_open_time
         LEFT JOIN mexc_daily_vwap vwap ON vwap.symbol = state.symbol AND vwap.utc_date = ?
         WHERE state.timeframe = ? AND state.symbol IN (${placeholders})`,
        [utcDate, timeframe, ...uniqueSymbols]
      );
      const rows = Object.create(null);
      for (const row of result.values || []) {
        let savedState;
        try {
          savedState = JSON.parse(row.state_json || "{}");
        } catch {
          continue;
        }
        const rawHaClose = savedState?.harsiState?.previousHaClose;
        const haClose = rawHaClose === null || rawHaClose === undefined
          ? null : Number(rawHaClose);
        rows[row.symbol] = {
          symbol: row.symbol,
          timeframe,
          candleOpenTime: row.last_candle_open_time || null,
          haClose: Number.isFinite(haClose) ? haClose : null,
          candleClose: row.close_price === null || row.close_price === undefined
            ? null : Number(row.close_price),
          previousCandleClose: row.previous_close_price === null || row.previous_close_price === undefined
            ? null : Number(row.previous_close_price),
          vwapDaily: row.vwap_daily === null || row.vwap_daily === undefined
            ? null : Number(row.vwap_daily)
        };
      }
      return rows;
    },
    async persistIncrementalHarsiStates(items, signal) {
      throwIfAborted(signal);
      if (!Array.isArray(items)) throw new TypeError("Incremental HARSI states must be an array.");
      if (!items.length) return 0;
      await initialize();
      return serializeWrite(async () => {
        throwIfAborted(signal);
        if (!scanTransactionActive) throw new Error("Incremental HARSI state writes require an active scan transaction.");
        const statement = `INSERT INTO mexc_incremental_harsi_state
          (symbol, timeframe, state_json, processed_candles, calculation_version,
           last_candle_open_time, pending_1h_candle_json)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(symbol, timeframe) DO UPDATE SET
            state_json = excluded.state_json,
            processed_candles = excluded.processed_candles,
            calculation_version = excluded.calculation_version,
            last_candle_open_time = excluded.last_candle_open_time,
            pending_1h_candle_json = excluded.pending_1h_candle_json,
            updated_at = CURRENT_TIMESTAMP`;
        const operations = items.map((item) => {
          const state = item?.state;
          const timeframe = item?.timeframe;
          if (!item || typeof item.symbol !== "string" || !item.symbol.trim()
              || !["Min5", "Min15", "Min60", "Min120", "Min240"].includes(timeframe)
              || !state || !Number.isSafeInteger(state.processedCandles) || state.processedCandles < 0
              || typeof state.calculationVersion !== "string" || !state.calculationVersion
              || !state.harsiState || typeof state.harsiState !== "object"
              || typeof item.lastCandleOpenTime !== "string"
              || !Number.isFinite(Date.parse(item.lastCandleOpenTime))
              || (item.pendingHourlyCandle && timeframe !== "Min120")) {
            throw new TypeError("Invalid incremental HARSI state row.");
          }
          return {
            statement,
            values: [
              item.symbol,
              timeframe,
              JSON.stringify(state),
              state.processedCandles,
              state.calculationVersion,
              item.lastCandleOpenTime || null,
              item.pendingHourlyCandle ? JSON.stringify(item.pendingHourlyCandle) : null
            ]
          };
        });
        await executeScanOperations(operations, signal);
        return operations.length;
      }, signal);
    },
    async persistPriceFilterCandles(items, signal) {
      throwIfAborted(signal);
      if (!Array.isArray(items)) throw new TypeError("Price-filter candle batches must be an array.");
      if (!items.length) return 0;
      await initialize();
      return serializeWrite(async () => {
        throwIfAborted(signal);
        if (!scanTransactionActive) throw new Error("Price-filter candle writes require an active scan transaction.");
        const operations = [];
        for (const item of items) {
          const candles = item?.candles;
          if (!item || typeof item.symbol !== "string" || !item.symbol.trim()
              || !["Min5", "Min15", "Min60", "Min120", "Min240"].includes(item.timeframe)
              || !Array.isArray(candles) || candles.length < 1 || candles.length > 2
              || !candles.every((candle) =>
                candle && typeof candle.open_time === "string"
                && Number.isFinite(Date.parse(candle.open_time))
                && Number.isFinite(Number(candle.close_price))
              )
              || (candles.length === 2
                && Date.parse(candles[0].open_time) >= Date.parse(candles[1].open_time))) {
            throw new TypeError("Invalid price-filter candle row: one or two ordered closed candles are required.");
          }
          operations.push({
            statement: "DELETE FROM mexc_price_filter_candles WHERE symbol = ? AND timeframe = ?",
            values: [item.symbol, item.timeframe]
          });
          for (const candle of candles) {
            operations.push({
              statement: `INSERT INTO mexc_price_filter_candles
                (symbol, timeframe, open_time, close_price, candle_json)
                VALUES (?, ?, ?, ?, ?)`,
              values: [item.symbol, item.timeframe, candle.open_time, Number(candle.close_price), JSON.stringify(candle)]
            });
          }
        }
        await executeScanOperations(operations, signal);
        return items.length;
      }, signal);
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
