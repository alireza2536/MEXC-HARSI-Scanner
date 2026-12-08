import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [androidApp, indexHtml] = await Promise.all([
  readFile(new URL("../public/android-app.js", import.meta.url), "utf8"),
  readFile(new URL("../public/index.html", import.meta.url), "utf8")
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
