import test from "node:test";
import assert from "node:assert/strict";
import { createAdaptiveWorkerController } from "../src/adaptive-worker-controller.js";

function metrics({
  requestAttempts = 20,
  successfulRequests = requestAttempts,
  failedAttempts = 0,
  rateLimitResponses = 0,
  responseTimeTotalMs = successfulRequests * 500
} = {}) {
  return { requestAttempts, successfulRequests, failedAttempts, rateLimitResponses, responseTimeTotalMs };
}

test("scanner worker concurrency is locked to exactly seven", () => {
  const controller = createAdaptiveWorkerController();
  assert.equal(controller.getWorkerCount(), 7);
  assert.deepEqual(controller.getBounds(), { min: 7, max: 7 });
});

test("worker count remains seven under rate limits", () => {
  const controller = createAdaptiveWorkerController();
  for (let i = 0; i < 8; i += 1) {
    controller.observe(metrics({
      requestAttempts: (i + 1) * 20,
      successfulRequests: (i + 1) * 18,
      failedAttempts: (i + 1) * 2,
      rateLimitResponses: i + 1,
      responseTimeTotalMs: (i + 1) * 20 * 1800
    }));
    assert.equal(controller.getWorkerCount(), 10);
  }
});

test("worker count remains ten under exchange pressure", () => {
  const controller = createAdaptiveWorkerController();
  controller.observe(metrics({
    requestAttempts: 20, successfulRequests: 17, failedAttempts: 3,
    responseTimeTotalMs: 20 * 1800
  }));
  assert.equal(controller.getWorkerCount(), 10);
});

test("stable windows never increase worker count", () => {
  const controller = createAdaptiveWorkerController();
  let result;
  for (let i = 1; i <= 12; i += 1) {
    result = controller.observe(metrics({
      requestAttempts: i * 20,
      successfulRequests: i * 20,
      responseTimeTotalMs: i * 20 * 400
    }));
    assert.equal(controller.getWorkerCount(), 10);
  }
  assert.equal(result.changed, false);
  assert.deepEqual(controller.getBounds(), { min: 10, max: 10 });
});

test("attempted custom worker values cannot override the seven-worker lock", () => {
  const controller = createAdaptiveWorkerController({
    initialWorkerCount: 30, minWorkerCount: 1, maxWorkerCount: 30
  });
  assert.equal(controller.getWorkerCount(), 10);
  assert.deepEqual(controller.getBounds(), { min: 10, max: 10 });
});
