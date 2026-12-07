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

test("timeframe buttons stay disabled until MEXC server time is available", () => {
  assert.match(indexHtml, /element\.disabled\s*=\s*scanActive\s*\|\|\s*getCurrentServerTimeMs\(\)\s*===\s*null/);
  assert.match(
    indexHtml,
    /if\s*\(!removing\s*&&\s*getCurrentServerTimeMs\(\)\s*===\s*null\)\s*return/
  );
});
