import test from "node:test";
import assert from "node:assert/strict";
import { buildProtectedLimitOrder, createLiveExecution } from "../agents/mfpLiveExecution.mjs";

test("builds a limit entry with attached TP and SL and step-rounded size", () => {
  const order = buildProtectedLimitOrder({
    accountId: "acct-1", marketId: "binance|XAUUSDT", side: "buy",
    entry: 2000, stop: 1995, target: 2010, riskUsd: 25,
    contractMultiplier: 1, sizeStep: 0.01, leverage: 1,
  });
  assert.equal(order.type, "limit");
  assert.equal(order.limit_price, 2000);
  assert.equal(order.take_profit_price, 2010);
  assert.equal(order.stop_loss_price, 1995);
  assert.equal(order.size, 5);
});

test("rejects invalid protective levels and unknown sizing", () => {
  assert.throws(() => buildProtectedLimitOrder({
    accountId: "acct-1", marketId: "binance|XAUUSDT", side: "buy",
    entry: 2000, stop: 2001, target: 2010, riskUsd: 25,
    contractMultiplier: 1, sizeStep: 0.01,
  }), /stop below entry/);
  assert.throws(() => buildProtectedLimitOrder({
    accountId: "acct-1", marketId: "binance|XAUUSDT", side: "buy",
    entry: 2000, stop: 1995, target: 2010, riskUsd: 25,
    contractMultiplier: 0, sizeStep: 0.01,
  }), /positive verified numbers/);
});

test("live execution fails closed unless both explicit live switches are set", async () => {
  let calls = 0;
  const executor = createLiveExecution({
    env: { FP_API_KEY: "fp_live_test", MFP_LIVE_EXECUTION_ENABLED: "false", MFP_LIVE_TRADING_ACK: "false" },
    fetchImpl: async () => { calls++; throw new Error("must not call"); },
  });
  await assert.rejects(executor.placeProtectedLimit({}, {}), /Live execution is disabled/);
  assert.equal(calls, 0);
});
