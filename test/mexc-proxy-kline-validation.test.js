import test from "node:test";
import assert from "node:assert/strict";
import { validateKlineRange } from "../diagnostics/mexc-kline-validation.mjs";
import { splitCandleRangeIntoChunks } from "../src/candle-history-cache.js";

const INTERVALS = {
  Min1: 60,
  Min5: 5 * 60,
  Min15: 15 * 60,
  Min60: 60 * 60,
  Hour4: 4 * 60 * 60
};

for (const [interval, intervalSeconds] of Object.entries(INTERVALS)) {
  test(`MEXC proxy accepts exactly 2000 ${interval} candles`, () => {
    const start = 1_800_000_000;
    const end = start + (2000 - 1) * intervalSeconds + (intervalSeconds - 1);

    assert.equal(validateKlineRange(interval, start, end), null);
  });

  test(`MEXC proxy rejects more than 2000 ${interval} candles`, () => {
    const start = 1_800_000_000;
    const end = start + 2000 * intervalSeconds;

    assert.equal(
      validateKlineRange(interval, start, end),
      "Kline range exceeds the 2000-candle request limit"
    );
  });

  test(`2323 ${interval} candles are split into proxy-safe requests of 2000 and 323`, () => {
    const start = 1_800_000_000 * 1000;
    const intervalMs = intervalSeconds * 1000;
    const end = start + (2323 - 1) * intervalMs;
    const chunks = splitCandleRangeIntoChunks(start, end, intervalMs);

    assert.deepEqual(
      chunks.map(({ startOpenTime, endOpenTime }) =>
        Math.floor((endOpenTime - startOpenTime) / intervalMs) + 1
      ),
      [2000, 323]
    );

    for (const chunk of chunks) {
      const startSeconds = chunk.startOpenTime / 1000;
      const endSeconds = (chunk.endOpenTime + intervalMs - 1000) / 1000;
      assert.equal(validateKlineRange(interval, startSeconds, endSeconds), null);
    }
    assert.equal(chunks[0].startOpenTime, start);
    assert.equal(chunks[1].startOpenTime, chunks[0].endOpenTime + intervalMs);
    assert.equal(chunks[1].endOpenTime, end);
  });
}

test("MEXC proxy rejects unsupported intervals and invalid time ranges", () => {
  assert.equal(validateKlineRange("Min3", 1_800_000_000, 1_800_000_300), "Invalid kline interval");
  assert.equal(validateKlineRange("Min5", 1.5, 300), "Invalid kline time range");
  assert.equal(validateKlineRange("Min5", 0, 300), "Kline range exceeds the 2000-candle request limit");
});


test("4000 Min5 history candles are split into two MEXC-safe requests of 2000", () => {
  const start = 1_800_000_000 * 1000;
  const intervalMs = 300_000;
  const end = start + (4000 - 1) * intervalMs;
  const chunks = splitCandleRangeIntoChunks(start, end, intervalMs);
  assert.deepEqual(chunks.map(({startOpenTime,endOpenTime}) =>
    Math.floor((endOpenTime-startOpenTime)/intervalMs)+1
  ), [2000,2000]);
  for (const chunk of chunks) {
    assert.equal(validateKlineRange("Min5", chunk.startOpenTime/1000,
      (chunk.endOpenTime+intervalMs-1000)/1000), null);
  }
  assert.equal(chunks[1].startOpenTime, chunks[0].endOpenTime + intervalMs);
});
