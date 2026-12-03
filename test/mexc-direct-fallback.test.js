import test from "node:test";
import assert from "node:assert/strict";
import { MexcClient } from "../src/mexc-client.js";
import { config } from "../src/config.js";

const serverTimeResponse = () => new Response(JSON.stringify({
  success: true,
  data: 1_800_000_000_000
}), { status: 200, headers: { "content-type": "application/json" } });

test("MEXC client uses direct API first and does not call proxy after success", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(new URL(url).origin);
    return serverTimeResponse();
  };

  try {
    const client = new MexcClient({ requestLimiter: async () => {} });
    assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    assert.deepEqual(urls, [config.mexcDirectBaseUrl]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MEXC client falls back to proxy when direct API network request fails", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    const origin = new URL(url).origin;
    urls.push(origin);
    if (origin === config.mexcDirectBaseUrl) throw new TypeError("Failed to fetch");
    return serverTimeResponse();
  };

  try {
    const client = new MexcClient({ requestLimiter: async () => {} });
    assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    assert.deepEqual(urls, [config.mexcDirectBaseUrl, config.mexcProxyBaseUrl]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MEXC client falls back to proxy when direct API returns invalid JSON", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    const origin = new URL(url).origin;
    urls.push(origin);
    if (origin === config.mexcDirectBaseUrl) {
      return new Response("not-json", { status: 200 });
    }
    return serverTimeResponse();
  };

  try {
    const client = new MexcClient({ requestLimiter: async () => {} });
    assert.equal(await client.getServerTimeMs(), 1_800_000_000_000);
    assert.deepEqual(urls, [config.mexcDirectBaseUrl, config.mexcProxyBaseUrl]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MEXC client reports proxy failure after direct API failure", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(new URL(url).origin);
    throw new TypeError("Network unavailable");
  };

  try {
    const client = new MexcClient({ requestLimiter: async () => {} });
    await assert.rejects(
      client.getServerTimeMs(),
      /Direct MEXC request failed.*proxy fallback failed/
    );
    assert.deepEqual(urls, [config.mexcDirectBaseUrl, config.mexcProxyBaseUrl]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
