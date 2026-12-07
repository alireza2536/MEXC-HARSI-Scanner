const OPEN_SMOOTHING = 1;
export const HARSI_CALCULATION_VERSION = "jayrogers-pine-v5-cumulative-available-history-single-candle-open-seeded";

function createRsiState() {
  return {
    previousValue: null,
    previousAverageGain: null,
    previousAverageLoss: null,
    initialGainTotal: 0,
    initialLossTotal: 0
  };
}

function updateRsiState(state, value, index) {
  // HARSI intentionally requires at least 2 candles: with only the first
  // candle there is no price change, so RSI/HARSI must remain unavailable.
  // The first valid RSI value is calculated from the change at index 1.
  if (index === 0) {
    state.previousValue = value;
    return null;
  }

  const change = value - state.previousValue;
  state.previousValue = value;
  state.initialGainTotal += Math.max(change, 0);
  state.initialLossTotal += Math.max(-change, 0);

  // No fixed RSI period: use every price change available in the history.
  const sampleCount = index;
  state.previousAverageGain = state.initialGainTotal / sampleCount;
  state.previousAverageLoss = state.initialLossTotal / sampleCount;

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
 * Calculates HARSI from all available history. With one candle, its open is
 * the RSI baseline; with multiple candles, normal previous-close changes apply.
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

  // Keep compact cumulative RSI state for close/high/low. This removes
  // three 2323-element RSI arrays and lets HARSI consume each bar immediately.
  const cloneRsiState = (state) => state ? { ...state } : createRsiState();
  const closeState = cloneRsiState(initialState?.closeState);
  const highState = cloneRsiState(initialState?.highState);
  const lowState = cloneRsiState(initialState?.lowState);
  // A single available candle still produces a usable HARSI row: use its open
  // as the baseline for close/high/low RSI changes. Multi-candle history keeps
  // the normal previous-close calculation unchanged.
  const singleCandleBootstrap = ordered.length === 1 && !initialState && indexOffset === 0 && !returnState;
  if (singleCandleBootstrap) {
    const baseline = toFiniteNumber(ordered[0].open_price, "open_price", ordered[0].symbol);
    closeState.previousValue = baseline;
    highState.previousValue = baseline;
    lowState.previousValue = baseline;
  }
  const output = onlyTarget ? null : [];
  let previousCloseRsi = initialState?.previousCloseRsi ?? null;
  let previousHaOpen = initialState?.previousHaOpen ?? null;
  let previousHaClose = initialState?.previousHaClose ?? null;

  for (let index = 0; index < ordered.length; index += 1) {
    const candle = ordered[index];
    const calculationIndex = singleCandleBootstrap ? 1 : index + indexOffset;
    const closeRsiRaw = updateRsiState(
      closeState,
      toFiniteNumber(candle.close_price, "close_price", candle.symbol),
      calculationIndex
    );
    const highRsiRaw = updateRsiState(
      highState,
      toFiniteNumber(candle.high_price, "high_price", candle.symbol),
      calculationIndex
    );
    const lowRsiRaw = updateRsiState(
      lowState,
      toFiniteNumber(candle.low_price, "low_price", candle.symbol),
      calculationIndex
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
  return {
    rows: result.rows,
    state: {
      harsiState: result.state,
      processedCandles: processedCandles + candles.length,
      calculationVersion: HARSI_CALCULATION_VERSION
    }
  };
}
