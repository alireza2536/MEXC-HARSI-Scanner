import test from "node:test";
import assert from "node:assert/strict";
import { MexcClient } from "../src/mexc-client.js";
import { config } from "../src/config.js";
import { createLocalSqliteStore } from "../src/local-sqlite-store.js";
import { runLocalHarsiScan } from "../src/local-scanner.js";

test("MEXC client reports device-offline state and recovers within the bounded wait", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirectBaseUrl = config.mexcDirectBaseUrl;
  const originalProxyBaseUrl = config.mexcProxyBaseUrl;
  const testBaseUrl = "https://offline-recovery-test.mexc.invalid";
  let internetAvailable = false;
  let requestCount = 0;

  // Use one base URL to isolate device connectivity from proxy/direct routing.
  config.mexcDirectBaseUrl = testBaseUrl;
  config.mexcProxyBaseUrl = testBaseUrl;
  globalThis.fetch = async () => {
    requestCount += 1;
    if (!internetAvailable) {
      throw new TypeError("Failed to fetch");
    }
    return new Response(JSON.stringify({
      success: true,
      data: 1_800_000_000_000
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  try {
    const client = new MexcClient({
      requestLimiter: async () => {},
      networkRecoveryTimeoutMs: 0
    });

    await assert.rejects(
      client.getServerTimeMs(),
      (error) => error?.name === "MexcNetworkError"
        && /Network request failed/.test(error.message)
    );
    assert.equal(requestCount, 1, "an offline transport error must not be retried as an API/rate-limit error");

    // Simulate Android restoring mobile data or Wi-Fi without recreating the client.
    internetAvailable = true;
    assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    assert.equal(requestCount, 2, "the next request should succeed after connectivity is restored");
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirectBaseUrl;
    config.mexcProxyBaseUrl = originalProxyBaseUrl;
  }
});



test("MEXC client waits for connectivity to return, then retries the interrupted request", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirectBaseUrl = config.mexcDirectBaseUrl;
  const originalProxyBaseUrl = config.mexcProxyBaseUrl;
  const testBaseUrl = "https://offline-recovery-wait-test.mexc.invalid";
  let internetAvailable = false;
  let requestCount = 0;
  const networkStates = [];
  config.mexcDirectBaseUrl = testBaseUrl;
  config.mexcProxyBaseUrl = testBaseUrl;
  globalThis.fetch = async () => {
    requestCount += 1;
    if (!internetAvailable) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ success: true, data: 1_800_000_000_000 }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  const reconnectTimer = setTimeout(() => { internetAvailable = true; }, 80);
  try {
    const client = new MexcClient({
      requestLimiter: async () => {},
      networkRecoveryTimeoutMs: 1000,
      networkProbeIntervalMs: 25,
      onNetworkStatus: (status) => networkStates.push(status)
    });
    assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    assert.ok(requestCount >= 3, "the failed request, recovery probe, and retried request should all be observed");
    assert.deepEqual(networkStates, ["offline", "online"]);
  } finally {
    clearTimeout(reconnectTimer);
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirectBaseUrl;
    config.mexcProxyBaseUrl = originalProxyBaseUrl;
  }
});


test("offline loss during a multi-contract scan stops workers, rolls back completed batches, and recovers online", async () => {
  const serverNowMs = Date.parse("2026-01-01T12:07:00.000Z");
  const currentOpenSeconds = Math.floor(serverNowMs / 1000 / 900) * 900;
  const history = Array.from({ length: 2323 }, (_, index) => {
    const openMs = (currentOpenSeconds - (2323 - index) * 900) * 1000;
    const base = 100 + index * 0.01;
    return {
      symbol: "",
      open_time: new Date(openMs).toISOString(),
      close_time: new Date(openMs + 900000).toISOString(),
      open_price: base,
      high_price: base + 1,
      low_price: base - 1,
      close_price: base + 0.25,
      volume: 10,
      amount: (base + 0.25) * 10
    };
  });

  let transactionOpen = false;
  let pendingWrites = [];
  const committedWrites = [{
    statement: "PREEXISTING_COMMITTED_ROW",
    values: ["KEEP_EXISTING_DATA"]
  }];
  const sqliteConnection = {
    async query() { return { values: [] }; },
    async execute() {},
    async run() {},
    async executeSet(operations) {
      assert.equal(transactionOpen, true, "scan writes must remain inside the open transaction");
      pendingWrites.push(...operations);
    },
    async beginTransaction() {
      assert.equal(transactionOpen, false);
      transactionOpen = true;
      pendingWrites = [];
    },
    async commitTransaction() {
      assert.equal(transactionOpen, true);
      committedWrites.push(...pendingWrites);
      pendingWrites = [];
      transactionOpen = false;
    },
    async rollbackTransaction() {
      assert.equal(transactionOpen, true);
      pendingWrites = [];
      transactionOpen = false;
    }
  };

  const store = createLocalSqliteStore(sqliteConnection);
  store.getHistoricalCandlesBatch = async (symbols) => Object.fromEntries(
    symbols.map((symbol) => [
      symbol,
      symbol.startsWith("WARM")
        ? history.map((row) => ({ ...row, symbol }))
        : []
    ])
  );

  const warmContracts = Array.from({ length: 50 }, (_, index) => ({
    symbol: `WARM${String(index).padStart(2, "0")}_USDT`,
    lastPrice: 1
  }));
  const offlineContract = { symbol: "OFFLINE_USDT", lastPrice: 1 };
  const offlineContracts = [...warmContracts, offlineContract];
  const offlineController = new AbortController();
  let offlineCandleRequests = 0;

  await store.beginScanTransaction(offlineController.signal);
  const offlineScan = runLocalHarsiScan({
    mexc: {
      async getServerTimeMs() { return serverNowMs; },
      async getEligibleUsdtContracts() { return offlineContracts; },
      async getCandles() {
        offlineCandleRequests += 1;
        const error = new Error("Network request failed: device is offline");
        error.name = "MexcNetworkError";
        throw error;
      }
    },
    store,
    maxPrice: 10,
    nowMs: serverNowMs,
    eligibleContracts: offlineContracts,
    signal: offlineController.signal,
    timeframe: "Min15",
    workerCount: 1,
    minWorkerCount: 1,
    maxWorkerCount: 1,
    onFatalError: () => offlineController.abort()
  });

  await assert.rejects(
    offlineScan,
    (error) => error?.name === "MexcNetworkError"
      && /Network request failed/.test(error.message)
  );
  assert.equal(offlineController.signal.aborted, true, "fatal connectivity loss must abort the shared scan signal");
  assert.equal(offlineCandleRequests, 1, "the offline request must fail once without retrying as a symbol error");
  assert.ok(
    pendingWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_futures_ohlcv_15m")),
    "completed 50-contract batch writes must exist before the offline failure"
  );
  assert.equal(committedWrites.length, 1, "the pre-existing committed data must remain untouched before rollback");

  await store.rollbackScanTransaction();
  assert.equal(transactionOpen, false);
  assert.equal(pendingWrites.length, 0, "rollback must discard every write from the incomplete scan");
  assert.equal(committedWrites.length, 1, "rollback must preserve previously committed data");
  assert.equal(committedWrites[0].values[0], "KEEP_EXISTING_DATA");

  // Reuse the same store after connectivity returns. A fresh scan must be able
  // to backfill its history and commit normally after the previous rollback.
  const onlineController = new AbortController();
  const recoveredContract = { symbol: "RECOVER_USDT", lastPrice: 1 };
  await store.beginScanTransaction(onlineController.signal);
  const recovered = await runLocalHarsiScan({
    mexc: {
      async getServerTimeMs() { return serverNowMs; },
      async getEligibleUsdtContracts() { return [recoveredContract]; },
      async getCandles(symbol, interval, startSeconds, endSeconds) {
        return history
          .filter((candle) => {
            const openSeconds = Math.floor(Date.parse(candle.open_time) / 1000);
            return openSeconds >= startSeconds && openSeconds <= endSeconds;
          })
          .map((candle) => ({ ...candle, symbol }));
      }
    },
    store,
    maxPrice: 10,
    nowMs: serverNowMs,
    eligibleContracts: [recoveredContract],
    signal: onlineController.signal,
    timeframe: "Min15",
    workerCount: 1,
    minWorkerCount: 1,
    maxWorkerCount: 1
  });

  assert.equal(recovered.updatedContracts, 1, "the next scan must complete after connectivity is restored");
  await store.commitScan({
    timeframes: ["Min15"],
    refreshEntries: [{
      timeframe: "Min15",
      candleCloseTime: new Date(currentOpenSeconds * 1000).toISOString()
    }],
    serverNowIso: new Date(serverNowMs).toISOString()
  }, onlineController.signal);

  assert.equal(transactionOpen, false);
  assert.ok(
    committedWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_futures_ohlcv_15m")
      && operation.values.includes("RECOVER_USDT")),
    "the recovered scan must commit its own candle history"
  );
  assert.equal(committedWrites[0].values[0], "KEEP_EXISTING_DATA", "previously committed data must remain preserved");
});
