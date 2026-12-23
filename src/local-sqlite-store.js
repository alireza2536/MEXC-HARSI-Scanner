import { HISTORY_CANDLES_BY_TIMEFRAME } from "./candle-history-cache.js";
import { HARSI_MIN5_RSI_LENGTH, isValidHarsiCalculationState } from "./harsi.js";

const DATABASE_NAME = "harsi_local";
const DATABASE_VERSION = 1;
const RESULT_RETENTION_DAYS = 7;

const LEGACY_CLEANUP_MIGRATION_ID = "2026-12-07-remove-obsolete-harsi-and-vwap-tables";
const INCREMENTAL_STATE_MIGRATION_ID = "2026-12-08-enable-incremental-harsi-state-all-timeframes";
const DAILY_VWAP_ACCUMULATOR_MIGRATION_ID = "2026-12-09-remove-legacy-daily-vwap-table";
const LEGACY_TABLES_TO_REMOVE = [
  "mexc_daily_vwap_state",
  "mexc_harsi_results_15m",
  "mexc_harsi_results_5m",
  "mexc_harsi_results_1h",
  "mexc_harsi_results_4h",
  "mexc_futures_ohlcv_5m",
  "mexc_futures_ohlcv_15m",
  "mexc_futures_ohlcv_1h",
  "mexc_futures_ohlcv_4h",
  "mexc_incremental_harsi_state",
  "mexc_test_ohlcv_5m"
];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mexc_daily_vwap_accumulator (
    symbol TEXT NOT NULL,
    utc_date TEXT NOT NULL,
    sum_price_volume REAL NOT NULL DEFAULT 0,
    sum_volume REAL NOT NULL DEFAULT 0,
    daily_candle_count INTEGER NOT NULL DEFAULT 0,
    last_open_time TEXT NOT NULL,
    is_valid INTEGER NOT NULL DEFAULT 0 CHECK(is_valid IN (0, 1)),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, utc_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_daily_vwap_accumulator_date
    ON mexc_daily_vwap_accumulator(utc_date DESC, symbol)`,
  `CREATE TABLE IF NOT EXISTS mexc_harsi_ram (
    symbol TEXT NOT NULL,
    timeframe TEXT NOT NULL CHECK(timeframe IN ('Min1','Min5','Min15','Min60','Min240')),
    open_time TEXT NOT NULL,
    close_time TEXT NOT NULL,
    rsi_open REAL, rsi_high REAL, rsi_low REAL, rsi_close REAL,
    ha_open REAL, ha_high REAL, ha_low REAL, ha_close REAL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, timeframe, open_time)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mexc_harsi_ram_latest
    ON mexc_harsi_ram(timeframe, symbol, open_time DESC)`,
  `CREATE TABLE IF NOT EXISTS mexc_harsi_calculation_state (
    symbol TEXT NOT NULL,
    timeframe TEXT NOT NULL CHECK(timeframe IN ('Min1','Min5','Min15','Min60','Min240')),
    last_open_time TEXT NOT NULL,
    calculation_version TEXT NOT NULL,
    state_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (symbol, timeframe)
  )`,
  `CREATE TABLE IF NOT EXISTS mexc_price_filter_candles (
    symbol TEXT NOT NULL,
    timeframe TEXT NOT NULL CHECK(timeframe IN ('Min1','Min5','Min15','Min60','Min240')),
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
  `CREATE TABLE IF NOT EXISTS mexc_timeframe_refresh_state (
    timeframe TEXT PRIMARY KEY,
    candle_open_time TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS mexc_contract_registry (
    symbol TEXT PRIMARY KEY,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    state INTEGER NOT NULL,
    is_new INTEGER NOT NULL DEFAULT 0,
    create_time INTEGER,
    opening_time INTEGER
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
        await sqliteConnection.execute(`CREATE TABLE IF NOT EXISTS mexc_schema_migrations (
          migration_id TEXT PRIMARY KEY,
          applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )`);
        const cleanupMigration = await sqliteConnection.query(
          "SELECT migration_id FROM mexc_schema_migrations WHERE migration_id = ?",
          [LEGACY_CLEANUP_MIGRATION_ID]
        );
        if (!(cleanupMigration.values || []).some((row) => row.migration_id === LEGACY_CLEANUP_MIGRATION_ID)) {
          for (const tableName of LEGACY_TABLES_TO_REMOVE) {
            // Table names are fixed constants, never user input.
            await sqliteConnection.execute(`DROP TABLE IF EXISTS ${tableName}`);
          }
          await sqliteConnection.run(
            "INSERT INTO mexc_schema_migrations (migration_id) VALUES (?)",
            [LEGACY_CLEANUP_MIGRATION_ID]
          );
        }
        // Recreate only an incompatible legacy price-filter table. Do not drop a
        // valid table on every app launch: later scans must reuse its saved candles.
        const priceFilterInfo = await sqliteConnection.query(
          "PRAGMA table_info(mexc_price_filter_candles)"
        );
        const existingPriceFilterColumns = new Set(
          (priceFilterInfo.values || []).map((column) => column.name)
        );
        const requiredPriceFilterColumns = [
          "symbol", "timeframe", "open_time", "close_time",
          "open_price", "high_price", "low_price", "close_price", "updated_at"
        ];
        if (existingPriceFilterColumns.size > 0
            && requiredPriceFilterColumns.some((column) => !existingPriceFilterColumns.has(column))) {
          await sqliteConnection.execute("DROP TABLE IF EXISTS mexc_price_filter_candles");
        } else if (existingPriceFilterColumns.size > 0) {
          const tableDefinition = await sqliteConnection.query(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='mexc_price_filter_candles'"
          );
          const definitionSql = tableDefinition.values?.[0]?.sql || "";
          if (!/Min1/.test(definitionSql)) {
            // Rebuild the table while preserving its existing last-two-candle rows.
            await sqliteConnection.execute(
              "ALTER TABLE mexc_price_filter_candles RENAME TO mexc_price_filter_candles_legacy"
            );
            await sqliteConnection.execute(`CREATE TABLE mexc_price_filter_candles (
              symbol TEXT NOT NULL,
              timeframe TEXT NOT NULL CHECK(timeframe IN ('Min1','Min5','Min15','Min60','Min240')),
              open_time TEXT NOT NULL,
              close_time TEXT NOT NULL,
              open_price REAL NOT NULL,
              high_price REAL NOT NULL,
              low_price REAL NOT NULL,
              close_price REAL NOT NULL,
              updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
              PRIMARY KEY (symbol, timeframe, open_time)
            )`);
            await sqliteConnection.execute(`INSERT INTO mexc_price_filter_candles
              (symbol,timeframe,open_time,close_time,open_price,high_price,low_price,close_price,updated_at)
              SELECT symbol,timeframe,open_time,close_time,open_price,high_price,low_price,close_price,updated_at
              FROM mexc_price_filter_candles_legacy`);
            await sqliteConnection.execute("DROP TABLE mexc_price_filter_candles_legacy");
          }
        }
        for (const statement of SCHEMA) await sqliteConnection.execute(statement);
        const dailyVwapMigration = await sqliteConnection.query(
          "SELECT migration_id FROM mexc_schema_migrations WHERE migration_id = ?",
          [DAILY_VWAP_ACCUMULATOR_MIGRATION_ID]
        );
        if (!(dailyVwapMigration.values || []).some(
          (row) => row.migration_id === DAILY_VWAP_ACCUMULATOR_MIGRATION_ID
        )) {
          // The accumulator table is the only VWAP store. Discard legacy
          // derived values rather than keeping two competing sources.
          await sqliteConnection.execute("DROP TABLE IF EXISTS mexc_daily_vwap");
          await sqliteConnection.run(
            "INSERT INTO mexc_schema_migrations (migration_id) VALUES (?)",
            [DAILY_VWAP_ACCUMULATOR_MIGRATION_ID]
          );
        }
        const incrementalStateMigration = await sqliteConnection.query(
          "SELECT migration_id FROM mexc_schema_migrations WHERE migration_id = ?",
          [INCREMENTAL_STATE_MIGRATION_ID]
        );
        if (!(incrementalStateMigration.values || []).some(
          (row) => row.migration_id === INCREMENTAL_STATE_MIGRATION_ID
        )) {
          // Existing installations constrained this table to Min5. Rebuild it
          // once with all supported timeframes while preserving Min5 state.
          await sqliteConnection.execute(
            "ALTER TABLE mexc_harsi_calculation_state RENAME TO mexc_harsi_calculation_state_legacy"
          );
          await sqliteConnection.execute(`CREATE TABLE mexc_harsi_calculation_state (
            symbol TEXT NOT NULL,
            timeframe TEXT NOT NULL CHECK(timeframe IN ('Min1','Min5','Min15','Min60','Min240')),
            last_open_time TEXT NOT NULL,
            calculation_version TEXT NOT NULL,
            state_json TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (symbol, timeframe)
          )`);
          await sqliteConnection.execute(`INSERT INTO mexc_harsi_calculation_state
            (symbol,timeframe,last_open_time,calculation_version,state_json,updated_at)
            SELECT symbol,timeframe,last_open_time,calculation_version,state_json,updated_at
            FROM mexc_harsi_calculation_state_legacy`);
          await sqliteConnection.execute("DROP TABLE mexc_harsi_calculation_state_legacy");
          await sqliteConnection.run(
            "INSERT INTO mexc_schema_migrations (migration_id) VALUES (?)",
            [INCREMENTAL_STATE_MIGRATION_ID]
          );
        }
        // SQLite CHECK constraints require a one-time rebuild to add Min1;
        // copy all existing timeframe rows so prior results remain available.
        const MIN1_TIMEFRAME_MIGRATION_ID = "2026-12-12-repair-min1-timeframe-check-constraints-v2";
        const min1Migration = await sqliteConnection.query(
          "SELECT migration_id FROM mexc_schema_migrations WHERE migration_id = ?",
          [MIN1_TIMEFRAME_MIGRATION_ID]
        );
        // Always inspect the real SQLite table definitions. Some earlier app
        // builds could record a migration marker while leaving a legacy table
        // untouched, so the marker must never suppress schema repair.
        {
          const tables = [
            { name: "mexc_harsi_ram", index: "idx_mexc_harsi_ram_latest",
              create: `CREATE TABLE mexc_harsi_ram (
                symbol TEXT NOT NULL, timeframe TEXT NOT NULL CHECK(timeframe IN ('Min1','Min5','Min15','Min60','Min240')),
                open_time TEXT NOT NULL, close_time TEXT NOT NULL,
                rsi_open REAL, rsi_high REAL, rsi_low REAL, rsi_close REAL,
                ha_open REAL, ha_high REAL, ha_low REAL, ha_close REAL,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (symbol,timeframe,open_time))`,
              columns: "symbol,timeframe,open_time,close_time,rsi_open,rsi_high,rsi_low,rsi_close,ha_open,ha_high,ha_low,ha_close,updated_at" },
            { name: "mexc_harsi_calculation_state", index: null,
              create: `CREATE TABLE mexc_harsi_calculation_state (
                symbol TEXT NOT NULL, timeframe TEXT NOT NULL CHECK(timeframe IN ('Min1','Min5','Min15','Min60','Min240')),
                last_open_time TEXT NOT NULL, calculation_version TEXT NOT NULL,
                state_json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (symbol,timeframe))`,
              columns: "symbol,timeframe,last_open_time,calculation_version,state_json,updated_at" },
            { name: "mexc_price_filter_candles", index: "idx_price_filter_candles_latest",
              create: `CREATE TABLE mexc_price_filter_candles (
                symbol TEXT NOT NULL, timeframe TEXT NOT NULL CHECK(timeframe IN ('Min1','Min5','Min15','Min60','Min240')),
                open_time TEXT NOT NULL, close_time TEXT NOT NULL,
                open_price REAL NOT NULL, high_price REAL NOT NULL,
                low_price REAL NOT NULL, close_price REAL NOT NULL,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (symbol,timeframe,open_time))`,
              columns: "symbol,timeframe,open_time,close_time,open_price,high_price,low_price,close_price,updated_at" }
          ];
          for (const table of tables) {
            const found = await sqliteConnection.query(
              "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", [table.name]
            );
            const definition = found.values?.[0]?.sql || "";
            const supportsAllTimeframes =
              /CHECK\s*\(\s*timeframe\s+IN\s*\(\s*'Min1'\s*,\s*'Min5'\s*,\s*'Min15'\s*,\s*'Min60'\s*,\s*'Min240'\s*\)\s*\)/i.test(definition);
            if (!definition || supportsAllTimeframes) continue;
            if (table.index) await sqliteConnection.execute(`DROP INDEX IF EXISTS ${table.index}`);
            const legacy = table.name + "_legacy_min1";
            await sqliteConnection.execute(`ALTER TABLE ${table.name} RENAME TO ${legacy}`);
            await sqliteConnection.execute(table.create);
            await sqliteConnection.execute(`INSERT INTO ${table.name} (${table.columns})
              SELECT ${table.columns} FROM ${legacy}`);
            await sqliteConnection.execute(`DROP TABLE ${legacy}`);
            if (table.index === "idx_mexc_harsi_ram_latest") {
              await sqliteConnection.execute("CREATE INDEX idx_mexc_harsi_ram_latest ON mexc_harsi_ram(timeframe, symbol, open_time DESC)");
            } else if (table.index === "idx_price_filter_candles_latest") {
              await sqliteConnection.execute("CREATE INDEX idx_price_filter_candles_latest ON mexc_price_filter_candles(timeframe, symbol, open_time DESC)");
            }
          }
          await sqliteConnection.run(
            "INSERT OR IGNORE INTO mexc_schema_migrations (migration_id) VALUES (?)", [MIN1_TIMEFRAME_MIGRATION_ID]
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
        // Keep the transaction marked active unless SQLite confirms rollback.
        // If rollback fails, beginScanTransaction remains blocked and this method
        // can be retried without losing track of the unresolved DB transaction.
        await sqliteConnection.rollbackTransaction();
        scanTransactionActive = false;
        scanTransactionStartedAt = null;
      });
    },
    async persistDailyVwapAccumulatorBatch(rows, signal) {
      throwIfAborted(signal);
      if (!Array.isArray(rows)) throw new TypeError("Daily VWAP accumulator rows must be an array.");
      if (rows.length === 0) return 0;
      await initialize();
      return serializeWrite(async () => {
        throwIfAborted(signal);
        if (!scanTransactionActive) throw new Error("Daily VWAP accumulator persistence requires an active scan transaction.");
        const statement = `INSERT INTO mexc_daily_vwap_accumulator
          (symbol, utc_date, sum_price_volume, sum_volume, daily_candle_count, last_open_time, is_valid)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(symbol, utc_date) DO UPDATE SET
            sum_price_volume = excluded.sum_price_volume,
            sum_volume = excluded.sum_volume,
            daily_candle_count = excluded.daily_candle_count,
            last_open_time = excluded.last_open_time,
            is_valid = excluded.is_valid,
            updated_at = CURRENT_TIMESTAMP`;
        const operations = rows.map((row) => {
          if (!row || typeof row.symbol !== "string" || !row.symbol.trim()
              || typeof row.utc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.utc_date)
              || !Number.isFinite(row.sum_price_volume) || row.sum_price_volume < 0
              || !Number.isFinite(row.sum_volume) || row.sum_volume < 0
              || !Number.isInteger(row.daily_candle_count) || row.daily_candle_count < 0
              || typeof row.last_open_time !== "string" || !Number.isFinite(Date.parse(row.last_open_time))
              || typeof row.is_valid !== "boolean") {
            throw new TypeError("Invalid daily VWAP accumulator row.");
          }
          return {
            statement,
            values: [row.symbol, row.utc_date, row.sum_price_volume, row.sum_volume,
              row.daily_candle_count, row.last_open_time, row.is_valid ? 1 : 0]
          };
        });
        await executeScanOperations(operations, signal);
        return operations.length;
      }, signal);
    },
    async commitScan(
      { timeframes = [], refreshEntries = [], serverNowIso = new Date().toISOString(), activeSymbols, contractDetails = [] } = {},
      signal,
      { onStage = null, onBeforeCommit = null } = {}
    ) {
      throwIfAborted(signal);
      await initialize();
      if (!scanTransactionActive) throw new Error("No active scan transaction to commit.");
      const touchedTimeframes = new Set(timeframes);
      if (!Array.isArray(activeSymbols) || activeSymbols.length === 0
          || activeSymbols.some((symbol) => typeof symbol !== "string" || !symbol.trim())) {
        throw new TypeError("A non-empty, validated active MEXC symbol universe is required for scan finalization.");
      }
      const validatedActiveSymbols = [...new Set(activeSymbols)];
      if (validatedActiveSymbols.length !== activeSymbols.length) {
        throw new TypeError("The active MEXC symbol universe contains duplicates.");
      }
      if (!Array.isArray(contractDetails)
          || contractDetails.some((item) => !item || typeof item.symbol !== "string" || !item.symbol.trim()
            || !Number.isInteger(Number(item.state)))) {
        throw new TypeError("A validated MEXC contract detail snapshot is required.");
      }
      const dailyVwapCleanupOperations = [];
      const inactiveSymbolCleanupOperations = [];
      const contractRegistryOperations = [];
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
        statement: "DELETE FROM mexc_daily_vwap_accumulator WHERE utc_date < ?",
        values: [vwapCutoffDate]
      });
      const finalizationStartedAt = Date.now();
      const timingMetrics = {};
      let removedSymbols = [];
      let newListings = [];
      let inactiveContracts = [];
      let reactivatedContracts = [];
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
          throwIfAborted(signal);
          onStage?.("بررسی و پاک‌سازی سوابق ارزهای حذف‌شده از MEXC");
          const registryLookup = await sqliteConnection.query(
            "SELECT symbol, state, first_seen_at FROM mexc_contract_registry"
          );
          const previousRegistry = registryLookup.values || [];
          const previousBySymbol = new Map(previousRegistry.map((row) => [row.symbol, row]));
          const currentBySymbol = new Map(contractDetails.map((item) => [item.symbol, item]));
          const registryWasInitialized = previousRegistry.length > 0;
          newListings = [];
          inactiveContracts = [];
          reactivatedContracts = [];
          const nowMs = Date.parse(serverNowIso);
          for (const contract of contractDetails) {
            const previous = previousBySymbol.get(contract.symbol);
            const createdAt = Number(contract.createTime);
            const openedAt = Number(contract.openingTime);
            const listingTime = Number.isFinite(openedAt) && openedAt > 0 ? openedAt : createdAt;
            const recentlyCreated = Number.isFinite(listingTime) && Number.isFinite(nowMs)
              && listingTime > 0 && listingTime <= nowMs && nowMs - listingTime <= 30 * 86400000;
            if (!previous && (registryWasInitialized || contract.isNew === true || recentlyCreated)
                && Number(contract.state) === 0) {
              newListings.push(contract.symbol);
            } else if (previous && Number(previous.state) !== 0 && Number(contract.state) === 0) {
              reactivatedContracts.push(contract.symbol);
            }
            if (previous && Number(previous.state) === 0 && Number(contract.state) !== 0) {
              inactiveContracts.push({ symbol: contract.symbol, state: Number(contract.state) });
            }
            contractRegistryOperations.push({
              statement: `INSERT INTO mexc_contract_registry
                (symbol, first_seen_at, last_seen_at, state, is_new, create_time, opening_time)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(symbol) DO UPDATE SET
                  last_seen_at = excluded.last_seen_at,
                  state = excluded.state,
                  is_new = excluded.is_new,
                  create_time = COALESCE(excluded.create_time, mexc_contract_registry.create_time),
                  opening_time = COALESCE(excluded.opening_time, mexc_contract_registry.opening_time)`,
              values: [contract.symbol, previous?.first_seen_at || serverNowIso, serverNowIso,
                Number(contract.state), contract.isNew === true ? 1 : 0,
                Number.isFinite(createdAt) ? createdAt : null,
                Number.isFinite(Number(contract.openingTime)) ? Number(contract.openingTime) : null]
            });
          }
          const missingFromExchange = previousRegistry
            .filter((row) => !currentBySymbol.has(row.symbol) && Number(row.state) === 0)
            .map((row) => row.symbol);
          for (const symbol of missingFromExchange) {
            inactiveContracts.push({ symbol, state: -1 });
            contractRegistryOperations.push({
              statement: "UPDATE mexc_contract_registry SET state = -1 WHERE symbol = ?",
              values: [symbol]
            });
          }
          const activeSymbolSet = new Set(validatedActiveSymbols);
          const storedLookup = await sqliteConnection.query(
            `SELECT symbol FROM (
              SELECT symbol FROM mexc_harsi_ram
              UNION SELECT symbol FROM mexc_harsi_calculation_state
              UNION SELECT symbol FROM mexc_price_filter_candles
              UNION SELECT symbol FROM mexc_daily_vwap_accumulator
            ) stored_symbols`
          );
          removedSymbols = [...new Set((storedLookup.values || [])
            .map((row) => row.symbol)
            .filter((symbol) => typeof symbol === "string" && symbol.trim() && !activeSymbolSet.has(symbol)))];
          removedSymbols = [...new Set([...removedSymbols, ...inactiveContracts.map((item) => item.symbol)])];
          const alreadyReportedInactive = new Set(inactiveContracts.map((item) => item.symbol));
          for (const symbol of removedSymbols) {
            if (!alreadyReportedInactive.has(symbol)) inactiveContracts.push({ symbol, state: -1 });
          }
          const symbolTables = [
            "mexc_harsi_ram",
            "mexc_harsi_calculation_state",
            "mexc_price_filter_candles",
            "mexc_daily_vwap_accumulator"
          ];
          for (const symbol of removedSymbols) {
            for (const table of symbolTables) {
              inactiveSymbolCleanupOperations.push({
                statement: `DELETE FROM ${table} WHERE symbol = ?`,
                values: [symbol]
              });
            }
          }
          await runFinalizationStage(
            "پاک‌سازی سوابق ارزهای غیرفعال‌شده",
            "inactiveSymbolCleanupMs",
            inactiveSymbolCleanupOperations
          );
          await runFinalizationStage(
            "ثبت فهرست قراردادهای MEXC",
            "contractRegistryMs",
            contractRegistryOperations
          );
          await runFinalizationStage("پاک‌سازی تجمیع‌گر VWAP روزانه", "dailyVwapCleanupMs", dailyVwapCleanupOperations);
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
        operationCount: inactiveSymbolCleanupOperations.length + contractRegistryOperations.length
          + dailyVwapCleanupOperations.length + refreshOperations.length,
        removedSymbols,
        newListings: [...new Set(newListings || [])],
        inactiveContracts: [...new Map((inactiveContracts || []).map((item) => [item.symbol, item])).values()],
        reactivatedContracts: [...new Set(reactivatedContracts || [])],
        timeframes: [...touchedTimeframes],
        timingMetrics: { ...timingMetrics }
      };
    },
    async getTimeframeRefreshTimes() {
      await initialize();
      const result = await sqliteConnection.query(
        `SELECT timeframe, candle_open_time AS refreshed_at
         FROM mexc_timeframe_refresh_state`
      );
      return Object.fromEntries((result.values || []).map((row) => [row.timeframe, row.refreshed_at]));
    },

    async getAllLatestHarsiResults() {
      await initialize();
      const result = await sqliteConnection.query(
        `SELECT h.symbol, h.timeframe, h.open_time AS candle_open_time, h.ha_close,
           s.state_json AS calculation_state_json
         FROM mexc_harsi_ram h
         LEFT JOIN mexc_harsi_calculation_state s
           ON s.symbol=h.symbol AND s.timeframe=h.timeframe
         WHERE h.open_time=(
           SELECT MAX(latest.open_time) FROM mexc_harsi_ram latest
           WHERE latest.symbol=h.symbol AND latest.timeframe=h.timeframe
         )
         ORDER BY h.symbol, h.timeframe`
      );
      return (result.values || []).map((row) => {
        let processedCandles = 0;
        try { processedCandles = Number(JSON.parse(row.calculation_state_json || "{}").processedCandles) || 0; } catch {}
        return {
          symbol: row.symbol,
          timeframe: row.timeframe,
          candleOpenTime: row.candle_open_time || null,
          haClose: row.ha_close == null ? null : Number(row.ha_close),
          harsiProvisional: processedCandles > 0 && processedCandles <= HARSI_MIN5_RSI_LENGTH
        };
      });
    },
    async getPriceFilterResultsForHarsiBatch(harsiRows) {
      await initialize();
      if (!Array.isArray(harsiRows)) throw new TypeError("HARSI result rows must be an array.");
      const uniqueRows = [];
      const seen = new Set();
      for (const row of harsiRows) {
        if (!row || typeof row.symbol !== "string" || !row.symbol.trim()
            || !["Min1", "Min5", "Min15", "Min60", "Min240"].includes(row.timeframe)
            || typeof row.candleOpenTime !== "string" || !row.candleOpenTime) continue;
        const key = `${row.timeframe}|${row.symbol}|${row.candleOpenTime}`;
        if (seen.has(key)) continue;
        seen.add(key);
        uniqueRows.push(row);
      }
      const rows = Object.create(null);
      // Three bind parameters per requested result; keep each statement below
      // SQLite's conservative 999-variable limit.
      for (let offset = 0; offset < uniqueRows.length; offset += 300) {
        const batch = uniqueRows.slice(offset, offset + 300);
        const requestedValues = batch.map(() => "(?, ?, ?)").join(", ");
        const values = batch.flatMap((row) => [row.symbol, row.timeframe, row.candleOpenTime]);
        const result = await sqliteConnection.query(
          `WITH requested(symbol, timeframe, open_time) AS (VALUES ${requestedValues})
           SELECT r.symbol, r.timeframe, r.open_time,
             c.close_price AS candle_close,
             (SELECT p.close_price FROM mexc_price_filter_candles p
              WHERE p.symbol=r.symbol AND p.timeframe=r.timeframe AND p.open_time<r.open_time
              ORDER BY p.open_time DESC LIMIT 1) AS previous_candle_close
           FROM requested r
           LEFT JOIN mexc_price_filter_candles c
             ON c.symbol=r.symbol AND c.timeframe=r.timeframe AND c.open_time=r.open_time`,
          values
        );
        for (const row of result.values || []) {
          rows[`${row.timeframe}|${row.symbol}`] = {
            candleClose: row.candle_close == null ? null : Number(row.candle_close),
            previousCandleClose: row.previous_candle_close == null ? null : Number(row.previous_candle_close)
          };
        }
      }
      return rows;
    },
    async getHarsiIncrementalDataBatch(symbols, timeframe) {
      await initialize();
      const uniqueSymbols = [...new Set((symbols || [])
        .filter((value) => typeof value === "string" && value.trim()))];
      if (!["Min1", "Min5", "Min15", "Min60", "Min240"].includes(timeframe)) {
        throw new TypeError("A supported HARSI timeframe is required.");
      }
      const rowsBySymbol = Object.create(null);
      for (const symbol of uniqueSymbols) {
        rowsBySymbol[symbol] = { saved: null, candles: [], rows: [] };
      }
      // Three bind parameters per symbol is not needed here: each query uses
      // one timeframe plus the symbol list. Stay below SQLite's conservative
      // 999-variable limit and avoid oversized SQL statements.
      for (let offset = 0; offset < uniqueSymbols.length; offset += 900) {
        const batch = uniqueSymbols.slice(offset, offset + 900);
        const placeholders = batch.map(() => "?").join(", ");
        const values = [timeframe, ...batch];
        const stateResult = await sqliteConnection.query(
          `SELECT symbol, last_open_time, calculation_version, state_json
           FROM mexc_harsi_calculation_state
           WHERE timeframe=? AND symbol IN (${placeholders})`,
          values
        );
        for (const row of stateResult.values || []) {
          let state = null;
          try { state = JSON.parse(row.state_json || "null"); } catch {}
          rowsBySymbol[row.symbol].saved = {
            lastOpenTime: row.last_open_time,
            calculationVersion: row.calculation_version,
            state
          };
        }
        const candleResult = await sqliteConnection.query(
          `SELECT symbol, open_time, close_time, open_price, high_price, low_price, close_price
           FROM mexc_price_filter_candles
           WHERE timeframe=? AND symbol IN (${placeholders})
           ORDER BY symbol ASC, open_time ASC`,
          values
        );
        for (const row of candleResult.values || []) {
          const candles = rowsBySymbol[row.symbol]?.candles;
          if (!candles || candles.length >= 2) continue;
          candles.push(Object.fromEntries(Object.entries(row).map(([key, value]) => [
            key, ["open_price", "high_price", "low_price", "close_price"].includes(key)
              ? (value == null ? Number.NaN : Number(value)) : value
          ])));
        }
        const harsiResult = await sqliteConnection.query(
          `SELECT symbol,open_time,close_time,rsi_open,rsi_high,rsi_low,rsi_close,
             ha_open,ha_high,ha_low,ha_close
           FROM mexc_harsi_ram
           WHERE timeframe=? AND symbol IN (${placeholders})
           ORDER BY symbol ASC, open_time ASC`,
          values
        );
        for (const row of harsiResult.values || []) {
          const target = rowsBySymbol[row.symbol]?.rows;
          if (!target) continue;
          target.push(Object.fromEntries(Object.entries(row).map(([key, value]) => [
            key, ["rsi_open","rsi_high","rsi_low","rsi_close","ha_open","ha_high","ha_low","ha_close"].includes(key)
              ? (value == null ? Number.NaN : Number(value)) : value
          ])));
        }
      }
      return rowsBySymbol;
    },
    async getDailyVwap(symbol, utcDate) {
      const accumulator = await this.getDailyVwapAccumulator(symbol, utcDate);
      if (!accumulator || !accumulator.is_valid || accumulator.sum_volume <= 0) return null;
      return {
        utc_date: accumulator.utc_date,
        vwap_daily: accumulator.sum_price_volume / accumulator.sum_volume,
        daily_candle_count: accumulator.daily_candle_count
      };
    },
    async getDailyVwapAccumulator(symbol, utcDate) {
      await initialize();
      if (typeof symbol !== "string" || !symbol.trim()
          || typeof utcDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) return null;
      const result = await sqliteConnection.query(
        `SELECT utc_date, sum_price_volume, sum_volume, daily_candle_count, last_open_time, is_valid
         FROM mexc_daily_vwap_accumulator WHERE symbol = ? AND utc_date = ?`,
        [symbol, utcDate]
      );
      const row = result.values?.[0];
      if (!row) return null;
      return {
        utc_date: row.utc_date,
        sum_price_volume: Number(row.sum_price_volume),
        sum_volume: Number(row.sum_volume),
        daily_candle_count: Number(row.daily_candle_count) || 0,
        last_open_time: row.last_open_time,
        is_valid: Number(row.is_valid) === 1
      };
    },
    async getHarsiCalculationState(symbol, timeframe) {
      await initialize();
      if (!["Min1", "Min5", "Min15", "Min60", "Min240"].includes(timeframe)
          || typeof symbol !== "string" || !symbol.trim()) return null;
      const result = await sqliteConnection.query(
        `SELECT last_open_time, calculation_version, state_json
         FROM mexc_harsi_calculation_state WHERE symbol = ? AND timeframe = ?`,
        [symbol, timeframe]
      );
      const row = result.values?.[0];
      if (!row) return null;
      try {
        return { lastOpenTime: row.last_open_time, calculationVersion: row.calculation_version,
          state: JSON.parse(row.state_json) };
      } catch { return null; }
    },
    async getHarsiRamRows(symbol, timeframe) {
      await initialize();
      if (typeof symbol !== "string" || !symbol.trim()
          || !["Min1", "Min5", "Min15", "Min60", "Min240"].includes(timeframe)) return [];
      const result = await sqliteConnection.query(
        `SELECT symbol,open_time,close_time,rsi_open,rsi_high,rsi_low,rsi_close,
          ha_open,ha_high,ha_low,ha_close
         FROM mexc_harsi_ram WHERE symbol=? AND timeframe=? ORDER BY open_time ASC`,
        [symbol, timeframe]
      );
      return (result.values || []).map((row) => Object.fromEntries(
        Object.entries(row).map(([key,value]) => [
          key, ["rsi_open","rsi_high","rsi_low","rsi_close","ha_open","ha_high","ha_low","ha_close"].includes(key)
            ? (value == null ? Number.NaN : Number(value)) : value
        ])
      ));
    },
    async getPriceFilterCandles(symbol, timeframe) {
      await initialize();
      if (typeof symbol !== "string" || !symbol.trim()
          || !["Min1", "Min5", "Min15", "Min60", "Min240"].includes(timeframe)) return [];
      const result = await sqliteConnection.query(
        `SELECT symbol,open_time,close_time,open_price,high_price,low_price,close_price
         FROM mexc_price_filter_candles WHERE symbol=? AND timeframe=?
         ORDER BY open_time DESC LIMIT 2`,
        [symbol, timeframe]
      );
      return (result.values || []).reverse().map((row) => Object.fromEntries(
        Object.entries(row).map(([key,value]) => [
          key, ["open_price","high_price","low_price","close_price"].includes(key)
            ? (value == null ? Number.NaN : Number(value)) : value
        ])
      ));
    },
    async persistHarsiCalculationStates(items, signal) {
      throwIfAborted(signal);
      if (!Array.isArray(items)) throw new TypeError("HARSI calculation states must be an array.");
      if (!items.length) return 0;
      await initialize();
      return serializeWrite(async () => {
        throwIfAborted(signal);
        if (!scanTransactionActive) throw new Error("HARSI calculation state writes require an active scan transaction.");
        const operations = items.map((item) => {
          if (!item || typeof item.symbol !== "string" || !item.symbol.trim()
              || !["Min1", "Min5", "Min15", "Min60", "Min240"].includes(item.timeframe)
              || typeof item.lastOpenTime !== "string" || !Number.isFinite(Date.parse(item.lastOpenTime))
              || !Number.isInteger(Number(/^jayrogers-harsi-wilder-rsi-(\d+)-v[12]$/.exec(item.state?.calculationVersion || "")?.[1]))
              || Number(/^jayrogers-harsi-wilder-rsi-(\d+)-v[12]$/.exec(item.state?.calculationVersion || "")?.[1]) < 1
              || Number(/^jayrogers-harsi-wilder-rsi-(\d+)-v[12]$/.exec(item.state?.calculationVersion || "")?.[1]) > HARSI_MIN5_RSI_LENGTH
              || !isValidHarsiCalculationState(item.state,
                Number(/^jayrogers-harsi-wilder-rsi-(\d+)-v[12]$/.exec(item.state?.calculationVersion || "")?.[1]))
              || item.state.processedCandles < 1) {
            throw new TypeError("Invalid HARSI calculation state.");
          }
          return { statement: `INSERT INTO mexc_harsi_calculation_state
            (symbol,timeframe,last_open_time,calculation_version,state_json) VALUES (?,?,?,?,?)
            ON CONFLICT(symbol,timeframe) DO UPDATE SET last_open_time=excluded.last_open_time,
              calculation_version=excluded.calculation_version,state_json=excluded.state_json,
              updated_at=CURRENT_TIMESTAMP`,
            values: [item.symbol,item.timeframe,item.lastOpenTime,item.state.calculationVersion,JSON.stringify(item.state)] };
        });
        await executeScanOperations(operations, signal);
        return operations.length;
      }, signal);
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
              || !["Min1", "Min5", "Min15", "Min60", "Min240"].includes(item.timeframe)
              || !Array.isArray(item.rows) || item.rows.length < 1 || item.rows.length > 18) {
            throw new TypeError("Invalid HARSI RAM result; one to eighteen calculated rows are required.");
          }
          operations.push({ statement: "DELETE FROM mexc_harsi_ram WHERE symbol = ? AND timeframe = ?", values: [item.symbol, item.timeframe] });
          const numeric = ["rsi_open","rsi_high","rsi_low","rsi_close","ha_open","ha_high","ha_low","ha_close"];
          const rowPlaceholders = item.rows.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?)").join(",");
          const rowValues = [];
          for (const row of item.rows) {
            if (!row || typeof row.open_time !== "string" || typeof row.close_time !== "string"
                || !numeric.every((key) => Number.isFinite(Number(row[key])))) throw new TypeError("Invalid calculated HARSI output row.");
            rowValues.push(item.symbol,item.timeframe,row.open_time,row.close_time,row.rsi_open,row.rsi_high,row.rsi_low,row.rsi_close,
              row.ha_open,row.ha_high,row.ha_low,row.ha_close);
          }
          // At most 18 rows × 12 values = 216 bind parameters, below SQLite's
          // conservative 999-variable limit. Keep each symbol's replacement atomic.
          operations.push({
            statement: `INSERT INTO mexc_harsi_ram
              (symbol,timeframe,open_time,close_time,rsi_open,rsi_high,rsi_low,rsi_close,
               ha_open,ha_high,ha_low,ha_close)
              VALUES ${rowPlaceholders}`,
            values: rowValues
          });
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
              || !["Min1","Min5","Min15","Min60","Min240"].includes(item.timeframe)
              || !Array.isArray(item.candles) || item.candles.length < 1 || item.candles.length > 2) {
            throw new TypeError("Each price-filter result must contain one or two candles.");
          }
          const candleValues = [];
          const openTimes = [];
          for (const candle of item.candles) {
            const openTime = candle?.open_time, closeTime = candle?.close_time;
            const fields = ["open_price", "high_price", "low_price", "close_price"];
            if (typeof openTime !== "string" || !Number.isFinite(Date.parse(openTime))
                || typeof closeTime !== "string" || !Number.isFinite(Date.parse(closeTime))
                || !fields.every((field) => Number.isFinite(Number(candle[field])))) {
              throw new TypeError("Invalid price-filter candle.");
            }
            openTimes.push(openTime);
            candleValues.push(
              item.symbol, item.timeframe, openTime, closeTime,
              candle.open_price, candle.high_price, candle.low_price, candle.close_price
            );
          }
          const rowPlaceholders = item.candles.map(() => "(?,?,?,?,?,?,?,?)").join(",");
          operations.push({
            statement: `INSERT INTO mexc_price_filter_candles
              (symbol,timeframe,open_time,close_time,open_price,high_price,low_price,close_price)
              VALUES ${rowPlaceholders}
              ON CONFLICT(symbol,timeframe,open_time) DO UPDATE SET
                close_time=excluded.close_time, open_price=excluded.open_price,
                high_price=excluded.high_price, low_price=excluded.low_price,
                close_price=excluded.close_price, updated_at=CURRENT_TIMESTAMP`,
            values: candleValues
          });
          const deletePlaceholders = openTimes.map(() => "?").join(",");
          operations.push({
            statement: `DELETE FROM mexc_price_filter_candles
              WHERE symbol=? AND timeframe=? AND open_time NOT IN (${deletePlaceholders})`,
            values: [item.symbol, item.timeframe, ...openTimes]
          });
        }
        await executeScanOperations(operations,signal);
        return items.length;
      },signal);
    },
    async getPriceFilterResultsBatch(symbols,timeframe) {
      await initialize();
      const uniqueSymbols=[...new Set((symbols||[]).filter((value)=>typeof value==="string"&&value.trim()))];
      if(!uniqueSymbols.length)return Object.create(null);
      if(!["Min1","Min5","Min15","Min60","Min240"].includes(timeframe))throw new TypeError("A supported price-filter timeframe (1m, 5m, 15m, 1h or 4h) is required.");
      const placeholders=uniqueSymbols.map(()=>"?").join(", ");
      const result=await sqliteConnection.query(
        `SELECT symbol,open_time,close_price
         FROM mexc_price_filter_candles
         WHERE timeframe=? AND symbol IN (${placeholders})
         ORDER BY symbol ASC,open_time DESC`,
        [timeframe,...uniqueSymbols]
      );
      const rows=Object.create(null);
      const candleCounts=Object.create(null);
      for(const row of result.values||[]) {
        const symbol=row.symbol;
        const count=candleCounts[symbol]||0;
        if(count>=2)continue;
        if(count===0) {
          rows[symbol]={
            candleClose:row.close_price==null?null:Number(row.close_price),
            previousCandleClose:null
          };
        } else {
          rows[symbol].previousCandleClose=row.close_price==null?null:Number(row.close_price);
        }
        candleCounts[symbol]=count+1;
      }
      return rows;
    },
    async getHarsiRamResultsBatch(symbols, timeframe) {
      await initialize();
      const uniqueSymbols = [...new Set((symbols || []).filter((value) => typeof value === "string" && value.trim()))];
      if (!uniqueSymbols.length) return Object.create(null);
      if (!["Min1", "Min5", "Min15", "Min60", "Min240"].includes(timeframe)) {
        throw new TypeError("A supported HARSI timeframe is required.");
      }
      const placeholders = uniqueSymbols.map(() => "?").join(", ");
      const result = await sqliteConnection.query(
        `SELECT h.symbol,h.open_time AS last_candle_open_time,h.ha_close
         FROM mexc_harsi_ram h
         WHERE h.timeframe=? AND h.symbol IN (${placeholders})
           AND h.open_time=(SELECT MAX(latest.open_time) FROM mexc_harsi_ram latest
             WHERE latest.symbol=h.symbol AND latest.timeframe=h.timeframe)`,
        [timeframe,...uniqueSymbols]
      );
      const rows = Object.create(null);
      for (const row of result.values || []) rows[row.symbol] = {
        symbol: row.symbol, timeframe, candleOpenTime: row.last_candle_open_time || null,
        haClose: row.ha_close == null ? null : Number(row.ha_close)
      };
      return rows;
    },
    async getDailyVwapResultsBatch(symbols, utcDate) {
      await initialize();
      const uniqueSymbols = [...new Set((symbols || []).filter((value) => typeof value === "string" && value.trim()))];
      if (!uniqueSymbols.length) return Object.create(null);
      if (typeof utcDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) {
        throw new TypeError("A valid UTC date is required for daily VWAP results.");
      }
      const placeholders = uniqueSymbols.map(() => "?").join(", ");
      const result = await sqliteConnection.query(
        `SELECT symbol, sum_price_volume, sum_volume
         FROM mexc_daily_vwap_accumulator
         WHERE utc_date=? AND is_valid=1 AND sum_volume>0
           AND symbol IN (${placeholders})`,
        [utcDate,...uniqueSymbols]
      );
      const rows = Object.create(null);
      for (const row of result.values || []) {
        rows[row.symbol] = {
          vwapDaily: Number(row.sum_price_volume) / Number(row.sum_volume)
        };
      }
      return rows;
    }
  };
}

export const LOCAL_STORE_LIMITS = Object.freeze({
  historyCandles: HISTORY_CANDLES_BY_TIMEFRAME.Min15,
  historyCandlesByTimeframe: HISTORY_CANDLES_BY_TIMEFRAME,
  resultRetentionDays: RESULT_RETENTION_DAYS
});
