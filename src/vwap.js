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
