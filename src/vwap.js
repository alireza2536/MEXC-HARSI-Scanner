function timestampOf(candle){const value=Date.parse(candle?.open_time);return Number.isFinite(value)?value:NaN;}

/** Build a persistable accumulator from the complete set of closed 15m candles. */
export function buildDailyVwapAccumulator(candles, utcDate, expectedCount) {
  if (!Array.isArray(candles)) throw new TypeError("VWAP candles must be an array.");
  let sumPriceVolume = 0, sumVolume = 0, count = 0, previousOpen = null;
  let continuous = true, lastOpenTime = null;
  const dayStart = Date.parse(`${utcDate}T00:00:00.000Z`);
  for (const candle of candles) {
    const open = timestampOf(candle);
    const high = Number(candle?.high_price), low = Number(candle?.low_price);
    const close = Number(candle?.close_price), volume = Number(candle?.volume);
    if (!Number.isFinite(open) || open < dayStart || ![high,low,close,volume].every(Number.isFinite) || volume <= 0) {
      continuous = false; continue;
    }
    if (previousOpen !== null && open - previousOpen !== 900000) continuous = false;
    previousOpen = open;
    lastOpenTime = new Date(open).toISOString();
    sumPriceVolume += ((high + low + close) / 3) * volume;
    sumVolume += volume;
    count += 1;
  }
  const isValid = count === expectedCount && continuous && count > 0 && sumVolume > 0;
  return {
    utc_date: utcDate, sum_price_volume: sumPriceVolume, sum_volume: sumVolume,
    daily_candle_count: count, last_open_time: lastOpenTime,
    is_valid: isValid,
    vwap_daily: sumVolume > 0 ? sumPriceVolume / sumVolume : null
  };
}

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
