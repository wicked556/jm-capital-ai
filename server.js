// JM CAPITAL AI backend: READ-ONLY market-data relay.
// Provider: authenticated MyFundedPerps read-only market-data stream.
// API key stays server-side in Railway FP_API_KEY. No order-placement code.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT) || 10000;
const SYMBOL = process.env.MFP_SYMBOL;      // provider "coin", e.g. XAUUSDT
const PROVIDER = process.env.MFP_PROVIDER;  // e.g. binance
const API_KEY = process.env.FP_API_KEY;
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
const seenFields = new Set();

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
function statusObj() {
  const now = Date.now();
  return { type: "status", feed: feedState(), connected: S.upstreamOpen, symbol: SYMBOL || null, provider: PROVIDER || null,
    lastFrameAt: S.lastFrameAt ? new Date(S.lastFrameAt).toISOString() : null,
    lastTickAt: S.lastTickAt ? new Date(S.lastTickAt).toISOString() : null,
    tickAgeMs: S.lastTickAt ? now - S.lastTickAt : null, lastError: S.lastError,
    providerState: S.providerState, subscriptions: S.subs, intervals: INTERVALS };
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

function onTick(e) {
  const price = num(e.price);
  if (!price || (e.symbol && e.symbol !== SYMBOL)) { S.tickRejects++; return; }
  const rec = { price, kind: e.kind || "unknown", time: Number(e.time) || null, receivedAt: e.receivedAt || null,
    provider: e.provider, symbol: e.symbol, seen: Date.now() };
  S.ticks[rec.kind] = rec; S.lastTickAt = rec.seen; S.ticksIn++;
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
    low: num(e.low), close: num(e.close), volume: Number(e.volume) || 0, isFinal: !!e.isFinal, source: "provider" };
  if (!c.openTime || !c.open || !c.high || !c.low || !c.close) return;
  const m = candles[e.interval]; m.set(c.openTime, c);
  if (m.size > MAX_CANDLES) m.delete([...m.keys()].sort((x, y) => x - y)[0]);
  broadcast({ type: "candle", interval: c.interval, bar: c });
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
    case "sub_ok": subChan.set(f.sub, idChan[f.id]); S.subs[idChan[f.id]] = "ok"; log(`subscription ok channel=${idChan[f.id]}`); break;
    case "sub_err": S.subs[idChan[f.id]] = "error"; S.lastError = `subscription ${idChan[f.id]} rejected: ${JSON.stringify(f.error)}`; log(S.lastError); break;
    case "events": for (const ev of f.events || []) onEvent(ev, subChan.get(f.sub)); break;
    case "snapshot_end": log(`snapshot_end id=${f.id}`); break;
    case "draining": log("provider draining, reconnecting"); upstream && upstream.close(); break;
    case "end": log(`provider ended subscription id=${f.id}`); upstream && upstream.close(); break;
    case "res": if (f.upstreamReadAgeMs !== undefined) S.upstreamReadAgeMs = f.upstreamReadAgeMs; break;
    case "err": S.lastError = `provider error: ${JSON.stringify(f.error)}`; log(S.lastError); break;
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
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ service: "JM CAPITAL AI", ...statusObj(), price: S.price, framesIn: S.framesIn, ticksIn: S.ticksIn }));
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
process.on("SIGTERM", () => { log("SIGTERM, shutting down"); server.close(); process.exit(0); });
server.listen(PORT, () => { log(`JM CAPITAL AI read-only data relay on ${PORT}`); connectUpstream(); });

