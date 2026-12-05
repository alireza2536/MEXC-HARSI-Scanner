import test from "node:test";
import assert from "node:assert/strict";
import { MexcClient } from "../src/mexc-client.js";
import { config } from "../src/config.js";

test("MEXC client fails fast while the device is offline and recovers after connectivity returns", async () => {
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
      requestLimiter: async () => {}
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
