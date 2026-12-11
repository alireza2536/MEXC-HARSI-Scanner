import test from "node:test";
import assert from "node:assert/strict";
import { getLiveCandleWindow } from "../src/live-candle-window.js";

const TIMEFRAMES = [
  ["Min1", 60],
  ["Min5", 300],
  ["Min15", 900],
  ["Min60", 3600],
  ["Min240", 14400]
];

test("live candle window aligns all supported timeframes to server time", () => {
  const now = Date.parse("2026-11-23T12:07:30.000Z");
  const nowSeconds = Math.floor(now / 1000);

  for (const [timeframe, intervalSeconds] of TIMEFRAMES) {
    const result = getLiveCandleWindow(now, timeframe, 500);
    const expectedOpen = Math.floor(nowSeconds / intervalSeconds) * intervalSeconds;

    assert.equal(result.nowSeconds, nowSeconds, `${timeframe}: server end time`);
    assert.equal(result.currentOpen, expectedOpen, `${timeframe}: current candle open`);
    assert.equal(
      result.historyStartSeconds,
      expectedOpen - 500 * intervalSeconds,
      `${timeframe}: historical start boundary`
    );
    assert.equal(
      result.candleCloseTime,
      new Date((expectedOpen + intervalSeconds) * 1000).toISOString(),
      `${timeframe}: candle close boundary`
    );
    assert.equal(result.candleCloseMs, Date.parse(result.candleCloseTime));
  }
});

test("a timestamp exactly on a candle boundary starts a new candle", () => {
  for (const [timeframe, intervalSeconds] of TIMEFRAMES) {
    const boundarySeconds = Date.parse("2026-11-23T12:00:00.000Z") / 1000;
    const result = getLiveCandleWindow(boundarySeconds * 1000, timeframe);

    assert.equal(result.currentOpen, boundarySeconds);
    assert.equal(result.candleCloseMs, (boundarySeconds + intervalSeconds) * 1000);
  }
});

test("rejects unsupported timeframes and invalid timestamps", () => {
  assert.throws(() => getLiveCandleWindow(Date.now(), "Min2"), /Unsupported timeframe/);
  assert.throws(() => getLiveCandleWindow(Number.NaN, "Min15"), /valid server timestamp/);
});
