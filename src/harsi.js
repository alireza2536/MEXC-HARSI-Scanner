export const HARSI_LENGTH = 210;
const OPEN_SMOOTHING = 1;
export const HARSI_CALCULATION_VERSION = "jayrogers-pine-v4-length-210-smoothing-1";

function createRsiState() {
  return {
    previousValue: null,
    previousAverageGain: null,
    previousAverageLoss: null,
    initialGainTotal: 0,
    initialLossTotal: 0
  };
}

function updateRsiState(state, value, index, length) {
  if (index === 0) {
    state.previousValue = value;
    return null;
  }

  const change = value - state.previousValue;
  state.previousValue = value;
  const gain = Math.max(change, 0);
  const loss = Math.max(-change, 0);

  if (index <= length) {
    state.initialGainTotal += gain;
    state.initialLossTotal += loss;
  }
  if (index < length) return null;

  if (index === length) {
    // The first Wilder average uses exactly the initial length changes.
    state.previousAverageGain = state.initialGainTotal / length;
    state.previousAverageLoss = state.initialLossTotal / length;
  } else {
    state.previousAverageGain = (
      (state.previousAverageGain * (length - 1)) + gain
    ) / length;
    state.previousAverageLoss = (
      (state.previousAverageLoss * (length - 1)) + loss
    ) / length;
  }

  if (state.previousAverageGain === 0 && state.previousAverageLoss === 0) {
    return null;
  }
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
 * Reproduces JayRogers' Pine v4 f_rsiHeikinAshi() for the fixed scanner
 * settings: HARSI RSI length 210 and Open Smoothing 1.
 * Inputs must be chronological, closed OHLCV candles.
 */
function calculateHarsiInternal(candles, targetOpenTime = null, onlyTarget = false, assumeChronological = false, initialState = null, indexOffset = 0, returnState = false) {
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

  // Keep only rolling Wilder RSI state for close/high/low. This removes
  // three 2323-element RSI arrays and lets HARSI consume each bar immediately.
  const cloneRsiState = (state) => state ? { ...state } : createRsiState();
  const closeState = cloneRsiState(initialState?.closeState);
  const highState = cloneRsiState(initialState?.highState);
  const lowState = cloneRsiState(initialState?.lowState);
  const output = onlyTarget ? null : [];
  let previousCloseRsi = initialState?.previousCloseRsi ?? null;
  let previousHaOpen = initialState?.previousHaOpen ?? null;
  let previousHaClose = initialState?.previousHaClose ?? null;

  for (let index = 0; index < ordered.length; index += 1) {
    const candle = ordered[index];
    const closeRsiRaw = updateRsiState(
      closeState,
      toFiniteNumber(candle.close_price, "close_price", candle.symbol),
      index + indexOffset,
      HARSI_LENGTH
    );
    const highRsiRaw = updateRsiState(
      highState,
      toFiniteNumber(candle.high_price, "high_price", candle.symbol),
      index + indexOffset,
      HARSI_LENGTH
    );
    const lowRsiRaw = updateRsiState(
      lowState,
      toFiniteNumber(candle.low_price, "low_price", candle.symbol),
      index + indexOffset,
      HARSI_LENGTH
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
      calculation_version: HARSI_CALCULATION_VERSION
    };
    if (onlyTarget) {
      if (row.open_time === targetOpenTime) return row;
    } else {
      output.push(row);
    }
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

/**
 * Calculate HARSI in two stages while carrying Wilder RSI and Heikin-Ashi
 * state across the history/update boundary. This is equivalent to processing
 * the complete chronological candle series in one pass.
 */
export function calculateHarsiIncremental(historyCandles, updateCandles) {
  if (!Array.isArray(historyCandles) || !Array.isArray(updateCandles)) {
    throw new TypeError("History and update candles must be arrays.");
  }
  const history = calculateHarsiInternal(historyCandles, null, false, false, null, 0, true);
  const updates = calculateHarsiInternal(
    updateCandles, null, false, true, history.state, historyCandles.length, false
  );
  return { historyRows: history.rows, updateRows: updates };
}


/**
 * Calculate a chronological candle batch and return the compact state needed
 * to continue HARSI later without retaining the historical candles.
 *
 * The state includes processedCandles so short histories can continue their
 * RSI warm-up correctly across later update batches.
 */
export function calculateHarsiWithState(candles, previousState = null) {
  if (!Array.isArray(candles)) {
    throw new TypeError("Candles must be an array.");
  }
  if (previousState !== null && (
    previousState.calculationVersion !== HARSI_CALCULATION_VERSION
    || !Number.isSafeInteger(previousState.processedCandles)
    || previousState.processedCandles < 0
  )) {
    throw new Error("Stored HARSI state is incompatible with the current calculation version.");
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
          calculationVersion: HARSI_CALCULATION_VERSION
        }
    };
  }

  const result = calculateHarsiInternal(
    candles,
    null,
    false,
    true,
    initialState,
    processedCandles,
    true
  );
  const totalProcessedCandles = processedCandles + candles.length;
  const harsiState = result.state;

  // Once candle index HARSI_LENGTH has been processed, Wilder's initial
  // gain/loss totals are never read again. Omit those six warm-up-only
  // fields from the persisted state; retain them for short/new listings
  // until the first RSI value has actually been initialized.
  if (totalProcessedCandles >= HARSI_LENGTH + 1) {
    for (const key of ["closeState", "highState", "lowState"]) {
      delete harsiState[key].initialGainTotal;
      delete harsiState[key].initialLossTotal;
    }
  }

  return {
    rows: result.rows,
    state: {
      harsiState,
      processedCandles: totalProcessedCandles,
      calculationVersion: HARSI_CALCULATION_VERSION
    }
  };
}
