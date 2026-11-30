import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { runLocalHarsiScan } from "../src/local-scanner.js";

const CONTRACT_COUNT = 520;
const WORKER_COUNT = 25;
const BATCH_SIZE = 50;
const HOUR_SECONDS = 3600;
const HOUR_MS = HOUR_SECONDS * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const currentOpenMs = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
const serverNowMs = currentOpenMs + 30 * 60 * 1000;
const currentOpenSeconds = Math.floor(currentOpenMs / 1000);
const nowSeconds = Math.floor(serverNowMs / 1000);
const utcDayStartMs = new Date(serverNowMs);
utcDayStartMs.setUTCHours(0, 0, 0, 0);

function makeCandle(symbol, openMs, index, intervalMs = HOUR_MS) {
  const base = 100 + index * 0.01 + Math.sin(index / 13) * 2;
  return {
    symbol,
    open_time: new Date(openMs).toISOString(),
    close_time: new Date(openMs + intervalMs - 1).toISOString(),
    open_price: base,
    high_price: base + 1,
    low_price: base - 1,
    close_price: base + Math.sin(index / 7) * 0.5,
    volume: 100 + (index % 17),
    amount: 10000 + (index % 17) * 100
  };
}

const contracts = Array.from({ length: CONTRACT_COUNT }, (_, index) => ({
  symbol: `LOAD${String(index + 1).padStart(3, "0")}_USDT`,
  lastPrice: 1 + index / 100
}));

const histories = new Map(contracts.map((contract, contractIndex) => [
  contract.symbol,
  Array.from({ length: 500 }, (_, index) =>
    makeCandle(
      contract.symbol,
      currentOpenMs - (500 - index) * HOUR_MS,
      index + contractIndex * 3
    )
  )
]));

const lastClosed15mOpenMs = Math.floor(nowSeconds / 900) * 900 * 1000 - 900 * 1000;
const dailyCandles = [];
for (let time = utcDayStartMs.getTime(), index = 0;
  time <= lastClosed15mOpenMs; time += 15 * 60 * 1000, index += 1) {
  dailyCandles.push(makeCandle("VWAP", time, index, 15 * 60 * 1000));
}

let vwapRequests = 0;
const mexc = {
  async getServerTimeMs() { return serverNowMs; },
  async getEligibleUsdtContracts() { return contracts; },
  async getCandles(symbol, timeframe) {
    assert.equal(timeframe, "Min15", "Hourly warm-cache scan should request only daily VWAP's 15m candles.");
    vwapRequests += 1;
    await sleep(1);
    return dailyCandles.map((item) => ({ ...item, symbol }));
  }
};

const batchSizes = [];
const persistedSymbols = new Set();
let activeWrites = 0;
let maxConcurrentWrites = 0;
const store = {
  async initialize() {},
  async pruneExpiredHarsi() {},
  async getHistoricalCandles(symbol) {
    return histories.get(symbol) ?? [];
  },
  async persistCurrentBatch(items, timeframe) {
    assert.equal(timeframe, "Min60");
    assert.ok(items.length > 0 && items.length <= BATCH_SIZE);
    activeWrites += 1;
    maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
    await sleep(3);
    batchSizes.push(items.length);
    for (const item of items) {
      assert.ok(!persistedSymbols.has(item.contract.symbol), `Duplicate persisted symbol: ${item.contract.symbol}`);
      persistedSymbols.add(item.contract.symbol);
    }
    activeWrites -= 1;
    return [];
  }
};

let latestProgress = null;
const started = performance.now();
const summary = await runLocalHarsiScan({
  mexc,
  store,
  maxPrice: 10,
  nowMs: serverNowMs,
  eligibleContracts: contracts,
  timeframe: "Min60",
  workerCount: WORKER_COUNT,
  dailyVwapCache: new Map(),
  onProgress(progress) { latestProgress = progress; }
});
const elapsedMs = Math.round(performance.now() - started);

assert.equal(summary.timeframe, "Min60");
assert.equal(summary.eligibleContracts, CONTRACT_COUNT);
assert.equal(summary.updatedContracts, CONTRACT_COUNT);
assert.equal(summary.failedContracts, 0);
assert.equal(summary.skippedContracts, 0);
assert.equal(summary.validCurrentCandles, CONTRACT_COUNT);
assert.equal(summary.results.filter((item) => item.timeframe === "Min60").length, CONTRACT_COUNT);
assert.equal(summary.results.filter((item) => item.timeframe === "Min240").length, CONTRACT_COUNT);
assert.equal(persistedSymbols.size, CONTRACT_COUNT);
assert.deepEqual(batchSizes, [...Array(10).fill(50), 20]);
assert.equal(maxConcurrentWrites, 1, "Persistence queue must serialize batch writes.");
assert.equal(latestProgress?.processed, CONTRACT_COUNT);
assert.equal(latestProgress?.total, CONTRACT_COUNT);
assert.equal(latestProgress?.updated, CONTRACT_COUNT);
assert.equal(latestProgress?.failed, 0);
assert.equal(latestProgress?.remaining, 0);
assert.equal(vwapRequests, CONTRACT_COUNT);

console.log(JSON.stringify({
  event: "520_hourly_scan_test_passed",
  mode: "synthetic_market_data_and_mock_persistence",
  timeframe: "Min60",
  contracts: CONTRACT_COUNT,
  workers: WORKER_COUNT,
  batchSizes,
  persistedContracts: persistedSymbols.size,
  serializedPersistence: maxConcurrentWrites === 1,
  vwapRequests,
  failed: summary.failedContracts,
  skipped: summary.skippedContracts,
  elapsedMs,
  contractsPerMinute: Number((CONTRACT_COUNT / (elapsedMs / 60000)).toFixed(2))
}, null, 2));
