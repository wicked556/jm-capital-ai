// MyFundedPerps account stream observer. This module is read-only and never submits orders.
import WebSocket from 'ws';

const LIVE_URL = 'wss://account-stream.myfundedperpetuals.com/v1/stream';
const TEST_URL = 'wss://account-stream.myfundedperpetuals.com/v1/sandbox/stream';
const TERMINAL_ORDERS = new Set(['filled', 'canceled', 'rejected', 'expired']);
const isoNow = () => new Date().toISOString();

export function applyAccountFrame(state, frame, now = isoNow()) {
  if (Number.isInteger(frame.seq)) {
    state.lastSeq = Math.max(state.lastSeq || 0, frame.seq);
    state.lastSeqAt = now;
  }
  state.lastFrameAt = now;
  if (frame.type === 'hello') {
    const previousStreamId = state.streamId;
    state.streamId = frame.stream_id || state.streamId;
    state.resumed = frame.resumed === true && (!previousStreamId || previousStreamId === state.streamId);
    if (state.resumed) state.ready = state.snapshotComplete && Object.keys(state.accounts).length > 0;
    else {
      state.ready = false; state.snapshotComplete = false; state.lastSeq = 0; state.lastSeqAt = null;
      state.accounts = {}; state.orders = {}; state.positions = {};
    }
    state.mode = 'streaming';
  } else if (frame.type === 'snapshot') {
    const id = frame.account_id || frame.account?.id;
    if (id) {
      state.accounts[id] = frame.account || null;
      state.orders[id] = Object.fromEntries((Array.isArray(frame.orders) ? frame.orders : []).filter(x => x?.id).map(x => [x.id, x]));
      state.positions[id] = Object.fromEntries((Array.isArray(frame.positions) ? frame.positions : []).filter(x => x?.id).map(x => [x.id, x]));
      state.snapshots++;
    }
  } else if (frame.type === 'snapshot_end') {
    state.ready = Object.keys(state.accounts).length > 0;
    state.snapshotComplete = true;
    state.replayComplete = frame.replay?.complete === true;
    state.incompleteAccounts = Array.isArray(frame.replay?.incomplete_accounts) ? frame.replay.incomplete_accounts : [];
  } else if (frame.type === 'account' && frame.event === 'removed') {
    delete state.accounts[frame.account_id];
    delete state.orders[frame.account_id];
    delete state.positions[frame.account_id];
  } else if (frame.type === 'account' && frame.account_id && frame.account) {
    state.accounts[frame.account_id] = frame.account;
  } else if (frame.type === 'order' && frame.account_id && frame.order?.id) {
    const book = state.orders[frame.account_id] ||= {};
    if (TERMINAL_ORDERS.has(frame.event)) delete book[frame.order.id];
    else book[frame.order.id] = frame.order;
  } else if (frame.type === 'position' && frame.account_id && frame.position?.id) {
    const book = state.positions[frame.account_id] ||= {};
    if (frame.event === 'closed') delete book[frame.position.id];
    else book[frame.position.id] = frame.position;
  } else if (frame.type === 'fill' && frame.account_id && frame.fill?.id) {
    state.fills[frame.fill.id] ||= frame.fill;
  } else if (frame.type === 'price_alert' && frame.fire_id) {
    state.priceAlerts[frame.fire_id] ||= frame.alert || frame;
  } else if (frame.type === 'heartbeat' && frame.upstream_connected === false) {
    state.mode = 'upstream_reconnecting';
  } else if (frame.type === 'error') {
    state.lastError = frame.message || frame.code || 'account_stream_error';
  }
  if (['account', 'order', 'position', 'fill'].includes(frame.type)) {
    state.events++;
    state.lastEventAt = now;
  }
  return state;
}

export function createAccountStream({ apiKey = process.env.FP_API_KEY, onChange = () => {}, WebSocketImpl = WebSocket, now = () => Date.now(), store = null } = {}) {
  const state = {
    mode: 'disabled', connected: false, ready: false, snapshotComplete: false,
    environment: null, streamId: null, resumed: false, lastSeq: 0,
    lastSeqAt: null, lastFrameAt: null, lastEventAt: null, lastError: null,
    accounts: {}, orders: {}, positions: {}, fills: {}, priceAlerts: {},
    snapshots: 0, events: 0, reconnects: 0, stale: false,
    replayComplete: false, incompleteAccounts: [], durableReady: false, persistenceError: null
  };
  let socket = null, retry = null, staleTimer = null, stopped = false, backoff = 1000;
  let persistQueue = Promise.resolve();
  const publish = () => { try { onChange({ ...state }); } catch {} };
  const clearTimers = () => { clearTimeout(retry); clearInterval(staleTimer); };
  const reconnect = () => {
    if (stopped) return;
    clearTimeout(retry);
    const wait = backoff + Math.floor(Math.random() * 500);
    backoff = Math.min(backoff * 2, 30000);
    retry = setTimeout(connect, wait);
  };
  const connect = () => {
    if (stopped) return;
    if (!apiKey || (!apiKey.startsWith('fp_live_') && !apiKey.startsWith('fp_test_'))) {
      state.mode = 'waiting_for_valid_api_key'; state.connected = false; publish(); return;
    }
    const sandbox = apiKey.startsWith('fp_test_');
    state.environment = sandbox ? 'sandbox' : 'live';
    const base = sandbox ? TEST_URL : LIVE_URL;
    const params = new URLSearchParams();
    if (state.streamId && state.lastSeqAt) {
      params.set('resume', state.streamId);
      params.set('last_seq', String(state.lastSeq));
      params.set('since', String(Date.parse(state.lastSeqAt)));
    }
    const url = params.size ? base + '?' + params.toString() : base;
    state.mode = 'connecting'; state.connected = false; state.stale = false; state.connectedAt = now(); publish();
    socket = new WebSocketImpl(url, { headers: { Authorization: `Bearer ${apiKey}` }, handshakeTimeout: 12000 });
    socket.on('open', () => {
      state.connected = true; state.lastError = null; backoff = 1000;
      clearInterval(staleTimer);
      staleTimer = setInterval(() => {
        const last = state.lastFrameAt ? Date.parse(state.lastFrameAt) : state.connectedAt;
        if (now() - last > 45000) {
          state.stale = true; state.ready = false; state.mode = 'stale_reconnecting'; publish();
          try { socket.close(); } catch {}
        }
      }, 5000);
      publish();
    });
    socket.on('message', async raw => {
      let frame;
      try { frame = JSON.parse(raw.toString()); }
      catch { state.lastError = 'invalid_json_frame'; publish(); return; }
      const frameStreamId = frame.stream_id || state.streamId;
      if (Number.isInteger(frame.seq) && frameStreamId === state.streamId && frame.seq <= state.lastSeq) return;
      applyAccountFrame(state, frame, isoNow());
      if (store?.status?.configured) {
        const checkpoint = JSON.parse(JSON.stringify(state));
        persistQueue = persistQueue.then(() => store.persistFrame(frame, checkpoint));
        try {
          await persistQueue;
          state.durableReady = true;
          state.persistenceError = null;
        } catch (error) {
          state.durableReady = false;
          state.ready = false;
          state.persistenceError = error.message || 'durable_write_failed';
          state.mode = 'persistence_error';
          stopped = true;
          try { socket.close(); } catch {}
        }
      }
      publish();
    });
    socket.on('error', err => { state.lastError = err.message || 'account_stream_socket_error'; publish(); });
    socket.on('close', code => {
      clearInterval(staleTimer);
      state.connected = false; state.ready = false;
      if (code === 4001 || code === 4013) {
        state.mode = 'credential_rejected';
        state.lastError ||= 'API credential rejected, expired, or not permitted';
        stopped = true;
      } else {
        state.mode = 'reconnecting'; state.reconnects++; publish(); reconnect();
      }
      publish();
    });
  };
  const start = async () => {
    if (store?.status?.configured) {
      try {
        await store.initialize();
        const saved = await store.load();
        if (saved?.state) {
          Object.assign(state, saved.state);
          state.streamId = saved.streamId || state.streamId;
          state.lastSeq = saved.lastSeq || state.lastSeq;
          state.lastSeqAt = saved.lastSeqAt || state.lastSeqAt;
          state.durableReady = true;
          state.ready = false;
          state.mode = 'restored_waiting_for_stream';
        } else state.durableReady = true;
      } catch (error) {
        state.durableReady = false;
        state.ready = false;
        state.mode = 'durable_store_unavailable';
        state.persistenceError = error.message || 'database_initialization_failed';
        state.lastError = 'Durable database unavailable; account state is not safe to use.';
        publish();
        return;
      }
    }
    connect();
  };
  start();
  return {
    state,
    close() { stopped = true; clearTimers(); if (socket) socket.close(); state.mode = 'stopped'; state.connected = false; state.ready = false; publish(); }
  };
}
