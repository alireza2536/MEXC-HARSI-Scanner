import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_KLINE_CANDLES_PER_REQUEST,
  validateKlineRange
} from "./mexc-kline-limits.mjs";

test("proxy accepts exactly 2000 candles for each supported interval", () => {
  for (const [interval, seconds] of [["Min5", 300], ["Min15", 900], ["Min60", 3600]]) {
    const start = 1_800_000_000;
    const end = start + MAX_KLINE_CANDLES_PER_REQUEST * seconds - 1;
    assert.equal(validateKlineRange(interval, start, end), null);
  }
});

test("proxy rejects a range that exceeds 2000 candles by one second", () => {
  const start = 1_800_000_000;
  assert.equal(validateKlineRange("Min60", start, start + 2000 * 3600), "Kline range exceeds allowed limits");
});

test("proxy accepts a short final chunk of 323 Min60 candles", () => {
  const start = 1_800_000_000;
  const end = start + 323 * 3600 - 1;
  assert.equal(validateKlineRange("Min60", start, end), null);
});

test("proxy rejects invalid intervals and invalid time ranges", () => {
  assert.equal(validateKlineRange("Min1", 1_800_000_000, 1_800_000_100), "Invalid kline interval");
  assert.equal(validateKlineRange("Min60", 0, 1_800_000_100), "Kline range exceeds allowed limits");
  assert.equal(validateKlineRange("Min60", 1_800_000_100, 1_800_000_100), "Kline range exceeds allowed limits");
});
