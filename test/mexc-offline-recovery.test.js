import test from "node:test";
import assert from "node:assert/strict";
import { MexcClient } from "../src/mexc-client.js";
import { config } from "../src/config.js";
import { createLocalSqliteStore } from "../src/local-sqlite-store.js";
import { runLocalHarsiScan } from "../src/local-scanner.js";
import { calculateHarsiWithState } from "../src/harsi.js";

test("MEXC client surfaces an offline error after its recovery window expires", async () => {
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
        && error.message === "اینترنت دستگاه پس از ۳۰ ثانیه وصل نشد؛ تمام به‌روزرسانی‌ها لغو و تغییرات ذخیره‌نشده بازگردانی شدند."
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



test("startup server-clock request waits for connectivity to return, then retries", async () => {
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


test("native Android validated connectivity controls recovery", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirectBaseUrl = config.mexcDirectBaseUrl;
  const originalProxyBaseUrl = config.mexcProxyBaseUrl;
  const testBaseUrl = "https://android-network-state-test.mexc.invalid";
  const states = [false, false, true];
  const networkEvents = [];
  let deviceOnline = false;
  config.mexcDirectBaseUrl = testBaseUrl;
  config.mexcProxyBaseUrl = testBaseUrl;
  globalThis.fetch = async () => {
    if (!deviceOnline) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ success: true, data: 1_800_000_000_000 }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  try {
    const client = new MexcClient({
      requestLimiter: async () => {},
      networkRecoveryTimeoutMs: 1000,
      networkProbeIntervalMs: 10,
      getDeviceNetworkStatus: async () => {
        const state = states.shift();
        if (state) deviceOnline = true;
        return { connected: state, validated: state };
      },
      onNetworkStatus: (status) => networkEvents.push(status)
    });
    assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    assert.deepEqual(networkEvents, ["offline", "online"]);
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirectBaseUrl;
    config.mexcProxyBaseUrl = originalProxyBaseUrl;
  }
});

test("an HTTP 429 from the fallback recovery probe is not classified as device offline", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirectBaseUrl = config.mexcDirectBaseUrl;
  const originalProxyBaseUrl = config.mexcProxyBaseUrl;
  const testBaseUrl = "https://probe-429-test.mexc.invalid";
  let originalRequestCount = 0;
  let probeCount = 0;
  config.mexcDirectBaseUrl = testBaseUrl;
  config.mexcProxyBaseUrl = testBaseUrl;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/v1/contract/ping")) {
      probeCount += 1;
      return new Response("rate limited", { status: 429 });
    }
    originalRequestCount += 1;
    if (probeCount === 0) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({
      success: true,
      data: {
        time: [1_800_000_000],
        open: [1], high: [2], low: [0.5], close: [1.5], vol: [10], amount: [15]
      }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const statuses = [];
    const client = new MexcClient({
      requestLimiter: async () => {},
      networkRecoveryTimeoutMs: 1000,
      networkProbeIntervalMs: 10,
      onNetworkStatus: (status) => statuses.push(status)
    });
    const candles = await client.getCandles("BTC_USDT", "Min15", 1_800_000_000, 1_800_000_900);
    assert.equal(candles.length, 1);
    assert.equal(probeCount, 1, "the one-shot recovery probe should receive HTTP 429");
    assert.ok(originalRequestCount >= 2, "the interrupted request must be retried after the HTTP response");
    assert.deepEqual(statuses, ["offline", "online"]);
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirectBaseUrl;
    config.mexcProxyBaseUrl = originalProxyBaseUrl;
  }
});

test("offline loss during a multi-contract scan stops workers, rolls back completed batches, and recovers online", async () => {
  const serverNowMs = Date.parse("2026-01-01T12:07:00.000Z");
  const currentOpenSeconds = Math.floor(serverNowMs / 1000 / 900) * 900;
  const history = Array.from({ length: 4800 }, (_, index) => {
    const openMs = (currentOpenSeconds - (4800 - index) * 900) * 1000;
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
  const warmSeed = history.slice(-2000, -1);
  const warmCalculation = calculateHarsiWithState(warmSeed);
  store.getIncrementalHarsiStatesBatch = async (symbols) => Object.fromEntries(
    symbols.filter((symbol) => symbol.startsWith("WARM")).map((symbol) => [symbol, {
      symbol,
      timeframe: "Min15",
      state: warmCalculation.state,
      processedCandles: warmCalculation.state.processedCandles,
      calculationVersion: warmCalculation.state.calculationVersion,
      lastCandleOpenTime: warmSeed.at(-1).open_time,
      pendingHourlyCandle: null
    }])
  );
  store.getPriceFilterCandlesBatch = async (symbols) => Object.fromEntries(
    symbols.filter((symbol) => symbol.startsWith("WARM")).map((symbol) => [
      symbol, warmSeed.slice(-2).map((row) => ({ ...row, symbol }))
    ])
  );
  store.persistDailyVwapBatch = async () => 0;

  const warmContracts = Array.from({ length: 50 }, (_, index) => ({
    symbol: `WARM${String(index).padStart(2, "0")}_USDT`,
    lastPrice: 1
  }));
  const offlineContracts = [...warmContracts, ...Array.from({ length: 4 }, (_, index) => ({
    symbol: `OFFLINE${index}_USDT`, lastPrice: 1
  }))];
  const offlineController = new AbortController();
  let offlineCandleRequests = 0;
  let activeOfflineRequests = 0;
  let maxActiveOfflineRequests = 0;
  let releaseOfflineRequests;
  const offlineRequestBarrier = new Promise((resolve) => { releaseOfflineRequests = resolve; });

  await store.beginScanTransaction(offlineController.signal);
  const offlineScan = runLocalHarsiScan({
    mexc: {
      async getServerTimeMs() { return serverNowMs; },
      async getEligibleUsdtContracts() { return offlineContracts; },
      async getCandles(symbol) {
        if (symbol.startsWith("WARM")) {
          return [{ ...history.at(-1), symbol }];
        }
        offlineCandleRequests += 1;
        activeOfflineRequests += 1;
        maxActiveOfflineRequests = Math.max(maxActiveOfflineRequests, activeOfflineRequests);
        if (offlineCandleRequests === 4) releaseOfflineRequests();
        await offlineRequestBarrier;
        activeOfflineRequests -= 1;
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
    workerCount: 4,
    minWorkerCount: 4,
    maxWorkerCount: 4,
    onFatalError: () => offlineController.abort()
  });

  await assert.rejects(
    offlineScan,
    (error) => error?.name === "MexcNetworkError"
      && /Network request failed/.test(error.message)
  );
  assert.equal(offlineController.signal.aborted, true, "fatal connectivity loss must abort the shared scan signal");
  assert.equal(offlineCandleRequests, 4, "all four active workers must reach the offline request barrier");
  assert.equal(maxActiveOfflineRequests, 4, "the test must prove four requests were in flight concurrently");
  assert.ok(
    pendingWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_incremental_harsi_state")),
    "completed compact checkpoint writes must exist before the offline failure"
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
    committedWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_incremental_harsi_state")
      && operation.values.includes("RECOVER_USDT")),
    "the recovered scan must commit its compact HARSI checkpoint"
  );
  assert.ok(
    committedWrites.some((operation) => operation.statement.includes("INSERT INTO mexc_price_filter_candles")
      && operation.values.includes("RECOVER_USDT")),
    "the recovered scan must commit its two price-filter candles"
  );
  assert.equal(committedWrites[0].values[0], "KEEP_EXISTING_DATA", "previously committed data must remain preserved");
});


test("a shared network pause aborts other in-flight requests and resumes them after connectivity returns", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirectBaseUrl = config.mexcDirectBaseUrl;
  const originalProxyBaseUrl = config.mexcProxyBaseUrl;
  const testBaseUrl = "https://shared-network-pause-test.mexc.invalid";
  let requestCount = 0;
  let deviceChecks = 0;
  let secondRequestAborted = false;
  config.mexcDirectBaseUrl = testBaseUrl;
  config.mexcProxyBaseUrl = testBaseUrl;
  globalThis.fetch = async (_url, options = {}) => {
    requestCount += 1;
    if (requestCount === 1) throw new TypeError("Failed to fetch");
    if (requestCount === 2) {
      if (options.signal.aborted) {
        secondRequestAborted = true;
        throw new DOMException("Aborted by shared network pause", "AbortError");
      }
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          secondRequestAborted = true;
          reject(new DOMException("Aborted by shared network pause", "AbortError"));
        }, { once: true });
      });
    }
    return new Response(JSON.stringify({ success: true, data: 1_800_000_000_000 }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  try {
    const client = new MexcClient({
      requestLimiter: async () => {},
      networkRecoveryTimeoutMs: 1000,
      networkProbeIntervalMs: 10,
      getDeviceNetworkStatus: async () => {
        deviceChecks += 1;
        return { connected: false, validated: false };
      }
    });
    const first = client.getServerTimeMs();
    const second = client.getServerTimeMs();
    // Allow the two requests to enter fetch before the first failure starts recovery.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reconnect = setTimeout(() => {}, 1);
    // The test flips the mocked device state after observing the pause checks.
    const originalStatus = client.getDeviceNetworkStatus;
    client.getDeviceNetworkStatus = async () => {
      deviceChecks += 1;
      return { connected: true, validated: true };
    };
    void reconnect;
    const values = await Promise.all([first, second]);
    assert.deepEqual(values, [1_800_000_000_000, 1_800_000_000_000]);
    assert.equal(secondRequestAborted, true, "the second in-flight request must be aborted by the shared pause");
    assert.ok(requestCount >= 4, "both paused calls must retry after connectivity is restored");
    assert.ok(deviceChecks >= 1);
    client.getDeviceNetworkStatus = originalStatus;
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirectBaseUrl;
    config.mexcProxyBaseUrl = originalProxyBaseUrl;
  }
});


test("a MEXC ping timeout does not mark a validated Android internet connection offline or weak", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirectBaseUrl = config.mexcDirectBaseUrl;
  const originalProxyBaseUrl = config.mexcProxyBaseUrl;
  const testBaseUrl = "https://validated-timeout-test.mexc.invalid";
  const networkStates = [];
  let requestCount = 0;
  config.mexcDirectBaseUrl = testBaseUrl;
  config.mexcProxyBaseUrl = testBaseUrl;
  globalThis.fetch = async () => {
    requestCount += 1;
    throw new DOMException("signal timed out", "TimeoutError");
  };

  try {
    const client = new MexcClient({
      requestLimiter: async () => {},
      networkRecoveryTimeoutMs: 1000,
      getDeviceNetworkStatus: async () => ({ connected: true, validated: true }),
      onNetworkStatus: (status) => networkStates.push(status)
    });

    await assert.rejects(
      client.getServerTimeMs(),
      (error) => error?.name === "TimeoutError" && /signal timed out/.test(error.message)
    );
    assert.deepEqual(networkStates, ["online"]);
    assert.equal(requestCount, 2, "the configured server-time request performs its two attempts without marking validated device connectivity offline");
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirectBaseUrl;
    config.mexcProxyBaseUrl = originalProxyBaseUrl;
  }
});
