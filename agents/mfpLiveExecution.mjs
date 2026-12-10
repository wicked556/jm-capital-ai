import { randomUUID } from "node:crypto";

const API_BASE = "https://developers.myfundedperpetuals.com";
const TERMINAL = new Set(["filled", "canceled", "rejected", "expired"]);

const positive = (value) => Number.isFinite(Number(value)) && Number(value) > 0;
const floorToStep = (value, step) => Math.floor((value + Number.EPSILON) / step) * step;

export function liveExecutionConfig(env = process.env) {
  return {
    enabled: env.MFP_LIVE_EXECUTION_ENABLED === "true",
    acknowledged: env.MFP_LIVE_TRADING_ACK === "true",
    apiKey: env.FP_API_KEY || "",
    accountId: env.MFP_LIVE_ACCOUNT_ID || env.MFP_ACCOUNT_ID || "",
    marketId: env.MFP_MARKET_ID || "",
    contractMultiplier: Number(env.MFP_XAU_CONTRACT_MULTIPLIER),
    sizeStep: Number(env.MFP_XAU_SIZE_STEP),
    leverage: Number(env.MFP_LEVERAGE || 1),
    marginMode: env.MFP_MARGIN_MODE || "cross",
  };
}

export function buildProtectedLimitOrder({ accountId, marketId, side, entry, stop, target, riskUsd, contractMultiplier, sizeStep, leverage = 1, marginMode = "cross", clientOrderId = randomUUID() }) {
  if (!accountId || !marketId) throw new Error("A specific live account and market must be configured.");
  if (!["buy", "sell"].includes(side)) throw new Error("Order side must be buy or sell.");
  if (![entry, stop, target, riskUsd, contractMultiplier, sizeStep, leverage].every(positive)) throw new Error("Entry, stop, target, risk, contract multiplier, size step, and leverage must be positive verified numbers.");
  if (side === "buy" && !(stop < entry && target > entry)) throw new Error("A buy requires stop below entry and target above entry.");
  if (side === "sell" && !(stop > entry && target < entry)) throw new Error("A sell requires stop above entry and target below entry.");
  if (!["cross", "isolated"].includes(marginMode)) throw new Error("Unsupported margin mode.");

  const rawSize = riskUsd / (Math.abs(entry - stop) * contractMultiplier);
  const size = floorToStep(rawSize, sizeStep);
  if (!positive(size)) throw new Error("Calculated order size is below the verified market size step.");
  return {
    client_order_id: clientOrderId,
    type: "limit",
    account_id: accountId,
    market_id: marketId,
    side,
    size,
    limit_price: entry,
    leverage,
    margin_mode: marginMode,
    take_profit_price: target,
    stop_loss_price: stop,
  };
}

export function createLiveExecution({ env = process.env, fetchImpl = fetch, ledger, reconcile, now = () => Date.now() } = {}) {
  const config = liveExecutionConfig(env);
  const state = { enabled: config.enabled && config.acknowledged, lastAttemptAt: null, lastOrderId: null, lastError: null };

  async function api(path, options = {}) {
    const response = await fetchImpl(API_BASE + path, {
      ...options,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: "application/json",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      },
      signal: AbortSignal.timeout(12000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(`MyFundedPerps API returned HTTP ${response.status}`);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload?.data ?? payload;
  }

  async function placeProtectedLimit(proposal, riskState) {
    if (!state.enabled) throw new Error("Live execution is disabled. Both MFP_LIVE_EXECUTION_ENABLED and MFP_LIVE_TRADING_ACK must be true.");
    if (!config.apiKey.startsWith("fp_live_")) throw new Error("A live MyFundedPerps API key is required.");
    if (!config.accountId || !config.marketId) throw new Error("MFP_LIVE_ACCOUNT_ID and MFP_MARKET_ID must identify one exact account and market.");
    
    if (typeof ledger?.createIntent !== "function" || typeof ledger?.markSubmitted !== "function") throw new Error("A durable order ledger is required before live execution.");
    if (typeof reconcile !== "function") throw new Error("An authoritative account reconciliation callback is required.");

    const snapshot = await reconcile(config.accountId);
    if (!snapshot?.verified || snapshot.accountId !== config.accountId) throw new Error("Account reconciliation is incomplete or does not match the configured account.");
    if (!snapshot?.riskVerified || !snapshot?.positionsVerified || !snapshot?.workingOrdersVerified) throw new Error("Risk, positions, and working orders must all be verified before placement.");
    const policyPayload = await api("/v1/accounts/" + encodeURIComponent(config.accountId) + "/trading-policy");
    const policy = policyPayload?.policy || policyPayload;
    if (!policy || typeof policy.manual_trading_blocked !== "boolean" || typeof policy.opening_exposure_restricted !== "boolean") throw new Error("MFP trading-policy snapshot is incomplete; live execution is locked.");
    if (policy.manual_trading_blocked || policy.opening_exposure_restricted || policy.copy_scope_blocked === true || policy.copy_follower_locked === true || policy.restriction || policy.competition) throw new Error("MFP account policy reports an account restriction or lock; opening orders are blocked.");
    if (policy.trading_halt === true || policy.trading_halt?.active === true || policy.trading_halt?.halted === true) throw new Error("MFP reports an active trading halt.");
    if (!riskState?.approved || riskState.accountId !== config.accountId) throw new Error("A fresh deterministic risk approval for this exact account is required.");
    if (!positive(riskState.riskUsd) || riskState.riskUsd > 25) throw new Error("Initial live risk is capped at $25 per trade.");
    if (![snapshot.dailyLoss, snapshot.totalLoss, snapshot.openPositions, snapshot.tradesToday, snapshot.openOrders].every((n) => Number.isFinite(Number(n)) && Number(n) >= 0)) throw new Error("Account risk and exposure fields are incomplete; live execution is locked.");
    if (Number(snapshot.dailyLoss) + riskState.riskUsd > 75) throw new Error("Daily loss stop would be exceeded.");
    if (Number(snapshot.totalLoss) + riskState.riskUsd > 300) throw new Error("Maximum loss limit would be exceeded.");
    if (Number(snapshot.openPositions) >= 2 || Number(snapshot.tradesToday) >= 2) throw new Error("Account trade or position limit reached.");
    if (Number(snapshot.openOrders) >= 2) throw new Error("Working-order cap reached; reconcile before another entry.");
    if (!Array.isArray(snapshot.positions) || !Array.isArray(snapshot.workingOrders)) throw new Error("Detailed positions and working orders are required to protect existing exits.");
    if (snapshot.positions.some((position) => position.market_id === config.marketId && Number(position.size) > 0)) throw new Error("An open position already exists on this market; refusing to overlap or replace its protective exits.");
    if (snapshot.workingOrders.some((working) => working.market_id === config.marketId && !["filled", "canceled", "rejected", "expired"].includes(String(working.status || "").toLowerCase()))) throw new Error("A working order already exists on this market; refusing duplicate exposure.");

    const marketPayload = await api("/v1/markets");
    const marketRows = Array.isArray(marketPayload) ? marketPayload : Array.isArray(marketPayload?.items) ? marketPayload.items : [];
    const market = marketRows.find((row) => row?.market_id === config.marketId || row?.id === config.marketId);
    if (!market) throw new Error("Configured market was not found in the authenticated MFP market list.");
    if (market.default_venue === false || market.reduce_only === true || market.trading_enabled === false || market.status === "inactive") throw new Error("Configured market is not the selected venue for new exposure.");
    const haltedCategories = policy.trading_halt?.halted_categories || policy.trading_halt?.categories || [];
    if (Array.isArray(haltedCategories) && market.category && haltedCategories.includes(market.category)) throw new Error("MFP has halted new exposure for this market category.");
    const contractMultiplier = Number(market.contract_size);
    const sizeStep = Number(market.size_step);
    const minSize = Number(market.min_size);
    const minNotional = Number(market.min_notional);
    const tickSize = Number(market.tick_size);
    const maxLeverage = Number(market.max_leverage);
    if (![contractMultiplier, sizeStep, minSize, minNotional, tickSize, maxLeverage].every(positive)) throw new Error("MFP market metadata is incomplete; contract size, size step, min size, min notional, tick size, and max leverage must be verified.");
    if (config.leverage > maxLeverage) throw new Error("Configured leverage exceeds the MFP market maximum.");
    const order = buildProtectedLimitOrder({
      accountId: config.accountId, marketId: config.marketId,
      side: proposal.side === "long" ? "buy" : proposal.side === "short" ? "sell" : null,
      entry: Number(proposal.entry), stop: Number(proposal.stop), target: Number(proposal.tp),
      riskUsd: riskState.riskUsd, contractMultiplier,
      sizeStep, leverage: config.leverage, marginMode: config.marginMode, clientOrderId: proposal.clientOrderId || randomUUID(),
    });
    if (order.size < minSize || order.size * order.limit_price * contractMultiplier < minNotional) throw new Error("Calculated order does not meet MFP market minimum size or notional.");
    for (const price of [order.limit_price, order.take_profit_price, order.stop_loss_price]) {
      const ticks = price / tickSize;
      if (Math.abs(ticks - Math.round(ticks)) > 1e-7) throw new Error("Entry, TP, and SL must align to the market tick size.");
    }
    const idempotencyKey = randomUUID();
    const intent = await ledger.createIntent({ clientOrderId: order.client_order_id, idempotencyKey, accountId: config.accountId, marketId: config.marketId, request: order, createdAt: new Date(now()).toISOString() });
    if (!intent) throw new Error("Durable order intent was not committed; placement canceled.");

    state.lastAttemptAt = new Date(now()).toISOString();
    try {
      let result;
      try {
        result = await api("/v1/orders", {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey },
          body: JSON.stringify(order),
        });
      } catch (placementError) {
        // A timeout can occur after acceptance. Recover by client_order_id; never blindly resubmit.
        const recovered = await api("/v1/orders?client_order_id=" + encodeURIComponent(order.client_order_id)).catch(() => null);
        const rows = Array.isArray(recovered?.data) ? recovered.data : Array.isArray(recovered) ? recovered : [];
        const match = rows.find((row) => row?.client_order_id === order.client_order_id);
        if (!match?.id || !match?.status) throw placementError;
        result = match;
      }
      const placed = result?.order || result;
      if (!placed?.id || !placed?.status) throw new Error("Order response lacked a verifiable order ID or status.");
      if (placed.account_id && placed.account_id !== config.accountId) throw new Error("Returned order account does not match the configured account.");
      const attachedTp = Number(placed.attached_take_profit_price ?? placed.take_profit_price);
      const attachedSl = Number(placed.attached_stop_loss_price ?? placed.stop_loss_price);
      if (attachedTp !== order.take_profit_price || attachedSl !== order.stop_loss_price) {
        throw new Error("Broker response did not confirm both attached TP and SL prices; order requires immediate manual reconciliation.");
      }
      await ledger.markSubmitted(order.client_order_id, { orderId: placed.id, status: placed.status, response: result });
      state.lastOrderId = placed.id;
      state.lastError = null;
      return { status: "submitted", orderId: placed.id, orderStatus: placed.status, clientOrderId: order.client_order_id, size: order.size, takeProfit: order.take_profit_price, stopLoss: order.stop_loss_price, protectionVerified: true };
    } catch (error) {
      state.lastError = error.message;
      await ledger.markUncertain?.(order.client_order_id, { error: error.message });
      throw error;
    }
  }

  return { state, placeProtectedLimit };
}

export { TERMINAL as TERMINAL_ORDER_STATUSES };
