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
  // Android and web clients use the isolated allowlisted Render proxy by default.
  // MEXC_BASE_URL / VITE_MEXC_BASE_URL can still override it for diagnostics.
  mexcBaseUrl: (runtimeEnv.MEXC_BASE_URL || runtimeEnv.VITE_MEXC_BASE_URL || "https://mexc-harsi-proxy.onrender.com").replace(/\/$/, ""),
  maxPrice: numberFromEnv("MAX_PRICE_USDT", numberFromEnv("VITE_MAX_PRICE_USDT", 10)),
  requestSpacingMs: numberFromEnv("MEXC_REQUEST_SPACING_MS", 110),\n  minRequestSpacingMs: 100,\n  maxRequestSpacingMs: 1000,
  requestTimeoutMs: numberFromEnv("MEXC_REQUEST_TIMEOUT_MS", 60000),
  rateLimitCooldownMs: numberFromEnv("MEXC_RATE_LIMIT_COOLDOWN_MS", 60000)
};
