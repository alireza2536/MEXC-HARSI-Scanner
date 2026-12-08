const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function createSharedMexcUpstreamLimiter({
  spacingMs = 110,
  defaultCooldownMs = 30_000,
  now = Date.now,
  wait = sleep
} = {}) {
  const spacing = Math.max(1, Number(spacingMs) || 110);
  const fallbackCooldown = Math.max(1_000, Number(defaultCooldownMs) || 30_000);
  let nextSlotAt = 0;
  let cooldownUntil = 0;
  let revision = 0;

  async function waitForSlot(signal) {
    while (true) {
      if (signal?.aborted) throw new DOMException("Request was cancelled.", "AbortError");
      const currentTime = now();
      const scheduledAt = Math.max(currentTime, nextSlotAt, cooldownUntil);
      const reservationRevision = revision;
      nextSlotAt = scheduledAt + spacing;
      const delay = scheduledAt - currentTime;
      if (delay > 0) {
        if (!signal) await wait(delay);
        else await new Promise((resolve, reject) => {
          let settled = false;
          const finish = (callback, value) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            callback(value);
          };
          const onAbort = () => finish(reject, new DOMException("Request was cancelled.", "AbortError"));
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
          else Promise.resolve(wait(delay)).then(() => finish(resolve), (error) => finish(reject, error));
        });
      }
      if (signal?.aborted) throw new DOMException("Request was cancelled.", "AbortError");
      if (reservationRevision !== revision) continue;
      if (now() < cooldownUntil) continue;
      return;
    }
  }

  function deferFor(milliseconds = fallbackCooldown) {
    const duration = Math.max(0, Number(milliseconds) || fallbackCooldown);
    cooldownUntil = Math.max(cooldownUntil, now() + duration);
    revision += 1;
    // A shared upstream 429 invalidates reservations made before the cooldown.
    nextSlotAt = now();
    return cooldownUntil;
  }

  return Object.freeze({
    waitForSlot,
    deferFor,
    getState: () => ({ nextSlotAt, cooldownUntil, revision })
  });
}

export function getRetryAfterMs(value, now = Date.now()) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const timestamp = Date.parse(raw);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : null;
}
