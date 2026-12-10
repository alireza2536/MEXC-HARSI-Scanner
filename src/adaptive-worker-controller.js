const FIXED_WORKER_COUNT = 10;

function snapshot(metrics = {}) {
  const keys = [
    "requestAttempts", "successfulRequests", "failedAttempts",
    "rateLimitResponses", "responseTimeTotalMs"
  ];
  return Object.fromEntries(keys.map((key) => {
    const value = Number(metrics?.[key]);
    return [key, Number.isFinite(value) ? value : 0];
  }));
}

export function createAdaptiveWorkerController({ initialMetrics = {} } = {}) {
  let lastMetrics = snapshot(initialMetrics);

  function observe(metrics = {}) {
    lastMetrics = snapshot(metrics);
    return {
      changed: false,
      previous: FIXED_WORKER_COUNT,
      current: FIXED_WORKER_COUNT,
      reason: "fixed_worker_count"
    };
  }

  return Object.freeze({
    getWorkerCount: () => FIXED_WORKER_COUNT,
    getBounds: () => ({ min: FIXED_WORKER_COUNT, max: FIXED_WORKER_COUNT }),
    observe
  });
}
