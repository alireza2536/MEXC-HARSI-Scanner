import test from "node:test";
import assert from "node:assert/strict";
import { runLocalHarsiScan, getSharedDailyVwap } from "../src/local-scanner.js";

function candles(symbol, timeframe, endOpenSeconds, count) {
  const interval = ({Min5:300,Min15:900,Min60:3600,Min240:14400})[timeframe];
  return Array.from({length:count},(_,index)=>{
    const open = endOpenSeconds - (count - index - 1) * interval;
    const close = 100 + index * 0.1;
    return {
      symbol, open_time:new Date(open*1000).toISOString(),
      close_time:new Date((open+interval)*1000).toISOString(),
      open_price:close-0.1, high_price:close+1, low_price:close-1,
      close_price:close, volume:10, amount:close*10
    };
  });
}

test("scanner calculates complete available history in RAM and persists up to the latest eighteen valid HARSI rows", async () => {
  const symbol = "RAM_SCAN_USDT";
  const timeframe = "Min5";
  const nowMs = Date.parse("2026-12-01T12:05:00.000Z");
  const currentOpen = Math.floor(nowMs / 1000 / 300) * 300;
  const closed = candles(symbol, timeframe, currentOpen - 300, 2323);
  const requestedRanges = [];
  const writes = [];
  const priceWrites = [];
  const store = {
    async initialize() {},
    async persistHarsiRamBatch(items) { writes.push(...items); },
    async persistPriceFilterCandles(items) { priceWrites.push(...items); }
  };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{symbol,lastPrice:3}]; },
    async getCandles(requestedSymbol, requestedTimeframe, start, end) {
      requestedRanges.push({requestedSymbol,requestedTimeframe,start,end});
      return closed.filter((candle) => {
        const open = Date.parse(candle.open_time) / 1000;
        return open >= start && open <= end;
      });
    }
  };
  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice:30, nowMs, timeframe,
    eligibleContracts:[{symbol,lastPrice:3}],
    workerCount:1,minWorkerCount:1,maxWorkerCount:1
  });
  assert.equal(summary.updatedContracts,1);
  assert.equal(summary.failedContracts,0);
  const historyStart = currentOpen - 300 - (2323 - 1) * 300;
  assert.equal(requestedRanges.length, 2);
  assert.deepEqual(requestedRanges.map((range) => [range.start, range.end]), [
    [historyStart, historyStart + (2000 - 1) * 300],
    [historyStart + 2000 * 300, currentOpen - 300]
  ]);
  assert.equal(writes.length,1);
  assert.equal(writes[0].rows.length,18);
  assert.equal(writes[0].rows.at(-1).open_time,closed.at(-1).open_time);
  assert.equal(writes[0].rows.at(-1).calculation_version, "jayrogers-harsi-wilder-rsi-210-v1");
  assert.equal(priceWrites.length,1,"5m persists its two latest candles for the price-cross filter");
  assert.equal(priceWrites[0].timeframe,"Min5");
  assert.equal(priceWrites[0].candles.length,2);
  assert.equal(summary.results[0].haClose,writes[0].rows.at(-1).ha_close);
});

test("Min15 builds and persists shared daily VWAP separately from HARSI RAM results", async () => {
  const symbol = "VWAP_RAM_USDT";
  const timeframe = "Min15";
  const nowMs = Date.parse("2026-12-02T03:05:00.000Z");
  const currentOpen = Math.floor(nowMs/1000/900)*900;
  const history = candles(symbol,timeframe,currentOpen-900,20);
  const harsiWrites = [];
  const vwapWrites = [];
  const priceWrites = [];
  const store = {
    async initialize(){},
    async persistHarsiRamBatch(items){harsiWrites.push(...items);},
    async persistPriceFilterCandles(items){priceWrites.push(...items);},
    async persistDailyVwapBatch(rows){vwapWrites.push(...rows);}
  };
  const mexc = {
    async getServerTimeMs(){return nowMs;},
    async getEligibleUsdtContracts(){return [{symbol,lastPrice:4}];},
    async getCandles(){return history;}
  };
  const summary=await runLocalHarsiScan({
    mexc,store,maxPrice:30,nowMs,timeframe,
    eligibleContracts:[{symbol,lastPrice:4}],
    workerCount:1,minWorkerCount:1,maxWorkerCount:1
  });
  assert.equal(summary.updatedContracts,1);
  assert.equal(harsiWrites[0].rows.length,6);
  assert.equal(priceWrites[0].candles.length,2);
  assert.equal(vwapWrites.length,1);
  assert.equal(vwapWrites[0].symbol,symbol);
  assert.equal(vwapWrites[0].utc_date,"2026-12-02");
  assert.ok(Number.isFinite(vwapWrites[0].vwap_daily));
});

test("daily VWAP is computed only from valid fully closed 15m candles", async () => {
  const serverNowMs=Date.parse("2026-12-02T03:05:00.000Z");
  const dayStart=Date.parse("2026-12-02T00:00:00.000Z");
  const rows=Array.from({length:12},(_,i)=>({
    open_time:new Date(dayStart+i*900000).toISOString(),
    open_price:100+i,high_price:102+i,low_price:98+i,close_price:100+i,volume:10
  }));
  let requests=0;
  const result=await getSharedDailyVwap({
    mexc:{async getCandles(){requests++;return rows;}},
    symbol:"VWAP_USDT",serverNowMs,cachedCandles:rows,cache:new Map()
  });
  assert.equal(requests,0);
  assert.equal(result.daily_candle_count,12);
  assert.ok(Number.isFinite(result.vwap_daily));
});
