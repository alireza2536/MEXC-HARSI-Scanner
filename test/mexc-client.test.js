import test from "node:test";
import assert from "node:assert/strict";
import { MexcClient, createMexcRequestLimiter } from "../src/mexc-client.js";
import { config } from "../src/config.js";


// Existing request-behavior tests prime the route as healthy so they continue
// testing retries, parsing, and pacing independently of the new route selector.
function createDirectReadyClient(options = {}) {
  const requestLimiter = options.requestLimiter || createMexcRequestLimiter();
  if (typeof requestLimiter.markDirectRouteHealthy === "function") {
    for (const group of ["contracts", "candles", "server_time", "other"]) {
      requestLimiter.markDirectRouteHealthy(group);
    }
  } else {
    requestLimiter.isDirectRouteHealthy = () => true;
  }
  return new MexcClient({ ...options, requestLimiter });
}

test("concurrent MEXC requests reserve spaced start times", async () => {
  const originalFetch = globalThis.fetch;
  const starts = [];
  globalThis.fetch = async () => {
    starts.push(Date.now());
    return {
      ok: true,
      json: async () => ({ success: true, data: Date.now() })
    };
  };

  try {
    const client = createDirectReadyClient();
    await Promise.all([
      client.getServerTimeMs(),
      client.getServerTimeMs(),
      client.getServerTimeMs(),
      client.getServerTimeMs()
    ]);

    assert.equal(starts.length, 4);
    for (let index = 1; index < starts.length; index += 1) {
      assert.ok(
        starts[index] - starts[index - 1] >= config.requestSpacingMs - 10,
        `request ${index + 1} started only ${starts[index] - starts[index - 1]}ms after the prior request`
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("separate timeframe clients share one aggregate MEXC request limiter", async () => {
  const originalFetch = globalThis.fetch;
  const starts = [];
  globalThis.fetch = async () => {
    starts.push(Date.now());
    return {
      ok: true,
      json: async () => ({ success: true, data: Date.now() })
    };
  };

  try {
    const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
    const requestLimiter = createMexcRequestLimiter();
    const oneMinuteClient = createDirectReadyClient({ requestLimiter });
    const fifteenMinuteClient = createDirectReadyClient({ requestLimiter });
    await Promise.all([
      oneMinuteClient.getServerTimeMs(),
      fifteenMinuteClient.getServerTimeMs(),
      oneMinuteClient.getServerTimeMs(),
      fifteenMinuteClient.getServerTimeMs()
    ]);

    assert.equal(starts.length, 4);
    for (let index = 1; index < starts.length; index += 1) {
      assert.ok(
        starts[index] - starts[index - 1] >= config.requestSpacingMs - 10,
        `shared request ${index + 1} started only ${starts[index] - starts[index - 1]}ms after the prior request`
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});




test("MEXC request limiter stops waiting immediately when the scan is aborted", async () => {
  const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
  const limiter = createMexcRequestLimiter();
  const controller = new AbortController();
  limiter.deferFor(10_000);
  const pending = limiter(controller.signal);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (error) => error?.name === "AbortError");
});

test("MEXC client accepts Min60 and converts hourly candle close times", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get("interval"), "Min60");
    return {
      ok: true,
      json: async () => ({
        success: true,
        data: {
          time: [1_800_000_000],
          open: [100], high: [101], low: [99], close: [100.5],
          vol: [10], amount: [1000]
        }
      })
    };
  };
  try {
    const client = createDirectReadyClient();
    const candles = await client.getCandles("TEST_USDT", "Min60", 1_800_000_000, 1_800_003_600);
    assert.equal(candles.length, 1);
    assert.equal(Date.parse(candles[0].close_time) - Date.parse(candles[0].open_time), 3_600_000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("MEXC Min60 candle parsing preserves the complete legacy output shape", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true, data: {
    time: [1_800_000_000, 1_800_003_600],
    open: ["100", 101], high: [102, "103"], low: ["99", 100],
    close: [101.5, "102.5"], vol: ["10", 20], amount: [1015, "2050"]
  }}), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const client = createDirectReadyClient();
    const candles = await client.getCandles("TEST_USDT", "Min60", 1_800_000_000, 1_800_007_200);
    assert.deepEqual(candles, [
      {
        symbol: "TEST_USDT",
        open_time: new Date(1_800_000_000_000).toISOString(),
        close_time: new Date(1_800_003_600_000).toISOString(),
        open_price: 100, high_price: 102, low_price: 99,
        close_price: 101.5, volume: 10, amount: 1015
      },
      {
        symbol: "TEST_USDT",
        open_time: new Date(1_800_003_600_000).toISOString(),
        close_time: new Date(1_800_007_200_000).toISOString(),
        open_price: 101, high_price: 103, low_price: 100,
        close_price: 102.5, volume: 20, amount: 2050
      }
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MEXC client accepts Min5 and converts five-minute candle close times", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get("interval"), "Min5");
    return new Response(JSON.stringify({ success: true, data: {
      time: [1_800_000_000], open: [1], high: [2], low: [0.5], close: [1.5], vol: [10], amount: [15]
    }}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const client = createDirectReadyClient();
    const candles = await client.getCandles("TEST_USDT", "Min5", 1_800_000_000, 1_800_000_300);
    assert.equal(candles[0].close_time, new Date(1_800_000_300_000).toISOString());
  } finally { globalThis.fetch = originalFetch; }
});


test("server-time ping does not use the device clock when direct and proxy requests fail", async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const originalTimeout = AbortSignal.timeout;
  const originalDirectBaseUrl = config.mexcDirectBaseUrl;
  const originalProxyBaseUrl = config.mexcProxyBaseUrl;
  config.mexcDirectBaseUrl = "https://direct-test.mexc.invalid";
  config.mexcProxyBaseUrl = "https://proxy-test.mexc.invalid";
  const deviceNow = 1_800_000_000_000;
  let attempts = 0;
  Date.now = () => deviceNow;
  AbortSignal.timeout = (ms) => {
    assert.equal(ms, 1000);
    const controller = new AbortController();
    controller.abort(new DOMException("The operation timed out", "TimeoutError"));
    return controller.signal;
  };
  globalThis.fetch = async (_url, options) => {
    attempts += 1;
    throw options.signal.reason;
  };
  try {
    const client = createDirectReadyClient({ requestLimiter: async () => {}, networkRecoveryEnabled: false });
    await assert.rejects(client.getServerTimeMs(), /MEXC request timed out after 1000 ms.*2 attempts/);
    assert.equal(attempts, 4, "two direct attempts are followed by two proxy attempts");
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    AbortSignal.timeout = originalTimeout;
    config.mexcDirectBaseUrl = originalDirectBaseUrl;
    config.mexcProxyBaseUrl = originalProxyBaseUrl;
  }
});

test("server-time ping still reports non-timeout errors", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Network unavailable"); };
  try {
    const client = createDirectReadyClient();
    await assert.rejects(client.getServerTimeMs(), /Network unavailable/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});




test("contract discovery propagates AbortError instead of swallowing it", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/detail")) {
      return new Response(JSON.stringify({ success: true, data: [
        { symbol: "A_USDT", baseCoin: "A", quoteCoin: "USDT", settleCoin: "USDT", state: 0 },
        { symbol: "B_USDT", baseCoin: "B", quoteCoin: "USDT", settleCoin: "USDT", state: 0 }
      ]}), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (parsed.pathname.endsWith("/ticker") && !parsed.searchParams.has("symbol")) {
      return new Response(JSON.stringify({ success: true, data: { symbol: "A_USDT", lastPrice: 1 } }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    controller.abort();
    throw new DOMException("Scan was stopped.", "AbortError");
  };
  try {
    const client = createDirectReadyClient({ signal: controller.signal });
    await assert.rejects(client.getEligibleUsdtContracts(10), (error) => error?.name === "AbortError");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MEXC API-level rate-limit responses trigger a shared cooldown and retry", async () => {
  const originalFetch = globalThis.fetch;
  const originalCooldown = config.rateLimitCooldownMs;
  const starts = [];
  let attempts = 0;
  config.rateLimitCooldownMs = 30;
  globalThis.fetch = async () => {
    starts.push(Date.now());
    attempts += 1;
    return {
      ok: true,
      json: async () => attempts === 1
        ? { success: false, code: 500, message: "Requests are too frequent, please try again later" }
        : { success: true, data: {
          time: [1_800_000_000], open: [100], high: [101], low: [99],
          close: [100.5], vol: [10], amount: [1000]
        } }
    };
  };

  try {
    const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
    const sharedLimiter = createMexcRequestLimiter();
    const firstClient = createDirectReadyClient({ requestLimiter: sharedLimiter });
    const secondClient = createDirectReadyClient({ requestLimiter: sharedLimiter });

    const result = await firstClient.getCandles("TEST_USDT", "Min60", 1_800_000_000, 1_800_003_600);
    assert.equal(result.length, 1);
    assert.equal(result[0].close_price, 100.5);
    assert.equal(attempts, 2);
    assert.ok(starts[1] - starts[0] >= 20, "retry did not respect shared cooldown");

    await secondClient.getCandles("TEST_USDT", "Min60", 1_800_000_000, 1_800_003_600);
    assert.equal(attempts, 3);
  } finally {
    config.rateLimitCooldownMs = originalCooldown;
    globalThis.fetch = originalFetch;
  }
});


test("MEXC candle parsing retries null OHLC values instead of converting them to zero", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    return new Response(JSON.stringify({ success: true, data: {
      time: [1_800_000_000],
      open: [null], high: [101], low: [99],
      close: [100.5], vol: [10], amount: [1000]
    }}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const client = createDirectReadyClient();
    await assert.rejects(
      client.getCandles("TEST_USDT", "Min15", 1_800_000_000, 1_800_000_900),
      /Missing open candle value/
    );
    assert.equal(attempts, 1, "an HTTP-200 invalid candle is validated once without route fallback");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MEXC candle parsing validates invalid OHLC once without Proxy fallback", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    return new Response(JSON.stringify({ success: true, data: {
      time: [1_800_000_000], open: [100], high: [98], low: [99],
      close: [100.5], vol: [10], amount: [1000]
    }}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const client = createDirectReadyClient();
    await assert.rejects(
      client.getCandles("TEST_USDT", "Min15", 1_800_000_000, 1_800_000_900),
      /Invalid OHLC/
    );
    assert.equal(attempts, 1, "HTTP-200 invalid OHLC data must not trigger route fallback");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("MEXC candle requests retry malformed JSON responses", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    return new Response(
      attempts < 2 ? "not-json" : JSON.stringify({ success: true, data: {
        time: [1_800_000_000], open: [100], high: [101], low: [99],
        close: [100.5], vol: [10], amount: [1000]
      }}),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  try {
    const client = createDirectReadyClient();
    const candles = await client.getCandles("TEST_USDT", "Min15", 1_800_000_000, 1_800_000_900);
    assert.equal(attempts, 2, "malformed JSON gets one bounded retry on the same route");
    assert.equal(candles.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("contract discovery rejects an empty HTTP-200 MEXC contract list without route fallback", async () => {
  const originalFetch = globalThis.fetch;
  let detailAttempts = 0;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/detail")) {
      detailAttempts += 1;
      return new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ success: true, data: { symbol: "A_USDT", lastPrice: 1 } }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  try {
    const client = createDirectReadyClient({ requestLimiter: async () => {} });
    await assert.rejects(client.getEligibleUsdtContracts(10), /invalid or empty contract list/i);
    assert.equal(detailAttempts, 1, "an HTTP-200 invalid contract list is not retried");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("contract discovery rejects malformed HTTP-200 MEXC contract records without route fallback", async () => {
  const originalFetch = globalThis.fetch;
  let detailAttempts = 0;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/detail")) {
      detailAttempts += 1;
      return new Response(JSON.stringify({ success: true, data: [{ quoteCoin: "USDT" }] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ success: true, data: [{ symbol: "A_USDT", lastPrice: 1 }] }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  try {
    const client = createDirectReadyClient({ requestLimiter: async () => {} });
    await assert.rejects(client.getEligibleUsdtContracts(10), /invalid or empty contract list/i);
    assert.equal(detailAttempts, 1, "an HTTP-200 malformed contract list is not retried");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("contract discovery falls back to per-symbol tickers when the bulk ticker list is empty", async () => {
  const originalFetch = globalThis.fetch;
  const requestedSymbols = [];
  const contracts = ["A_USDT", "B_USDT"].map((symbol) => ({
    symbol, baseCoin: symbol.split("_")[0], quoteCoin: "USDT", settleCoin: "USDT", state: 0
  }));
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/detail")) {
      return new Response(JSON.stringify({ success: true, data: contracts }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    const symbol = parsed.searchParams.get("symbol");
    if (!symbol) {
      return new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    requestedSymbols.push(symbol);
    return new Response(JSON.stringify({ success: true, data: {
      symbol, lastPrice: symbol === "A_USDT" ? 1.25 : 2.5
    }}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const client = createDirectReadyClient({ requestLimiter: async () => {} });
    const result = await client.getEligibleUsdtContracts(10);
    assert.deepEqual(requestedSymbols, ["A_USDT", "B_USDT"]);
    assert.deepEqual(result, [
      { symbol: "A_USDT", lastPrice: 1.25 },
      { symbol: "B_USDT", lastPrice: 2.5 }
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("contract discovery accepts a valid single-object ticker and fetches only missing symbols", async () => {
  const originalFetch = globalThis.fetch;
  const requestedSymbols = [];
  const contracts = ["A_USDT", "B_USDT"].map((symbol) => ({
    symbol, baseCoin: symbol.split("_")[0], quoteCoin: "USDT", settleCoin: "USDT", state: 0
  }));
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/detail")) {
      return new Response(JSON.stringify({ success: true, data: contracts }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    const symbol = parsed.searchParams.get("symbol");
    if (!symbol) {
      return new Response(JSON.stringify({ success: true, data: {
        symbol: "A_USDT", lastPrice: 59208.2, bid1: 59208.1, ask1: 59208.2
      }}), { status: 200, headers: { "content-type": "application/json" } });
    }
    requestedSymbols.push(symbol);
    return new Response(JSON.stringify({ success: true, data: { symbol, lastPrice: 2.5 } }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  try {
    const client = createDirectReadyClient({ requestLimiter: async () => {} });
    const result = await client.getEligibleUsdtContracts(100000);
    assert.deepEqual(requestedSymbols, ["B_USDT"]);
    assert.deepEqual(result, [
      { symbol: "A_USDT", lastPrice: 59208.2 },
      { symbol: "B_USDT", lastPrice: 2.5 }
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("active contract universe always bypasses metadata cache and validates the full response", async () => {
  const originalFetch = globalThis.fetch;
  const { clearMexcContractDetailsCache } = await import("../src/mexc-client.js");
  clearMexcContractDetailsCache();
  let detailCalls = 0;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/detail")) {
      detailCalls += 1;
      return new Response(JSON.stringify({ success: true, data: [
        { symbol: "ACTIVE_USDT", baseCoin: "ACTIVE", quoteCoin: "USDT", settleCoin: "USDT", state: 0 },
        { symbol: "PAUSED_USDT", baseCoin: "PAUSED", quoteCoin: "USDT", settleCoin: "USDT", state: 1 },
        { symbol: "ACTIVE2_USDT", baseCoin: "ACTIVE2", quoteCoin: "USDT", settleCoin: "USDT", state: 0 }
      ]}), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("Ticker endpoint must not be requested for the active universe.");
  };
  try {
    const client = createDirectReadyClient({ requestLimiter: async () => {} });
    const symbols = await client.getActiveUsdtContractSymbols();
    const repeated = await client.getActiveUsdtContractSymbols();
    assert.deepEqual(symbols, ["ACTIVE_USDT", "ACTIVE2_USDT"]);
    assert.deepEqual(repeated, symbols);
    assert.equal(detailCalls, 2, "each active-universe check fetches fresh contract details even after caching");
  } finally {
    clearMexcContractDetailsCache();
    globalThis.fetch = originalFetch;
  }
});

test("contract metadata is cached for repeat scans while tickers are refreshed", async () => {
  const originalFetch = globalThis.fetch;
  const { clearMexcContractDetailsCache } = await import("../src/mexc-client.js");
  clearMexcContractDetailsCache();
  let detailCalls = 0;
  let tickerCalls = 0;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/detail")) {
      detailCalls += 1;
      return new Response(JSON.stringify({ success: true, data: [
        { symbol: "CACHE_USDT", baseCoin: "CACHE", quoteCoin: "USDT", settleCoin: "USDT", state: 0 }
      ]}), { status: 200, headers: { "content-type": "application/json" } });
    }
    tickerCalls += 1;
    return new Response(JSON.stringify({ success: true, data: [
      { symbol: "CACHE_USDT", lastPrice: tickerCalls }
    ]}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const client = createDirectReadyClient({ requestLimiter: async () => {} });
    const first = await client.getEligibleUsdtContracts(10);
    const second = await client.getEligibleUsdtContracts(10);
    assert.equal(detailCalls, 1);
    assert.equal(tickerCalls, 2);
    assert.equal(first[0].lastPrice, 1);
    assert.equal(second[0].lastPrice, 2);
  } finally {
    clearMexcContractDetailsCache();
    globalThis.fetch = originalFetch;
  }
});

test("IP-scoped MEXC rate limits pause and retry only once", async () => {
  const originalFetch = globalThis.fetch;
  const originalCooldown = config.rateLimitCooldownMs;
  const starts = [];
  let attempts = 0;
  config.rateLimitCooldownMs = 30;
  globalThis.fetch = async () => {
    attempts += 1;
    starts.push(Date.now());
    return new Response(JSON.stringify({
      success: false, code: 500,
      message: "Endpoint rate limit exceeded. Resource: /api/v1/contract/detail; scope: IP"
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
    const client = createDirectReadyClient({ requestLimiter: createMexcRequestLimiter() });
    await assert.rejects(client.getServerTimeMs(), /scope: IP/);
    assert.equal(attempts, 2, "an IP-scoped rate limit gets one cautious retry on the same route");
    assert.ok(starts[1] - starts[0] >= 20);
  } finally {
    config.rateLimitCooldownMs = originalCooldown;
    globalThis.fetch = originalFetch;
  }
});


test("shared MEXC limiter exposes request, rate-limit, response-time and wait metrics", async () => {
  const originalFetch = globalThis.fetch;
  const originalSpacing = config.requestSpacingMs;
  const originalCooldown = config.rateLimitCooldownMs;
  let attempts = 0;
  config.requestSpacingMs = 0;
  config.rateLimitCooldownMs = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    if (attempts === 1) {
      return new Response(JSON.stringify({ success: false, code: 429, message: "Too many requests" }), { status: 429 });
    }
    return new Response(JSON.stringify({ success: true, data: 1800000000000 }), { status: 200 });
  };
  try {
    const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
    const limiter = createMexcRequestLimiter();
    const client = createDirectReadyClient({ requestLimiter: limiter });
    assert.equal(await client.getServerTimeMs(), 1800000000000);
    const metrics = limiter.getMetrics();
    assert.equal(metrics.requestAttempts, 2);
    assert.equal(metrics.successfulRequests, 1);
    assert.equal(metrics.failedAttempts, 1);
    assert.equal(metrics.rateLimitResponses, 1);
    assert.ok(metrics.responseTimeTotalMs >= 0);
    assert.equal(metrics.responseTimeAverageMs >= 0, true);
    limiter.resetMetrics();
    assert.equal(limiter.getMetrics().requestAttempts, 0);
  } finally {
    config.requestSpacingMs = originalSpacing;
    config.rateLimitCooldownMs = originalCooldown;
    globalThis.fetch = originalFetch;
  }
});

test("endpoint-specific request pacing enforces ticker and contract-detail limits", async () => {
  const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
  const originalSpacing = config.requestSpacingMs;
  config.requestSpacingMs = 100;
  const limiter = createMexcRequestLimiter();
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  let now = 1_900_000_000_000;
  Date.now = () => now;
  // Advance the fake clock by the requested sleep duration without real delays.
  globalThis.setTimeout = (callback, delay, ...args) => originalSetTimeout(() => {
    now += Math.max(0, Number(delay) || 0);
    callback(...args);
  }, 0);
  try {
    await limiter(undefined, "/api/v1/contract/ticker");
    await limiter(undefined, "/api/v1/contract/ticker");
    const tickerMetrics = limiter.getMetrics();
    assert.equal(tickerMetrics.currentGlobalSpacingMs, 100);
    assert.equal(tickerMetrics.globalQueueWaitTotalMs > 0, true);
    assert.equal(tickerMetrics.endpointPacingWaitTotalMs > 0, true);
    assert.equal(
      tickerMetrics.globalQueueWaitTotalMs + tickerMetrics.endpointPacingWaitTotalMs,
      200
    );
    assert.equal(tickerMetrics.cooldownWaitTotalMs, 0);
    assert.equal(limiter.getMetrics().requestAttempts, 0);
    await limiter(undefined, "/api/v1/contract/detail");
    const firstDetailAt = now;
    const secondDetailPromise = limiter(undefined, "/api/v1/contract/detail");
    // Verify the enforced endpoint interval after the request has settled.
    // Avoid asserting the fake clock synchronously while timer callbacks are queued.
    await secondDetailPromise;
    assert.equal(now - firstDetailAt, 5000);
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
    config.requestSpacingMs = originalSpacing;
  }
});

test("MEXC limiter attributes cooldown delay separately from queue and endpoint pacing", async () => {
  const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
  const limiter = createMexcRequestLimiter();
  const originalNow = Date.now;
  let now = 1_900_000_000_000;
  Date.now = () => now;
  try {
    limiter.deferFor(300);
    setTimeout(() => { now += 300; }, 0);
    await limiter(undefined, "/api/v1/contract/ping");
    const metrics = limiter.getMetrics();
    assert.equal(metrics.cooldownWaitTotalMs, 300);
    assert.equal(metrics.globalQueueWaitTotalMs, 0);
    assert.equal(metrics.endpointPacingWaitTotalMs, 0);
  } finally {
    Date.now = originalNow;
  }
});

test("MEXC limiter attributes overlapping cooldown, global queue, and endpoint pacing in scheduler order", async () => {
  const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  const start = 1_900_000_000_000;
  let now = start;
  Date.now = () => now;
  // Advance a shared fake clock to each timer's absolute due time. This keeps
  // concurrent waits deterministic without adding their delays together.
  globalThis.setTimeout = (callback, delay, ...args) => originalSetTimeout(() => {
    now = Math.max(now, start + Math.max(0, Number(delay) || 0));
    callback(...args);
  }, 0);
  try {
    const limiter = createMexcRequestLimiter();
    limiter.deferFor(300);
    await Promise.all([
      limiter(undefined, "/api/v1/contract/ticker"),
      limiter(undefined, "/api/v1/contract/ticker")
    ]);
    const metrics = limiter.getMetrics();
    assert.equal(metrics.cooldownWaitTotalMs, 600);
    assert.equal(metrics.globalQueueWaitTotalMs, 100);
    assert.equal(metrics.endpointPacingWaitTotalMs, 100);
    assert.equal(
      metrics.limiterWaitTotalMs,
      metrics.cooldownWaitTotalMs
        + metrics.globalQueueWaitTotalMs
        + metrics.endpointPacingWaitTotalMs
        + metrics.unattributedWaitTotalMs
    );
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("cancelled limiter waits record only elapsed cooldown time", async () => {
  const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
  const limiter = createMexcRequestLimiter();
  const controller = new AbortController();
  limiter.deferFor(500);
  const pending = limiter(controller.signal, "/api/v1/contract/ping");
  setTimeout(() => controller.abort(), 30);

  await assert.rejects(pending, (error) => error?.name === "AbortError");
  const metrics = limiter.getMetrics();
  assert.ok(metrics.limiterWaitTotalMs > 0);
  assert.ok(metrics.limiterWaitTotalMs < 500);
  assert.ok(metrics.cooldownWaitTotalMs > 0);
  assert.ok(metrics.cooldownWaitTotalMs <= metrics.limiterWaitTotalMs);
});

test("a new cooldown invalidates queued reservations and preserves spacing after release", async () => {
  const limiter = createMexcRequestLimiter();
  await limiter(undefined, "/api/v1/contract/kline/");

  const firstPending = limiter(undefined, "/api/v1/contract/kline/").then(() => Date.now());
  const secondPending = limiter(undefined, "/api/v1/contract/kline/").then(() => Date.now());
  await new Promise((resolve) => setTimeout(resolve, 20));
  limiter.deferFor(150);

  const [firstReleasedAt, secondReleasedAt] = await Promise.all([firstPending, secondPending]);
  assert.ok(
    secondReleasedAt - firstReleasedAt >= 40,
    `queued requests were released only ${secondReleasedAt - firstReleasedAt}ms apart after cooldown (expected at least 40ms)`
  );
});


test("global request pacing stays fixed at 100ms", async () => {
  const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
  const limiter = createMexcRequestLimiter();
  for (let index = 0; index < 60; index += 1) {
    limiter.recordResponseTime(2000);
    limiter.recordSuccess(2000);
  }
  const metrics = limiter.getMetrics();
  assert.equal(metrics.currentGlobalSpacingMs, 100);
  assert.equal(metrics.maxObservedGlobalSpacingMs, 100);
});

test("limiter reports configured and observed pacing plus actual request start intervals", async () => {
  const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
  const originalSpacing = config.requestSpacingMs;
  config.requestSpacingMs = 100;
  const limiter = createMexcRequestLimiter();
  try {
    const initial = limiter.getMetrics();
    assert.equal(initial.initialGlobalSpacingMs, 100);
    assert.equal(initial.minObservedGlobalSpacingMs, 100);
    assert.equal(initial.maxObservedGlobalSpacingMs, 100);
    assert.equal(initial.spacingChangeCount, 0);
    limiter.recordRequestStart(1_900_000_000_000);
    limiter.recordRequestStart(1_900_000_000_113);
    limiter.recordRequestStart(1_900_000_000_219);
    const measured = limiter.getMetrics();
    assert.equal(measured.requestStartIntervalCount, 2);
    assert.equal(measured.requestStartIntervalMinMs, 106);
    assert.equal(measured.requestStartIntervalMaxMs, 113);
    assert.equal(measured.requestStartIntervalAverageMs, 109.5);
    limiter.resetMetrics();
    const reset = limiter.getMetrics();
    assert.equal(reset.requestStartIntervalCount, 0);
    assert.equal(reset.initialGlobalSpacingMs, 100);
  } finally {
    config.requestSpacingMs = originalSpacing;
  }
});

test("non-pressure transport failures do not skew adaptive latency samples", async () => {
  const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
  const limiter = createMexcRequestLimiter();
  const initialSpacing = limiter.getMetrics().currentGlobalSpacingMs;

  // A slow device/network timeout is diagnostic, not an exchange-pressure sample.
  limiter.recordResponseTime(30_000);
  limiter.recordFailure({ pressure: false });

  // Twenty healthy exchange responses should be evaluated using only their own
  // latency samples, not the excluded timeout duration.
  for (let index = 0; index < 20; index += 1) {
    limiter.recordResponseTime(100);
    limiter.recordSuccess(100);
  }

  const metrics = limiter.getMetrics();
  assert.equal(metrics.failedAttempts, 1);
  assert.equal(metrics.pressureFailures, 0);
  assert.equal(metrics.successfulRequests, 20);
  assert.equal(metrics.currentGlobalSpacingMs, initialSpacing);
});


test("proxy is the initial route and a successful one-second direct probe enables direct per group", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirectBaseUrl = config.mexcDirectBaseUrl;
  const originalProxyBaseUrl = config.mexcProxyBaseUrl;
  config.mexcDirectBaseUrl = "https://direct-route-test.mexc.invalid";
  config.mexcProxyBaseUrl = "https://proxy-route-test.mexc.invalid";
  const requestLimiter = createMexcRequestLimiter();
  const requests = [];
  const timeoutValues = [];
  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    timeoutValues.push(ms);
    return originalTimeout.call(AbortSignal, ms);
  };
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    requests.push({ route: parsed.origin, path: parsed.pathname });
    const data = parsed.pathname.endsWith("/ping")
      ? 1_800_000_000_000
      : {
        time: [1_800_000_000], open: [100], high: [102], low: [99],
        close: [101], vol: [10], amount: [1010]
      };
    return new Response(JSON.stringify({ success: true, data }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  try {
    const client = new MexcClient({ requestLimiter });
    assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    assert.equal(requests[0].route, config.mexcProxyBaseUrl, "the first real request must use proxy");

    for (let attempt = 0; attempt < 30 && !requestLimiter.isDirectRouteHealthy("server_time"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(requestLimiter.isDirectRouteHealthy("server_time"), true);
    assert.ok(requests.some((item) => item.route === config.mexcDirectBaseUrl && item.path.endsWith("/ping")));
    assert.ok(timeoutValues.includes(1000), "the direct health probe must use a one-second timeout");

    await client.getServerTimeMs();
    const lastPing = requests.filter((item) => item.path.endsWith("/ping")).at(-1);
    assert.equal(lastPing.route, config.mexcDirectBaseUrl, "subsequent requests use the recovered direct route");

    await client.getCandles("TEST_USDT", "Min5", 1_800_000_000, 1_800_000_300);
    const candleRequests = requests.filter((item) => item.path.includes("/kline/"));
    assert.equal(candleRequests[0].route, config.mexcProxyBaseUrl, "candle health is independent of server-time health");
    for (let attempt = 0; attempt < 80 && !requestLimiter.isDirectRouteHealthy("candles"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(requestLimiter.isDirectRouteHealthy("candles"), true);
  } finally {
    globalThis.fetch = originalFetch;
    AbortSignal.timeout = originalTimeout;
    config.mexcDirectBaseUrl = originalDirectBaseUrl;
    config.mexcProxyBaseUrl = originalProxyBaseUrl;
  }
});

test("a failed direct route probe is retried after thirty seconds", () => {
  const requestLimiter = createMexcRequestLimiter();
  const originalNow = Date.now;
  try {
    assert.equal(requestLimiter.beginDirectRouteProbe("candles"), true);
    requestLimiter.finishDirectRouteProbe("candles", false);
    assert.equal(requestLimiter.beginDirectRouteProbe("candles"), false);
    Date.now = () => originalNow() + 30_001;
    assert.equal(requestLimiter.beginDirectRouteProbe("candles"), true);
  } finally {
    Date.now = originalNow;
  }
});



test("MEXC limiter aggregates scheduler overshoot separately from planned wait", async () => {
  const { createMexcRequestLimiter } = await import("../src/mexc-client.js");
  const originalSpacing = config.requestSpacingMs;
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  let now = 1_900_000_000_000;
  config.requestSpacingMs = 100;
  Date.now = () => now;
  globalThis.setTimeout = (callback, delay, ...args) => originalSetTimeout(() => {
    now += Math.max(0, Number(delay) || 0) + 17;
    callback(...args);
  }, 0);
  try {
    const limiter = createMexcRequestLimiter();
    await limiter(undefined, "/api/v1/contract/ticker");
    await limiter(undefined, "/api/v1/contract/ticker");
    const metrics = limiter.getMetrics();
    assert.equal(metrics.limiterPlannedWaitTotalMs, 200);
    assert.equal(metrics.limiterPlannedWaitMaxMs, 200);
    assert.equal(metrics.limiterPlannedWaitCount, 1);
    assert.equal(metrics.limiterWaitTotalMs, 217);
    assert.equal(metrics.unattributedWaitTotalMs, 17);
    assert.equal(metrics.unattributedWaitMaxMs, 17);
    assert.equal(metrics.unattributedWaitCount, 1);
    assert.equal(
      metrics.limiterWaitTotalMs,
      metrics.globalQueueWaitTotalMs
        + metrics.endpointPacingWaitTotalMs
        + metrics.cooldownWaitTotalMs
        + metrics.unattributedWaitTotalMs
    );
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
    config.requestSpacingMs = originalSpacing;
  }
});


test("MEXC limiter exposes typed bounded failure diagnostics", () => {
  const limiter = createMexcRequestLimiter();
  for (let index = 0; index < 15; index += 1) {
    limiter.recordFailure({
      category: index % 2 ? "timeout" : "http_5xx",
      details: { route: "proxy", path: "/api/v1/contract/kline/TEST_USDT", symbol: "TEST_USDT", timeframe: "Min60", stage: "fetch", attempt: index + 1 }
    });
  }
  const metrics = limiter.getMetrics();
  assert.equal(metrics.failedAttempts, 15);
  assert.equal(metrics.failureCategories.timeout, 7);
  assert.equal(metrics.failureCategories.http_5xx, 8);
  assert.equal(metrics.failureSamples.length, 12, "diagnostic samples must remain bounded");
  assert.equal(metrics.failureSamples.at(-1).attempt, 15);
  limiter.resetMetrics();
  assert.deepEqual(limiter.getMetrics().failureCategories, {});
  assert.equal(limiter.getMetrics().failureSamples.length, 0);
});

test("MEXC candle request budget is shared across repeated backfill calls", async () => {
  const originalFetch = globalThis.fetch;
  const originalProxy = config.mexcProxyBaseUrl;
  const originalDirect = config.mexcDirectBaseUrl;
  const originalSpacing = config.requestSpacingMs;
  let requests = 0;
  config.mexcProxyBaseUrl = "https://proxy.example";
  config.mexcDirectBaseUrl = "https://direct.example";
  config.requestSpacingMs = 100;
  globalThis.fetch = async () => {
    requests += 1;
    return new Response("temporary failure", { status: 503 });
  };
  try {
    const budget = { remaining: 3, used: 0 };
    const requestLimiter = createMexcRequestLimiter();
    requestLimiter.markDirectRouteHealthy("candles");
    const client = new MexcClient({ requestLimiter, networkRecoveryEnabled: false });
    for (let call = 0; call < 3; call += 1) {
      await assert.rejects(
        client.getCandles("TEST_USDT", "Min60", 1_800_000_000, 1_800_003_600, { attemptBudget: budget })
      );
    }
    assert.equal(requests, 3, "the same missing range must never exceed three actual HTTP attempts");
    assert.equal(budget.used, 3);
    assert.equal(budget.remaining, 0);
    const metrics = requestLimiter.getMetrics();
    assert.equal(metrics.failureCategories.http_5xx, 3);
    assert.ok(metrics.failureSamples.every((sample) => sample.symbol === "TEST_USDT"));
    assert.ok(metrics.failureSamples.some((sample) => sample.route === "direct"));
    assert.ok(metrics.failureSamples.some((sample) => sample.route === "proxy"));
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcProxyBaseUrl = originalProxy;
    config.mexcDirectBaseUrl = originalDirect;
    config.requestSpacingMs = originalSpacing;
  }
});


test("HTTP 200 candle payload validation failures are diagnosed separately from HTTP errors", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    return new Response(JSON.stringify({ success: true, data: {
      time: [1_800_000_000],
      open: [100], high: [], low: [99],
      close: [100.5], vol: [10], amount: [1000]
    }}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const limiter = createMexcRequestLimiter();
    const client = createDirectReadyClient({ requestLimiter: limiter });
    await assert.rejects(
      client.getCandles("TEST_USDT", "Min15", 1_800_000_000, 1_800_000_900),
      /Malformed high candle array for TEST_USDT/
    );
    assert.equal(attempts, 1, "an HTTP-200 invalid payload must not be retried through another route");
    const metrics = limiter.getMetrics();
    assert.equal(metrics.failureCategories.response_validation, 1);
    assert.equal(metrics.failureCategories.http_error || 0, 0);
    assert.ok(metrics.failureSamples.every((sample) =>
      sample.stage === "response_validation"
      && sample.httpStatus === 200
      && /Malformed high candle array/.test(sample.message)
    ));
  } finally {
    globalThis.fetch = originalFetch;
  }
});



test("HTTP 200 empty candle response is classified once without retry or Proxy fallback", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirect = config.mexcDirectBaseUrl;
  const originalProxy = config.mexcProxyBaseUrl;
  config.mexcDirectBaseUrl = "https://direct-empty-test.mexc.invalid";
  config.mexcProxyBaseUrl = "https://proxy-empty-test.mexc.invalid";
  const routes = [];
  globalThis.fetch = async (url) => {
    routes.push(new URL(url).origin);
    return new Response(JSON.stringify({ success: true, data: {
      time: [], open: [], high: [], low: [], close: [], vol: [], amount: []
    }}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const limiter = createMexcRequestLimiter();
    limiter.markDirectRouteHealthy("candles");
    const client = new MexcClient({ requestLimiter: limiter, networkRecoveryEnabled: false });
    await assert.rejects(
      client.getCandles("RITUAL_USDT", "Min5", 1_800_000_000, 1_800_000_300),
      /Empty candle response for RITUAL_USDT/
    );
    assert.deepEqual(routes, [config.mexcDirectBaseUrl]);
    const metrics = limiter.getMetrics();
    assert.equal(metrics.failureCategories.empty_candle_response, 1);
    assert.equal(metrics.failureCategories.response_validation || 0, 0);
    assert.equal(metrics.routes.proxy.attempts, 0);
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirect;
    config.mexcProxyBaseUrl = originalProxy;
  }
});

test("final HTTP 429 still activates the shared cooldown and does not Proxy-fallback", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirect = config.mexcDirectBaseUrl;
  const originalProxy = config.mexcProxyBaseUrl;
  const originalCooldown = config.rateLimitCooldownMs;
  config.rateLimitCooldownMs = 10;
  config.mexcDirectBaseUrl = "https://direct-429-test.mexc.invalid";
  config.mexcProxyBaseUrl = "https://proxy-429-test.mexc.invalid";
  const routes = [];
  globalThis.fetch = async (url) => {
    routes.push(new URL(url).origin);
    return new Response("rate limited", { status: 429, headers: { "retry-after": "0.01" } });
  };
  try {
    const limiter = createMexcRequestLimiter();
    limiter.markDirectRouteHealthy("candles");
    const client = new MexcClient({ requestLimiter: limiter, networkRecoveryEnabled: false });
    await assert.rejects(
      client.getCandles("TEST_USDT", "Min5", 1_800_000_000, 1_800_000_300, {
        attemptBudget: { remaining: 2, used: 0 }
      }),
      /MEXC HTTP 429/
    );
    assert.deepEqual(routes, [config.mexcDirectBaseUrl, config.mexcDirectBaseUrl]);
    assert.equal(limiter.getMetrics().cooldownEvents, 2);
    assert.equal(limiter.getMetrics().rateLimitResponses, 2);
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirect;
    config.mexcProxyBaseUrl = originalProxy;
    config.rateLimitCooldownMs = originalCooldown;
  }
});


test("Direct candle timeout is configurable and leaves three Proxy attempts available", async () => {
  const originalFetch = globalThis.fetch;
  const originalTimeout = AbortSignal.timeout;
  const originalDirect = config.mexcDirectBaseUrl;
  const originalProxy = config.mexcProxyBaseUrl;
  const originalDirectTimeout = config.directCandleTimeoutMs;
  const timeoutValues = [];
  let directAttempts = 0;
  let proxyAttempts = 0;
  config.mexcDirectBaseUrl = "https://direct-timeout-test.mexc.invalid";
  config.mexcProxyBaseUrl = "https://proxy-timeout-test.mexc.invalid";
  config.directCandleTimeoutMs = 10000;
  AbortSignal.timeout = (ms) => {
    timeoutValues.push(ms);
    return originalTimeout.call(AbortSignal, ms);
  };
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.origin === config.mexcDirectBaseUrl) {
      directAttempts += 1;
      throw new Error("signal timed out");
    }
    proxyAttempts += 1;
    return new Response(JSON.stringify({ success: true, data: {
      time: [1_800_000_000], open: [100], high: [101], low: [99],
      close: [100.5], vol: [10], amount: [1000]
    }}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const limiter = createMexcRequestLimiter();
    limiter.markDirectRouteHealthy("candles");
    const client = new MexcClient({ requestLimiter: limiter, networkRecoveryEnabled: false });
    const candles = await client.getCandles("TEST_USDT", "Min240", 1_800_000_000, 1_800_014_400);
    assert.equal(candles.length, 1);
    assert.equal(directAttempts, 1);
    assert.equal(proxyAttempts, 1);
    assert.equal(timeoutValues[0], 10000);
    assert.equal(timeoutValues[1], config.requestTimeoutMs);
    const routes = limiter.getMetrics().routes;
    assert.equal(routes.direct.attempts, 1);
    assert.equal(routes.direct.failures, 1);
    assert.equal(routes.proxy.attempts, 1);
    assert.equal(routes.proxy.successes, 1);
  } finally {
    globalThis.fetch = originalFetch;
    AbortSignal.timeout = originalTimeout;
    config.mexcDirectBaseUrl = originalDirect;
    config.mexcProxyBaseUrl = originalProxy;
    config.directCandleTimeoutMs = originalDirectTimeout;
  }
});

test("MEXC Min1 requests the official one-minute interval and uses a one-minute close time", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get("interval"), "Min1");
    return new Response(JSON.stringify({ success: true, data: { time: [1_800_000_000], open: [100], high: [102], low: [98], close: [101], vol: [20], amount: [2020] }}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const client = createDirectReadyClient();
    const candles = await client.getCandles("TEST_USDT", "Min1", 1_800_000_000, 1_800_000_060);
    assert.equal(candles.length, 1);
    assert.equal(Date.parse(candles[0].close_time) - Date.parse(candles[0].open_time), 60_000);
  } finally { globalThis.fetch = originalFetch; }
});

test("MEXC Min240 maps to the official Hour4 interval and uses a four-hour close time", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get("interval"), "Hour4");
    return new Response(JSON.stringify({ success: true, data: {
      time: [1_800_000_000],
      open: [100], high: [102], low: [98], close: [101],
      vol: [20], amount: [2020]
    }}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const client = createDirectReadyClient();
    const candles = await client.getCandles("TEST_USDT", "Min240", 1_800_000_000, 1_800_014_400);
    assert.equal(candles.length, 1);
    assert.equal(Date.parse(candles[0].close_time) - Date.parse(candles[0].open_time), 14_400_000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("validated Android internet does not trigger a shared pause when MEXC routes fail", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirect = config.mexcDirectBaseUrl;
  const originalProxy = config.mexcProxyBaseUrl;
  config.mexcDirectBaseUrl = "https://direct-online-test.mexc.invalid";
  config.mexcProxyBaseUrl = "https://proxy-online-test.mexc.invalid";
  const routes = [];
  let networkChecks = 0;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    routes.push(parsed.origin);
    if (parsed.origin === config.mexcDirectBaseUrl) throw new TypeError("Failed to fetch");
    return new Response("upstream unavailable", { status: 503 });
  };
  try {
    const limiter = createMexcRequestLimiter();
    limiter.markDirectRouteHealthy("candles");
    const client = new MexcClient({
      requestLimiter: limiter,
      getDeviceNetworkStatus: async () => {
        networkChecks += 1;
        return { connected: true, validated: true };
      },
      networkRecoveryTimeoutMs: 100,
      networkProbeIntervalMs: 1
    });
    await assert.rejects(
      client.getCandles("TEST_USDT", "Min5", 1_800_000_000, 1_800_000_300),
      (error) => !/توقف سراسری اسکن/.test(error?.message || "")
    );
    assert.ok(networkChecks >= 1);
    assert.ok(routes.includes(config.mexcDirectBaseUrl));
    assert.ok(routes.includes(config.mexcProxyBaseUrl));
    assert.equal(routes.some((route) => route.includes("ping")), false);
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirect;
    config.mexcProxyBaseUrl = originalProxy;
  }
});

test("MEXC HTTP errors preserve a bounded response-body diagnostic", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirect = config.mexcDirectBaseUrl;
  const originalProxy = config.mexcProxyBaseUrl;
  config.mexcDirectBaseUrl = "https://direct-http-body-test.mexc.invalid";
  config.mexcProxyBaseUrl = "https://proxy-http-body-test.mexc.invalid";
  globalThis.fetch = async () => new Response("proxy upstream maintenance", { status: 503 });
  try {
    const limiter = createMexcRequestLimiter();
    limiter.markDirectRouteHealthy("candles");
    const client = new MexcClient({ requestLimiter: limiter, networkRecoveryEnabled: false });
    await assert.rejects(
      client.getCandles("TEST_USDT", "Min5", 1_800_000_000, 1_800_000_300),
      /MEXC HTTP 503.*proxy upstream maintenance/
    );
    assert.ok(limiter.getMetrics().failureSamples.some((sample) =>
      sample.responseBody === "proxy upstream maintenance"
    ));
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirect;
    config.mexcProxyBaseUrl = originalProxy;
  }
});


test("MEXC client automatically splits oversized candle ranges into requests of at most 2000 candles", async () => {
  const originalFetch = globalThis.fetch;
  const requestedRanges = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    const start = Number(parsed.searchParams.get("start"));
    const end = Number(parsed.searchParams.get("end"));
    requestedRanges.push({ start, end });
    assert.ok(end - start <= 2000 * 900 - 1,
      `oversized Min15 range reached MEXC: ${end - start} seconds`);
    return new Response(JSON.stringify({ success: true, data: {
      time: [start],
      open: [100], high: [102], low: [99], close: [101], vol: [10], amount: [1010]
    }}), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const client = createDirectReadyClient();
    const start = 1_800_000_000;
    const end = start + (4000 - 1) * 900;
    const candles = await client.getCandles("TEST_USDT", "Min15", start, end);
    assert.equal(requestedRanges.length, 2);
    assert.deepEqual(requestedRanges.map(({ start: from, end: to }) =>
      Math.floor((to - from) / 900) + 1
    ), [2000, 2000]);
    assert.equal(requestedRanges[0].end + 1, requestedRanges[1].start);
    assert.equal(candles.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("repeated rate limits extend the shared cooldown from the latest response", async () => {
  const originalSpacing = config.requestSpacingMs;
  const limiter = createMexcRequestLimiter();
  config.requestSpacingMs = 100;
  try {
    limiter.deferFor(70);
    await new Promise((resolve) => setTimeout(resolve, 30));
    limiter.deferFor(90);
    await limiter(undefined, "/api/v1/contract/kline/TEST_USDT");
    const metrics = limiter.getMetrics();
    assert.ok(
      metrics.cooldownWaitTotalMs >= 80,
      `the latest cooldown should contribute about 90ms, got ${metrics.cooldownWaitTotalMs}ms`
    );
    assert.equal(metrics.cooldownEvents, 2);
  } finally {
    config.requestSpacingMs = originalSpacing;
  }
});

test("MEXC API-level rate limit honors Retry-After when it exceeds the configured cooldown", async () => {
  const originalFetch = globalThis.fetch;
  const originalCooldown = config.rateLimitCooldownMs;
  const originalSpacing = config.requestSpacingMs;
  let attempts = 0;
  config.rateLimitCooldownMs = 10;
  config.requestSpacingMs = 100;
  globalThis.fetch = async () => {
    attempts += 1;
    return new Response(JSON.stringify(attempts === 1
      ? { success: false, code: 500, message: "Requests are too frequent, please try again later" }
      : { success: true, data: {
        time: [1_800_000_000], open: [100], high: [101], low: [99],
        close: [100.5], vol: [10], amount: [1000]
      } }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...(attempts === 1 ? { "retry-after": "0.08" } : {})
      }
    });
  };
  try {
    const limiter = createMexcRequestLimiter();
    const client = createDirectReadyClient({ requestLimiter: limiter });
    const candles = await client.getCandles("TEST_USDT", "Min60", 1_800_000_000, 1_800_003_600);
    assert.equal(candles.length, 1);
    assert.equal(attempts, 2);
    const metrics = limiter.getMetrics();
    assert.ok(
      metrics.cooldownWaitTotalMs >= 65,
      `Retry-After of 80ms should dominate the 10ms default, got ${metrics.cooldownWaitTotalMs}ms`
    );
    assert.equal(metrics.cooldownEvents, 1);
    assert.equal(metrics.retryAfterHeaderCount, 1);
    assert.equal(metrics.retryAfterDelayTotalMs, 80);
    assert.equal(metrics.retryAfterExtendedCooldownCount, 1);
    assert.equal(metrics.retryAfterExtraDelayTotalMs, 70);
    assert.equal(metrics.retryAfterSamples[0].headerValue, "0.08");
    assert.equal(metrics.retryAfterSamples[0].status, 200);
  } finally {
    globalThis.fetch = originalFetch;
    config.rateLimitCooldownMs = originalCooldown;
    config.requestSpacingMs = originalSpacing;
  }
});
