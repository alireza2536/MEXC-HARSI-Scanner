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

test("adaptive workers start at 18 and stay within the 15-30 bounds", () => {
  const controller = createAdaptiveWorkerController();
  assert.equal(controller.getWorkerCount(), 18);
  assert.deepEqual(controller.getBounds(), { min: 15, max: 30 });
});

test("fixed 18-worker bounds prevent adaptive scale-up", () => {
  const controller = createAdaptiveWorkerController({
    initialWorkerCount: 18, minWorkerCount: 18, maxWorkerCount: 18
  });
  for (let window = 1; window <= 9; window += 1) {
    controller.observe(metrics({
      requestAttempts: window * 20,
      successfulRequests: window * 20,
      responseTimeTotalMs: window * 20 * 400
    }));
  }
  assert.equal(controller.getWorkerCount(), 18);
  assert.deepEqual(controller.getBounds(), { min: 18, max: 18 });
});

test("a 429 response reduces workers by two but never below the configured minimum", () => {
  const controller = createAdaptiveWorkerController({ initialWorkerCount: 22 });
  const result = controller.observe(metrics({
    requestAttempts: 1,
    successfulRequests: 0,
    failedAttempts: 1,
    rateLimitResponses: 1,
    responseTimeTotalMs: 200
  }));
  assert.equal(result.reason, "rate_limit_reduce");
  assert.equal(result.changed, true);
  assert.equal(controller.getWorkerCount(), 20);
});

test("pressure signals reduce workers by two", () => {
  const controller = createAdaptiveWorkerController({ initialWorkerCount: 22 });
  const result = controller.observe(metrics({
    requestAttempts: 20,
    successfulRequests: 17,
    failedAttempts: 3,
    responseTimeTotalMs: 20 * 1800,
    limiterWaitTotalMs: 20 * 700,
    limiterWaitCount: 20
  }));
  assert.equal(result.reason, "pressure_reduce");
  assert.equal(controller.getWorkerCount(), 20);
});

test("global limiter queue wait alone does not reduce workers", () => {
  const controller = createAdaptiveWorkerController({ initialWorkerCount: 24, minWorkerCount: 15, maxWorkerCount: 30 });
  const result = controller.observe(metrics({
    requestAttempts: 20,
    successfulRequests: 20,
    responseTimeTotalMs: 20 * 500,
    limiterWaitTotalMs: 20 * 2500,
    limiterWaitCount: 20
  }));
  assert.equal(result.changed, false);
  assert.equal(controller.getWorkerCount(), 24);
});

test("three consecutive stable windows increase workers by two", () => {
  const controller = createAdaptiveWorkerController();
  let result;
  for (let window = 1; window <= 3; window += 1) {
    result = controller.observe(metrics({
      requestAttempts: window * 20,
      successfulRequests: window * 20,
      responseTimeTotalMs: window * 20 * 500,
      limiterWaitTotalMs: window * 20 * 700,
      limiterWaitCount: window * 20
    }));
  }
  assert.equal(result.reason, "stable_window_increase");
  assert.equal(controller.getWorkerCount(), 20);
});

test("pressure and 429 responses reduce a previously increased worker count", () => {
  const controller = createAdaptiveWorkerController();
  for (let window = 1; window <= 3; window += 1) {
    controller.observe(metrics({
      requestAttempts: window * 20,
      successfulRequests: window * 20,
      responseTimeTotalMs: window * 20 * 500
    }));
  }
  assert.equal(controller.getWorkerCount(), 20);

  const pressure = controller.observe(metrics({
    requestAttempts: 80,
    successfulRequests: 77,
    failedAttempts: 3,
    responseTimeTotalMs: 80 * 1800,
    limiterWaitTotalMs: 80 * 700,
    limiterWaitCount: 80
  }));
  assert.equal(pressure.reason, "pressure_reduce");
  assert.equal(controller.getWorkerCount(), 18);

  const rateLimited = controller.observe(metrics({
    requestAttempts: 81,
    successfulRequests: 77,
    failedAttempts: 4,
    rateLimitResponses: 1,
    responseTimeTotalMs: 80 * 1800 + 200
  }));
  assert.equal(rateLimited.reason, "rate_limit_reduce");
  assert.equal(controller.getWorkerCount(), 16);
});

test("worker count never falls below 15 or rises above 30", () => {
  const low = createAdaptiveWorkerController({ initialWorkerCount: 24 });
  low.observe(metrics({
    requestAttempts: 1,
    successfulRequests: 0,
    failedAttempts: 1,
    rateLimitResponses: 1,
    responseTimeTotalMs: 100
  }));
  assert.equal(low.getWorkerCount(), 22);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    low.observe(metrics({
      requestAttempts: attempt + 2,
      successfulRequests: 0,
      failedAttempts: attempt + 2,
      rateLimitResponses: attempt + 2,
      responseTimeTotalMs: (attempt + 2) * 100
    }));
  }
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
