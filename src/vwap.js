function timestampOf(candle){const value=Date.parse(candle?.open_time);return Number.isFinite(value)?value:NaN;}
function weightedVwap(candles){let priceVolume=0,totalVolume=0;for(const candle of candles){const high=Number(candle.high_price),low=Number(candle.low_price),close=Number(candle.close_price),volume=Number(candle.volume);if(![high,low,close,volume].every(Number.isFinite)||volume<=0)continue;priceVolume+=((high+low+close)/3)*volume;totalVolume+=volume;}return totalVolume>0?priceVolume/totalVolume:null;}
/** UTC-session VWAP using typical price (H + L + C) / 3 weighted by volume. */
export function calculateDailyVwap(candles,nowMs=Date.now()){
 if(!Array.isArray(candles))throw new TypeError("VWAP candles must be an array.");
 if(!Number.isFinite(nowMs))throw new TypeError("VWAP calculation time must be a finite timestamp.");
 const utcDayStart=new Date(nowMs);utcDayStart.setUTCHours(0,0,0,0);
 const dayStartMs=utcDayStart.getTime();
 let priceVolume=0,totalVolume=0,dailyCandleCount=0;
 for(const candle of candles){
  const timestamp=timestampOf(candle);
  if(!Number.isFinite(timestamp)||timestamp<dayStartMs||timestamp>nowMs)continue;
  dailyCandleCount+=1;
  const high=Number(candle.high_price),low=Number(candle.low_price),close=Number(candle.close_price),volume=Number(candle.volume);
  if(![high,low,close,volume].every(Number.isFinite)||volume<=0)continue;
  priceVolume+=((high+low+close)/3)*volume;
  totalVolume+=volume;
 }
 return {vwap_daily:totalVolume>0?priceVolume/totalVolume:null,daily_candle_count:dailyCandleCount};
}

/**
 * Calculate the daily VWAP rows only after the caller has collected all
 * symbols' closed 15m candles. This keeps network work out of the VWAP phase.
 */
export function calculateDailyVwapBatch(symbolCandles, nowMs = Date.now()) {
 if (!Array.isArray(symbolCandles)) throw new TypeError("VWAP batch must be an array.");
 if (!Number.isFinite(nowMs)) throw new TypeError("VWAP calculation time must be a finite timestamp.");
 const utcDayStart = new Date(nowMs);
 utcDayStart.setUTCHours(0, 0, 0, 0);
 const dayStartMs = utcDayStart.getTime();
 const utcDate = utcDayStart.toISOString().slice(0, 10);
 const intervalMs = 900000;
 const lastClosedOpenMs = Math.floor(nowMs / intervalMs) * intervalMs - intervalMs;
 const expectedCount = lastClosedOpenMs < dayStartMs
  ? 0
  : Math.floor((lastClosedOpenMs - dayStartMs) / intervalMs) + 1;
 return symbolCandles.map(({ symbol, candles }) => {
  if (typeof symbol !== "string" || !symbol) throw new TypeError("A symbol is required for daily VWAP.");
  if (!Array.isArray(candles)) throw new TypeError("Daily VWAP candles must be an array.");
  const occupiedSlots = new Array(expectedCount).fill(false);
  let complete = candles.length === expectedCount;
  for (const candle of candles) {
   const timestamp = timestampOf(candle);
   if (!Number.isFinite(timestamp) || timestamp < dayStartMs || timestamp > lastClosedOpenMs) {
    complete = false;
    continue;
   }
   const offset = timestamp - dayStartMs;
   if (offset % intervalMs !== 0) {
    complete = false;
    continue;
   }
   const slot = offset / intervalMs;
   if (slot < 0 || slot >= expectedCount || occupiedSlots[slot]) {
    complete = false;
    continue;
   }
   occupiedSlots[slot] = true;
   const high = Number(candle.high_price), low = Number(candle.low_price);
   const close = Number(candle.close_price), volume = Number(candle.volume);
   if (![high, low, close, volume].every(Number.isFinite)
       || high < low || volume < 0) complete = false;
  }
  if (occupiedSlots.some((occupied) => !occupied)) complete = false;
  const result = calculateDailyVwap(candles, nowMs);
  return {
   symbol,
   utc_date: utcDate,
   vwap_daily: complete ? result.vwap_daily : null,
   daily_candle_count: result.daily_candle_count
  };
 });
}

/** Validate values shared by VWAP crossing predicates. */
function validCrossValues(previousClose, currentClose, vwap) {
 const validInput = (value) => value !== null && value !== undefined
  && !(typeof value === "string" && value.trim() === "");
 if (![previousClose, currentClose, vwap].every(validInput)) return null;
 const values=[Number(previousClose),Number(currentClose),Number(vwap)];
 return values.every(Number.isFinite)?values:null;
}

/** True only when the previous candle was at/below VWAP and the current candle is above it. */
export function isCrossUp(previousClose, currentClose, vwap) {
 const values=validCrossValues(previousClose,currentClose,vwap);
 return values!==null&&values[0]<=values[2]&&values[1]>values[2];
}

/** True only when the previous candle was at/above VWAP and the current candle is below it. */
export function isCrossDown(previousClose, currentClose, vwap) {
 const values=validCrossValues(previousClose,currentClose,vwap);
 return values!==null&&values[0]>=values[2]&&values[1]<values[2];
}

/**
 * Build two overlapping rolling 4-hour candles from exactly eight consecutive
 * 1-hour candles. The input may be in either order; output is oldest first.
 */
function isValidAggregationPrice(value) {
  return value !== null && value !== undefined
    && !(typeof value === "string" && value.trim() === "")
    && Number.isFinite(Number(value));
}

function isAscendingByOpenTime(candles) {
  let previousTimestamp = -Infinity;
  for (const candle of candles) {
    const timestamp = timestampOf(candle);
    if (!Number.isFinite(timestamp) || timestamp < previousTimestamp) return false;
    previousTimestamp = timestamp;
  }
  return true;
}

export function aggregateRollingFourHourCandles(candles) {
  if (!Array.isArray(candles) || candles.length !== 8) return [];
  // The scanner already supplies chronological history. Avoid allocating and
  // sorting a copy on that hot path, while retaining the unsorted-input fallback.
  const ordered = isAscendingByOpenTime(candles)
    ? candles
    : [...candles].sort((a, b) => timestampOf(a) - timestampOf(b));
  let previousTimestamp = NaN;
  for (let index = 0; index < ordered.length; index += 1) {
    const timestamp = timestampOf(ordered[index]);
    if (!Number.isFinite(timestamp)) return [];
    if (index > 0 && timestamp - previousTimestamp !== 3600000) return [];
    previousTimestamp = timestamp;
  }

  const aggregate = (startIndex) => {
    const first = ordered[startIndex];
    const last = ordered[startIndex + 3];
    let highest = -Infinity;
    let lowest = Infinity;
    let totalVolume = 0;
    let totalAmount = 0;

    for (let offset = 0; offset < 4; offset += 1) {
      const candle = ordered[startIndex + offset];
      const open = candle?.open_price;
      const high = candle?.high_price;
      const low = candle?.low_price;
      const close = candle?.close_price;
      if (!isValidAggregationPrice(open)
          || !isValidAggregationPrice(high)
          || !isValidAggregationPrice(low)
          || !isValidAggregationPrice(close)) return null;

      const numericHigh = Number(high);
      const numericLow = Number(low);
      const volume = Number(candle.volume ?? 0);
      const amount = Number(candle.amount ?? 0);
      if (!Number.isFinite(volume) || !Number.isFinite(amount)) return null;

      if (numericHigh > highest) highest = numericHigh;
      if (numericLow < lowest) lowest = numericLow;
      totalVolume += volume;
      totalAmount += amount;
    }

    return {
      symbol: first.symbol,
      open_time: first.open_time,
      close_time: last.close_time,
      open_price: Number(first.open_price),
      high_price: highest,
      low_price: lowest,
      close_price: Number(last.close_price),
      volume: totalVolume,
      amount: totalAmount
    };
  };

  const first = aggregate(0);
  const second = aggregate(4);
  return first && second ? [first, second] : [];
}
