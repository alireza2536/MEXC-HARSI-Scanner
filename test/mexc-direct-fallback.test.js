import test from "node:test";
import assert from "node:assert/strict";
import { MexcClient, createMexcRequestLimiter } from "../src/mexc-client.js";
import { config } from "../src/config.js";

const serverTimeResponse = () => new Response(JSON.stringify({
  success: true,
  data: 1_800_000_000_000
}), { status: 200, headers: { "content-type": "application/json" } });

async function waitFor(condition) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(condition(), "timed out waiting for the direct-route probe");
}

test("MEXC uses proxy first, probes direct, then uses direct after a valid probe", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  const requestLimiter = createMexcRequestLimiter();
  globalThis.fetch = async (url) => {
    const origin = new URL(url).origin;
    urls.push(origin);
    return serverTimeResponse();
  };

  try {
    const client = new MexcClient({ requestLimiter });
    assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    assert.equal(urls[0], config.mexcProxyBaseUrl);
    await waitFor(() => requestLimiter.isDirectRouteHealthy("server_time"));
    assert.ok(urls.includes(config.mexcDirectBaseUrl));

    await client.getServerTimeMs();
    assert.equal(urls.at(-1), config.mexcDirectBaseUrl);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MEXC stays on proxy and retries a failed direct probe only after thirty seconds", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  const requestLimiter = createMexcRequestLimiter();
  globalThis.fetch = async (url) => {
    const origin = new URL(url).origin;
    urls.push(origin);
    if (origin === config.mexcDirectBaseUrl) throw new TypeError("Failed to fetch");
    return serverTimeResponse();
  };

  try {
    const client = new MexcClient({ requestLimiter });
    assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    assert.equal(urls[0], config.mexcProxyBaseUrl);
    await waitFor(() => !requestLimiter.isDirectRouteProbeInFlight("server_time"));
    assert.equal(requestLimiter.isDirectRouteHealthy("server_time"), false);
    assert.equal(requestLimiter.getMetrics().pressureFailures, 0, "a failed Direct probe must not count as MEXC pressure when Proxy succeeds");
    const directAttemptsAfterFirstProbe = urls.filter((url) => url === config.mexcDirectBaseUrl).length;

    await client.getServerTimeMs();
    assert.equal(urls.filter((url) => url === config.mexcDirectBaseUrl).length, directAttemptsAfterFirstProbe);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MEXC does not mark direct healthy when its probe returns invalid JSON", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  const requestLimiter = createMexcRequestLimiter();
  globalThis.fetch = async (url) => {
    const origin = new URL(url).origin;
    urls.push(origin);
    if (origin === config.mexcDirectBaseUrl) return new Response("not-json", { status: 200 });
    return serverTimeResponse();
  };

  try {
    const client = new MexcClient({ requestLimiter });
    assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    await waitFor(() => !requestLimiter.isDirectRouteProbeInFlight("server_time"));
    assert.equal(requestLimiter.isDirectRouteHealthy("server_time"), false);
    assert.ok(urls.includes(config.mexcProxyBaseUrl));
    assert.ok(urls.includes(config.mexcDirectBaseUrl));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MEXC reports proxy failure while a failed direct probe remains independent", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  const requestLimiter = createMexcRequestLimiter();
  globalThis.fetch = async (url) => {
    urls.push(new URL(url).origin);
    throw new TypeError("Network unavailable");
  };

  try {
    // This test isolates route-probe behavior; offline recovery is covered by
    // the dedicated connectivity-recovery tests.
    const client = new MexcClient({ requestLimiter, networkRecoveryEnabled: false });
    await assert.rejects(client.getServerTimeMs(), /Network request failed/);
    await waitFor(() => !requestLimiter.isDirectRouteProbeInFlight("server_time"));
    assert.equal(urls[0], config.mexcProxyBaseUrl);
    assert.ok(urls.includes(config.mexcDirectBaseUrl));
    assert.equal(requestLimiter.isDirectRouteHealthy("server_time"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("MEXC falls back from a failed proxy request to a working direct route", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirectBaseUrl = config.mexcDirectBaseUrl;
  const originalProxyBaseUrl = config.mexcProxyBaseUrl;
  config.mexcDirectBaseUrl = "https://direct-fallback-test.mexc.invalid";
  config.mexcProxyBaseUrl = "https://proxy-fallback-test.mexc.invalid";
  const urls = [];
  const requestLimiter = createMexcRequestLimiter();
  globalThis.fetch = async (url) => {
    const origin = new URL(url).origin;
    urls.push(origin);
    if (origin === config.mexcProxyBaseUrl) throw new TypeError("Failed to fetch proxy");
    return serverTimeResponse();
  };

  try {
    const client = new MexcClient({ requestLimiter });
    assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    assert.ok(urls.includes(config.mexcProxyBaseUrl), "the initial route must include Proxy");
    assert.ok(urls.includes(config.mexcDirectBaseUrl), "a failed Proxy request must fall back to Direct");
    assert.equal(requestLimiter.getPreferredRoute("server_time"), "direct");
    assert.equal(requestLimiter.isDirectRouteHealthy("server_time"), true);
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirectBaseUrl;
    config.mexcProxyBaseUrl = originalProxyBaseUrl;
  }
});


test("when both MEXC routes fail, the next request starts on the alternate route", async () => {
  const originalFetch = globalThis.fetch;
  const originalDirectBaseUrl = config.mexcDirectBaseUrl;
  const originalProxyBaseUrl = config.mexcProxyBaseUrl;
  config.mexcDirectBaseUrl = "https://direct-alternate-test.mexc.invalid";
  config.mexcProxyBaseUrl = "https://proxy-alternate-test.mexc.invalid";
  const urls = [];
  const requestLimiter = createMexcRequestLimiter();
  globalThis.fetch = async (url) => {
    urls.push(new URL(url).origin);
    throw new TypeError("Network unavailable");
  };

  try {
    // Keep route failover assertions independent from the 60-second offline
    // recovery behavior, which has its own focused tests.
    const client = new MexcClient({ requestLimiter, networkRecoveryEnabled: false });
    await assert.rejects(client.getServerTimeMs());
    await waitFor(() => !requestLimiter.isDirectRouteProbeInFlight("server_time"));
    assert.equal(requestLimiter.getPreferredRoute("server_time"), "direct");
    assert.equal(requestLimiter.getMetrics().pressureFailures, 0, "transport failures on both routes must not count as exchange pressure");

    const beforeSecondRequest = urls.length;
    await assert.rejects(client.getServerTimeMs());
    const secondRequestRoutes = urls.slice(beforeSecondRequest);
    assert.equal(secondRequestRoutes[0], config.mexcDirectBaseUrl);
    assert.ok(secondRequestRoutes.includes(config.mexcProxyBaseUrl));
    assert.equal(requestLimiter.getPreferredRoute("server_time"), "proxy");
  } finally {
    globalThis.fetch = originalFetch;
    config.mexcDirectBaseUrl = originalDirectBaseUrl;
    config.mexcProxyBaseUrl = originalProxyBaseUrl;
  }
});


test("HTTP 200 with an explicit MEXC rate-limit message increases limiter pressure", async () => {
  const originalFetch = globalThis.fetch;
  const originalRateLimitCooldownMs = config.rateLimitCooldownMs;
  config.rateLimitCooldownMs = 0;
  const requestLimiter = createMexcRequestLimiter();
  let requestCount = 0;
  globalThis.fetch = async () => {
    requestCount += 1;
    return new Response(JSON.stringify({
      success: false,
      code: 429,
      message: "Too many requests"
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    const client = new MexcClient({ requestLimiter, networkRecoveryEnabled: false });
    await assert.rejects(client.get5mCandles("BTC_USDT", 1_800_000_000, 1_800_000_300), /Too many requests/);
    const metrics = requestLimiter.getMetrics();
    assert.ok(requestCount >= 1, "the mocked MEXC endpoint must be called");
    assert.ok(metrics.rateLimitResponses >= 1, "the API-level rate limit must be counted");
    assert.ok(metrics.pressureFailures >= 1, "the API-level rate limit must affect adaptive pressure");
  } finally {
    globalThis.fetch = originalFetch;
    config.rateLimitCooldownMs = originalRateLimitCooldownMs;
  }
});

test("network timeout failures remain diagnostic but do not increase limiter pressure", async () => {
  const originalFetch = globalThis.fetch;
  const requestLimiter = createMexcRequestLimiter();
  globalThis.fetch = async () => {
    // Ensure the diagnostic duration is measurably positive even on fast CI runners.
    await new Promise((resolve) => setTimeout(resolve, 10));
    throw new TypeError("Network timeout");
  };

  try {
    const client = new MexcClient({ requestLimiter, networkRecoveryEnabled: false });
    await assert.rejects(client.getServerTimeMs(), /Network request failed|timed out|fallback failed/i);
    const metrics = requestLimiter.getMetrics();
    assert.ok(metrics.failedAttempts >= 1, "transport failures must remain visible in diagnostics");
    assert.equal(metrics.pressureFailures, 0, "transport timeouts must not be classified as MEXC pressure");
    assert.ok(metrics.responseTimeTotalMs > 0, "transport duration must remain in aggregate diagnostics");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
