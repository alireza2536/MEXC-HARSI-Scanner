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
    const client = new MexcClient({ requestLimiter });
    await assert.rejects(client.getServerTimeMs(), /Network request failed/);
    await waitFor(() => !requestLimiter.isDirectRouteProbeInFlight("server_time"));
    assert.equal(urls[0], config.mexcProxyBaseUrl);
    assert.ok(urls.includes(config.mexcDirectBaseUrl));
    assert.equal(requestLimiter.isDirectRouteHealthy("server_time"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
