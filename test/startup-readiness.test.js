import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [androidApp, indexHtml, sqliteStore] = await Promise.all([
  readFile(new URL("../public/android-app.js", import.meta.url), "utf8"),
  readFile(new URL("../public/index.html", import.meta.url), "utf8"),
  readFile(new URL("../src/local-sqlite-store.js", import.meta.url), "utf8")
]);

test("startup retries MEXC server time after 3 seconds when Android internet is validated", () => {
  assert.match(
    androidApp,
    /deviceNetworkStatus\?\.connected === true && deviceNetworkStatus\?\.validated === true/
  );
  assert.match(androidApp, /const startupClockRetryDelayMs = 3_000/);
  assert.match(
    androidApp,
    /startupClockRetryTimer = setTimeout\(\(\) => \{\s*startupClockRetryTimer = null;\s*void syncStartupClock\(\);\s*\},\s*startupClockRetryDelayMs\)/
  );
});

test("timeframe buttons stay disabled while selection sync is in progress or server time is unavailable", () => {
  assert.match(
    indexHtml,
    /element\.disabled\s*=\s*scanActive\s*\|\|\s*timeframeSelectionSyncInFlight\s*\|\|\s*getCurrentServerTimeMs\(\)\s*===\s*null/
  );
});

test("selecting a timeframe syncs MEXC server time before checking update eligibility", () => {
  assert.match(indexHtml, /async function toggleTimeframe\(value\)/);
  assert.match(indexHtml, /timeframeSelectionSyncInFlight=true/);
  assert.match(indexHtml, /render\(await bridge\.syncServerTime\(\)\)/);
  assert.match(
    indexHtml,
    /render\(await bridge\.syncServerTime\(\)\)[\s\S]*?if\s*\(getCurrentServerTimeMs\(\)\s*===\s*null\)\s*return;[\s\S]*?if\s*\(isTimeframeUpToDate\(value\)\)/
  );
});

test("deselecting an already selected timeframe does not trigger another server-time sync", () => {
  const toggleStart = indexHtml.indexOf("async function toggleTimeframe(value){");
  const toggleEnd = indexHtml.indexOf("\nfunction updateTimeframeButtons(){", toggleStart);
  assert.notEqual(toggleStart, -1);
  assert.notEqual(toggleEnd, -1);
  const toggleBody = indexHtml.slice(toggleStart, toggleEnd);
  const removalBranch = toggleBody.slice(
    toggleBody.indexOf("if(removing){"),
    toggleBody.indexOf("// Fetch a fresh MEXC timestamp")
  );
  assert.match(removalBranch, /selectedTimeframes\.delete\(value\)/);
  assert.doesNotMatch(removalBranch, /syncServerTime/);
});

test("startup restores HARSI separately and enriches price/VWAP with grouped reads", () => {
  const restoreStart = androidApp.indexOf("const [savedRefreshTimes, savedResults]");
  const restoreEnd = androidApp.indexOf("startupReadiness.sqlite = \"ready\";", restoreStart);
  assert.notEqual(restoreStart, -1);
  assert.notEqual(restoreEnd, -1);
  const restoreBlock = androidApp.slice(restoreStart, restoreEnd);
  assert.match(restoreBlock, /store\.getAllLatestHarsiResults\(\)/);
  assert.match(restoreBlock, /getPriceFilterResultsForHarsiBatch/);
  assert.match(restoreBlock, /getDailyVwapResultsBatch/);
  assert.match(restoreBlock, /Promise\.all\(\[/);
  assert.match(restoreBlock, /candleClose: price\?\.candleClose \?\? null/);
  assert.match(restoreBlock, /vwapDaily: vwap\?\.vwapDaily \?\? null/);
});

test("HARSI startup query does not perform per-row price or VWAP subqueries", () => {
  const start = sqliteStore.indexOf("async getAllLatestHarsiResults()");
  const end = sqliteStore.indexOf("async getPriceFilterResultsForHarsiBatch", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const harsiQuery = sqliteStore.slice(start, end);
  assert.match(harsiQuery, /SELECT h\.symbol, h\.timeframe, h\.open_time AS candle_open_time, h\.ha_close/);
  assert.doesNotMatch(harsiQuery, /mexc_price_filter_candles|mexc_daily_vwap/);
});

test("startup price enrichment matches the exact HARSI candle timestamp", () => {
  const start = sqliteStore.indexOf("async getPriceFilterResultsForHarsiBatch");
  const end = sqliteStore.indexOf("async getDailyVwap(", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const priceQuery = sqliteStore.slice(start, end);
  assert.match(priceQuery, /c\.open_time=r\.open_time/);
  assert.match(priceQuery, /p\.open_time<r\.open_time/);
  assert.match(priceQuery, /offset \+= 300/);
});

test("HARSI batch persistence uses one multi-row INSERT per symbol and keeps scan transaction", () => {
  const start = sqliteStore.indexOf("async persistHarsiRamBatch");
  const end = sqliteStore.indexOf("async persistPriceFilterCandles", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const body = sqliteStore.slice(start, end);
  assert.match(body, /if\s*\(!scanTransactionActive\)/);
  assert.match(body, /DELETE FROM mexc_harsi_ram WHERE symbol = \? AND timeframe = \?/);
  assert.match(body, /item\.rows\.map\(\(\) => "\(\?,\?,\?,\?,\?,\?,\?,\?,\?,\?,\?,\?\)"\)/);
  assert.match(body, /VALUES \$\{rowPlaceholders\}/);
  assert.match(body, /rowValues\.push\(item\.symbol,item\.timeframe/);
  assert.doesNotMatch(body, /for\s*\(const row of item\.rows\)\s*\{[\s\S]*?operations\.push\(\s*\{\s*statement:\s*\x60INSERT INTO mexc_harsi_ram/);
  assert.match(body, /executeScanOperations\(operations, signal\)/);
});
