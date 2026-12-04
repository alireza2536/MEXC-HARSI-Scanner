const DEFAULTS = Object.freeze({
  initialWorkerCount: 24,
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

  function adjust(delta, reason, currentMetrics) {
    const previous = workerCount;
    workerCount = Math.max(minimum, Math.min(maximum, workerCount + delta));
    stableWindows = 0;
    lastMetrics = currentMetrics;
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

    if (delta.rateLimitResponses > 0) {
      return adjust(-2, "rate_limit_429", current);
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

    const reductions = [];
    if (errorRate >= 0.10) reductions.push({ amount: 3, reason: "error_rate_10_percent" });
    if (averageResponseMs > 1500) reductions.push({ amount: 2, reason: "response_time_over_1500ms" });
    if (averageLimiterWaitMs > 500) reductions.push({ amount: 2, reason: "limiter_wait_over_500ms" });

    if (reductions.length) {
      const strongest = reductions.sort((a, b) => b.amount - a.amount)[0];
      return adjust(-strongest.amount, strongest.reason, current);
    }

    const stable = errorRate < 0.02
      && delta.rateLimitResponses === 0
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
