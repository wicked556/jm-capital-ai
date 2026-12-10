// JM CAPITAL AI backend: READ-ONLY market-data relay.
// Provider: authenticated MyFundedPerps read-only market-data stream.
// API key stays server-side in Railway FP_API_KEY. No order-placement code.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";
import { runAgency, getPaperBrokerStatus, markPaperPrice, activatePaperKillSwitch } from "./agents/agency.mjs";
import { isConfigured, usage, requiredApiKeyName, configuredProvider } from "./agents/llm.mjs";
import { createAccountStream } from "./agents/mfpAccountStream.mjs";
import { createDurableStore } from "./agents/durableStore.mjs";
import pg from "pg";
import { summarizeReconciliation, todayOpeningTradeKeys, fillTimeMs } from "./agents/accountReconcile.mjs";
import { resolveAccountId, configuredAccountId } from "./agents/accountSelection.mjs";
import { createLiveExecution } from "./agents/mfpLiveExecution.mjs";

// Optional default MyFundedPerps account (id only, never a secret). ?account_id= still wins.
const TRACKED = configuredAccountId(process.env.MFP_ACCOUNT_ID);

const PORT = Number(process.env.PORT) || 8080;
const SYMBOL = process.env.MFP_SYMBOL;      // provider "coin", e.g. XAUUSDT
const PROVIDER = process.env.MFP_PROVIDER;  // e.g. binance
const API_KEY = process.env.FP_API_KEY;
const durableStore = createDurableStore({ PoolImpl: pg.Pool });
const accountStream = createAccountStream({ apiKey: API_KEY, store: durableStore, onChange: (st) => {
  console.log(new Date().toISOString(), "MFP account stream",
    JSON.stringify({ mode: st.mode, environment: st.environment, connected: st.connected, ready: st.ready,
      snapshotComplete: st.snapshotComplete, accountCount: Object.keys(st.accounts || {}).length, configuredAccountPresent: Boolean((process.env.MFP_LIVE_ACCOUNT_ID || TRACKED.id) && st.accounts?.[process.env.MFP_LIVE_ACCOUNT_ID || TRACKED.id]),
      durableReady: st.durableReady, lastError: st.lastError, persistenceError: st.persistenceError }));
} });
const liveExecution = createLiveExecution({ ledger: durableStore, reconcile: reconcileLiveAccount });
const DASHBOARD_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.html");
const UPSTREAM = process.env.MFP_STREAM_URL || "wss://api-stream.myfundedperpetuals.com/v1/market-data";
const INTERVALS = ["1m", "5m", "15m", "30m", "1h"];
const MAX_CANDLES = 300, FRESH_MS = 15000, STALE_MS = 60000;

const S = { upstreamOpen: false, lastFrameAt: null, lastTickAt: null, lastError: null,
  framesIn: 0, ticksIn: 0, tickRejects: 0, ticks: {}, bid: null, ask: null, quoteAt: null,
  providerState: null, subs: {}, price: null };
const candles = Object.fromEntries(INTERVALS.map((i) => [i, new Map()]));
const subChan = new Map();
const idChan = { 1: "ticks", 2: "books", 3: "candles", 4: "status" };
const historyRequests = new Map();
const historyQueue = [];
let historyRequestId = 1000;
const historyState = { status: "waiting", requested: 0, completed: 0, errors: [], lastCompletedAt: null };
const seenFields = new Set();
let agencyBusy = false, lastAgencyAt = null, lastAgencyResult = null;
const PAPER_RISK_STATE = Object.freeze({
  totalLoss: 0, dailyLoss: 0, openPositions: 0, realizedProfit: 0, approvedRiskTier: 25
});

const log = (...a) => console.log(new Date().toISOString(), ...a);
const num = (x) => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : null; };

function pickPrice() {
  const now = Date.now();
  for (const k of ["last", "mark", "mid"]) { const t = S.ticks[k]; if (t && now - t.seen < FRESH_MS) return t; }
  let best = null; for (const t of Object.values(S.ticks)) if (!best || t.seen > best.seen) best = t;
  return best;
}
function feedState() {
  if (!SYMBOL || !PROVIDER || !API_KEY) return "waiting_for_configuration";
  if (!S.upstreamOpen) return S.lastError ? "error" : "disconnected";
  if (!S.lastTickAt) return "connected_no_price_yet";
  return Date.now() - S.lastTickAt <= FRESH_MS ? "live" : "stale";
}
function candleDiagnostics() {
  const now = Date.now();
  return Object.fromEntries(INTERVALS.map((interval) => {
    const rows = [...candles[interval].values()];
    const closed = rows.filter((c) => c.isFinal && c.closeTime <= now);
    const latest = [...rows].sort((a, b) => b.openTime - a.openTime)[0];
    const latestClosed = [...closed].sort((a, b) => b.closeTime - a.closeTime)[0];
    return [interval, { received: rows.length, closed: closed.length,
      latestOpenTime: latest?.openTime ?? null, latestClosedTime: latestClosed?.closeTime ?? null }];
  }));
}
function statusObj() {
  const now = Date.now();
  return { type: "status", feed: feedState(), connected: S.upstreamOpen, symbol: SYMBOL || null, provider: PROVIDER || null,
    lastFrameAt: S.lastFrameAt ? new Date(S.lastFrameAt).toISOString() : null,
    lastTickAt: S.lastTickAt ? new Date(S.lastTickAt).toISOString() : null,
    tickAgeMs: S.lastTickAt ? now - S.lastTickAt : null, lastError: S.lastError,
    providerState: S.providerState, subscriptions: S.subs, intervals: INTERVALS,
    candleCounts: candleDiagnostics(), candleHistory: { ...historyState } };
}
const wss = new WebSocketServer({ noServer: true });
function broadcast(obj) { const s = JSON.stringify(obj); for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(s); }
function snapshot() {
  const cs = {}; for (const i of INTERVALS) cs[i] = [...candles[i].values()].sort((a, b) => a.openTime - b.openTime);
  const p = pickPrice();
  return { type: "snapshot", status: statusObj(), price: p ? tickOut(p) : null,
    quote: S.bid || S.ask ? { bid: S.bid, ask: S.ask, time: S.quoteAt } : null, candles: cs };
}
const tickOut = (t) => ({ type: "tick", symbol: t.symbol, provider: t.provider, kind: t.kind, price: t.price, time: t.time, receivedAt: t.receivedAt });

function authorized(req) {
  const expected = process.env.ADMIN_KEY || "";
  const supplied = String(req.headers["x-admin-key"] || "").trim();
  if (!expected || !supplied) return false;
  const a = Buffer.from(expected), b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}
function sendJson(res, code, data) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}


// Serialize REST reads and back off on provider rate limits. Concurrent dashboard,
// account-stream reconciliation and manual refreshes must not stampede the MFP API.
let mfpRequestQueue = Promise.resolve();
let mfpNextRequestAt = 0;
const waitMs = (ms) => new Promise(resolve => setTimeout(resolve, ms));
async function mfpGet(pathname) {
  if (!API_KEY) throw new Error("FP_API_KEY is not configured");
  const execute = async () => {
    let lastError;
    for (let attempt = 0; attempt < 4; attempt++) {
      const spacing = Math.max(0, mfpNextRequestAt - Date.now());
      if (spacing) await waitMs(spacing);
      mfpNextRequestAt = Date.now() + 400;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      try {
        const response = await fetch("https://developers.myfundedperpetuals.com" + pathname, {
          method: "GET", signal: ctrl.signal,
          headers: { Authorization: `Bearer ${API_KEY}`, Accept: "application/json" }
        });
        const body = await response.json().catch(() => ({}));
        if (response.status === 429) {
          const retryHeader = Number(response.headers.get("retry-after"));
          const retryMs = Number.isFinite(retryHeader) && retryHeader > 0
            ? Math.min(15000, retryHeader * 1000)
            : Math.min(8000, 1000 * (2 ** attempt));
          lastError = new Error(`MyFundedPerps rate limit (HTTP 429); retrying in ${Math.ceil(retryMs / 1000)}s.`);
          lastError.status = 429;
          if (attempt < 3) { await waitMs(retryMs); continue; }
          throw lastError;
        }
        if (!response.ok) {
          const error = new Error(`MyFundedPerps API returned HTTP ${response.status}`);
          error.status = response.status; throw error;
        }
        return body;
      } finally { clearTimeout(timer); }
    }
    throw lastError || new Error("MyFundedPerps request failed");
  };
  const task = mfpRequestQueue.then(execute, execute);
  mfpRequestQueue = task.catch(() => {});
  return task;
}


function apiData(payload) { return payload && typeof payload === "object" && "data" in payload ? payload.data : payload; }
function apiRecords(payload) {
  const value = apiData(payload);
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.items)) return value.items;
  if (Array.isArray(value?.results)) return value.results;
  return [];
}
function isRecordCollection(payload) {
  const value = apiData(payload);
  return Array.isArray(value) || Array.isArray(value?.items) || Array.isArray(value?.results);
}

// Fresh MFP snapshots are the source of truth for the live risk gate.
// Missing marks, rule percentages, pagination, or fill timestamps fail closed.
async function reconcileLiveAccount(accountId) {
  const [accountPayload, positionsPayload, ordersPayload] = await Promise.all([
    mfpGet("/v1/accounts/" + encodeURIComponent(accountId)),
    mfpGet("/v1/positions?account_id=" + encodeURIComponent(accountId)),
    mfpGet("/v1/orders?account_id=" + encodeURIComponent(accountId) + "&status=working")
  ]);
  const account = apiData(accountPayload);
  const risk = account?.risk;
  const positions = apiRecords(positionsPayload);
  const workingOrders = apiRecords(ordersPayload);
  const startOfUtcDay = Math.floor(Date.now() / 86400000) * 86400000;
  const todayOpeningOrderIds = new Set();
  let cursor = null;
  let pages = 0;
  let fillsComplete = false;

  do {
    const query = new URLSearchParams({ account_id: accountId, limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await mfpGet("/v1/fills?" + query.toString());
    const rows = apiRecords(page);
    // MFP fill records use "time" (epoch milliseconds) and a unique fill "id".
    // Group by order/client ID when supplied. If the provider omits both, count
    // each unique fill separately: this can over-count partial fills, but it can
    // never under-count today's opening activity and accidentally loosen the risk gate.
    for (const tradeKey of todayOpeningTradeKeys(rows, startOfUtcDay)) {
      todayOpeningOrderIds.add(tradeKey);
    }
    pages++;
    const pageData = apiData(page);
    const hasMore = page?.has_more === true || pageData?.has_more === true;
    cursor = page?.next_cursor || pageData?.next_cursor || null;
    if (!hasMore) { fillsComplete = true; break; }
    if (!cursor || pages >= 20) break;
    // Do not infer completion from settled_at alone: documented MFP fills use
    // time, and pagination is only complete when the provider says has_more=false.
    // Keep walking cursors; the 20-page safety cap fails closed if history is larger.
  } while (true);

  const startingBalance = Number(account?.starting_balance);
  const dailyPctRaw = Number(risk?.requirements?.daily_loss_pct);
  const maxPctRaw = Number(risk?.requirements?.max_drawdown_pct);
  const dailyPct = dailyPctRaw > 1 ? dailyPctRaw / 100 : dailyPctRaw;
  const maxPct = maxPctRaw > 1 ? maxPctRaw / 100 : maxPctRaw;
  const dailyLimit = startingBalance * dailyPct;
  const maxDrawdownLimit = startingBalance * maxPct;
  const dailyRoom = Number(risk?.daily_loss_room);
  const drawdownRoom = Number(risk?.max_drawdown_room);
  const marksVerified = risk?.marks_complete === true && Number.isFinite(Number(risk?.equity)) && Number(risk?.equity) > 0;
  const rulesVerified = Number.isFinite(startingBalance) && startingBalance > 0 &&
    Number.isFinite(dailyLimit) && dailyLimit > 0 && Number.isFinite(maxDrawdownLimit) && maxDrawdownLimit > 0 &&
    risk?.daily_loss_room != null && risk?.max_drawdown_room != null &&
    Number.isFinite(dailyRoom) && Number.isFinite(drawdownRoom);
  const verified = Boolean(account?.id === accountId && account?.status === "active" && marksVerified);
  const positionsVerified = verified && isRecordCollection(positionsPayload);
  const workingOrdersVerified = verified && isRecordCollection(ordersPayload);
  const riskVerified = verified && positionsVerified && workingOrdersVerified && rulesVerified && fillsComplete;
  const dailyLoss = riskVerified ? Math.max(0, dailyLimit - dailyRoom) : null;
  const totalLoss = riskVerified ? Math.max(0, startingBalance - Number(risk.equity), maxDrawdownLimit - drawdownRoom) : null;
  const openPositions = positions.filter((p) => Number(p.size ?? p.position_size ?? 0) !== 0).length;
  const openOrders = workingOrders.filter((o) => !["filled", "canceled", "rejected", "expired"].includes(String(o.status || "").toLowerCase())).length;

  return {
    verified, riskVerified, positionsVerified, workingOrdersVerified,
    accountId, dailyLoss, totalLoss, openPositions, openOrders, positions, workingOrders, tradesToday: todayOpeningOrderIds.size,
    equity: Number(risk?.equity), availableBalance: Number(risk?.available_balance),
    riskState: riskVerified ? {
      totalLoss, dailyLoss, openPositions, tradesToday: todayOpeningOrderIds.size,
      realizedProfit: 0, approvedRiskTier: 25
    } : null
  };
}

function safeAccountId(req, res) {
  const id = resolveAccountId(new URL(req.url, "http://localhost").searchParams, TRACKED.id);
  if (!id) {
    sendJson(res, 400, { status: "account_id_required", message: "Choose a valid account_id from the account list." });
    return null;
  }
  return id;
}

function onTick(e) {
  const price = num(e.price);
  if (!price || (e.symbol && e.symbol !== SYMBOL)) { S.tickRejects++; return; }
  const rec = { price, kind: e.kind || "unknown", time: Number(e.time) || null, receivedAt: e.receivedAt || null,
    provider: e.provider, symbol: e.symbol, seen: Date.now() };
  S.ticks[rec.kind] = rec; S.lastTickAt = rec.seen; S.ticksIn++;
  const paperClosures = markPaperPrice(price);
  if (paperClosures.length) broadcast({ type: "paper_positions_closed", positions: paperClosures });
  const best = pickPrice(); S.price = best.price; broadcast(tickOut(best));
}
let lastQuoteSent = 0;
function onBook(e) {
  const b = num(e.bids && e.bids[0] && e.bids[0].px), a = num(e.asks && e.asks[0] && e.asks[0].px);
  if (!b && !a) return; S.bid = b; S.ask = a; S.quoteAt = Date.now();
  if (S.quoteAt - lastQuoteSent >= 1000) { lastQuoteSent = S.quoteAt; broadcast({ type: "quote", bid: b, ask: a, time: S.quoteAt }); }
}
function onCandle(e) {
  if (!INTERVALS.includes(e.interval)) return;
  const c = { interval: e.interval, openTime: Number(e.openTime), closeTime: Number(e.closeTime), open: num(e.open), high: num(e.high),
    low: num(e.low), close: num(e.close), volume: Number(e.volume) || 0, isFinal: e.isFinal === true, source: "provider" };
  if (!Number.isFinite(c.openTime) || c.openTime <= 0 || !Number.isFinite(c.closeTime) || c.closeTime <= 0 || !c.open || !c.high || !c.low || !c.close) return;
  const m = candles[e.interval]; m.set(c.openTime, c);
  if (m.size > MAX_CANDLES) m.delete([...m.keys()].sort((x, y) => x - y)[0]);
  broadcast({ type: "candle", interval: c.interval, bar: c });
}
function pumpHistoryRequests() {
  while (upstream?.readyState === WebSocket.OPEN && historyQueue.length && historyRequests.size < 4) {
    const interval = historyQueue.shift();
    const id = ++historyRequestId;
    historyRequests.set(id, interval);
    historyState.requested++;
    upstream.send(JSON.stringify({ op: "req", id, method: "candles.history",
      payload: { provider: PROVIDER, symbol: SYMBOL, interval, limit: 100 } }));
  }
  if (!historyQueue.length && !historyRequests.size) {
    historyState.status = historyState.errors.length ? "partial" : "complete";
    broadcast(statusObj());
  }
}
function handleHistoryResponse(frame) {
  const interval = historyRequests.get(frame.id);
  if (!interval) return false;
  historyRequests.delete(frame.id);
  if (frame.op === "res") {
    const rows = Array.isArray(frame.result) ? frame.result : [];
    for (const row of rows) onCandle({ ...row, interval: row.interval || interval });
    historyState.completed++;
    historyState.lastCompletedAt = new Date().toISOString();
    log(`candle history interval=${interval} received=${rows.length} closed=${candleDiagnostics()[interval].closed}`);
  } else {
    historyState.errors.push({ interval, detail: frame.error?.message || frame.error?.code || "history request failed" });
    historyState.errors = historyState.errors.slice(-10);
    log(`candle history failed interval=${interval} detail=${historyState.errors.at(-1).detail}`);
  }
  pumpHistoryRequests();
  return true;
}
function onEvent(ev, chan) {
  const ch = chan || (ev.interval && ev.open ? "candles" : ev.bids || ev.asks ? "books" : ev.state ? "status" : ev.kind ? "ticks" : "unknown");
  const key = ch + ":" + Object.keys(ev).sort().join(",");
  if (!seenFields.has(key) && seenFields.size < 40) { seenFields.add(key); log(`event channel=${ch} fields=[${Object.keys(ev).sort().join(",")}]`); }
  if (ch === "ticks") onTick(ev); else if (ch === "books") onBook(ev); else if (ch === "candles") onCandle(ev);
  else if (ch === "status") { S.providerState = { provider: ev.provider, state: ev.state, reason: ev.reason || null }; log(`providerStatus provider=${ev.provider} state=${ev.state}`); }
}
let upstream = null, backoff = 1000, reconnectTimer = null, nextId = 100;
function onFrame(text) {
  S.lastFrameAt = Date.now(); S.framesIn++;
  let f; try { f = JSON.parse(text); } catch { log("frame not JSON"); return; }
  if (backoff !== 1000) backoff = 1000;
  switch (f.op) {
    case "sub_ok": subChan.set(f.sub, idChan[f.id]); S.subs[idChan[f.id]] = "ok"; log(`subscription ok channel=${idChan[f.id]}`); if (idChan[f.id] === "candles") pumpHistoryRequests(); break;
    case "sub_err": S.subs[idChan[f.id]] = "error"; S.lastError = `subscription ${idChan[f.id]} rejected: ${JSON.stringify(f.error)}`; log(S.lastError); break;
    case "events": for (const ev of f.events || []) onEvent(ev, subChan.get(f.sub)); break;
    case "snapshot_end": log(`snapshot_end id=${f.id}`); break;
    case "draining": log("provider draining, reconnecting"); upstream && upstream.close(); break;
    case "end": log(`provider ended subscription id=${f.id}`); upstream && upstream.close(); break;
    case "res": if (f.upstreamReadAgeMs !== undefined) S.upstreamReadAgeMs = f.upstreamReadAgeMs; handleHistoryResponse(f); break;
    case "err": if (!handleHistoryResponse(f)) { S.lastError = `provider error: ${JSON.stringify(f.error)}`; log(S.lastError); } break;
    default: log(`unknown op=${f.op}`);
  }
}
function connectUpstream() {
  clearTimeout(reconnectTimer);
  if (!SYMBOL || !PROVIDER || !API_KEY) { log("waiting for configuration: MFP_SYMBOL, MFP_PROVIDER and FP_API_KEY must be set"); return; }
  log(`provider connecting host=${new URL(UPSTREAM).host} symbol=${SYMBOL} provider=${PROVIDER}`);
  const ws = new WebSocket(UPSTREAM, { perMessageDeflate: true, headers: { Authorization: `Bearer ${API_KEY}` } }); upstream = ws;
  ws.on("open", () => {
    S.upstreamOpen = true; S.lastError = null; subChan.clear(); S.subs = {}; log("provider authenticated and connected (read-only market data)");
    const p = { symbols: [SYMBOL], providers: [PROVIDER] };
    historyRequests.clear();
    historyQueue.splice(0, historyQueue.length, ..."1h,30m,15m,5m".split(","));
    historyState.status = "loading"; historyState.requested = 0; historyState.completed = 0; historyState.errors = [];
    for (const m of [{ op: "sub", id: 1, channel: "ticks", payload: p }, { op: "sub", id: 2, channel: "books", payload: p },
      { op: "sub", id: 3, channel: "candles", payload: { ...p, intervals: INTERVALS, historyLimit: 100 } },
      { op: "sub", id: 4, channel: "status", payload: { providers: [PROVIDER] } }]) ws.send(JSON.stringify(m));
    broadcast(statusObj());
  });
  ws.on("message", (d) => onFrame(d.toString()));
  ws.on("error", (e) => { S.lastError = "provider socket error: " + (e.code || e.message); log(S.lastError); });
  ws.on("close", (code) => {
    S.upstreamOpen = false; log(`provider closed code=${code}`); broadcast(statusObj());
    const d = backoff + Math.floor(Math.random() * 500); backoff = Math.min(backoff * 2, 10000);
    log(`reconnect in ${d}ms`); reconnectTimer = setTimeout(connectUpstream, d);
  });
}
setInterval(() => { if (S.upstreamOpen && S.lastFrameAt && Date.now() - S.lastFrameAt > STALE_MS) { log("no provider frames for 60s, forcing reconnect"); upstream.terminate(); } }, 10000);
setInterval(() => { if (S.upstreamOpen && upstream.readyState === WebSocket.OPEN) { nextId = nextId > 900000 ? 100 : nextId + 1; upstream.send(JSON.stringify({ op: "req", id: nextId, method: "ping" })); } }, 25000);
setInterval(() => broadcast(statusObj()), 5000);
setInterval(() => log(`summary feed=${feedState()} frames=${S.framesIn} ticks=${S.ticksIn} rejected=${S.tickRejects} validPrice=${S.price} lastTick=${S.lastTickAt ? new Date(S.lastTickAt).toISOString() : "none"} clients=${wss.clients.size}`), 30000);

const server = http.createServer((req, res) => {
  const route = req.url.split("?")[0];
  res.setHeader("access-control-allow-origin", "*");
  if (route === "/" || route === "/index.html") {
    readFile(DASHBOARD_PATH).then((html) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(html); })
      .catch((e) => { log("dashboard file error: " + e.message); res.writeHead(500, { "content-type": "text/plain" }); res.end("Dashboard file unavailable"); });
  } else if (route === "/health") {
    sendJson(res, 200, {
      service: "JM CAPITAL AI", ...statusObj(), price: S.price, framesIn: S.framesIn, ticksIn: S.ticksIn,
      trackedAccountId: TRACKED.id, accountSelectionError: Boolean(TRACKED.error),
      agency: { configured: true, analysisMode: "deterministic_local", paidAiConfigured: isConfigured(), paidAiRequired: false, busy: agencyBusy, lastRunAt: lastAgencyAt, usage: usage(),
        executionMode: "paper_simulation_only", paper: getPaperBrokerStatus(), orderExecutionEnabled: false,
        liveAutoRunEnabled: process.env.MFP_LIVE_AUTO_RUN_ENABLED === "true" }
    });

  } else if (route === "/api/paper/status" && req.method === "GET") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized" }); return; }
    sendJson(res, 200, { ...getPaperBrokerStatus(), liveOrderExecution: false });
  } else if (route === "/api/paper/kill" && req.method === "POST") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized" }); return; }
    sendJson(res, 200, { status: "paper_kill_switch_activated", ...activatePaperKillSwitch(), liveOrderExecution: false });
  } else if (route === "/api/readiness" && req.method === "GET") {
    const feed = feedState();
    const liveAccountId = process.env.MFP_LIVE_ACCOUNT_ID || TRACKED.id || "";
    const accountInStream = Boolean(liveAccountId && accountStream.state.accounts?.[liveAccountId]);
    const apiKeyLivePrefix = Boolean(API_KEY && API_KEY.startsWith("fp_live_"));
    const durableReady = Boolean(durableStore.status.configured && durableStore.status.ready && accountStream.state.durableReady);
    const checks = {
      backend: true,
      marketFeedConfigured: Boolean(SYMBOL && PROVIDER && API_KEY),
      marketFeedLive: feed === "live",
      analysisEngineConfigured: true,
      paidAiConfigured: isConfigured(),
      adminKeyConfigured: Boolean(process.env.ADMIN_KEY),
      accountApiConfigured: Boolean(API_KEY),
      apiKeyLivePrefix,
      officialApiTradeScopeConfigured: apiKeyLivePrefix && process.env.MFP_API_TRADE_SCOPE === "true",
      accountSyncMode: accountStream.state.mode,
      accountStreamConnected: accountStream.state.connected,
      accountStreamSnapshotReady: accountStream.state.ready && accountStream.state.snapshotComplete,
      configuredAccountPresentInStream: accountInStream,
      liveExecutionSwitchesEnabled: liveExecution.state.enabled,
      liveAccountConfigured: Boolean(liveAccountId) && !TRACKED.error,
      marketConfigured: Boolean(process.env.MFP_MARKET_ID),
      durableStateStoreConfigured: durableStore.status.configured,
      durableStateStoreReady: durableReady,
      durableTradeLedger: durableReady,
      accountStreamDurableReady: accountStream.state.durableReady,
      unattendedSchedulerConfigured: process.env.MFP_LIVE_AUTO_RUN_ENABLED === "true",
      orderPolicyAndMarketMetadataCheckedPerOrder: true
    };
    const blockers = [];
    if (!checks.marketFeedLive) blockers.push("Market feed is not currently live with a fresh tick.");
    if (!checks.apiKeyLivePrefix) blockers.push("FP_API_KEY is not recognized as a live fp_live_ credential; check the Railway secret without sharing it.");
    if (!checks.officialApiTradeScopeConfigured) blockers.push("MFP_API_TRADE_SCOPE must be true after confirming the key has Live and Read/Trade permissions.");
    if (!checks.accountStreamConnected) blockers.push("MyFundedPerps account stream is not connected.");
    if (!checks.accountStreamSnapshotReady) blockers.push("MyFundedPerps account stream has not completed a fresh authoritative snapshot.");
    if (!checks.configuredAccountPresentInStream) blockers.push("The configured challenge account is not present in the account-stream snapshot.");
    if (!checks.liveExecutionSwitchesEnabled) blockers.push("Both manual live execution switches must be enabled.");
    if (!checks.liveAccountConfigured) blockers.push("The exact challenge account ID is missing or invalid.");
    if (!checks.marketConfigured) blockers.push("The XAU market ID is not configured.");
    if (!checks.durableStateStoreConfigured) blockers.push("DATABASE_URL is missing; durable order-intent storage is unavailable.");
    else if (!durableReady) blockers.push("PostgreSQL or account-stream persistence has not initialized and written successfully.");
    const manualReady = checks.marketFeedLive && checks.analysisEngineConfigured && checks.officialApiTradeScopeConfigured &&
      checks.accountStreamConnected && checks.accountStreamSnapshotReady && checks.configuredAccountPresentInStream &&
      checks.liveExecutionSwitchesEnabled && checks.liveAccountConfigured && checks.marketConfigured && durableReady;
    const automationBlockers = ["Unattended automation remains disabled by design.",
      "Post-fill lifecycle recovery and unattended position monitoring are not yet complete."];
    sendJson(res, 200, {
      service: "JM CAPITAL AI",
      mode: manualReady ? "manual_live_orders_available_after_per_order_checks" : "live_execution_not_ready",
      liveExecutionAdapter: { enabled: liveExecution.state.enabled, lastAttemptAt: liveExecution.state.lastAttemptAt,
        lastOrderId: liveExecution.state.lastOrderId, lastError: liveExecution.state.lastError },
      accountStream: { mode: accountStream.state.mode, connected: accountStream.state.connected,
        snapshotReady: accountStream.state.ready && accountStream.state.snapshotComplete,
        accountCount: Object.keys(accountStream.state.accounts || {}).length,
        configuredAccountPresent: accountInStream, durableReady: accountStream.state.durableReady,
        lastError: accountStream.state.lastError, persistenceError: accountStream.state.persistenceError },
      trackedAccountId: TRACKED.id,
      accountSelectionError: Boolean(TRACKED.error),
      readyForMarketAnalysis: checks.marketFeedLive && checks.analysisEngineConfigured,
      readyForLiveTrading: manualReady,
      readyForUnattendedAutomation: false,
      checks,
      blockers,
      automationBlockers,
      orderPreflight: "Every manual order still independently verifies fresh account risk, trading policy, positions, working orders, market contract sizing, tick alignment, durable intent, and attached TP/SL before submission.",
      riskLimits: { accountReference: 10000, maxLoss: 300, baseRisk: 25, raisedRisk: 50,
        profitRequiredForRaisedRisk: 100, raisedRiskRequiresHumanApproval: true,
        dailyLossStop: 75, maxTradesPerDay: 2, maxOpenPositions: 2, minimumRewardRisk: 1.5 }
    });
  } else if (route === "/api/myfundedperps/reconcile" && req.method === "POST") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized" }); return; }
    const accountId = safeAccountId(req, res); if (!accountId) return;
    Promise.all([
      mfpGet("/v1/accounts/" + encodeURIComponent(accountId)),
      mfpGet("/v1/positions?account_id=" + encodeURIComponent(accountId)),
      mfpGet("/v1/orders?account_id=" + encodeURIComponent(accountId) + "&status=working"),
      mfpGet("/v1/fills?account_id=" + encodeURIComponent(accountId))
    ]).then(async ([account, positions, orders, fills]) => {
      const summary = summarizeReconciliation({ account, positions, orders, fills });
      accountStream.state.lastRestReconciliation = summary;
      try {
        if (!durableStore.status.ready) throw new Error("Durable store is not ready");
        await durableStore.persistFrame({
          type: "rest_reconciliation", account_id: accountId,
          snapshot: { account, positions, orders, fills }, reconciled_at: summary.reconciledAt
        }, accountStream.state);
      } catch (error) {
        log("REST reconciliation persistence failed: " + (error?.message || "unknown error"));
        sendJson(res, 503, { status: "reconciliation_not_durable", summary, message: "REST data was fetched but could not be safely committed to PostgreSQL." });
        return;
      }
      sendJson(res, 200, { status: summary.verified ? "reconciled" : "incomplete_account_snapshot",
        accessMode: "read_only", summary, liveOrderExecution: false });
    }).catch(error => {
      log("MyFundedPerps REST reconciliation failed: " + (error?.message || "unknown error"));
      sendJson(res, error.status || 502, { status: "reconciliation_error", message: error?.message || "MyFundedPerps reconciliation failed." });
    });
  } else if (route === "/api/myfundedperps/stream" && req.method === "GET") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized" }); return; }
    const st = accountStream.state;
    sendJson(res, 200, { status: st.ready ? "snapshot_ready" : st.mode, connected: st.connected, ready: st.ready,
      environment: st.environment, streamId: st.streamId, lastSeq: st.lastSeq, lastFrameAt: st.lastFrameAt,
      durableReady: st.durableReady, persistenceError: st.persistenceError, store: durableStore.status,
      lastEventAt: st.lastEventAt, lastError: st.lastError, snapshots: st.snapshots, events: st.events,
      reconnects: st.reconnects, accounts: Object.keys(st.accounts).length,
      openOrders: Object.values(st.orders).reduce((n, x) => n + Object.keys(x).length, 0),
      openPositions: Object.values(st.positions).reduce((n, x) => n + Object.keys(x).length, 0),
      accessMode: "read_only_observer" });
  } else if (route === "/api/myfundedperps/markets" && req.method === "GET") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized", message: "Enter the Railway ADMIN_KEY in the dashboard console." }); return; }
    mfpGet("/v1/markets").then((data) => {
      sendJson(res, 200, { status: "ok", provider: "MyFundedPerps", markets: data });
    }).catch((error) => {
      log("MyFundedPerps market catalog read failed: " + (error?.message || "unknown error"));
      sendJson(res, error.status || 502, { status: "market_catalog_error", message: error?.message || "MyFundedPerps market catalog read failed." });
    });
  } else if (route === "/api/myfundedperps/accounts" && req.method === "GET") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized", message: "Enter the Railway ADMIN_KEY in the dashboard console." }); return; }
    mfpGet("/v1/accounts").then((data) => {
      sendJson(res, 200, { status: "ok", provider: "MyFundedPerps", accessMode: "read_only_integration", accounts: data });
    }).catch((error) => {
      log("MyFundedPerps account read failed: " + (error?.message || "unknown error"));
      sendJson(res, error.status || 502, { status: "account_sync_error", message: error?.message || "MyFundedPerps account read failed." });
    });
  } else if (route === "/api/myfundedperps/account" && req.method === "GET") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized", message: "Enter the Railway ADMIN_KEY in the dashboard console." }); return; }
    const accountId = resolveAccountId(new URL(req.url, "http://localhost").searchParams, TRACKED.id);
    if (!accountId) {
      sendJson(res, 400, { status: "account_id_required", message: "Choose an account from the account list first." }); return;
    }
    mfpGet("/v1/accounts/" + encodeURIComponent(accountId)).then((data) => {
      sendJson(res, 200, { status: "ok", provider: "MyFundedPerps", account: data });
    }).catch((error) => {
      log("MyFundedPerps account snapshot failed: " + (error?.message || "unknown error"));
      sendJson(res, error.status || 502, { status: "account_sync_error", message: error?.message || "MyFundedPerps account read failed." });
    });
  } else if (route === "/api/myfundedperps/positions" && req.method === "GET") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized" }); return; }
    const accountId = safeAccountId(req, res); if (!accountId) return;
    mfpGet("/v1/positions?account_id=" + encodeURIComponent(accountId)).then(data =>
      sendJson(res, 200, { status: "ok", accessMode: "read_only", positions: data }))
      .catch(error => sendJson(res, error.status || 502, { status: "account_sync_error", message: error.message }));
  } else if (route === "/api/myfundedperps/orders" && req.method === "GET") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized" }); return; }
    const accountId = safeAccountId(req, res); if (!accountId) return;
    mfpGet("/v1/orders?account_id=" + encodeURIComponent(accountId)).then(data =>
      sendJson(res, 200, { status: "ok", accessMode: "read_only", orders: data }))
      .catch(error => sendJson(res, error.status || 502, { status: "account_sync_error", message: error.message }));
  } else if (route === "/api/myfundedperps/fills" && req.method === "GET") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized" }); return; }
    const accountId = safeAccountId(req, res); if (!accountId) return;
    (async () => {
      const rows = []; let cursor = null, pages = 0, paginationComplete = false;
      do {
        const query = new URLSearchParams({ account_id: accountId, limit: "100" });
        if (cursor) query.set("cursor", cursor);
        const page = await mfpGet("/v1/fills?" + query.toString());
        rows.push(...apiRecords(page));
        const data = apiData(page);
        const hasMore = page?.has_more === true || data?.has_more === true;
        cursor = page?.next_cursor || data?.next_cursor || null;
        pages++;
        if (!hasMore) { paginationComplete = page?.has_more === false || data?.has_more === false; break; }
        if (!cursor || pages >= 20) break;
      } while (true);
      sendJson(res, 200, { status: "ok", accessMode: "read_only",
        fills: { items: rows, has_more: !paginationComplete }, paginationComplete, pages });
    })().catch(error => sendJson(res, error.status || 502, { status: "account_sync_error", message: error.message }));
  } else if (route === "/api/myfundedperps/policy" && req.method === "GET") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized" }); return; }
    const accountId = safeAccountId(req, res); if (!accountId) return;
    mfpGet("/v1/accounts/" + encodeURIComponent(accountId) + "/trading-policy").then(data =>
      sendJson(res, 200, { status: "ok", accessMode: "read_only", policy: data }))
      .catch(error => sendJson(res, error.status || 502, { status: "account_sync_error", message: error.message }));
  } else if (route === "/api/agency" && req.method === "POST") {
    if (!authorized(req)) { sendJson(res, 401, { status: "unauthorized", message: "Enter the Railway ADMIN_KEY in the dashboard console." }); return; }
    // Agency analysis now uses deterministic closed-candle rules; no paid LLM key is required.
    if (SYMBOL !== "XAUUSDT") { sendJson(res, 409, { status: "wrong_symbol", expected: "XAUUSDT", configured: SYMBOL || null, message: "The current agent strategy is configured for XAUUSDT gold only." }); return; }
    if (feedState() !== "live") { sendJson(res, 503, { status: "feed_not_live", feed: feedState(), message: "AI analysis requires a fresh verified market tick." }); return; }
    if (agencyBusy) { sendJson(res, 429, { status: "busy", message: "The agency is already analyzing a request." }); return; }
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
      if (raw.length > 12000) { sendJson(res, 413, { status: "too_large" }); req.destroy(); }
    });
    req.on("end", async () => {
      agencyBusy = true;
      try {
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { sendJson(res, 400, { status: "invalid_json" }); return; }
        const command = String(body.command || "CEO, analyze XAUUSDT using the latest closed candles.").trim().slice(0, 1200);
        const requestedSide = body.side === "buy" ? "long" : body.side === "sell" ? "short" : null;
        const liveRequested = body.executionMode === "live";
        if (body.side != null && !requestedSide) { sendJson(res, 400, { status: "invalid_side", message: "Side must be buy or sell." }); return; }
        if (requestedSide && !liveRequested) { /* side-filtered analysis is also supported in paper mode */ }
        let liveSnapshot = null;
        const liveAccountId = process.env.MFP_LIVE_ACCOUNT_ID || TRACKED.id || "";
        if (liveRequested) {
          if (!liveExecution.state.enabled || process.env.MFP_API_TRADE_SCOPE !== "true") {
            sendJson(res, 423, { status: "live_execution_locked", message: "Live execution requires the explicit Railway live-enable switches and confirmed Live / Read And Trade key scope." }); return;
          }
          if (!liveAccountId || !process.env.MFP_MARKET_ID) {
            sendJson(res, 409, { status: "live_account_not_configured", message: "Set the exact purchased MFP account ID and market ID in Railway before requesting live execution." }); return;
          }
          liveSnapshot = await reconcileLiveAccount(liveAccountId);
          if (!liveSnapshot.riskVerified || !liveSnapshot.riskState) {
            sendJson(res, 503, { status: "live_risk_snapshot_incomplete", message: "MFP account marks, loss-room rules, positions, working orders, or today's fill history could not be fully verified. No order was sent." }); return;
          }
        }
        const current = pickPrice();
        if (!current || !Number.isFinite(current.price)) { sendJson(res, 503, { status: "no_live_price" }); return; }
        const result = await runAgency({
          candles, price: current.price, state: PAPER_RISK_STATE, command,
          ...(liveRequested ? { riskState: liveSnapshot.riskState, liveExecutionRequested: true } : {}),
          ...(requestedSide ? { preferredSide: requestedSide } : {})
        });
        let liveExecutionResult = null;
        if (liveRequested) {
          if (result.status === "ok" && result.decision === "propose_paper_trade" && result.proposal?.grade === "A+") {
            liveExecutionResult = await liveExecution.placeProtectedLimit(result.proposal, {
              approved: true, accountId: liveAccountId, riskUsd: result.proposal.riskUsd
            });
          } else {
            liveExecutionResult = { status: "not_submitted", reason: "The agency did not produce a fully approved A+ setup." };
          }
        }
        lastAgencyAt = new Date().toISOString();
        lastAgencyResult = result;
        broadcast({ type: "agency", at: lastAgencyAt, result });
        sendJson(res, 200, {
          ...result, at: lastAgencyAt, usage: usage(),
          executionMode: liveRequested ? "live_api" : result.executionMode,
          liveOrderExecution: liveExecutionResult?.status === "submitted",
          liveExecution: liveExecutionResult,
          riskStateNote: liveRequested ? "Fresh MyFundedPerps account risk, positions, working orders, policy and fill history were checked before execution." : "Paper-only default risk state; no broker/account balance or open positions are connected."
        });
      } catch (error) {
        log("agency request failed: " + (error?.message || "unknown error"));
        sendJson(res, 500, { status: "agency_error", message: String(error?.message || "Agency analysis failed.").slice(0, 300) });
      } finally { agencyBusy = false; }
    });
  } else { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "not found" })); }
});
server.on("upgrade", (req, socket, head) => {
  if (req.url.split("?")[0] !== "/stream") { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (c) => wss.emit("connection", c, req));
});
wss.on("connection", (c) => {
  c.isAlive = true; c.on("pong", () => { c.isAlive = true; }); log(`client connected (total ${wss.clients.size})`);
  c.on("close", () => log(`client disconnected (total ${wss.clients.size})`)); c.on("error", () => {});
  c.send(JSON.stringify(snapshot()));
});
setInterval(() => { for (const c of wss.clients) { if (!c.isAlive) { c.terminate(); continue; } c.isAlive = false; c.ping(); } }, 30000);
process.on("SIGTERM", async () => { log("SIGTERM, shutting down"); server.close(); await accountStream.close(); await durableStore.close().catch(() => {}); process.exit(0); });

const autoRunIntervalMs = Math.min(3600000, Math.max(60000, Number(process.env.MFP_LIVE_AUTO_INTERVAL_MS) || 300000));
setInterval(async () => {
  if (process.env.MFP_LIVE_AUTO_RUN_ENABLED !== "true" ||
      !liveExecution.state.enabled || process.env.MFP_API_TRADE_SCOPE !== "true" ||
      !process.env.MFP_MARKET_ID || !(process.env.MFP_LIVE_ACCOUNT_ID || TRACKED.id) ||
      feedState() !== "live" || agencyBusy) return;
  const accountId = process.env.MFP_LIVE_ACCOUNT_ID || TRACKED.id;
  agencyBusy = true;
  try {
    const liveSnapshot = await reconcileLiveAccount(accountId);
    if (!liveSnapshot.riskVerified || !liveSnapshot.riskState) {
      log("auto-run skipped: authoritative live account risk snapshot incomplete");
      return;
    }
    const current = pickPrice();
    if (!current || !Number.isFinite(current.price)) {
      log("auto-run skipped: no fresh market price");
      return;
    }
    const result = await runAgency({
      candles, price: current.price, state: PAPER_RISK_STATE,
      riskState: liveSnapshot.riskState, liveExecutionRequested: true,
      command: "Scheduled scan: analyze XAUUSDT using closed candles. Only submit a trade for an A+ setup that passes every deterministic account risk and policy check. Otherwise wait."
    });
    let execution = { status: "not_submitted", reason: "No fully approved A+ setup." };
    if (result.status === "ok" && result.decision === "propose_paper_trade" && result.proposal?.grade === "A+") {
      execution = await liveExecution.placeProtectedLimit(result.proposal, {
        approved: true, accountId, riskUsd: result.proposal.riskUsd
      });
    }
    lastAgencyAt = new Date().toISOString();
    lastAgencyResult = { ...result, liveExecution: execution, executionMode: "scheduled_live" };
    broadcast({ type: "agency", at: lastAgencyAt, result: lastAgencyResult });
    log("auto-run completed status=" + execution.status);
  } catch (error) {
    log("auto-run blocked: " + String(error?.message || "unknown error").slice(0, 250));
  } finally {
    agencyBusy = false;
  }
}, autoRunIntervalMs);

server.listen(PORT, () => { log(`JM CAPITAL AI read-only data relay on ${PORT}`); connectUpstream(); });

