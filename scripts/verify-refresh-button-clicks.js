import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM, VirtualConsole } from "jsdom";

const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const refreshCalls = [];
let status = {
  status: "completed",
  progress: null,
  summary: null,
  timeframeRefreshTimes: {}
};
const bridge = {
  getStatus() { return status; },
  async refreshNow(timeframes) {
    refreshCalls.push([...timeframes]);
    status = { status: "starting", progress: { stage: "preparing", processed: 0, total: 520 }, timeframeRefreshTimes: {} };
    await new Promise((resolve) => setTimeout(resolve, 5));
    status = {
      status: "completed",
      progress: null,
      summary: { processedContracts: 520, eligibleContracts: 520, updatedContracts: 520, failedContracts: 0, skippedContracts: 0, results: [] },
      timeframeRefreshTimes: refreshCalls.length === 1 ? { Min60: Date.now() } : { Min60: Date.now(), Min15: Date.now() }
    };
    return status;
  },
  async cancelNow() { status = { status: "paused", progress: null, timeframeRefreshTimes: {} }; }
};

const virtualConsole = new VirtualConsole();
const jsErrors = [];
virtualConsole.on("jsdomError", (error) => jsErrors.push(error.message));
const dom = new JSDOM(html, {
  runScripts: "dangerously",
  pretendToBeVisual: true,
  virtualConsole,
  beforeParse(window) {
    window.localHarsiReady = Promise.resolve(bridge);
    window.localHarsiBridge = bridge;
    window.localHarsiNative = true;
  }
});
const { window } = dom;
const click = async (id) => {
  const element = window.document.getElementById(id);
  assert.ok(element, `Missing UI control: #${id}`);
  assert.equal(element.disabled, false, `Control #${id} should be enabled before click`);
  element.click();
  await new Promise((resolve) => setTimeout(resolve, 30));
};

try {
  // First: user selects 1h and presses the actual Refresh button.
  await click("timeframe1h");
  assert.equal(window.document.getElementById("timeframe1h").getAttribute("aria-pressed"), "true");
  await click("refresh");
  assert.deepEqual(refreshCalls[0], ["Min60"], "Refresh must forward the selected one-hour timeframe.");

  // Then: after the first refresh has reached its terminal state, select 15m
  // and press the same UI button again.
  assert.equal(window.document.getElementById("refresh").disabled, false);
  await click("timeframe15m");
  assert.equal(window.document.getElementById("timeframe15m").getAttribute("aria-pressed"), "true");
  await click("refresh");
  assert.deepEqual(refreshCalls[1], ["Min15"], "Refresh must forward Min15 after the completed Min60 refresh.");
  assert.deepEqual(refreshCalls, [["Min60"], ["Min15"]]);
  assert.equal(window.document.getElementById("refresh").disabled, false);
  assert.equal(window.document.getElementById("message").textContent.includes("520"), true);
  assert.deepEqual(jsErrors, [], "The UI should not throw JavaScript errors during the click sequence.");

  console.log(JSON.stringify({
    event: "refresh_button_min60_then_min15_passed",
    realDomClickEvents: true,
    sequence: refreshCalls,
    refreshButtonReenabled: true,
    jsErrors
  }, null, 2));
} finally {
  window.close();
}
