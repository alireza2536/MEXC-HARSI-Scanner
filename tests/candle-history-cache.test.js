import test from "node:test";
import assert from "node:assert/strict";
import { hasValidCandleOhlc } from "../src/candle-history-cache.js";

test("hasValidCandleOhlc accepts valid numeric and numeric-string OHLC values", () => {
  assert.equal(hasValidCandleOhlc({
    open_price: 10, high_price: 12, low_price: 9, close_price: 11
  }), true);
  assert.equal(hasValidCandleOhlc({
    open_price: "10", high_price: "12", low_price: "9", close_price: "11"
  }), true);
});

test("hasValidCandleOhlc rejects missing, blank, non-finite, zero, and negative values", () => {
  for (const invalid of [undefined, null, "", "   ", "abc", NaN, Infinity, 0, -1]) {
    assert.equal(hasValidCandleOhlc({
      open_price: invalid, high_price: 12, low_price: 9, close_price: 11
    }), false);
  }
  assert.equal(hasValidCandleOhlc(null), false);
  assert.equal(hasValidCandleOhlc({ high_price: 12, low_price: 9, close_price: 11 }), false);
});

test("hasValidCandleOhlc rejects inconsistent high and low bounds", () => {
  assert.equal(hasValidCandleOhlc({
    open_price: 10, high_price: 9, low_price: 8, close_price: 9
  }), false);
  assert.equal(hasValidCandleOhlc({
    open_price: 10, high_price: 12, low_price: 11, close_price: 9
  }), false);
});
