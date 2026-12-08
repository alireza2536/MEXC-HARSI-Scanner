import test from "node:test";
import assert from "node:assert/strict";
import { createSharedMexcUpstreamLimiter, getRetryAfterMs } from "../diagnostics/mexc-upstream-limiter.mjs";

test("shared limiter spaces requests through one upstream queue", async () => {
  const limiter = createSharedMexcUpstreamLimiter({ spacingMs: 35 });
  const starts = [];
  await Promise.all(Array.from({ length: 4 }, async () => {
    await limiter.waitForSlot();
    starts.push(Date.now());
  }));
  starts.sort((a, b) => a - b);
  for (let index = 1; index < starts.length; index += 1) {
    assert.ok(starts[index] - starts[index - 1] >= 25);
  }
});

test("shared cooldown invalidates reservations already waiting in the queue", async () => {
  const limiter = createSharedMexcUpstreamLimiter({ spacingMs: 20 });
  await limiter.waitForSlot();
  const waiting = limiter.waitForSlot();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const deferredAt = Date.now();
  limiter.deferFor(80);
  await waiting;
  assert.ok(Date.now() - deferredAt >= 70);
  assert.ok(limiter.getState().cooldownUntil <= Date.now());
});

test("Retry-After accepts seconds and HTTP dates", () => {
  assert.equal(getRetryAfterMs("2", 1_000), 2_000);
  assert.equal(getRetryAfterMs("invalid", 1_000), null);
  assert.equal(getRetryAfterMs(new Date(5_000).toUTCString(), 1_000), 4_000);
});


test("shared limiter cancels a request waiting for its slot", async () => {
  const limiter = createSharedMexcUpstreamLimiter({ spacingMs: 200 });
  await limiter.waitForSlot();
  const controller = new AbortController();
  const waiting = limiter.waitForSlot(controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
});
