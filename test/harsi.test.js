import test from "node:test";
import assert from "node:assert/strict";
import { calculateHarsi, calculateHarsiForCandle, calculateHarsiForOrderedCandle, calculateHarsiIncremental, calculateHarsiWithState, HARSI_MIN5_RSI_LENGTH } from "../src/harsi.js";

function makeCandles(count, symbol = "TEST_USDT") {
  return Array.from({ length: count }, (_, index) => {
    const close = 100 + index * 0.25 + Math.sin(index / 5);
    const open = 95 + index * 0.18 + Math.cos(index / 7) * 2;
    return {
      symbol,
      open_time: new Date(Date.UTC(2026, 0, 1, 0, index * 15)).toISOString(),
      close_time: new Date(Date.UTC(2026, 0, 1, 0, index * 15 + 15)).toISOString(),
      open_price: open,
      high_price: Math.max(open, close) + 0.5,
      low_price: Math.min(open, close) - 0.5,
      close_price: close,
      volume: 1,
      amount: close
    };
  });
}

const RSI_LENGTH = 14;

function referenceRsiValues(values, rsiLength = RSI_LENGTH) {
  const result = Array(values.length).fill(null);
  let averageGain = null;
  let averageLoss = null;
  let gainTotal = 0;
  let lossTotal = 0;
  let changeCount = 0;
  for (let index = 1; index < values.length; index += 1) {
    const change = values[index] - values[index - 1];
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);
    changeCount += 1;
    if (changeCount <= rsiLength) {
      gainTotal += gain;
      lossTotal += loss;
      if (changeCount < rsiLength) continue;
      averageGain = gainTotal / rsiLength;
      averageLoss = lossTotal / rsiLength;
    } else {
      averageGain = (averageGain * (rsiLength - 1) + gain) / rsiLength;
      averageLoss = (averageLoss * (rsiLength - 1) + loss) / rsiLength;
    }
    if (averageGain === 0 && averageLoss === 0) result[index] = 50;
    else if (averageLoss === 0) result[index] = 100;
    else if (averageGain === 0) result[index] = 0;
    else result[index] = 100 - (100 / (1 + averageGain / averageLoss));
  }
  return result;
}

// Independent copy of the pre-optimization array-based HA recurrence.
function legacyArrayHarsi(candles, rsiLength = RSI_LENGTH) {
  const closeRsi = referenceRsiValues(candles.map((c) => c.close_price), rsiLength)
    .map((value) => value === null ? null : value - 50);
  const highRsi = referenceRsiValues(candles.map((c) => c.high_price), rsiLength)
    .map((value) => value === null ? null : value - 50);
  const lowRsi = referenceRsiValues(candles.map((c) => c.low_price), rsiLength)
    .map((value) => value === null ? null : value - 50);
  const haOpen = Array(candles.length).fill(null);
  const haClose = Array(candles.length).fill(null);
  const rows = [];
  for (let index = 0; index < candles.length; index += 1) {
    if (highRsi[index] === null || lowRsi[index] === null || closeRsi[index] === null) continue;
    const openRsi = index > 0 && closeRsi[index - 1] !== null ? closeRsi[index - 1] : closeRsi[index];
    const highValueRsi = Math.max(highRsi[index], lowRsi[index]);
    const lowValueRsi = Math.min(highRsi[index], lowRsi[index]);
    const closeValueRsi = closeRsi[index];
    const haCloseValue = (openRsi + highValueRsi + lowValueRsi + closeValueRsi) / 4;
    const priorOpen = index - 1 >= 0 ? haOpen[index - 1] : null;
    const haOpenValue = priorOpen === null
      ? (openRsi + closeValueRsi) / 2
      : ((haOpen[index - 1] * 1) + haClose[index - 1]) / 2;
    haOpen[index] = haOpenValue;
    haClose[index] = haCloseValue;
    rows.push({
      symbol: candles[index].symbol,
      open_time: candles[index].open_time,
      close_time: candles[index].close_time,
      rsi_open: openRsi,
      rsi_high: highValueRsi,
      rsi_low: lowValueRsi,
      rsi_close: closeValueRsi,
      ha_open: haOpenValue,
      ha_high: Math.max(highValueRsi, haOpenValue, haCloseValue),
      ha_low: Math.min(lowValueRsi, haOpenValue, haCloseValue),
      ha_close: haCloseValue,
      scan_match: null,
      calculation_version: `jayrogers-harsi-wilder-rsi-${rsiLength}-${rsiLength === HARSI_MIN5_RSI_LENGTH ? "v2" : "v1"}`
    });
  }
  return rows;
}

test("Wilder RSI requires 14 price changes before the first HARSI row", () => {
  assert.equal(calculateHarsi(makeCandles(1)).length, 0);
  assert.equal(calculateHarsi(makeCandles(14)).length, 0);
  assert.equal(calculateHarsi(makeCandles(15)).length, 1);
  const candles = makeCandles(15);
  const rows = calculateHarsi(candles);
  assert.equal(rows[0].open_time, candles[14].open_time);
  assert.equal(rows[0].calculation_version, "jayrogers-harsi-wilder-rsi-14-v1");
});

test("HARSI begins producing values after the 14-change Wilder RSI warm-up", () => {
  const candles = makeCandles(288);
  const rows = calculateHarsi(candles);
  assert.equal(rows.length, 288 - RSI_LENGTH);
  assert.equal(rows[0].open_time, candles[RSI_LENGTH].open_time);
  assert.equal(rows[0].symbol, "TEST_USDT");
  assert.equal(rows[0].scan_match, null);
  assert.equal(rows[0].calculation_version, "jayrogers-harsi-wilder-rsi-14-v1");
});

test("RSI open follows the previous close RSI after Wilder warm-up", () => {
  const rows = calculateHarsi(makeCandles(288));
  assert.equal(rows.length, 288 - RSI_LENGTH);

  // The first valid RSI bar falls back to its own close RSI via nz(closeRSI[1], closeRSI).
  assert.ok(Math.abs(rows[0].rsi_open - rows[0].rsi_close) < 1e-10);

  // Every subsequent HARSI open RSI is the preceding candle's close RSI.
  assert.ok(Math.abs(rows[1].rsi_open - rows[0].rsi_close) < 1e-10);
  assert.ok(Math.abs(rows[2].rsi_open - rows[1].rsi_close) < 1e-10);
});
test("HARSI outputs finite RSI and Heikin Ashi values after Wilder warm-up", () => {
  const rows = calculateHarsi(makeCandles(288));
  for (const row of rows) {
    for (const field of [
      "rsi_open", "rsi_high", "rsi_low", "rsi_close",
      "ha_open", "ha_high", "ha_low", "ha_close"
    ]) {
      assert.ok(Number.isFinite(row[field]), `${field} should be finite`);
    }
    assert.ok(row.ha_high >= Math.max(row.ha_open, row.ha_close));
    assert.ok(row.ha_low <= Math.min(row.ha_open, row.ha_close));
  }
});

test("HARSI calculation does not apply a signal or price-selection condition", () => {
  const rows = calculateHarsi(makeCandles(288));
  assert.ok(rows.length > 0);
  assert.ok(rows.every((row) => row.scan_match === null));
});

test("HARSI sorts candles chronologically before calculating", () => {
  const candles = makeCandles(288);
  const ordered = calculateHarsi(candles);
  const reversed = calculateHarsi([...candles].reverse());
  assert.deepEqual(reversed, ordered);
});

test("HARSI emits one row per candle after the 14-change RSI warm-up", () => {
  for (const count of [1, 2, 14, 15, 30, 210, 211]) {
    const rows = calculateHarsi(makeCandles(count));
    assert.equal(rows.length, Math.max(0, count - RSI_LENGTH));
    assert.ok(rows.every((row) => Number.isFinite(row.ha_close)));
  }
});

test("HARSI keeps chronological input unchanged while processing it", () => {
  const candles = makeCandles(288);
  const originalOrder = candles.map((candle) => candle.open_time);
  calculateHarsi(candles);
  assert.deepEqual(candles.map((candle) => candle.open_time), originalOrder);
});

test("HARSI sorts out-of-order input without mutating the caller's array", () => {
  const candles = makeCandles(288);
  const shuffled = [...candles].reverse();
  const originalOrder = shuffled.map((candle) => candle.open_time);
  const result = calculateHarsi(shuffled);
  assert.deepEqual(
    result.map((row) => row.open_time),
    originalOrder.slice().reverse().slice(RSI_LENGTH)
  );
  assert.deepEqual(shuffled.map((candle) => candle.open_time), originalOrder);
});


test("HARSI single-candle calculation exactly matches the full series result when RSI exists", () => {
  for (const count of [1, 14, 15, 30, 211, 212, 288, 500, 550]) {
    const candles = makeCandles(count);
    const fullRows = calculateHarsi(candles);
    const targetOpenTime = candles.at(-1).open_time;
    const expected = fullRows.find((row) => row.open_time === targetOpenTime) ?? null;
    assert.deepEqual(calculateHarsiForCandle(candles, targetOpenTime), expected);
  }
});

test("scanner chronological fast path exactly matches the defensive single-candle calculation", () => {
  for (const count of [1, 30, 211, 212, 288, 500, 550]) {
    const candles = makeCandles(count);
    const targetOpenTime = candles.at(-1).open_time;
    assert.deepEqual(
      calculateHarsiForOrderedCandle(candles, targetOpenTime),
      calculateHarsiForCandle(candles, targetOpenTime)
    );
  }
});

test("HARSI single-candle calculation matches full result for out-of-order input", () => {
  const candles = makeCandles(500);
  const reversed = [...candles].reverse();
  const targetOpenTime = candles.at(-1).open_time;
  const expected = calculateHarsi(candles).find((row) => row.open_time === targetOpenTime);
  assert.deepEqual(calculateHarsiForCandle(reversed, targetOpenTime), expected);
  assert.deepEqual(reversed.map((candle) => candle.open_time), candles.slice().reverse().map((candle) => candle.open_time));
});

test("HARSI single-candle calculation returns null before Wilder warm-up and for an unavailable target", () => {
  const candles = makeCandles(1);
  assert.equal(calculateHarsiForCandle(candles, candles.at(-1).open_time), null);
  assert.equal(calculateHarsiForCandle(makeCandles(288), "not-a-candle"), null);
});

test("HARSI single-candle calculation requires a target open_time", () => {
  assert.throws(() => calculateHarsiForCandle(makeCandles(288)), /target candle open_time/);
});


test("scalar HA state exactly matches an independent Wilder RSI and HA reference, including warm-up gaps", () => {
  const candles = makeCandles(550);
  for (let index = 0; index < 215; index += 1) {
    const flat = 100;
    candles[index].high_price = flat;
    candles[index].low_price = flat;
    candles[index].close_price = flat;
  }
  const expected = legacyArrayHarsi(candles);
  assert.deepEqual(calculateHarsi(candles), expected);
  const target = candles.at(-1).open_time;
  assert.deepEqual(
    calculateHarsiForCandle(candles, target),
    expected.find((row) => row.open_time === target) ?? null
  );
});


test("2400 candles: full HARSI equals 2323-history plus 77 stateful updates for 10 symbols", () => {
  const symbols = ["BTC_USDT", "ETH_USDT", "SOL_USDT", "XRP_USDT", "DOGE_USDT", "ADA_USDT", "LINK_USDT", "AVAX_USDT", "DOT_USDT", "LTC_USDT"];
  for (const symbol of symbols) {
    const candles = makeCandles(2400, symbol);
    const fullRows = calculateHarsi(candles);
    const incremental = calculateHarsiIncremental(candles.slice(0, 2323), candles.slice(2323));
    const incrementalRows = [...incremental.historyRows, ...incremental.updateRows];
    assert.deepEqual(incrementalRows, fullRows, symbol);
    assert.equal(incremental.updateRows.length, 77, symbol);
    assert.deepEqual(incremental.updateRows.at(-1), fullRows.at(-1), symbol);
  }
});


test("persistable HARSI state: 4800-candle history plus updates exactly matches a full calculation", () => {
  const candles = makeCandles(4877, "STATE_TEST_USDT");
  const fullRows = calculateHarsi(candles);
  const initial = calculateHarsiWithState(candles.slice(0, 4800));
  assert.equal(initial.state.processedCandles, 4800);
  assert.equal(initial.state.calculationVersion, "jayrogers-harsi-wilder-rsi-14-v1");
  const updated = calculateHarsiWithState(candles.slice(4800), initial.state);
  assert.equal(updated.state.processedCandles, 4877);
  assert.deepEqual([...initial.rows, ...updated.rows], fullRows);
});

test("30-candle HARSI state preserves Wilder warm-up and continues at candle 31", () => {
  const candles = makeCandles(31, "THIRTY_CANDLE_USDT");
  const first = calculateHarsiWithState(candles.slice(0, 30));
  assert.equal(first.rows.length, 30 - RSI_LENGTH);
  assert.equal(first.state.processedCandles, 30);
  const next = calculateHarsiWithState(candles.slice(30), first.state);
  assert.equal(next.rows.length, 1);
  assert.equal(next.rows[0].open_time, candles[30].open_time);
  assert.equal(next.state.processedCandles, 31);
  assert.deepEqual([...first.rows, ...next.rows], calculateHarsi(candles));
});

test("persistable HARSI state continues RSI warm-up for a newly listed symbol with short history", () => {
  const candles = makeCandles(260, "NEW_LISTING_USDT");
  const initial = calculateHarsiWithState(candles.slice(0, 120));
  assert.equal(initial.rows.length, 120 - RSI_LENGTH);
  assert.equal(initial.state.processedCandles, 120);
  const next = calculateHarsiWithState(candles.slice(120, 200), initial.state);
  const last = calculateHarsiWithState(candles.slice(200), next.state);
  assert.deepEqual([...initial.rows, ...next.rows, ...last.rows], calculateHarsi(candles));
  assert.equal(last.state.processedCandles, 260);
});

test("persistable HARSI state rejects a calculation-version mismatch", () => {
  const initial = calculateHarsiWithState(makeCandles(250));
  assert.throws(() => calculateHarsiWithState(makeCandles(1), {
    ...initial.state,
    calculationVersion: "old-version"
  }), /incompatible/);
});

test("Min5 HARSI uses Wilder RSI 210 without changing the default RSI 14", () => {
  const candles = makeCandles(2323, "MIN5_RSI210_USDT");
  const rows = calculateHarsi(candles, HARSI_MIN5_RSI_LENGTH);
  const expected = legacyArrayHarsi(candles, HARSI_MIN5_RSI_LENGTH);
  assert.equal(rows.length, 2323 - 210);
  assert.equal(rows[0].open_time, candles[210].open_time);
  assert.equal(rows.at(-1).calculation_version, "jayrogers-harsi-wilder-rsi-210-v2");
  assert.deepEqual(rows, expected);
  assert.equal(calculateHarsi(candles).length, 2323 - 14);
});

test("Min5 RSI 210 incremental calculation matches the full history", () => {
  const candles = makeCandles(2400, "MIN5_INCREMENTAL_USDT");
  const full = calculateHarsi(candles, HARSI_MIN5_RSI_LENGTH);
  const incremental = calculateHarsiIncremental(candles.slice(0, 2323), candles.slice(2323), HARSI_MIN5_RSI_LENGTH);
  assert.deepEqual([...incremental.historyRows, ...incremental.updateRows], full);
});
