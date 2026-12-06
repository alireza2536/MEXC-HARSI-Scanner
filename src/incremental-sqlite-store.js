const DATABASE_NAME = "harsi_incremental";
const TIMEFRAMES = new Set(["Min5", "Min15", "Min60", "Min120", "Min240"]);

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mexc_incremental_harsi_state (
    symbol TEXT NOT NULL,
    timeframe TEXT NOT NULL CHECK(timeframe IN ('Min5','Min15','Min60','Min120','Min240')),
    state_json TEXT NOT NULL,
    last_candle_open_time TEXT,
    filter_candles_json TEXT NOT NULL DEFAULT '[]',
    pending_1h_candle_json TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, timeframe)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_incremental_harsi_time
    ON mexc_incremental_harsi_state(timeframe, last_candle_open_time)`,
  `CREATE TABLE IF NOT EXISTS mexc_daily_vwap_state (
    symbol TEXT NOT NULL,
    utc_date TEXT NOT NULL,
    vwap_daily REAL,
    daily_candle_count INTEGER NOT NULL DEFAULT 0,
    price_volume_sum REAL NOT NULL DEFAULT 0,
    volume_sum REAL NOT NULL DEFAULT 0,
    last_closed_candle_open_time TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, utc_date)
  )`,
  `CREATE TABLE IF NOT EXISTS mexc_timeframe_refresh_state (
    timeframe TEXT PRIMARY KEY,
    candle_close_time TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`
];

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException("Scan was stopped.", "AbortError");
}

function validIso(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function json(value, label) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    throw new TypeError(label + " is not serializable: " + (error?.message || String(error)));
  }
}

export function createIncrementalSqliteStore(sqliteConnection) {
  if (!sqliteConnection || typeof sqliteConnection.execute !== "function"
      || typeof sqliteConnection.query !== "function"
      || typeof sqliteConnection.executeSet !== "function"
      || typeof sqliteConnection.beginTransaction !== "function"
      || typeof sqliteConnection.commitTransaction !== "function"
      || typeof sqliteConnection.rollbackTransaction !== "function") {
    throw new TypeError("A Capacitor SQLite connection is required.");
  }

  let initialized = false;
  let initializationPromise = null;
  let transactionActive = false;
  let writeQueue = Promise.resolve();

  function serialize(operation, signal) {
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

  async function readStateRows(symbols, timeframe = null) {
    await initialize();
    const unique = [...new Set((symbols || []).filter((value) =>
      typeof value === "string" && value.trim()
    ))];
    if (!unique.length) return [];
    const placeholders = unique.map(() => "?").join(", ");
    const values = timeframe ? [timeframe, ...unique] : unique;
    const where = timeframe
      ? `timeframe = ? AND symbol IN (${placeholders})`
      : `symbol IN (${placeholders})`;
    const result = await sqliteConnection.query(
      `SELECT symbol, timeframe, state_json, last_candle_open_time,
              filter_candles_json, pending_1h_candle_json
       FROM mexc_incremental_harsi_state WHERE ${where}`,
      values
    );
    return result.values || [];
  }

  function mapStateRow(row) {
    return {
      symbol: row.symbol,
      timeframe: row.timeframe,
      state: JSON.parse(row.state_json),
      lastCandleOpenTime: row.last_candle_open_time || null,
      filterCandles: JSON.parse(row.filter_candles_json || "[]"),
      pendingHourlyCandle: row.pending_1h_candle_json
        ? JSON.parse(row.pending_1h_candle_json)
        : null
    };
  }

  return {
    databaseName: DATABASE_NAME,
    async initialize() {
      await initialize();
    },
    async beginScanTransaction(signal) {
      throwIfAborted(signal);
      await initialize();
      await serialize(async () => {
        if (transactionActive) throw new Error("An incremental scan transaction is already active.");
        await sqliteConnection.beginTransaction();
        transactionActive = true;
      }, signal);
    },
    async rollbackScanTransaction() {
      await serialize(async () => {
        if (!transactionActive) return;
        try {
          await sqliteConnection.rollbackTransaction();
        } finally {
          transactionActive = false;
        }
      });
    },
    async getIncrementalHarsiState(symbol, timeframe) {
      if (typeof symbol !== "string" || !symbol.trim() || !TIMEFRAMES.has(timeframe)) {
        throw new TypeError("A valid symbol and timeframe are required.");
      }
      const rows = await readStateRows([symbol], timeframe);
      return rows[0] ? mapStateRow(rows[0]) : null;
    },
    async getIncrementalHarsiStatesBatch(symbols, timeframe) {
      if (!TIMEFRAMES.has(timeframe)) throw new TypeError("Unsupported incremental HARSI timeframe.");
      const rows = await readStateRows(symbols, timeframe);
      const result = Object.create(null);
      for (const row of rows) result[row.symbol] = mapStateRow(row);
      return result;
    },
    async getSavedResults(utcDate = new Date().toISOString().slice(0, 10)) {
      await initialize();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) throw new TypeError("A valid UTC date is required.");
      const result = await sqliteConnection.query(
        `SELECT state.symbol, state.timeframe, state.state_json,
                state.last_candle_open_time, state.filter_candles_json,
                vwap.vwap_daily, vwap.last_closed_candle_open_time AS vwap_last_closed_candle_open_time
         FROM mexc_incremental_harsi_state AS state
         LEFT JOIN mexc_daily_vwap_state AS vwap
           ON vwap.symbol = state.symbol AND vwap.utc_date = ?
         ORDER BY state.symbol ASC, state.timeframe ASC`,
        [utcDate]
      );
      return (result.values || []).map((row) => {
        const state = JSON.parse(row.state_json);
        const candles = JSON.parse(row.filter_candles_json || "[]");
        return {
          symbol: row.symbol,
          timeframe: row.timeframe,
          haClose: state?.harsiState?.previousHaClose ?? null,
          candleClose: candles.at(-1)?.close_price ?? null,
          previousCandleClose: candles.at(-2)?.close_price ?? null,
          candleOpenTime: row.last_candle_open_time,
          vwapDaily: row.vwap_daily ?? null,
          vwapLastCandleOpenTime: row.vwap_last_closed_candle_open_time ?? null
        };
      });
    },
    async persistIncrementalHarsiStates(items, signal) {
      throwIfAborted(signal);
      if (!Array.isArray(items)) throw new TypeError("Incremental HARSI states must be an array.");
      if (!items.length) return 0;
      await initialize();
      return serialize(async () => {
        if (!transactionActive) throw new Error("Incremental HARSI state writes require an active transaction.");
        const statement = `INSERT INTO mexc_incremental_harsi_state
          (symbol, timeframe, state_json, last_candle_open_time,
           filter_candles_json, pending_1h_candle_json)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(symbol, timeframe) DO UPDATE SET
            state_json = excluded.state_json,
            last_candle_open_time = excluded.last_candle_open_time,
            filter_candles_json = excluded.filter_candles_json,
            pending_1h_candle_json = excluded.pending_1h_candle_json,
            updated_at = CURRENT_TIMESTAMP`;
        const operations = items.map((item) => {
          if (!item || typeof item.symbol !== "string" || !item.symbol.trim()
              || !TIMEFRAMES.has(item.timeframe)
              || !item.state || !Number.isSafeInteger(item.state.processedCandles)
              || item.state.processedCandles < 0
              || typeof item.state.calculationVersion !== "string"
              || !item.state.harsiState || typeof item.state.harsiState !== "object"
              || (item.lastCandleOpenTime != null && !validIso(item.lastCandleOpenTime))
              || !Array.isArray(item.filterCandles) || item.filterCandles.length > 2
              || (item.pendingHourlyCandle != null && item.timeframe !== "Min120")) {
            throw new TypeError("Invalid compact HARSI state row.");
          }
          return {
            statement,
            values: [
              item.symbol, item.timeframe, json(item.state, "HARSI state"),
              item.lastCandleOpenTime || null,
              json(item.filterCandles, "filter candle window"),
              item.pendingHourlyCandle == null ? null : json(item.pendingHourlyCandle, "pending hourly candle")
            ]
          };
        });
        for (let offset = 0; offset < operations.length; offset += 400) {
          throwIfAborted(signal);
          await sqliteConnection.executeSet(operations.slice(offset, offset + 400), false);
        }
        return operations.length;
      }, signal);
    },
    async getDailyVwapState(symbol, utcDate) {
      await initialize();
      if (typeof symbol !== "string" || !symbol.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) {
        throw new TypeError("A symbol and UTC date are required.");
      }
      const result = await sqliteConnection.query(
        `SELECT symbol, utc_date, vwap_daily, daily_candle_count,
                price_volume_sum, volume_sum, last_closed_candle_open_time, updated_at
         FROM mexc_daily_vwap_state WHERE symbol = ? AND utc_date = ? LIMIT 1`,
        [symbol, utcDate]
      );
      return result.values?.[0] || null;
    },
    async getDailyVwapStatesBatch(symbols, utcDate) {
      await initialize();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) throw new TypeError("A valid UTC date is required.");
      const unique = [...new Set((symbols || []).filter((value) =>
        typeof value === "string" && value.trim()
      ))];
      if (!unique.length) return Object.create(null);
      const placeholders = unique.map(() => "?").join(", ");
      const result = await sqliteConnection.query(
        `SELECT symbol, utc_date, vwap_daily, daily_candle_count,
                price_volume_sum, volume_sum, last_closed_candle_open_time, updated_at
         FROM mexc_daily_vwap_state
         WHERE utc_date = ? AND symbol IN (${placeholders})`,
        [utcDate, ...unique]
      );
      return Object.fromEntries((result.values || []).map((row) => [row.symbol, row]));
    },
    async persistDailyVwapStateBatch(rows, signal) {
      throwIfAborted(signal);
      if (!Array.isArray(rows)) throw new TypeError("Daily VWAP rows must be an array.");
      if (!rows.length) return 0;
      await initialize();
      return serialize(async () => {
        if (!transactionActive) throw new Error("Daily VWAP writes require an active transaction.");
        const statement = `INSERT INTO mexc_daily_vwap_state
          (symbol, utc_date, vwap_daily, daily_candle_count, price_volume_sum,
           volume_sum, last_closed_candle_open_time)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(symbol, utc_date) DO UPDATE SET
            vwap_daily = excluded.vwap_daily,
            daily_candle_count = excluded.daily_candle_count,
            price_volume_sum = excluded.price_volume_sum,
            volume_sum = excluded.volume_sum,
            last_closed_candle_open_time = excluded.last_closed_candle_open_time,
            updated_at = CURRENT_TIMESTAMP`;
        const operations = rows.map((row) => {
          if (!row || typeof row.symbol !== "string" || !row.symbol.trim()
              || !/^\d{4}-\d{2}-\d{2}$/.test(row.utc_date)
              || !Number.isInteger(row.daily_candle_count) || row.daily_candle_count < 0
              || !Number.isFinite(Number(row.price_volume_sum))
              || !Number.isFinite(Number(row.volume_sum)) || Number(row.volume_sum) < 0
              || (row.vwap_daily != null && !Number.isFinite(Number(row.vwap_daily)))
              || (row.last_closed_candle_open_time != null && !validIso(row.last_closed_candle_open_time))) {
            throw new TypeError("Invalid daily VWAP state row.");
          }
          return {
            statement,
            values: [
              row.symbol, row.utc_date, row.vwap_daily == null ? null : Number(row.vwap_daily),
              row.daily_candle_count, Number(row.price_volume_sum), Number(row.volume_sum),
              row.last_closed_candle_open_time || null
            ]
          };
        });
        for (let offset = 0; offset < operations.length; offset += 400) {
          throwIfAborted(signal);
          await sqliteConnection.executeSet(operations.slice(offset, offset + 400), false);
        }
        return operations.length;
      }, signal);
    },
    async getTimeframeRefreshTimes() {
      await initialize();
      const result = await sqliteConnection.query(
        "SELECT timeframe, candle_close_time AS refreshed_at FROM mexc_timeframe_refresh_state"
      );
      return Object.fromEntries((result.values || []).map((row) => [row.timeframe, row.refreshed_at]));
    },
    async commitScan({ refreshEntries = [] } = {}, signal) {
      throwIfAborted(signal);
      await initialize();
      if (!transactionActive) throw new Error("No active incremental scan transaction.");
      return serialize(async () => {
        const operations = refreshEntries.map(({ timeframe, candleCloseTime }) => {
          if (!TIMEFRAMES.has(timeframe) || !validIso(candleCloseTime)) {
            throw new TypeError("Invalid timeframe refresh state.");
          }
          return {
            statement: `INSERT INTO mexc_timeframe_refresh_state(timeframe, candle_close_time)
              VALUES (?, ?)
              ON CONFLICT(timeframe) DO UPDATE SET
                candle_close_time = excluded.candle_close_time,
                updated_at = CURRENT_TIMESTAMP`,
            values: [timeframe, candleCloseTime]
          };
        });
        if (operations.length) await sqliteConnection.executeSet(operations, false);
        throwIfAborted(signal);
        try {
          await sqliteConnection.commitTransaction();
        } finally {
          transactionActive = false;
        }
        return { timeframes: refreshEntries.map((entry) => entry.timeframe) };
      }, signal);
    }
  };
}

export const INCREMENTAL_STORE_TIMEFRAMES = Object.freeze([...TIMEFRAMES]);
