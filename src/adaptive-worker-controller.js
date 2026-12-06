const DEFAULTS = Object.freeze({
  initialWorkerCount: 15,
  minWorkerCount: 15,
  maxWorkerCount: 30,
  windowRequestCount: 20,
  stableWindowsToIncrease: 3
});

function readMetric(metrics, key) {
  const value = Number(metrics?.[key]);
  return Number.isFinite(value) ? value : 0;
}

function snapshot(metrics = {}) {
  return {
    requestAttempts: readMetric(metrics, "requestAttempts"),
    successfulRequests: readMetric(metrics, "successfulRequests"),
    failedAttempts: readMetric(metrics, "failedAttempts"),
    rateLimitResponses: readMetric(metrics, "rateLimitResponses"),
    responseTimeTotalMs: readMetric(metrics, "responseTimeTotalMs"),
    limiterWaitTotalMs: readMetric(metrics, "limiterWaitTotalMs"),
    limiterWaitCount: readMetric(metrics, "limiterWaitCount")
  };
}

function difference(current, previous) {
  return Object.fromEntries(Object.keys(current).map((key) => [
    key, Math.max(0, current[key] - previous[key])
  ]));
}

export function createAdaptiveWorkerController({
  initialWorkerCount = DEFAULTS.initialWorkerCount,
  minWorkerCount = DEFAULTS.minWorkerCount,
  maxWorkerCount = DEFAULTS.maxWorkerCount,
  windowRequestCount = DEFAULTS.windowRequestCount,
  stableWindowsToIncrease = DEFAULTS.stableWindowsToIncrease,
  initialMetrics = {}
} = {}) {
  const minimum = Math.max(1, Math.floor(Number(minWorkerCount) || DEFAULTS.minWorkerCount));
  const maximum = Math.max(minimum, Math.min(50, Math.floor(Number(maxWorkerCount) || DEFAULTS.maxWorkerCount)));
  const start = Math.max(minimum, Math.min(maximum, Math.floor(Number(initialWorkerCount) || DEFAULTS.initialWorkerCount)));
  const sampleSize = Math.max(1, Math.floor(Number(windowRequestCount) || DEFAULTS.windowRequestCount));
  const stableWindowTarget = Math.max(1, Math.floor(Number(stableWindowsToIncrease) || DEFAULTS.stableWindowsToIncrease));

  let workerCount = start;
  let stableWindows = 0;
  let lastMetrics = snapshot(initialMetrics);
  let lastDecision = { changed: false, previous: start, current: start, reason: "initial" };

  function hold(reason, currentMetrics, reduceWorkers = false) {
    stableWindows = 0;
    lastMetrics = currentMetrics;
    const previous = workerCount;
    if (reduceWorkers) workerCount = Math.max(minimum, workerCount - 2);
    lastDecision = {
      changed: workerCount !== previous,
      previous,
      current: workerCount,
      reason
    };
    return lastDecision;
  }

  function observe(metrics = {}) {
    const current = snapshot(metrics);
    const delta = difference(current, lastMetrics);

    // Reduce scan concurrency on confirmed exchange pressure. The scanner
    // parks workers above this target and wakes them again if the target rises.
    if (delta.rateLimitResponses > 0) {
      return hold("rate_limit_reduce", current, true);
    }

    if (delta.requestAttempts < sampleSize) {
      lastDecision = { changed: false, previous: workerCount, current: workerCount, reason: "collecting_metrics" };
      return lastDecision;
    }

    const completedAttempts = delta.successfulRequests + delta.failedAttempts;
    const errorRate = delta.requestAttempts > 0
      ? delta.failedAttempts / delta.requestAttempts
      : 0;
    const averageResponseMs = completedAttempts > 0
      ? delta.responseTimeTotalMs / completedAttempts
      : 0;
    const averageLimiterWaitMs = delta.limiterWaitCount > 0
      ? delta.limiterWaitTotalMs / delta.limiterWaitCount
      : 0;

    const underPressure = errorRate >= 0.10
      || averageResponseMs > 1500
      || averageLimiterWaitMs > 500;

    if (underPressure) {
      return hold("pressure_reduce", current, true);
    }

    const stable = errorRate < 0.02
      && averageResponseMs < 800
      && averageLimiterWaitMs < 200;

    lastMetrics = current;
    if (stable) {
      stableWindows += 1;
      if (stableWindows >= stableWindowTarget && workerCount < maximum) {
        const previous = workerCount;
        workerCount = Math.min(maximum, workerCount + 2);
        stableWindows = 0;
        lastDecision = {
          changed: true,
          previous,
          current: workerCount,
          reason: "stable_window_increase"
        };
        return lastDecision;
      }
      lastDecision = { changed: false, previous: workerCount, current: workerCount, reason: "stable_window" };
      return lastDecision;
    }

    stableWindows = 0;
    lastDecision = { changed: false, previous: workerCount, current: workerCount, reason: "not_stable" };
    return lastDecision;
  }

  return Object.freeze({
    getWorkerCount: () => workerCount,
    getBounds: () => ({ min: minimum, max: maximum }),
    getState: () => ({ workerCount, stableWindows, lastDecision: { ...lastDecision } }),
    observe
  });
}
