const OPEN_SMOOTHING = 1;
// JayRogers' HARSI candle RSI defaults to length 14. RSI averages use
// Wilder's RMA: an SMA seed over the first 14 changes, then alpha = 1 / 14.
export const HARSI_RSI_LENGTH = 14;
export const HARSI_MIN5_RSI_LENGTH = 210;
export function getHarsiCalculationVersion(rsiLength = HARSI_RSI_LENGTH) {
  return `jayrogers-harsi-wilder-rsi-${rsiLength}-${rsiLength === HARSI_MIN5_RSI_LENGTH ? "v2" : "v1"}`;
}

function createRsiState() {
  return {
    previousValue: null,
    previousAverageGain: null,
    previousAverageLoss: null,
    changeCount: 0,
    initialGainTotal: 0,
    initialLossTotal: 0
  };
}

function updateRsiState(state, value, rsiLength = HARSI_RSI_LENGTH) {
  if (state.previousValue === null) {
    state.previousValue = value;
    return null;
  }

  const change = value - state.previousValue;
  state.previousValue = value;
  const gain = Math.max(change, 0);
  const loss = Math.max(-change, 0);
  state.changeCount += 1;

  // Wilder RSI is unavailable until a complete period is available.
  // Seed the RMA with the arithmetic mean of the first N changes.
  if (state.changeCount <= rsiLength) {
    state.initialGainTotal += gain;
    state.initialLossTotal += loss;
    if (state.changeCount < rsiLength) return null;
    state.previousAverageGain = state.initialGainTotal / rsiLength;
    state.previousAverageLoss = state.initialLossTotal / rsiLength;
  } else {
    // Wilder smoothing (RMA), not a cumulative/simple moving average.
    const period = rsiLength;
    state.previousAverageGain = (
      state.previousAverageGain * (period - 1) + gain
    ) / period;
    state.previousAverageLoss = (
      state.previousAverageLoss * (period - 1) + loss
    ) / period;
  }

  if (state.previousAverageGain === 0 && state.previousAverageLoss === 0) return 50;
  if (state.previousAverageLoss === 0) return 100;
  if (state.previousAverageGain === 0) return 0;

  const relativeStrength = state.previousAverageGain / state.previousAverageLoss;
  return 100 - (100 / (1 + relativeStrength));
}

function toFiniteNumber(value, field, symbol) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new Error(`Invalid ${field} for ${symbol}`);
  }
  return number;
}

/**
 * Calculates HARSI from all available history. Wilder RSI becomes available
 * only after 14 price changes (15 candles); shorter histories return no rows.
 */
function calculateHarsiInternal(candles, assumeChronological = false, initialState = null, returnState = false, rsiLength = HARSI_RSI_LENGTH) {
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

  // Keep compact Wilder RSI state for close/high/low. This removes
  // three full-length RSI arrays and lets HARSI consume each bar immediately.
  const cloneRsiState = (state) => state ? { ...state } : createRsiState();
  const closeState = cloneRsiState(initialState?.closeState);
  const highState = cloneRsiState(initialState?.highState);
  const lowState = cloneRsiState(initialState?.lowState);

  const output = [];
  let previousCloseRsi = initialState?.previousCloseRsi ?? null;
  let previousHaOpen = initialState?.previousHaOpen ?? null;
  let previousHaClose = initialState?.previousHaClose ?? null;

  for (let index = 0; index < ordered.length; index += 1) {
    const candle = ordered[index];
    const closeRsiRaw = updateRsiState(
      closeState,
      toFiniteNumber(candle.close_price, "close_price", candle.symbol), rsiLength
    );
    const highRsiRaw = updateRsiState(
      highState,
      toFiniteNumber(candle.high_price, "high_price", candle.symbol), rsiLength
    );
    const lowRsiRaw = updateRsiState(
      lowState,
      toFiniteNumber(candle.low_price, "low_price", candle.symbol), rsiLength
    );

    if (closeRsiRaw === null || highRsiRaw === null || lowRsiRaw === null) {
      previousCloseRsi = closeRsiRaw;
      previousHaOpen = null;
      previousHaClose = null;
      continue;
    }

    // Pine: nz(_closeRSI[1], _closeRSI) — use current close RSI on the first valid bar.
    const openRsiRaw = previousCloseRsi === null
      ? closeRsiRaw
      : previousCloseRsi;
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
      symbol: candle.symbol,
      open_time: candle.open_time,
      close_time: candle.close_time,
      rsi_open: openRsi,
      rsi_high: highRsiValue,
      rsi_low: lowRsiValue,
      rsi_close: closeRsi,
      ha_open: openValue,
      ha_high: highValue,
      ha_low: lowValue,
      ha_close: closeValue,
      scan_match: null,
      calculation_version: getHarsiCalculationVersion(rsiLength)
    };
    output.push(row);
    previousCloseRsi = closeRsiRaw;
  }

  if (returnState) {
    return {
      rows: output,
      state: {
        closeState: { ...closeState },
        highState: { ...highState },
        lowState: { ...lowState },
        previousCloseRsi,
        previousHaOpen,
        previousHaClose
      }
    };
  }
  return output;
}

export function calculateHarsi(candles, rsiLength = HARSI_RSI_LENGTH) {
  return calculateHarsiInternal(candles, false, null, false, rsiLength);
}

/**
 * Calculate a chronological candle batch and return the compact state needed
 * to continue HARSI later without retaining the historical candles.
 *
 * The state includes processedCandles so short histories can continue their
 * RSI warm-up correctly across later update batches.
 */
export function isValidHarsiCalculationState(state, rsiLength = HARSI_RSI_LENGTH) {
  if (!Number.isSafeInteger(rsiLength) || rsiLength < 1
      || !state || typeof state !== "object" || Array.isArray(state)
      || state.calculationVersion !== getHarsiCalculationVersion(rsiLength)
      || !Number.isSafeInteger(state.processedCandles) || state.processedCandles < 0) return false;
  if (state.processedCandles === 0) return state.harsiState === null;
  const harsiState = state.harsiState;
  if (!harsiState || typeof harsiState !== "object" || Array.isArray(harsiState)) return false;
  for (const key of ["closeState", "highState", "lowState"]) {
    const rsiState = harsiState[key];
    if (!rsiState || typeof rsiState !== "object" || Array.isArray(rsiState)
        || !Number.isFinite(rsiState.previousValue)
        || !Number.isSafeInteger(rsiState.changeCount)
        || rsiState.changeCount !== state.processedCandles - 1
        || !Number.isFinite(rsiState.initialGainTotal) || rsiState.initialGainTotal < 0
        || !Number.isFinite(rsiState.initialLossTotal) || rsiState.initialLossTotal < 0) return false;
    if (rsiState.changeCount >= rsiLength) {
      if (!Number.isFinite(rsiState.previousAverageGain) || rsiState.previousAverageGain < 0
          || !Number.isFinite(rsiState.previousAverageLoss) || rsiState.previousAverageLoss < 0) return false;
    } else if (rsiState.previousAverageGain !== null || rsiState.previousAverageLoss !== null) return false;
  }
  if (state.processedCandles > rsiLength) {
    return Number.isFinite(harsiState.previousCloseRsi)
      && harsiState.previousCloseRsi >= 0 && harsiState.previousCloseRsi <= 100
      && Number.isFinite(harsiState.previousHaOpen)
      && Number.isFinite(harsiState.previousHaClose);
  }
  return harsiState.previousCloseRsi === null
    && harsiState.previousHaOpen === null && harsiState.previousHaClose === null;
}

export function calculateHarsiWithState(candles, previousState = null, rsiLength = HARSI_RSI_LENGTH) {
  if (!Array.isArray(candles)) {
    throw new TypeError("Candles must be an array.");
  }
  if (previousState !== null && !isValidHarsiCalculationState(previousState, rsiLength)) {
    throw new Error("Stored HARSI state is invalid or incompatible with the current calculation version.");
  }

  const processedCandles = previousState?.processedCandles || 0;
  const initialState = previousState
    ? previousState.harsiState
    : null;
  if (previousState && processedCandles > 0 && (!initialState || typeof initialState !== "object")) {
    throw new TypeError("Stored HARSI calculation state is missing.");
  }

  if (candles.length === 0) {
    return {
      rows: [],
      state: previousState
        ? { ...previousState }
        : {
          harsiState: null,
          processedCandles: 0,
          calculationVersion: getHarsiCalculationVersion(rsiLength)
        }
    };
  }

  const result = calculateHarsiInternal(
    candles,
    true,
    initialState,
    true,
    rsiLength
  );
  return {
    rows: result.rows,
    state: {
      harsiState: result.state,
      processedCandles: processedCandles + candles.length,
      calculationVersion: getHarsiCalculationVersion(rsiLength)
    }
  };
}
