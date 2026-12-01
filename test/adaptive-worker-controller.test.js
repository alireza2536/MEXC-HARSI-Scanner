import test from "node:test";
import assert from "node:assert/strict";
import { createAdaptiveWorkerController } from "../src/adaptive-worker-controller.js";

function metrics({
  requestAttempts = 20,
  successfulRequests = requestAttempts,
  failedAttempts = 0,
  rateLimitResponses = 0,
  responseTimeTotalMs = successfulRequests * 500,
  limiterWaitTotalMs = 0,
  limiterWaitCount = 0
} = {}) {
  return {
    requestAttempts,
    successfulRequests,
    failedAttempts,
    rateLimitResponses,
    responseTimeTotalMs,
    limiterWaitTotalMs,
    limiterWaitCount
  };
}

test("adaptive workers start at 24 and stay within the 15-30 bounds", () => {
  const controller = createAdaptiveWorkerController();
  assert.equal(controller.getWorkerCount(), 24);
  assert.deepEqual(controller.getBounds(), { min: 15, max: 30 });
});

test("one 429 response immediately reduces workers by four", () => {
  const controller = createAdaptiveWorkerController();
  const result = controller.observe(metrics({
    requestAttempts: 1,
    successfulRequests: 0,
    failedAttempts: 1,
    rateLimitResponses: 1,
    responseTimeTotalMs: 200
  }));
  assert.equal(result.reason, "rate_limit_429");
  assert.equal(controller.getWorkerCount(), 20);
});

test("the strongest pressure signal is applied once per metrics window", () => {
  const controller = createAdaptiveWorkerController();
  const result = controller.observe(metrics({
    requestAttempts: 20,
    successfulRequests: 17,
    failedAttempts: 3,
    responseTimeTotalMs: 20 * 1800,
    limiterWaitTotalMs: 20 * 700,
    limiterWaitCount: 20
  }));
  assert.equal(result.reason, "error_rate_10_percent");
  assert.equal(controller.getWorkerCount(), 21);
});

test("three consecutive stable windows increase workers one at a time", () => {
  const controller = createAdaptiveWorkerController();
  let result;
  for (let window = 1; window <= 3; window += 1) {
    result = controller.observe(metrics({
      requestAttempts: window * 20,
      successfulRequests: window * 20,
      responseTimeTotalMs: window * 20 * 500
    }));
  }
  assert.equal(result.reason, "stable_window_increase");
  assert.equal(controller.getWorkerCount(), 25);
});

test("worker count never falls below 15 or rises above 30", () => {
  const low = createAdaptiveWorkerController({ initialWorkerCount: 15 });
  low.observe(metrics({
    requestAttempts: 1,
    successfulRequests: 0,
    failedAttempts: 1,
    rateLimitResponses: 1,
    responseTimeTotalMs: 100
  }));
  assert.equal(low.getWorkerCount(), 15);

  const high = createAdaptiveWorkerController({ initialWorkerCount: 30 });
  for (let window = 1; window <= 9; window += 1) {
    high.observe(metrics({
      requestAttempts: window * 20,
      successfulRequests: window * 20,
      responseTimeTotalMs: window * 20 * 500
    }));
  }
  assert.equal(high.getWorkerCount(), 30);
});
