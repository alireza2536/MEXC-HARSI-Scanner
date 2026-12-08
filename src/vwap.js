function timestampOf(candle){const value=Date.parse(candle?.open_time);return Number.isFinite(value)?value:NaN;}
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

