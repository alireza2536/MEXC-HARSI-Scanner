import test from "node:test";
import assert from "node:assert/strict";
import { runLocalHarsiScan, getSharedDailyVwap, getLocalHistoricalCandles } from "../src/local-scanner.js";
import { calculateHarsiWithState, HARSI_MIN5_RSI_LENGTH } from "../src/harsi.js";

function candles(symbol, timeframe, endOpenSeconds, count) {
  const interval = ({Min1:60,Min1:60,Min5:300,Min15:900,Min60:3600,Min240:14400})[timeframe];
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
  const closed = candles(symbol, timeframe, currentOpen - 300, 4000);
  const requestedRanges = [];
  const writes = [];
  const priceWrites = [];
  const stateWrites = [];
  const store = {
    async initialize() {},
    async getHarsiCalculationState() { return null; },
    async getPriceFilterCandles() { return []; },
    async getHarsiRamRows() { return []; },
    async persistHarsiRamBatch(items) { writes.push(...items); },
    async persistHarsiCalculationStates(items) { stateWrites.push(...items); },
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
  const historyStart = currentOpen - 300 - (4000 - 1) * 300;
  assert.equal(requestedRanges.length, 2);
  assert.deepEqual(requestedRanges.map((range) => [range.start, range.end]), [
    [historyStart + 2000 * 300, currentOpen - 300],
    [historyStart, historyStart + (2000 - 1) * 300]
  ]);
  assert.equal(writes.length,1);
  assert.equal(writes[0].rows.length,18);
  assert.equal(writes[0].rows.at(-1).open_time,closed.at(-1).open_time);
  assert.equal(writes[0].rows.at(-1).calculation_version, "jayrogers-harsi-wilder-rsi-210-v2");
  assert.equal(stateWrites.length, 1);
  assert.equal(stateWrites[0].state.calculationVersion, "jayrogers-harsi-wilder-rsi-210-v2");
  assert.equal(stateWrites[0].state.processedCandles, 4000);
  assert.equal(stateWrites[0].lastOpenTime, closed.at(-1).open_time);
  assert.equal(priceWrites.length,1,"5m persists its two latest candles for the price-cross filter");
  assert.equal(priceWrites[0].timeframe,"Min5");
  assert.equal(priceWrites[0].candles.length,2);
  assert.equal(summary.results[0].haClose,writes[0].rows.at(-1).ha_close);
});

test("Min5 follow-up scan fetches only newly closed candles and appends the last 18 HARSI rows", async () => {
  const symbol = "INCREMENTAL_MIN5_USDT";
  const timeframe = "Min5";
  const firstNow = Date.parse("2026-12-01T12:05:00.000Z");
  const firstOpen = Math.floor(firstNow / 1000 / 300) * 300;
  const initialCandles = candles(symbol, timeframe, firstOpen - 300, 4000);
  const initial = calculateHarsiWithState(initialCandles, null, HARSI_MIN5_RSI_LENGTH);
  const savedRows = initial.rows.slice(-18);
  const savedPriceCandles = initialCandles.slice(-2);
  const nextNow = firstNow + 2 * 300000;
  const nextOpen = Math.floor(nextNow / 1000 / 300) * 300;
  const newCandles = candles(symbol, timeframe, nextOpen - 300, 2);
  const requested = [];
  const writes = [], states = [], priceWrites = [];
  const store = {
    async initialize() {},
    async getHarsiCalculationState() {
      return { lastOpenTime: savedPriceCandles.at(-1).open_time,
        calculationVersion: initial.state.calculationVersion, state: initial.state };
    },
    async getPriceFilterCandles() { return savedPriceCandles; },
    async getHarsiRamRows() { return savedRows; },
    async persistHarsiRamBatch(items) { writes.push(...items); },
    async persistHarsiCalculationStates(items) { states.push(...items); },
    async persistPriceFilterCandles(items) { priceWrites.push(...items); }
  };
  const mexc = {
    async getServerTimeMs() { return nextNow; },
    async getEligibleUsdtContracts() { return [{symbol,lastPrice:3}]; },
    async getCandles(s, tf, start, end) {
      requested.push({s,tf,start,end});
      return newCandles.filter(c => {
        const open = Date.parse(c.open_time)/1000;
        return open >= start && open <= end;
      });
    }
  };
  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice:30, nowMs:nextNow, timeframe,
    eligibleContracts:[{symbol,lastPrice:3}], workerCount:1,minWorkerCount:1,maxWorkerCount:1
  });
  assert.equal(summary.updatedContracts,1);
  assert.equal(requested.length,1);
  assert.equal(requested[0].start, Math.floor(Date.parse(savedPriceCandles.at(-1).open_time)/1000)+300);
  assert.equal(requested[0].end, Math.floor(Date.parse(newCandles.at(-1).open_time)/1000));
  assert.equal(writes.length,1);
  assert.equal(writes[0].rows.length,18);
  assert.deepEqual(writes[0].rows, [...savedRows, ...initial.rows.slice(0,0), ...calculateHarsiWithState(newCandles, initial.state, HARSI_MIN5_RSI_LENGTH).rows].slice(-18));
  assert.equal(states.length,1);
  assert.equal(states[0].state.processedCandles,4002);
  assert.equal(priceWrites[0].candles.length,2);
});

test("Min5 scan with no newly closed candle makes no MEXC candle request or SQLite writes", async () => {
  const symbol = "UNCHANGED_MIN5_USDT";
  const nowMs = Date.parse("2026-12-01T12:05:00.000Z");
  const currentOpen = Math.floor(nowMs / 1000 / 300) * 300;
  const history = candles(symbol,"Min5",currentOpen-300,4000);
  const initial = calculateHarsiWithState(history,null,HARSI_MIN5_RSI_LENGTH);
  const lastTwo = history.slice(-2);
  let requests=0, writes=0, stateWrites=0, priceWrites=0;
  const store = {
    async initialize(){},
    async getHarsiCalculationState(){return {lastOpenTime:lastTwo.at(-1).open_time,
      calculationVersion:initial.state.calculationVersion,state:initial.state};},
    async getPriceFilterCandles(){return lastTwo;},
    async getHarsiRamRows(){return initial.rows.slice(-18);},
    async persistHarsiRamBatch(){writes++;},
    async persistHarsiCalculationStates(){stateWrites++;},
    async persistPriceFilterCandles(){priceWrites++;}
  };
  const mexc = {
    async getServerTimeMs(){return nowMs;},
    async getEligibleUsdtContracts(){return [{symbol,lastPrice:3}];},
    async getCandles(){requests++;return [];}
  };
  const summary=await runLocalHarsiScan({mexc,store,maxPrice:30,nowMs,timeframe:"Min5",
    eligibleContracts:[{symbol,lastPrice:3}],workerCount:1,minWorkerCount:1,maxWorkerCount:1});
  assert.equal(summary.updatedContracts,1);
  assert.equal(requests,0);
  assert.equal(writes,0);
  assert.equal(stateWrites,0);
  assert.equal(priceWrites,0);
  assert.equal(summary.results[0].haClose,initial.rows.at(-1).ha_close);
});

test("Min15 builds and persists shared daily VWAP separately from HARSI RAM results", async () => {
  const symbol = "VWAP_RAM_USDT";
  const timeframe = "Min15";
  const nowMs = Date.parse("2026-12-02T03:05:00.000Z");
  const currentOpen = Math.floor(nowMs/1000/900)*900;
  const history = candles(symbol,timeframe,currentOpen-900,400);
  const harsiWrites = [];
  const vwapWrites = [];
  const priceWrites = [];
  const store = {
    async initialize(){},
    async persistHarsiRamBatch(items){harsiWrites.push(...items);},
    async persistPriceFilterCandles(items){priceWrites.push(...items);},
    async persistDailyVwapAccumulatorBatch(rows){vwapWrites.push(...rows);}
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
  assert.equal(harsiWrites[0].rows.length,18);
  assert.equal(priceWrites[0].candles.length,2);
  assert.equal(vwapWrites.length,1);
  assert.equal(vwapWrites[0].symbol,symbol);
  assert.equal(vwapWrites[0].utc_date,"2026-12-02");
  assert.ok(Number.isFinite(vwapWrites[0].sum_price_volume));
  assert.ok(Number.isFinite(vwapWrites[0].sum_volume));
  assert.equal(vwapWrites[0].is_valid, true);
});

test("daily VWAP reuses an exact incremental Min15 delta without another MEXC request", async () => {
  const serverNowMs = Date.parse("2026-12-02T03:35:00.000Z");
  const dayStart = Date.parse("2026-12-02T00:00:00.000Z");
  const previousCandles = Array.from({length:12},(_,i)=>({
    open_time:new Date(dayStart+i*900000).toISOString(),
    open_price:100+i,high_price:102+i,low_price:98+i,close_price:100+i,volume:10
  }));
  const incrementalCandles = Array.from({length:2},(_,i)=>({
    open_time:new Date(dayStart+(12+i)*900000).toISOString(),
    open_price:112+i,high_price:114+i,low_price:110+i,close_price:112+i,volume:10
  }));
  const existingAccumulator = {
    utc_date:"2026-12-02",sum_price_volume:previousCandles.reduce((sum,c)=>sum+((c.high_price+c.low_price+c.close_price)/3)*c.volume,0),
    sum_volume:120,daily_candle_count:12,
    last_open_time:previousCandles.at(-1).open_time,is_valid:true
  };
  let requests = 0;
  const result = await getSharedDailyVwap({
    mexc:{async getCandles(){requests++;return [];}},
    symbol:"VWAP_INCREMENTAL_USDT",serverNowMs,
    incrementalCandles,existingAccumulator,cache:new Map()
  });
  assert.equal(requests,0);
  assert.equal(result.daily_candle_count,14);
  assert.equal(result.last_open_time,incrementalCandles.at(-1).open_time);
  assert.equal(result.is_valid,true);
  assert.ok(Number.isFinite(result.vwap_daily));
});

test("daily VWAP falls back to MEXC when the incremental delta has a gap", async () => {
  const serverNowMs = Date.parse("2026-12-02T03:35:00.000Z");
  const dayStart = Date.parse("2026-12-02T00:00:00.000Z");
  const previousCandles = Array.from({length:12},(_,i)=>({
    open_time:new Date(dayStart+i*900000).toISOString(),
    open_price:100+i,high_price:102+i,low_price:98+i,close_price:100+i,volume:10
  }));
  const gapDelta = [{
    open_time:new Date(dayStart+13*900000).toISOString(),
    open_price:113,high_price:115,low_price:111,close_price:113,volume:10
  }];
  const fallbackRows = Array.from({length:14},(_,i)=>({
    open_time:new Date(dayStart+i*900000).toISOString(),
    open_price:100+i,high_price:102+i,low_price:98+i,close_price:100+i,volume:10
  }));
  const existingAccumulator = {
    sum_price_volume:previousCandles.reduce((sum,c)=>sum+((c.high_price+c.low_price+c.close_price)/3)*c.volume,0),
    sum_volume:120,daily_candle_count:12,
    last_open_time:previousCandles.at(-1).open_time,is_valid:true
  };
  let requests = 0;
  const result = await getSharedDailyVwap({
    mexc:{async getCandles(){requests++;return fallbackRows;}},
    symbol:"VWAP_GAP_USDT",serverNowMs,
    incrementalCandles:gapDelta,existingAccumulator,cache:new Map()
  });
  assert.equal(requests,1);
  assert.equal(result.daily_candle_count,14);
  assert.equal(result.is_valid,true);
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


test("recently listed contracts stop history backfill after a short non-empty latest range", async () => {
  const nowMs = Date.parse("2026-12-01T12:05:00.000Z");
  const currentOpen = Math.floor(nowMs / 1000 / 300) * 300;
  const symbol = "FRESH_USDT";
  const recent = candles(symbol, "Min5", currentOpen - 300, 32);
  const calls = [];
  const history = await getLocalHistoricalCandles({
    async getCandles(requestSymbol, timeframe, start, end) {
      calls.push({ requestSymbol, timeframe, start, end });
      return recent;
    }
  }, symbol, currentOpen, null, "Min5", 300);
  assert.equal(calls.length, 1);
  assert.equal(history.availableCandles.length, 32);
  assert.equal(history.candles.length, 32);
});

test("newly listed contracts calculate provisional HARSI before RSI-210 is fully seeded", async () => {
  const symbol = "PROVISIONAL_USDT";
  const timeframe = "Min5";
  const nowMs = Date.parse("2026-12-01T12:05:00.000Z");
  const currentOpen = Math.floor(nowMs / 1000 / 300) * 300;
  const history = candles(symbol, timeframe, currentOpen - 300, 32);
  const stateWrites = [], harsiWrites = [];
  const store = {
    async initialize() {},
    async getHarsiCalculationState() { return null; },
    async getPriceFilterCandles() { return []; },
    async getHarsiRamRows() { return []; },
    async persistHarsiRamBatch(items) { harsiWrites.push(...items); },
    async persistHarsiCalculationStates(items) { stateWrites.push(...items); },
    async persistPriceFilterCandles() {}
  };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{ symbol, lastPrice: 3 }]; },
    async getCandles() { return history; }
  };
  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice: 30, nowMs, timeframe,
    eligibleContracts: [{ symbol, lastPrice: 3 }],
    workerCount: 1, minWorkerCount: 1, maxWorkerCount: 1
  });
  assert.equal(summary.updatedContracts, 1);
  assert.equal(summary.results[0].harsiProvisional, true);
  assert.equal(summary.errorCounts.history_missing, 1);
  assert.equal(summary.errors[0].category, "history_missing");
  assert.ok(Number.isFinite(summary.results[0].haClose));
  assert.equal(harsiWrites[0].rows.length, 1);
  assert.equal(stateWrites[0].state.calculationVersion, "jayrogers-harsi-wilder-rsi-31-v1");
  assert.equal(stateWrites[0].state.processedCandles, 32);
});

test("empty Min5 history is reported as missing timeframe history, not a new listing or failed contract", async () => {
  const nowMs = Date.parse("2026-12-01T12:05:00.000Z");
  const calls = [];
  const store = { async initialize() {} };
  const mexc = {
    async getServerTimeMs() { return nowMs; },
    async getEligibleUsdtContracts() { return [{ symbol: "RITUAL_USDT", lastPrice: 1 }]; },
    async getCandles(symbol, timeframe, start, end) {
      calls.push({ symbol, timeframe, start, end });
      const error = new Error(`Empty candle response for ${symbol}`);
      error.emptyCandleResponse = true;
      throw error;
    }
  };
  const summary = await runLocalHarsiScan({
    mexc, store, maxPrice: 30, nowMs, timeframe: "Min5",
    eligibleContracts: [{ symbol: "RITUAL_USDT", lastPrice: 1 }],
    workerCount: 1, minWorkerCount: 1, maxWorkerCount: 1
  });
  assert.equal(calls.length, 2, "all history chunks must be checked before classifying a new coin");
  assert.equal(summary.updatedContracts, 0);
  assert.equal(summary.failedContracts, 0);
  assert.equal(summary.skippedContracts, 1);
  assert.equal(summary.errors.length, 1);
  assert.equal(summary.errors[0].category, "history_missing");
  assert.equal(summary.errors[0].symbol, "RITUAL_USDT");
  assert.equal(summary.errorCounts.history_missing, 1);
});


test("Min15, Min60 and Min240 scans incrementally process only newly closed candles", async () => {
  const intervals = { Min1: 60, Min15: 900, Min60: 3600, Min240: 14400 };
  for (const [timeframe, interval] of Object.entries(intervals)) {
    const symbol = `INCREMENTAL_${timeframe}_USDT`;
    const firstNow = Date.parse("2026-12-01T12:05:00.000Z");
    const firstOpen = Math.floor(firstNow / 1000 / interval) * interval;
    const initialCandles = candles(symbol, timeframe, firstOpen - interval, 400);
    const initial = calculateHarsiWithState(initialCandles, null, HARSI_MIN5_RSI_LENGTH);
    const savedCandles = initialCandles.slice(-2);
    const savedRows = initial.rows.slice(-18);
    const nextNow = firstNow + 2 * interval * 1000;
    const nextOpen = Math.floor(nextNow / 1000 / interval) * interval;
    const newCandles = candles(symbol, timeframe, nextOpen - interval, 2);
    const dayStart = Math.floor(Date.parse("2026-12-01T00:00:00.000Z") / 1000);
    const dailyCount = Math.floor((nextOpen - interval - dayStart) / interval) + 1;
    const dailyCandles = timeframe === "Min15"
      ? candles(symbol, timeframe, nextOpen - interval, dailyCount)
      : [];
    const requests = [];
    const writes = [], states = [], priceWrites = [];
    const store = {
      async initialize() {},
      async getHarsiCalculationState() {
        return { lastOpenTime: savedCandles.at(-1).open_time,
          calculationVersion: initial.state.calculationVersion, state: initial.state };
      },
      async getPriceFilterCandles() { return savedCandles; },
      async getHarsiRamRows() { return savedRows; },
      async getDailyVwapAccumulator() {
        if (timeframe !== "Min15") return null;
        const previousDayCandles = dailyCandles.slice(0, -2);
        return {
          sum_price_volume: previousDayCandles.reduce((sum,candle) =>
            sum + ((candle.high_price + candle.low_price + candle.close_price) / 3) * candle.volume, 0),
          sum_volume: previousDayCandles.reduce((sum,candle) => sum + candle.volume, 0),
          daily_candle_count: previousDayCandles.length,
          last_open_time: previousDayCandles.at(-1).open_time,
          is_valid: true
        };
      },
      async persistHarsiRamBatch(items) { writes.push(...items); },
      async persistHarsiCalculationStates(items) { states.push(...items); },
      async persistPriceFilterCandles(items) { priceWrites.push(...items); },
      async persistDailyVwapAccumulatorBatch() {}
    };
    const mexc = {
      async getServerTimeMs() { return nextNow; },
      async getEligibleUsdtContracts() { return [{ symbol, lastPrice: 3 }]; },
      async getCandles(s, tf, start, end) {
        requests.push({ tf, start, end });
        if (timeframe === "Min15" && start <= dayStart) return dailyCandles;
        return newCandles.filter((candle) => {
          const open = Date.parse(candle.open_time) / 1000;
          return open >= start && open <= end;
        });
      }
    };
    const summary = await runLocalHarsiScan({
      mexc, store, maxPrice: 30, nowMs: nextNow, timeframe,
      eligibleContracts: [{ symbol, lastPrice: 3 }],
      workerCount: 1, minWorkerCount: 1, maxWorkerCount: 1
    });
    assert.equal(requests.length, 1, `${timeframe} should not issue a duplicate daily VWAP request`);
    const incrementalRequests = requests.filter((request) =>
      timeframe !== "Min15" || request.start > dayStart
    );
    assert.equal(incrementalRequests.length, 1, timeframe);
    assert.equal(incrementalRequests[0].start,
      Math.floor(Date.parse(savedCandles.at(-1).open_time) / 1000) + interval, timeframe);
    assert.equal(incrementalRequests[0].end,
      Math.floor(Date.parse(newCandles.at(-1).open_time) / 1000), timeframe);
    assert.equal(summary.updatedContracts, 1, timeframe);
    assert.equal(summary.failedContracts, 0, timeframe);
    assert.equal(writes.length, 1, timeframe);
    assert.equal(writes[0].rows.length, 18, timeframe);
    assert.equal(states.length, 1, timeframe);
    assert.equal(states[0].timeframe, timeframe);
    assert.equal(states[0].state.calculationVersion, "jayrogers-harsi-wilder-rsi-210-v2", timeframe);
    assert.equal(states[0].state.processedCandles, 402, timeframe);
    assert.equal(priceWrites.length, 1, timeframe);
    assert.equal(priceWrites[0].timeframe, timeframe);
    assert.equal(priceWrites[0].candles.length, 2, timeframe);
  }
});


test("unchanged Min15, Min60 and Min240 scans avoid candle requests and HARSI writes", async () => {
  const intervals = { Min1: 60, Min15: 900, Min60: 3600, Min240: 14400 };
  for (const [timeframe, interval] of Object.entries(intervals)) {
    const symbol = `UNCHANGED_${timeframe}_USDT`;
    const nowMs = Date.parse("2026-12-01T12:05:00.000Z");
    const currentOpen = Math.floor(nowMs / 1000 / interval) * interval;
    const history = candles(symbol, timeframe, currentOpen - interval, 400);
    const calculated = calculateHarsiWithState(history, null, HARSI_MIN5_RSI_LENGTH);
    const savedCandles = history.slice(-2);
    let requests = 0, harsiWrites = 0, stateWrites = 0, priceWrites = 0, vwapWrites = 0;
    const store = {
      async initialize() {},
      async getHarsiCalculationState() {
        return { lastOpenTime: savedCandles.at(-1).open_time,
          calculationVersion: calculated.state.calculationVersion, state: calculated.state };
      },
      async getPriceFilterCandles() { return savedCandles; },
      async getHarsiRamRows() { return calculated.rows.slice(-18); },
      async getDailyVwap() {
        return timeframe === "Min15"
          ? { utc_date: "2026-12-01", vwap_daily: 123.45, daily_candle_count: 48 }
          : null;
      },
      async persistHarsiRamBatch() { harsiWrites += 1; },
      async persistHarsiCalculationStates() { stateWrites += 1; },
      async persistPriceFilterCandles() { priceWrites += 1; },
      async persistDailyVwapAccumulatorBatch() { vwapWrites += 1; }
    };
    const mexc = {
      async getServerTimeMs() { return nowMs; },
      async getEligibleUsdtContracts() { return [{ symbol, lastPrice: 3 }]; },
      async getCandles() { requests += 1; return []; }
    };
    const summary = await runLocalHarsiScan({
      mexc, store, maxPrice: 30, nowMs, timeframe,
      eligibleContracts: [{ symbol, lastPrice: 3 }],
      workerCount: 1, minWorkerCount: 1, maxWorkerCount: 1
    });
    assert.equal(summary.updatedContracts, 1, timeframe);
    assert.equal(requests, 0, timeframe);
    assert.equal(harsiWrites, 0, timeframe);
    assert.equal(stateWrites, 0, timeframe);
    assert.equal(priceWrites, 0, timeframe);
    assert.equal(vwapWrites, 0, timeframe);
    if (timeframe === "Min15") assert.equal(summary.results[0].vwapDaily, 123.45);
  }
});


test("corrupt saved HARSI state or rows trigger a full-history rebuild", async () => {
  const symbol = "CORRUPT_STATE_USDT";
  const timeframe = "Min5";
  const nowMs = Date.parse("2026-12-01T12:05:00.000Z");
  const currentOpen = Math.floor(nowMs / 1000 / 300) * 300;
  const history = candles(symbol, timeframe, currentOpen - 300, 400);
  const calculated = calculateHarsiWithState(history, null, HARSI_MIN5_RSI_LENGTH);
  for (const corruption of ["state", "rows"]) {
    const savedState = structuredClone(calculated.state);
    const savedRows = calculated.rows.slice(-18).map((row) => ({ ...row }));
    if (corruption === "state") savedState.harsiState.closeState.previousAverageGain = null;
    else savedRows.at(-1).ha_close = 75;
    const savedCandles = history.slice(-2);
    const writes = [];
    let historyRequests = 0;
    const store = {
      async initialize() {},
      async getHarsiCalculationState() {
        return { lastOpenTime: savedCandles.at(-1).open_time,
          calculationVersion: calculated.state.calculationVersion, state: savedState };
      },
      async getPriceFilterCandles() { return savedCandles; },
      async getHarsiRamRows() { return savedRows; },
      async persistHarsiRamBatch(items) { writes.push(...items); },
      async persistHarsiCalculationStates() {},
      async persistPriceFilterCandles() {}
    };
    const mexc = {
      async getServerTimeMs() { return nowMs; },
      async getEligibleUsdtContracts() { return [{ symbol, lastPrice: 3 }]; },
      async getCandles(s, tf, start, end) {
        historyRequests += 1;
        return history.filter((candle) => {
          const open = Date.parse(candle.open_time) / 1000;
          return open >= start && open <= end;
        });
      }
    };
    const summary = await runLocalHarsiScan({
      mexc, store, maxPrice: 30, nowMs, timeframe,
      eligibleContracts: [{ symbol, lastPrice: 3 }],
      workerCount: 1, minWorkerCount: 1, maxWorkerCount: 1
    });
    assert.equal(historyRequests, 1, corruption);
    assert.equal(summary.updatedContracts, 1, corruption);
    assert.equal(summary.failedContracts, 0, corruption);
    assert.equal(writes.length, 1, corruption);
    assert.deepEqual(writes[0].rows, calculated.rows.slice(-18), corruption);
    assert.equal(summary.results[0].haClose, calculated.rows.at(-1).ha_close, corruption);
  }
});

test("multi-batch Incremental HARSI exactly matches a full-history calculation", () => {
  const symbol = "HARSI_PARITY_USDT";
  const history = candles(symbol, "Min5", 1798761900, 517);
  const full = calculateHarsiWithState(history, null, HARSI_MIN5_RSI_LENGTH);
  let state = null;
  const incrementalRows = [];
  for (const batch of [history.slice(0, 173), history.slice(173, 389), history.slice(389)]) {
    const next = calculateHarsiWithState(batch, state, HARSI_MIN5_RSI_LENGTH);
    incrementalRows.push(...next.rows);
    state = next.state;
  }
  assert.deepEqual(incrementalRows, full.rows);
  assert.deepEqual(state, full.state);
});
