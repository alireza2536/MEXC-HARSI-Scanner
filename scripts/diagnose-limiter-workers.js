import { performance } from "node:perf_hooks";
import { createMexcRequestLimiter } from "../src/mexc-client.js";
import { createAdaptiveWorkerController } from "../src/adaptive-worker-controller.js";

const REQUEST_COUNT = 520;
const NETWORK_LATENCY_MS = 180;
const MIN_WORKERS = 15;
const INITIAL_WORKERS = 24;
const MAX_WORKERS = 30;
const FIXED_WORKER_CASES = [15, 24, 30];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const percentile = (values, fraction) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)].toFixed(1));
};
const average = (values) => values.length
  ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(1))
  : 0;

async function runScenario({ label, fixedWorkers = null, initialWorkers = INITIAL_WORKERS }) {
  const limiter = createMexcRequestLimiter();
  const controller = fixedWorkers === null
    ? createAdaptiveWorkerController({
      initialWorkerCount: initialWorkers,
      minWorkerCount: MIN_WORKERS,
      maxWorkerCount: MAX_WORKERS,
      windowRequestCount: 20,
      stableWindowsToIncrease: 3
    })
    : null;

  let targetWorkers = fixedWorkers ?? controller.getWorkerCount();
  const poolSize = fixedWorkers ?? MAX_WORKERS;
  let nextRequestIndex = 0;
  let activeRequests = 0;
  let maxActiveRequests = 0;
  let waitingForLimiter = 0;
  let maxWaitingForLimiter = 0;
  let parkedWorkers = 0;
  let maxParkedWorkers = 0;
  const workerWaiters = new Set();
  const limiterQueueWaits = [];
  const responseTimes = [];
  const workerChanges = [];
  const startedAt = performance.now();

  function wakeWorkers() {
    for (const resolve of workerWaiters) resolve();
    workerWaiters.clear();
  }

  async function worker(workerIndex) {
    while (true) {
      while (workerIndex >= targetWorkers && nextRequestIndex < REQUEST_COUNT) {
        parkedWorkers += 1;
        maxParkedWorkers = Math.max(maxParkedWorkers, parkedWorkers);
        await new Promise((resolve) => workerWaiters.add(resolve));
        parkedWorkers -= 1;
      }

      const requestIndex = nextRequestIndex++;
      if (requestIndex >= REQUEST_COUNT) return;
      if (nextRequestIndex >= REQUEST_COUNT) wakeWorkers();

      waitingForLimiter += 1;
      maxWaitingForLimiter = Math.max(maxWaitingForLimiter, waitingForLimiter);
      const queuedAt = performance.now();
      await limiter(undefined, "/api/v1/contract/kline/DIAGNOSTIC_USDT");
      const queueWaitMs = performance.now() - queuedAt;
      waitingForLimiter -= 1;
      limiterQueueWaits.push(queueWaitMs);

      limiter.recordAttempt();
      activeRequests += 1;
      maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
      const requestStartedAt = performance.now();
      const simulatedLatency = NETWORK_LATENCY_MS + (requestIndex % 5) * 10;
      await sleep(simulatedLatency);
      const responseTimeMs = performance.now() - requestStartedAt;
      activeRequests -= 1;

      responseTimes.push(responseTimeMs);
      limiter.recordResponseTime(responseTimeMs);
      limiter.recordSuccess();

      if (controller) {
        const decision = controller.observe(limiter.getMetrics());
        if (decision.changed) {
          targetWorkers = decision.current;
          workerChanges.push({
            afterRequest: requestIndex + 1,
            from: decision.previous,
            to: decision.current,
            reason: decision.reason
          });
          wakeWorkers();
        }
      }
    }
  }

  await Promise.all(Array.from({ length: poolSize }, (_, index) => worker(index)));
  const elapsedMs = performance.now() - startedAt;
  const metrics = limiter.getMetrics();
  const result = {
    label,
    requests: metrics.requestAttempts,
    elapsedMs: Math.round(elapsedMs),
    requestsPerSecond: Number((metrics.requestAttempts / (elapsedMs / 1000)).toFixed(2)),
    configuredWorkers: fixedWorkers ?? initialWorkers,
    finalWorkers: controller?.getWorkerCount() ?? fixedWorkers,
    maxActiveRequests,
    maxWaitingForLimiter,
    maxParkedWorkers,
    limiterQueueWaitMs: {
      average: average(limiterQueueWaits),
      p50: percentile(limiterQueueWaits, 0.50),
      p95: percentile(limiterQueueWaits, 0.95),
      max: percentile(limiterQueueWaits, 1)
    },
    responseTimeMs: {
      average: average(responseTimes),
      p50: percentile(responseTimes, 0.50),
      p95: percentile(responseTimes, 0.95),
      max: percentile(responseTimes, 1)
    },
    limiter: {
      currentGlobalSpacingMs: metrics.currentGlobalSpacingMs,
      globalQueueWaitTotalMs: Math.round(metrics.globalQueueWaitTotalMs),
      endpointPacingWaitTotalMs: Math.round(metrics.endpointPacingWaitTotalMs),
      cooldownWaitTotalMs: Math.round(metrics.cooldownWaitTotalMs),
      limiterWaitTotalMs: Math.round(metrics.limiterWaitTotalMs),
      limiterWaitCount: metrics.limiterWaitCount
    },
    workerChanges
  };

  if (metrics.requestAttempts !== REQUEST_COUNT || metrics.successfulRequests !== REQUEST_COUNT) {
    throw new Error(`Integrity failure in ${label}: expected ${REQUEST_COUNT} successful requests, got ${metrics.successfulRequests}/${metrics.requestAttempts}`);
  }
  console.log(JSON.stringify({ event: "limiter_worker_diagnostic_result", ...result }));
  return result;
}

const results = [];
for (const workers of FIXED_WORKER_CASES) {
  results.push(await runScenario({ label: `fixed-${workers}-workers`, fixedWorkers: workers }));
}
results.push(await runScenario({ label: "adaptive-24-start-15-to-30" }));
results.push(await runScenario({ label: "adaptive-15-start-15-to-30", initialWorkers: MIN_WORKERS }));

console.log(JSON.stringify({
  event: "limiter_worker_diagnostic_summary",
  mode: "synthetic-network-uses-production-limiter-and-worker-controller",
  requestCount: REQUEST_COUNT,
  simulatedNetworkLatencyMs: NETWORK_LATENCY_MS,
  note: "No real MEXC requests are sent. The production request limiter and adaptive worker controller are exercised directly; database and HARSI work are intentionally excluded.",
  results
}, null, 2));
