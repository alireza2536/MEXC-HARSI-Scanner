import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { runLocalHarsiScan } from "../src/local-scanner.js";

const CONTRACT_COUNT = 520;
const WORKER_COUNT = 25;
const BATCH_SIZE = 50;
const INTERVALS = { Min60: 3600, Min15: 900 };
const serverNowMs = Date.now();
const contracts = Array.from({ length: CONTRACT_COUNT }, (_, index) => ({
  symbol: `SEQ${String(index + 1).padStart(3, "0")}_USDT`,
  lastPrice: 1 + index / 100
}));

function makeCandle(symbol, openMs, index, intervalMs) {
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

const histories = new Map();
for (const [timeframe, seconds] of Object.entries(INTERVALS)) {
  const intervalMs = seconds * 1000;
  const currentOpenMs = Math.floor(serverNowMs / intervalMs) * intervalMs;
  for (let contractIndex = 0; contractIndex < contracts.length; contractIndex += 1) {
    const symbol = contracts[contractIndex].symbol;
    histories.set(`${timeframe}|${symbol}`, Array.from({ length: 500 }, (_, index) =>
      makeCandle(symbol, currentOpenMs - (500 - index) * intervalMs, index + contractIndex * 3, intervalMs)
    ));
  }
}

const utcDayStart = new Date(serverNowMs);
utcDayStart.setUTCHours(0, 0, 0, 0);
const lastClosed15mOpenMs = Math.floor(serverNowMs / (15 * 60 * 1000)) * (15 * 60 * 1000) - 15 * 60 * 1000;
const dailyCandles = [];
for (let time = utcDayStart.getTime(), index = 0;
  time <= lastClosed15mOpenMs; time += 15 * 60 * 1000, index += 1) {
  dailyCandles.push(makeCandle("VWAP", time, index, 15 * 60 * 1000));
}

const events = [];
const committed = new Map();
let activeTimeframe = null;
let stagedSymbols = new Set();
const batchSizes = { Min60: [], Min15: [] };
let activeWrites = 0;
let maxConcurrentWrites = 0;
let vwapRequests = 0;

const store = {
  async initialize() {},
  async pruneExpiredHarsi() {},
  async getHistoricalCandles(symbol, _before, _limit, timeframe) {
    return histories.get(`${timeframe}|${symbol}`) ?? [];
  },
  async persistCurrentBatch(items, timeframe) {
    assert.equal(timeframe, activeTimeframe, "A batch must belong to the currently selected timeframe.");
    assert.ok(items.length > 0 && items.length <= BATCH_SIZE);
    activeWrites += 1;
    maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
    await new Promise((resolve) => setTimeout(resolve, 2));
    batchSizes[timeframe].push(items.length);
    for (const item of items) {
      assert.ok(!stagedSymbols.has(item.contract.symbol), `Duplicate staged symbol: ${item.contract.symbol}`);
      stagedSymbols.add(item.contract.symbol);
    }
    activeWrites -= 1;
    return [];
  }
};

const mexc = {
  async getServerTimeMs() { return serverNowMs; },
  async getEligibleUsdtContracts() { return contracts; },
  async getCandles(symbol, timeframe) {
    assert.equal(timeframe, "Min15", "Only the shared daily VWAP feed should request Min15 candles.");
    vwapRequests += 1;
    return dailyCandles.map((item) => ({ ...item, symbol }));
  }
};

const dailyVwapCache = new Map();
const summaries = {};
const startedAt = performance.now();

async function runAndCommit(timeframe) {
  activeTimeframe = timeframe;
  stagedSymbols = new Set();
  events.push(`${timeframe}:started`);
  const summary = await runLocalHarsiScan({
    mexc,
    store,
    maxPrice: 10,
    nowMs: serverNowMs,
    eligibleContracts: contracts,
    timeframe,
    workerCount: WORKER_COUNT,
    dailyVwapCache,
    onProgress(progress) {
      if (progress.processed === progress.total) {
        events.push(`${timeframe}:all-contracts-processed`);
      }
    }
  });

  assert.equal(summary.timeframe, timeframe);
  assert.equal(summary.eligibleContracts, CONTRACT_COUNT);
  assert.equal(summary.updatedContracts, CONTRACT_COUNT);
  assert.equal(summary.failedContracts, 0);
  assert.equal(summary.skippedContracts, 0);
  assert.equal(summary.validCurrentCandles, CONTRACT_COUNT);
  assert.equal(summary.results.filter((item) => item.timeframe === timeframe).length, CONTRACT_COUNT);
  assert.equal(stagedSymbols.size, CONTRACT_COUNT);
  assert.deepEqual(batchSizes[timeframe], [...Array(10).fill(50), 20]);

  // Model the Android lifecycle's final SQLite commit boundary.
  committed.set(timeframe, new Set(stagedSymbols));
  events.push(`${timeframe}:committed`);
  summaries[timeframe] = summary;
}

await runAndCommit("Min60");
assert.ok(events.indexOf("Min60:committed") < events.length, "The one-hour scan must commit before the next selection.");
await runAndCommit("Min15");

assert.ok(events.indexOf("Min60:committed") < events.indexOf("Min15:started"),
  "The 15-minute scan must not start before the one-hour scan is committed.");
assert.deepEqual([...committed.keys()], ["Min60", "Min15"]);
assert.equal(committed.get("Min60").size, CONTRACT_COUNT, "The one-hour results must remain after the 15-minute scan.");
assert.equal(committed.get("Min15").size, CONTRACT_COUNT);
assert.equal(summaries.Min60.failedContracts + summaries.Min15.failedContracts, 0);
assert.equal(maxConcurrentWrites, 1, "SQLite batch writes must remain serialized.");
assert.equal(vwapRequests, CONTRACT_COUNT, "The shared daily VWAP cache should avoid duplicate requests across sequential timeframes.");

const elapsedMs = Math.round(performance.now() - startedAt);
console.log(JSON.stringify({
  event: "sequential_min60_then_min15_test_passed",
  mode: "synthetic_market_data_and_in_memory_transaction_mock",
  contractsPerTimeframe: CONTRACT_COUNT,
  sequence: events,
  min60: {
    updated: summaries.Min60.updatedContracts,
    failed: summaries.Min60.failedContracts,
    skipped: summaries.Min60.skippedContracts,
    batches: batchSizes.Min60,
    committedContractsRetainedAfterMin15: committed.get("Min60").size
  },
  min15: {
    updated: summaries.Min15.updatedContracts,
    failed: summaries.Min15.failedContracts,
    skipped: summaries.Min15.skippedContracts,
    batches: batchSizes.Min15
  },
  serializedPersistence: maxConcurrentWrites === 1,
  sharedDailyVwapRequests: vwapRequests,
  elapsedMs
}, null, 2));
