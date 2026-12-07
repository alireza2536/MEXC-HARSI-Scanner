const runtimeEnv = typeof process !== "undefined" && process.env
  ? process.env
  : (import.meta.env || {});

const numberFromEnv = (name, fallback) => {
  const raw = runtimeEnv[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Invalid numeric environment variable: ${name}`);
  return value;
};

export const config = {
  // Start through the Render proxy; promote Direct after a successful route-health check.
  mexcDirectBaseUrl: (runtimeEnv.MEXC_DIRECT_BASE_URL || runtimeEnv.VITE_MEXC_DIRECT_BASE_URL || "https://contract.mexc.com").replace(/\/$/, ""),
  mexcProxyBaseUrl: (runtimeEnv.MEXC_PROXY_BASE_URL || runtimeEnv.VITE_MEXC_PROXY_BASE_URL || runtimeEnv.MEXC_BASE_URL || runtimeEnv.VITE_MEXC_BASE_URL || "https://mexc-harsi-proxy.onrender.com").replace(/\/$/, ""),
  // Backward-compatible alias for diagnostics that used the previous config key.
  mexcBaseUrl: (runtimeEnv.MEXC_PROXY_BASE_URL || runtimeEnv.VITE_MEXC_PROXY_BASE_URL || runtimeEnv.MEXC_BASE_URL || runtimeEnv.VITE_MEXC_BASE_URL || "https://mexc-harsi-proxy.onrender.com").replace(/\/$/, ""),
  maxPrice: numberFromEnv("MAX_PRICE_USDT", numberFromEnv("VITE_MAX_PRICE_USDT", 10)),
  requestSpacingMs: numberFromEnv("MEXC_REQUEST_SPACING_MS", 110),
  minRequestSpacingMs: 100,
  maxRequestSpacingMs: 1000,
  requestTimeoutMs: numberFromEnv("MEXC_REQUEST_TIMEOUT_MS", 60000),
  // Direct candle calls get a longer bounded timeout than lightweight API routes.
  directCandleTimeoutMs: numberFromEnv("MEXC_DIRECT_CANDLE_TIMEOUT_MS", 12000),
  rateLimitCooldownMs: numberFromEnv("MEXC_RATE_LIMIT_COOLDOWN_MS", 60000)
};
