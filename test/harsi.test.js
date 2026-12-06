import test from "node:test";
import assert from "node:assert/strict";
import { calculateHarsi, calculateHarsiForCandle, calculateHarsiForOrderedCandle, calculateHarsiIncremental, calculateHarsiWithState } from "../src/harsi.js";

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

function referenceRsiValues(values, length) {
  const result = Array(values.length).fill(null);
  let averageGain = null;
  let averageLoss = null;
  let gainTotal = 0;
  let lossTotal = 0;
  for (let index = 1; index < values.length; index += 1) {
    const change = values[index] - values[index - 1];
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);
    if (index <= length) {
      gainTotal += gain;
      lossTotal += loss;
      averageGain = gainTotal / index;
      averageLoss = lossTotal / index;
    } else {
      averageGain = ((averageGain * (length - 1)) + gain) / length;
      averageLoss = ((averageLoss * (length - 1)) + loss) / length;
    }
    if (averageGain === 0 && averageLoss === 0) result[index] = null;
    else if (averageLoss === 0) result[index] = 100;
    else if (averageGain === 0) result[index] = 0;
    else result[index] = 100 - (100 / (1 + averageGain / averageLoss));
  }
  return result;
}

// Independent copy of the pre-optimization array-based HA recurrence.
function legacyArrayHarsi(candles) {
  const closeRsi = referenceRsiValues(candles.map((c) => c.close_price), 210)
    .map((value) => value === null ? null : value - 50);
  const highRsi = referenceRsiValues(candles.map((c) => c.high_price), 210)
    .map((value) => value === null ? null : value - 50);
  const lowRsi = referenceRsiValues(candles.map((c) => c.low_price), 210)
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
      calculation_version: "jayrogers-pine-v5-length-210-available-seed-smoothing-1"
    });
  }
  return rows;
}

test("HARSI calculates from available history while keeping RSI length fixed at 210", () => {
  const shortRows = calculateHarsi(makeCandles(80));
  assert.equal(shortRows.length, 79);
  assert.ok(Number.isFinite(shortRows.at(-1).ha_close));

  const rows = calculateHarsi(makeCandles(288));
  assert.equal(rows.length, 287);
  assert.equal(rows[0].symbol, "TEST_USDT");
  assert.equal(rows[0].scan_match, null);
  assert.equal(rows[0].calculation_version, "jayrogers-pine-v5-length-210-available-seed-smoothing-1");
});

test("RSI open follows the previous close RSI with Pine nz fallback on the first valid bar", () => {
  const rows = calculateHarsi(makeCandles(288));
  assert.equal(rows.length, 287);

  // The first valid RSI bar falls back to its own close RSI via nz(closeRSI[1], closeRSI).
  assert.ok(Math.abs(rows[0].rsi_open - rows[0].rsi_close) < 1e-10);

  // Every subsequent HARSI open RSI is the preceding candle's close RSI.
  assert.ok(Math.abs(rows[1].rsi_open - rows[0].rsi_close) < 1e-10);
  assert.ok(Math.abs(rows[2].rsi_open - rows[1].rsi_close) < 1e-10);
});
test("HARSI outputs finite RSI and Heikin Ashi values from available candles", () => {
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

test("HARSI does not wait for 210 candles before returning rows", () => {
  assert.equal(calculateHarsi(makeCandles(2)).length, 1);
  assert.equal(calculateHarsi(makeCandles(80)).length, 79);
  assert.equal(calculateHarsi(makeCandles(210)).length, 209);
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
    originalOrder.slice(0, originalOrder.length - 1).reverse()
  );
  assert.deepEqual(shuffled.map((candle) => candle.open_time), originalOrder);
});


test("HARSI single-candle calculation exactly matches the full series result", () => {
  for (const count of [2, 80, 120, 211, 212, 288, 500, 550]) {
    const candles = makeCandles(count);
    const fullRows = calculateHarsi(candles);
    const targetOpenTime = candles.at(-1).open_time;
    const expected = fullRows.find((row) => row.open_time === targetOpenTime);
    assert.deepEqual(calculateHarsiForCandle(candles, targetOpenTime), expected);
  }
});

test("scanner chronological fast path exactly matches the defensive single-candle calculation", () => {
  for (const count of [2, 80, 120, 211, 212, 288, 500, 550]) {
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

test("HARSI single-candle calculation returns null for an unavailable target candle", () => {
  const candles = makeCandles(1);
  assert.equal(calculateHarsiForCandle(candles, candles.at(-1).open_time), null);
  assert.equal(calculateHarsiForCandle(makeCandles(288), "not-a-candle"), null);
});

test("HARSI single-candle calculation requires a target open_time", () => {
  assert.throws(() => calculateHarsiForCandle(makeCandles(288)), /target candle open_time/);
});


test("scalar HA state exactly preserves the legacy array recurrence, including invalid RSI gaps", () => {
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
  assert.equal(initial.state.calculationVersion, "jayrogers-pine-v5-length-210-available-seed-smoothing-1");
  const updated = calculateHarsiWithState(candles.slice(4800), initial.state);
  assert.equal(updated.state.processedCandles, 4877);
  assert.deepEqual([...initial.rows, ...updated.rows], fullRows);
});

test("persisted HARSI state drops six initial seed totals after 210 changes", () => {
  const candles = makeCandles(260, "COMPACT_STATE_USDT");
  const firstPart = calculateHarsiWithState(candles.slice(0, 210));
  for (const key of ["closeState", "highState", "lowState"]) {
    assert.ok("initialGainTotal" in firstPart.state.harsiState[key]);
    assert.ok("initialLossTotal" in firstPart.state.harsiState[key]);
  }

  const initialized = calculateHarsiWithState(candles.slice(210, 211), firstPart.state);
  const state = initialized.state.harsiState;
  for (const key of ["closeState", "highState", "lowState"]) {
    assert.ok(!("initialGainTotal" in state[key]));
    assert.ok(!("initialLossTotal" in state[key]));
  }
  assert.equal(
    Object.values(state).reduce((sum, value) =>
      sum + (value && typeof value === "object" ? Object.keys(value).length : 1), 0),
    12
  );

  const continued = calculateHarsiWithState(candles.slice(211), initialized.state);
  assert.deepEqual(
    [...firstPart.rows, ...initialized.rows, ...continued.rows],
    calculateHarsi(candles)
  );
});

test("persistable HARSI state continues short-history RSI seed consistently across updates", () => {
  const candles = makeCandles(260, "NEW_LISTING_USDT");
  const initial = calculateHarsiWithState(candles.slice(0, 120));
  assert.equal(initial.rows.length, 119);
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
