export const HARSI_LENGTH = 200;
const OPEN_SMOOTHING = 1;
const CALCULATION_VERSION = "jayrogers-pine-v4-length-200-smoothing-1";

function rsiValuesFromCandles(candles, field, length) {
  const result = Array(candles.length).fill(null);
  let previousAverageGain = null;
  let previousAverageLoss = null;
  if (candles.length === 0) return result;

  let previousValue = toFiniteNumber(
    candles[0][field], field, candles[0].symbol
  );
  for (let index = 1; index < candles.length; index += 1) {
    const currentValue = toFiniteNumber(
      candles[index][field], field, candles[index].symbol
    );
    const change = currentValue - previousValue;
    previousValue = currentValue;
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);

    if (index < length) continue;

    if (index === length) {
      let gainTotal = 0;
      let lossTotal = 0;
      // Preserve Wilder's initial average over exactly length changes.
      // Values are read directly from candles instead of a temporary array.
      let priorValue = toFiniteNumber(
        candles[index - length][field], field, candles[index - length].symbol
      );
      for (let offset = index - length + 1; offset <= index; offset += 1) {
        const value = toFiniteNumber(
          candles[offset][field], field, candles[offset].symbol
        );
        const delta = value - priorValue;
        gainTotal += Math.max(delta, 0);
        lossTotal += Math.max(-delta, 0);
        priorValue = value;
      }
      previousAverageGain = gainTotal / length;
      previousAverageLoss = lossTotal / length;
    } else {
      previousAverageGain = ((previousAverageGain * (length - 1)) + gain) / length;
      previousAverageLoss = ((previousAverageLoss * (length - 1)) + loss) / length;
    }

    if (previousAverageGain === 0 && previousAverageLoss === 0) {
      result[index] = null;
    } else if (previousAverageLoss === 0) {
      result[index] = 100;
    } else if (previousAverageGain === 0) {
      result[index] = 0;
    } else {
      const relativeStrength = previousAverageGain / previousAverageLoss;
      result[index] = 100 - (100 / (1 + relativeStrength));
    }
  }

  return result;
}

function toFiniteNumber(value, field, symbol) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new Error(`Invalid ${field} for ${symbol}`);
  }
  return number;
}

/**
 * Reproduces JayRogers' Pine v4 f_rsiHeikinAshi() for the fixed scanner
 * settings: HARSI RSI length 200 and Open Smoothing 1.
 * Inputs must be chronological, closed OHLCV candles.
 */
function calculateHarsiInternal(candles, targetOpenTime = null, onlyTarget = false, assumeChronological = false) {
  if (!Array.isArray(candles)) throw new TypeError("Candles must be an array.");

  // The scanner may skip this check only after getConsecutiveCandleTail
  // has verified valid, strictly chronological candles. Public entry points
  // retain the defensive ordering behavior for arbitrary caller input.
  let ordered = candles;
  if (!assumeChronological) {
    let previousOpenTime = ordered.length > 0
      ? Date.parse(ordered[0].open_time)
      : 0;
    for (let index = 1; index < ordered.length; index += 1) {
      const currentOpenTime = Date.parse(ordered[index].open_time);
      if (currentOpenTime < previousOpenTime) {
        ordered = [...candles].sort(
          (left, right) => Date.parse(left.open_time) - Date.parse(right.open_time)
        );
        break;
      }
      previousOpenTime = currentOpenTime;
    }
  }
  if (ordered.length === 0) return [];

  // Read OHLC values directly while calculating each RSI series. This avoids
  // allocating three intermediate price arrays for every scanned symbol.
  const closeRsiValues = rsiValuesFromCandles(ordered, "close_price", HARSI_LENGTH);
  const highRsiValues = rsiValuesFromCandles(ordered, "high_price", HARSI_LENGTH);
  const lowRsiValues = rsiValuesFromCandles(ordered, "low_price", HARSI_LENGTH);

  const output = onlyTarget ? null : [];
  // OPEN_SMOOTHING is fixed at 1, so only the immediately previous HA values
  // are needed. Reset both on an invalid RSI bar, matching the old null arrays.
  let previousHaOpen = null;
  let previousHaClose = null;

  for (let index = 0; index < ordered.length; index += 1) {
    if (
      highRsiValues[index] === null ||
      lowRsiValues[index] === null ||
      closeRsiValues[index] === null
    ) {
      previousHaOpen = null;
      previousHaClose = null;
      continue;
    }

    // Pine: nz(_closeRSI[1], _closeRSI) — use current close RSI on the first valid bar.
    const closeRsiRaw = closeRsiValues[index];
    const openRsiRaw = index > 0 && closeRsiValues[index - 1] !== null
      ? closeRsiValues[index - 1]
      : closeRsiRaw;
    const highRsiRaw = highRsiValues[index];
    const lowRsiRaw = lowRsiValues[index];
    const openRsi = openRsiRaw - 50;
    const highRsiValue = Math.max(highRsiRaw, lowRsiRaw) - 50;
    const lowRsiValue = Math.min(highRsiRaw, lowRsiRaw) - 50;
    const closeRsi = closeRsiRaw - 50;
    const closeValue = (openRsi + highRsiValue + lowRsiValue + closeRsi) / 4;

    let openValue;
    if (previousHaOpen === null) {
      openValue = (openRsi + closeRsi) / 2;
    } else {
      openValue = (
        (previousHaOpen * OPEN_SMOOTHING) + previousHaClose
      ) / (OPEN_SMOOTHING + 1);
    }

    const highValue = Math.max(highRsiValue, openValue, closeValue);
    const lowValue = Math.min(lowRsiValue, openValue, closeValue);

    previousHaOpen = openValue;
    previousHaClose = closeValue;

    const row = {
      symbol: ordered[index].symbol,
      open_time: ordered[index].open_time,
      close_time: ordered[index].close_time,
      rsi_open: openRsi,
      rsi_high: highRsiValue,
      rsi_low: lowRsiValue,
      rsi_close: closeRsi,
      ha_open: openValue,
      ha_high: highValue,
      ha_low: lowValue,
      ha_close: closeValue,
      scan_match: null,
      calculation_version: CALCULATION_VERSION
    };
    if (onlyTarget) {
      if (row.open_time === targetOpenTime) return row;
    } else {
      output.push(row);
    }
  }

  return output;
}

export function calculateHarsi(candles) {
  return calculateHarsiInternal(candles);
}

/**
 * Calculates the same HARSI series as calculateHarsi, but materializes only
 * the requested candle row. Historical RSI and Heikin Ashi state are still
 * processed in order so the returned values remain identical.
 */
export function calculateHarsiForCandle(candles, targetOpenTime) {
  if (typeof targetOpenTime !== "string" || targetOpenTime.length === 0) {
    throw new TypeError("A target candle open_time is required.");
  }
  return calculateHarsiInternal(candles, targetOpenTime, true);
}


/**
 * Scanner-only fast path. The caller must pass history already validated by
 * getConsecutiveCandleTail; arbitrary input should use calculateHarsiForCandle.
 */
export function calculateHarsiForOrderedCandle(candles, targetOpenTime) {
  if (typeof targetOpenTime !== "string" || targetOpenTime.length === 0) {
    throw new TypeError("A target candle open_time is required.");
  }
  return calculateHarsiInternal(candles, targetOpenTime, true, true);
}
