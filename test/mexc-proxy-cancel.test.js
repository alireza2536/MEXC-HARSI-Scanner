import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

async function freePort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

async function waitForProxy(port, child) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Proxy exited early with code ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Proxy did not become ready");
}

test("proxy aborts its upstream request when the client disconnects", async (t) => {
  let upstreamRequestCount = 0;
  let markUpstreamStarted;
  let markUpstreamClosed;
  const upstreamStarted = new Promise((resolve) => { markUpstreamStarted = resolve; });
  const upstreamClosed = new Promise((resolve) => { markUpstreamClosed = resolve; });

  const upstreamServer = http.createServer((request, response) => {
    upstreamRequestCount += 1;
    if (upstreamRequestCount === 1) {
      markUpstreamStarted();
      response.once("close", () => {
        if (!response.writableEnded) markUpstreamClosed();
      });
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ success: true }));
  });

  const upstreamPort = await listen(upstreamServer);
  const proxyPort = await freePort();
  const child = spawn(process.execPath, ["diagnostics/mexc-allowlisted-proxy.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(proxyPort),
      MEXC_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}`,
      MEXC_UPSTREAM_SPACING_MS: "1"
    },
    stdio: ["ignore", "ignore", "pipe"]
  });
  const childExit = once(child, "exit");

  t.after(async () => {
    child.kill("SIGTERM");
    await withTimeout(childExit, 2_000, "Proxy process did not stop").catch(() => {});
    await new Promise((resolve) => upstreamServer.close(resolve));
  });

  await waitForProxy(proxyPort, child);

  const controller = new AbortController();
  const clientRequest = fetch(`http://127.0.0.1:${proxyPort}/api/v1/contract/ping`, {
    signal: controller.signal
  }).catch((error) => error);

  await withTimeout(upstreamStarted, 3_000, "Proxy did not reach upstream");
  controller.abort();
  const clientError = await clientRequest;
  assert.equal(clientError.name, "AbortError");

  await withTimeout(
    upstreamClosed,
    3_000,
    "Upstream request remained open after client disconnect"
  );

  const nextResponse = await fetch(`http://127.0.0.1:${proxyPort}/api/v1/contract/ping`);
  assert.equal(nextResponse.status, 200);
  assert.deepEqual(await nextResponse.json(), { success: true });
  assert.equal(upstreamRequestCount, 2);
});
