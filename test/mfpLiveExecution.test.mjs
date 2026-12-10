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

test("submits a protected limit only after account, policy, market and durable-ledger checks", async () => {
  const requests = [];
  let submitted = null;
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/v1/accounts/acct-1/trading-policy")) {
      return new Response(JSON.stringify({ data: {
        manual_trading_blocked: false, opening_exposure_restricted: false,
        copy_scope_blocked: false, copy_follower_locked: false, restriction: null,
      } }), { status: 200 });
    }
    if (url.endsWith("/v1/markets")) {
      return new Response(JSON.stringify({ data: [{
        market_id: "binance|XAUUSDT", default_venue: true, trading_enabled: true,
        contract_size: 1, size_step: 0.01, min_size: 0.01, min_notional: 10, tick_size: 0.01, max_leverage: 20,
      }] }), { status: 200 });
    }
    if (url.endsWith("/v1/orders")) {
      const order = JSON.parse(options.body);
      return new Response(JSON.stringify({ data: {
        id: "order-1", account_id: "acct-1", status: "pending",
        attached_take_profit_price: order.take_profit_price,
        attached_stop_loss_price: order.stop_loss_price,
      } }), { status: 200 });
    }
    throw new Error("Unexpected URL " + url);
  };
  const ledger = {
    async createIntent(record) { submitted = { intent: record }; return true; },
    async markSubmitted(id, record) { submitted.result = { id, ...record }; },
    async markUncertain() {},
  };
  const executor = createLiveExecution({
    env: {
      FP_API_KEY: "fp_live_fake_for_unit_test",
      MFP_LIVE_ACCOUNT_ID: "acct-1",
      MFP_MARKET_ID: "binance|XAUUSDT",
      MFP_LIVE_EXECUTION_ENABLED: "true",
      MFP_LIVE_TRADING_ACK: "true",
    },
    fetchImpl, ledger,
    reconcile: async (accountId) => ({
      verified: true, accountId, riskVerified: true, positionsVerified: true, workingOrdersVerified: true,
      dailyLoss: 0, totalLoss: 0, openPositions: 0, tradesToday: 0, openOrders: 0, positions: [], workingOrders: [],
    }),
  });
  const result = await executor.placeProtectedLimit(
    { side: "long", entry: 2000, stop: 1995, tp: 2010 },
    { approved: true, accountId: "acct-1", riskUsd: 25 },
  );
  assert.equal(result.status, "submitted");
  assert.equal(result.protectionVerified, true);
  assert.equal(submitted.result.orderId, "order-1");
  assert.equal(requests.length, 3);
  assert.match(requests[2].options.headers["Idempotency-Key"], /.+/);
});

test("blocks live order if MFP account policy is restricted", async () => {
  const executor = createLiveExecution({
    env: {
      FP_API_KEY: "fp_live_fake_for_unit_test",
      MFP_LIVE_ACCOUNT_ID: "acct-1",
      MFP_MARKET_ID: "binance|XAUUSDT",
      MFP_LIVE_EXECUTION_ENABLED: "true",
      MFP_LIVE_TRADING_ACK: "true",
    },
    fetchImpl: async () => new Response(JSON.stringify({ data: {
      manual_trading_blocked: true, opening_exposure_restricted: false,
    } }), { status: 200 }),
    ledger: { async createIntent() { throw new Error("should not create intent"); }, async markSubmitted() {}, async markUncertain() {} },
    reconcile: async (accountId) => ({
      verified: true, accountId, riskVerified: true, positionsVerified: true, workingOrdersVerified: true,
      dailyLoss: 0, totalLoss: 0, openPositions: 0, tradesToday: 0, openOrders: 0,
    }),
  });
  await assert.rejects(
    executor.placeProtectedLimit({ side: "long", entry: 2000, stop: 1995, tp: 2010 }, { approved: true, accountId: "acct-1", riskUsd: 25 }),
    /account restriction or lock/,
  );
});

test("blocks a new order when the same market already has a position", async () => {
  const executor = createLiveExecution({
    env: {
      FP_API_KEY: "fp_live_fake_for_unit_test",
      MFP_LIVE_ACCOUNT_ID: "acct-1",
      MFP_MARKET_ID: "binance|XAUUSDT",
      MFP_LIVE_EXECUTION_ENABLED: "true",
      MFP_LIVE_TRADING_ACK: "true",
    },
    fetchImpl: async () => new Response(JSON.stringify({ data: {
      manual_trading_blocked: false, opening_exposure_restricted: false,
    } }), { status: 200 }),
    ledger: { async createIntent() { throw new Error("must not create intent"); }, async markSubmitted() {}, async markUncertain() {} },
    reconcile: async (accountId) => ({
      verified: true, accountId, riskVerified: true, positionsVerified: true, workingOrdersVerified: true,
      dailyLoss: 0, totalLoss: 0, openPositions: 1, tradesToday: 1, openOrders: 0,
      positions: [{ market_id: "binance|XAUUSDT", size: 0.1 }],
      workingOrders: [],
    }),
  });
  await assert.rejects(
    executor.placeProtectedLimit({ side: "long", entry: 2000, stop: 1995, tp: 2010 }, { approved: true, accountId: "acct-1", riskUsd: 25 }),
    /open position already exists on this market/,
  );
});
