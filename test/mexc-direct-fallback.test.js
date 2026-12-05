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


test("recovered proxy failures do not increase adaptive global spacing", async () => {
  const originalFetch = globalThis.fetch;
  const originalSpacing = config.requestSpacingMs;
  const originalDirectBaseUrl = config.mexcDirectBaseUrl;
  const originalProxyBaseUrl = config.mexcProxyBaseUrl;
  config.requestSpacingMs = 100;
  config.mexcDirectBaseUrl = "https://direct-recovered-limiter-test.mexc.invalid";
  config.mexcProxyBaseUrl = "https://proxy-recovered-limiter-test.mexc.invalid";
  const requestLimiter = createMexcRequestLimiter();
  // Keep each request on Proxy first and prevent the asynchronous health probe
  // from promoting Direct; this isolates the real fallback accounting path.
  requestLimiter.beginDirectRouteProbe = () => false;
  requestLimiter.getPreferredRoute = () => "proxy";
  requestLimiter.isDirectRouteHealthy = () => false;
  requestLimiter.markDirectRouteHealthy = () => {};
  requestLimiter.markDirectRouteUnhealthy = () => {};
  globalThis.fetch = async (url) => {
    const origin = new URL(url).origin;
    if (origin === config.mexcProxyBaseUrl) throw new TypeError("Proxy transport unavailable");
    return serverTimeResponse();
  };

  try {
    const client = new MexcClient({ requestLimiter, networkRecoveryEnabled: false });
    for (let index = 0; index < 20; index += 1) {
      assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    }
    const metrics = requestLimiter.getMetrics();
    assert.equal(metrics.failedAttempts, 20, "raw proxy failures remain visible in diagnostics");
    assert.equal(metrics.successfulRequests, 20, "each logical request succeeds through Direct");
    assert.equal(metrics.currentGlobalSpacingMs, 100, "recovered route failures must not raise adaptive spacing");
  } finally {
    globalThis.fetch = originalFetch;
    config.requestSpacingMs = originalSpacing;
    config.mexcDirectBaseUrl = originalDirectBaseUrl;
    config.mexcProxyBaseUrl = originalProxyBaseUrl;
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
