const DATABASE_NAME = "harsi_local";
const DATABASE_VERSION = 1;
const HISTORY_CANDLES = 4800;
const RESULT_RETENTION_DAYS = 7;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mexc_futures_ohlcv_15m (
    symbol TEXT NOT NULL,
    open_time TEXT NOT NULL,
    close_time TEXT NOT NULL,
    open_price REAL NOT NULL,
    high_price REAL NOT NULL,
    low_price REAL NOT NULL,
    close_price REAL NOT NULL,
    volume REAL,
    amount REAL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, open_time)
  )`,
  `DROP INDEX IF EXISTS idx_local_ohlcv_symbol_time`,
  `CREATE TABLE IF NOT EXISTS mexc_harsi_results_15m (
    symbol TEXT NOT NULL,
    open_time TEXT NOT NULL,
    close_time TEXT NOT NULL,
    rsi_open REAL,
    rsi_high REAL,
    rsi_low REAL,
    rsi_close REAL,
    ha_open REAL,
    ha_high REAL,
    ha_low REAL,
    ha_close REAL,
    scan_match INTEGER,
    calculation_version TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, open_time),
    FOREIGN KEY (symbol, open_time)
      REFERENCES mexc_futures_ohlcv_15m(symbol, open_time) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_local_harsi_time
    ON mexc_harsi_results_15m(close_time DESC)`,
  `CREATE TABLE IF NOT EXISTS mexc_futures_ohlcv_5m (
    symbol TEXT NOT NULL, open_time TEXT NOT NULL, close_time TEXT NOT NULL,
    open_price REAL NOT NULL, high_price REAL NOT NULL, low_price REAL NOT NULL,
    close_price REAL NOT NULL, volume REAL, amount REAL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, open_time)
  )`,
  `DROP INDEX IF EXISTS idx_local_ohlcv_5m_symbol_time`,
  `CREATE TABLE IF NOT EXISTS mexc_harsi_results_5m (
    symbol TEXT NOT NULL, open_time TEXT NOT NULL, close_time TEXT NOT NULL,
    rsi_open REAL, rsi_high REAL, rsi_low REAL, rsi_close REAL,
    ha_open REAL, ha_high REAL, ha_low REAL, ha_close REAL,
    scan_match INTEGER, calculation_version TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, open_time),
    FOREIGN KEY (symbol, open_time)
      REFERENCES mexc_futures_ohlcv_5m(symbol, open_time) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_local_harsi_5m_time
    ON mexc_harsi_results_5m(close_time DESC)`,
  `CREATE TABLE IF NOT EXISTS mexc_futures_ohlcv_1h (
    symbol TEXT NOT NULL, open_time TEXT NOT NULL, close_time TEXT NOT NULL,
    open_price REAL NOT NULL, high_price REAL NOT NULL, low_price REAL NOT NULL,
    close_price REAL NOT NULL, volume REAL, amount REAL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, open_time)
  )`,
  `DROP INDEX IF EXISTS idx_local_ohlcv_1h_symbol_time`,
  `CREATE TABLE IF NOT EXISTS mexc_harsi_results_1h (
    symbol TEXT NOT NULL, open_time TEXT NOT NULL, close_time TEXT NOT NULL,
    rsi_open REAL, rsi_high REAL, rsi_low REAL, rsi_close REAL,
    ha_open REAL, ha_high REAL, ha_low REAL, ha_close REAL,
    scan_match INTEGER, calculation_version TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, open_time),
    FOREIGN KEY (symbol, open_time)
      REFERENCES mexc_futures_ohlcv_1h(symbol, open_time) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_local_harsi_1h_time
    ON mexc_harsi_results_1h(close_time DESC)`,
  `CREATE TABLE IF NOT EXISTS mexc_futures_ohlcv_4h (
    symbol TEXT NOT NULL, open_time TEXT NOT NULL, close_time TEXT NOT NULL,
    open_price REAL NOT NULL, high_price REAL NOT NULL, low_price REAL NOT NULL,
    close_price REAL NOT NULL, volume REAL, amount REAL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, open_time)
  )`,
  `DROP INDEX IF EXISTS idx_local_ohlcv_4h_symbol_time`,
  `CREATE TABLE IF NOT EXISTS mexc_harsi_results_4h (
    symbol TEXT NOT NULL, open_time TEXT NOT NULL, close_time TEXT NOT NULL,
    rsi_open REAL, rsi_high REAL, rsi_low REAL, rsi_close REAL,
    ha_open REAL, ha_high REAL, ha_low REAL, ha_close REAL,
    scan_match INTEGER, calculation_version TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, open_time),
    FOREIGN KEY (symbol, open_time)
      REFERENCES mexc_futures_ohlcv_4h(symbol, open_time) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_local_harsi_4h_time
    ON mexc_harsi_results_4h(close_time DESC)`,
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
  `CREATE TABLE IF NOT EXISTS mexc_incremental_harsi_state (
    symbol TEXT NOT NULL,
    timeframe TEXT NOT NULL CHECK(timeframe IN ('Min5','Min15','Min60','Min120','Min240')),
    state_json TEXT NOT NULL,
    processed_candles INTEGER NOT NULL DEFAULT 0,
    calculation_version TEXT NOT NULL,
    last_candle_open_time TEXT,
    pending_1h_candle_json TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, timeframe)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_incremental_harsi_timeframe
    ON mexc_incremental_harsi_state(timeframe, last_candle_open_time)`,
  `CREATE TABLE IF NOT EXISTS mexc_price_filter_candles (
    symbol TEXT NOT NULL,
    timeframe TEXT NOT NULL CHECK(timeframe IN ('Min5','Min15','Min60','Min120','Min240')),
    open_time TEXT NOT NULL,
    close_price REAL NOT NULL,
    candle_json TEXT NOT NULL,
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

const CANDLE_COLUMNS = [
  "symbol", "open_time", "close_time", "open_price", "high_price",
  "low_price", "close_price", "volume", "amount"
];
const HARSI_COLUMNS = [
  "symbol", "open_time", "close_time", "rsi_open", "rsi_high", "rsi_low",
  "rsi_close", "ha_open", "ha_high", "ha_low", "ha_close",
  "scan_match", "calculation_version"
];

function tablesFor(timeframe = "Min15") {
  if (timeframe === "Min5") return { candles: "mexc_futures_ohlcv_5m", harsi: "mexc_harsi_results_5m" };
  if (timeframe === "Min15") return { candles: "mexc_futures_ohlcv_15m", harsi: "mexc_harsi_results_15m" };
  if (timeframe === "Min60") return { candles: "mexc_futures_ohlcv_1h", harsi: "mexc_harsi_results_1h" };
  if (timeframe === "Min240") return { candles: "mexc_futures_ohlcv_4h", harsi: "mexc_harsi_results_4h" };
  throw new Error(`Unsupported timeframe: ${timeframe}`);
}

function valuesFor(row, columns) {
  return columns.map((column) => row[column] ?? null);
}

function validateStoredFilterCandles(filterCandles, lastCandleOpenTime) {
  if (typeof lastCandleOpenTime !== "string"
      || !Number.isFinite(Date.parse(lastCandleOpenTime))
      || !Array.isArray(filterCandles) || filterCandles.length !== 2
      || !filterCandles.every((candle) =>
        candle && typeof candle.open_time === "string"
        && Number.isFinite(Date.parse(candle.open_time))
        && Number.isFinite(Number(candle.close_price))
      )
      || Date.parse(filterCandles[0].open_time)
        >= Date.parse(filterCandles[1].open_time)
      || Date.parse(filterCandles[1].open_time)
        !== Date.parse(lastCandleOpenTime)) {
    throw new TypeError("Invalid stored HARSI filter candles: exactly two ordered candles must end at the saved checkpoint.");
  }
  return filterCandles;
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
        // Older app builds populated the 4h table by rolling up 1h candles.
        // Clear that incompatible dataset exactly once before direct MEXC Hour4
        // history is loaded, while preserving all other timeframe data.
        const directFourHourMigration = "direct_mexc_hour4_history_v1";
        const migration = await sqliteConnection.query(
          "SELECT migration_id FROM mexc_schema_migrations WHERE migration_id = ? LIMIT 1",
          [directFourHourMigration]
        );
        if (!migration.values?.length) {
          await sqliteConnection.execute("BEGIN");
          try {
            await sqliteConnection.execute("DELETE FROM mexc_harsi_results_4h");
            await sqliteConnection.execute("DELETE FROM mexc_futures_ohlcv_4h");
            await sqliteConnection.run(
              "DELETE FROM mexc_incremental_harsi_state WHERE timeframe = ?",
              ["Min240"]
            );
            await sqliteConnection.run(
              "DELETE FROM mexc_timeframe_refresh_state WHERE timeframe = ?",
              ["Min240"]
            );
            await sqliteConnection.run(
              "INSERT INTO mexc_schema_migrations (migration_id) VALUES (?)",
              [directFourHourMigration]
            );
            await sqliteConnection.execute("COMMIT");
          } catch (error) {
            await sqliteConnection.execute("ROLLBACK");
            throw error;
          }
        }
        // One-time migration: move the old two-candle JSON payload out of the
        // HARSI state table into its own price-filter dataset. The legacy column
        // is left untouched on upgraded databases and is never read or written.
        const filterMigration = "price_filter_candles_separated_v1";
        const filterMigrationResult = await sqliteConnection.query(
          "SELECT migration_id FROM mexc_schema_migrations WHERE migration_id = ? LIMIT 1",
          [filterMigration]
        );
        if (!filterMigrationResult.values?.length) {
          const columns = await sqliteConnection.query(
            "PRAGMA table_info(mexc_incremental_harsi_state)"
          );
          if ((columns.values || []).some((column) => column.name === "filter_candles_json")) {
            const legacyRows = await sqliteConnection.query(
              "SELECT symbol, timeframe, filter_candles_json FROM mexc_incremental_harsi_state"
            );
            const migrationOperations = [];
            for (const row of legacyRows.values || []) {
              let candles = [];
              try { candles = JSON.parse(row.filter_candles_json || "[]"); } catch {}
              if (!Array.isArray(candles)) continue;
              for (const candle of candles.slice(-2)) {
                if (!candle || typeof candle.open_time !== "string"
                    || !Number.isFinite(Date.parse(candle.open_time))) continue;
                const closePrice = Number(candle.close_price);
                if (!Number.isFinite(closePrice)) continue;
                migrationOperations.push({
                  statement: `INSERT OR REPLACE INTO mexc_price_filter_candles
                    (symbol, timeframe, open_time, close_price, candle_json)
                    VALUES (?, ?, ?, ?, ?)`,
                  values: [row.symbol, row.timeframe, candle.open_time, closePrice, JSON.stringify(candle)]
                });
              }
            }
            for (let offset = 0; offset < migrationOperations.length; offset += 500) {
              await sqliteConnection.executeSet(migrationOperations.slice(offset, offset + 500), true);
            }
          }
          await sqliteConnection.run(
            "INSERT INTO mexc_schema_migrations (migration_id) VALUES (?)",
            [filterMigration]
          );
        }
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
            LIMIT 1 OFFSET ${HISTORY_CANDLES - 1}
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
          LIMIT 1 OFFSET ${HISTORY_CANDLES - 1}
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
    async getHistoricalCandles(symbol, beforeOpenTime, limit = HISTORY_CANDLES, timeframe = "Min15") {
      const histories = await this.getHistoricalCandlesBatch(
        [symbol], beforeOpenTime, limit, timeframe
      );
      return histories[symbol] || [];
    },
    async getHistoricalCandlesBatch(symbols, beforeOpenTime, limit = HISTORY_CANDLES, timeframe = "Min15") {
      await initialize();
      const uniqueSymbols = [...new Set((symbols || []).filter((symbol) => typeof symbol === "string" && symbol))];
      if (uniqueSymbols.length === 0) return Object.create(null);
      const tables = tablesFor(timeframe);
      const safeLimit = Math.max(1, Math.min(HISTORY_CANDLES, Math.floor(Number(limit) || HISTORY_CANDLES)));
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
    async upsertHarsi(rows, timeframe = "Min15", signal) {
      throwIfAborted(signal);
      await initialize();
      await serializeWrite(() => upsertMany(
        upsertStatement(tablesFor(timeframe).harsi, HARSI_COLUMNS),
        rows,
        HARSI_COLUMNS,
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
        const harsiStatement = upsertStatement(tables.harsi, HARSI_COLUMNS);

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
          queueOperation({ statement: harsiStatement, values: valuesFor(item.currentHarsi, HARSI_COLUMNS) });
          if (operations.length >= 500) await flushOperations();

        }

        await flushOperations();
        return items.length;
      }, signal);
    },
    // Write the deferred 5-minute HARSI results after the scanner has read
    // each symbol's completed candle history back from SQLite.
    async persistHarsiBatch(rows, timeframe = "Min5", signal) {
      throwIfAborted(signal);
      if (timeframe !== "Min5") {
        throw new Error("Deferred HARSI persistence is currently supported only for Min5.");
      }
      if (!Array.isArray(rows)) throw new TypeError("HARSI rows must be an array.");
      if (rows.length === 0) return 0;
      await initialize();
      return serializeWrite(async () => {
        throwIfAborted(signal);
        if (!scanTransactionActive) throw new Error("Deferred HARSI persistence requires an active scan transaction.");
        const tables = tablesFor(timeframe);
        const statement = upsertStatement(tables.harsi, HARSI_COLUMNS);
        const operations = rows.map((row) => {
          if (!row || typeof row.symbol !== "string" || !row.symbol
              || !Number.isFinite(Date.parse(row.open_time))
              || !Number.isFinite(Date.parse(row.close_time))
              || !HARSI_COLUMNS.every((column) => column in row)) {
            throw new TypeError("Invalid deferred HARSI row.");
          }
          return { statement, values: valuesFor(row, HARSI_COLUMNS) };
        });
        await executeScanOperations(operations, signal);
        return operations.length;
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
      const harsiCleanupOperations = [];
      const candleCleanupOperations = [];
      const dailyVwapCleanupOperations = [];
      const refreshOperations = [];

      for (const timeframe of touchedTimeframes) {
        const tables = tablesFor(timeframe);
        const cutoff = new Date(Date.parse(serverNowIso) - RESULT_RETENTION_DAYS * 86400000).toISOString();
        harsiCleanupOperations.push({
          statement: `DELETE FROM ${tables.harsi} WHERE close_time < ?`,
          values: [cutoff]
        });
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
      const totalOperationCount = harsiCleanupOperations.length
        + candleCleanupOperations.length + dailyVwapCleanupOperations.length + refreshOperations.length;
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
          await runFinalizationStage("پاک‌سازی نتایج HARSI", "harsiCleanupMs", harsiCleanupOperations);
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
    async getLatestFourHourResults(limit = 2000) {
      const rows = await this.getLatestHarsiResults(limit, "Min240");
      return rows.map((row) => ({
        symbol: row.symbol,
        close_time: row.close_time,
        close_price: row.close_price,
        previous_close_price: row.previous_close_price
      }));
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
    // Retention cleanup is deferred until commitScan so an aborted scan never mutates the database.
    async pruneExpiredHarsi(now = new Date(), timeframe = "Min15", signal) {
      throwIfAborted(signal);
      await initialize();
      return new Date(now.getTime() - RESULT_RETENTION_DAYS * 86400000).toISOString();
    },
    async getLatestHarsiResults(limit = 1000, timeframe = "Min15", utcDate = new Date().toISOString().slice(0, 10)) {
      await initialize();
      const tables = tablesFor(timeframe);
      const includesDailyVwap = timeframe === "Min15" || timeframe === "Min60" || timeframe === "Min240";
      const vwapSelect = includesDailyVwap ? "vwap.vwap_daily" : "NULL AS vwap_daily";
      const vwapJoin = includesDailyVwap
        ? "LEFT JOIN mexc_daily_vwap vwap ON vwap.symbol = latest.symbol AND vwap.utc_date = ?"
        : "";
      const queryValues = includesDailyVwap
        ? [timeframe, timeframe, utcDate, limit]
        : [timeframe, timeframe, limit];
      const result = await sqliteConnection.query(
        `SELECT latest.symbol, latest.open_time, latest.close_time, latest.ha_close,
                latest.ha_open, latest.ha_high, latest.ha_low, latest.rsi_close,
                latest.scan_match, latest.calculation_version,
                current_filter.close_price,
                (
                  SELECT previous_filter.close_price
                  FROM mexc_price_filter_candles previous_filter
                  WHERE previous_filter.symbol = latest.symbol
                    AND previous_filter.timeframe = ?
                    AND previous_filter.open_time < latest.open_time
                  ORDER BY previous_filter.open_time DESC
                  LIMIT 1
                ) AS previous_close_price,
                ${vwapSelect}
         FROM ${tables.harsi} latest
         INNER JOIN (
           SELECT symbol, MAX(open_time) AS latest_open_time
           FROM ${tables.harsi}
           GROUP BY symbol
         ) latest_key
           ON latest_key.symbol = latest.symbol
          AND latest_key.latest_open_time = latest.open_time
         LEFT JOIN mexc_price_filter_candles current_filter
           ON current_filter.symbol = latest.symbol
          AND current_filter.timeframe = ?
          AND current_filter.open_time = latest.open_time
         ${vwapJoin}
         ORDER BY latest.close_time DESC, latest.symbol ASC LIMIT ?`,
        queryValues
      );
      return result.values || [];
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
      const filterRows = await sqliteConnection.query(
        `SELECT candle_json FROM mexc_price_filter_candles
         WHERE symbol = ? AND timeframe = ? ORDER BY open_time ASC`,
        [symbol, timeframe]
      );
      const filterCandles = validateStoredFilterCandles(
        (filterRows.values || []).map((filterRow) => JSON.parse(filterRow.candle_json)),
        lastCandleOpenTime
      );
      return {
        symbol: row.symbol,
        timeframe: row.timeframe,
        state: JSON.parse(row.state_json),
        processedCandles: Number(row.processed_candles) || 0,
        calculationVersion: row.calculation_version,
        lastCandleOpenTime,
        filterCandles,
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
      const filterResult = await sqliteConnection.query(
        `SELECT symbol, timeframe, candle_json FROM mexc_price_filter_candles
         WHERE timeframe = ? AND symbol IN (${placeholders})
         ORDER BY symbol ASC, open_time ASC`,
        [timeframe, ...uniqueSymbols]
      );
      const filterCandlesBySymbol = Object.create(null);
      for (const filterRow of filterResult.values || []) {
        (filterCandlesBySymbol[filterRow.symbol] ||= []).push(JSON.parse(filterRow.candle_json));
      }
      const states = Object.create(null);
      for (const row of result.values || []) {
        const lastCandleOpenTime = row.last_candle_open_time || null;
        const filterCandles = validateStoredFilterCandles(
          filterCandlesBySymbol[row.symbol] || [],
          lastCandleOpenTime
        );
        states[row.symbol] = {
          symbol: row.symbol,
          timeframe: row.timeframe,
          state: JSON.parse(row.state_json),
          processedCandles: Number(row.processed_candles) || 0,
          calculationVersion: row.calculation_version,
          lastCandleOpenTime,
          filterCandles,
          pendingHourlyCandle: row.pending_1h_candle_json
            ? JSON.parse(row.pending_1h_candle_json)
            : null
        };
      }
      return states;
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
              || !Array.isArray(item.filterCandles) || item.filterCandles.length !== 2
              || !item.filterCandles.every((candle) =>
                candle && typeof candle.open_time === "string"
                && Number.isFinite(Date.parse(candle.open_time))
                && Number.isFinite(Number(candle.close_price))
              )
              || Date.parse(item.filterCandles[0].open_time)
                >= Date.parse(item.filterCandles[1].open_time)
              || Date.parse(item.filterCandles[1].open_time)
                !== Date.parse(item.lastCandleOpenTime)
              || (item.pendingHourlyCandle && timeframe !== "Min120")) {
            throw new TypeError("Invalid incremental HARSI state row: exactly two ordered filter candles must end at the saved checkpoint.");
          }
          return {
            stateOperation: {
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
            },
            filterOperations: [
              {
                statement: "DELETE FROM mexc_price_filter_candles WHERE symbol = ? AND timeframe = ?",
                values: [item.symbol, timeframe]
              },
              ...item.filterCandles.map((candle) => ({
                statement: `INSERT INTO mexc_price_filter_candles
                  (symbol, timeframe, open_time, close_price, candle_json)
                  VALUES (?, ?, ?, ?, ?)`,
                values: [item.symbol, timeframe, candle.open_time, Number(candle.close_price), JSON.stringify(candle)]
              }))
            ]
          };
        });
        const operations = items.flatMap((item) => [item.stateOperation, ...item.filterOperations]);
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
  historyCandles: HISTORY_CANDLES,
  resultRetentionDays: RESULT_RETENTION_DAYS
});
