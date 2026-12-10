// Official MyFundedPerps account event stream. Read-only observer; never submits orders.
import WebSocket from 'ws';

const LIVE_URL = 'wss://account-stream.myfundedperpetuals.com/v1/stream';
const TEST_URL = 'wss://account-stream.myfundedperpetuals.com/v1/sandbox/stream';

export function createAccountStream({ apiKey = process.env.FP_API_KEY, onChange = () => {} } = {}) {
  const state = {
    mode: 'disabled', connected: false, ready: false, environment: null,
    streamId: null, lastSeq: 0, lastFrameAt: null, lastEventAt: null,
    lastError: null, accounts: {}, orders: {}, positions: {}, fills: {},
    snapshots: 0, events: 0, reconnects: 0
  };
  let socket = null, retry = null, stopped = false, backoff = 1000;

  const publish = () => { try { onChange(state); } catch {} };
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
    const url = apiKey.startsWith('fp_test_') ? TEST_URL : LIVE_URL;
    state.environment = apiKey.startsWith('fp_test_') ? 'sandbox' : 'live';
    state.mode = 'connecting'; state.connected = false; publish();
    socket = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` }, handshakeTimeout: 12000 });
    socket.on('open', () => { state.connected = true; state.lastError = null; backoff = 1000; publish(); });
    socket.on('message', raw => {
      state.lastFrameAt = new Date().toISOString();
      let frame; try { frame = JSON.parse(raw.toString()); } catch { state.lastError = 'invalid_json_frame'; publish(); return; }
      if (Number.isInteger(frame.seq)) state.lastSeq = Math.max(state.lastSeq, frame.seq);
      if (frame.type === 'hello') { state.streamId = frame.stream_id || null; state.mode = 'streaming'; }
      if (frame.type === 'snapshot') {
        const id = frame.account_id || frame.account?.id;
        if (id) {
          state.accounts[id] = frame.account || null;
          state.orders[id] = Array.isArray(frame.orders) ? Object.fromEntries(frame.orders.map(x => [x.id, x])) : {};
          state.positions[id] = Array.isArray(frame.positions) ? Object.fromEntries(frame.positions.map(x => [x.id, x])) : {};
          state.snapshots++;
        }
      }
      if (frame.type === 'snapshot_end') state.ready = true;
      if (frame.type === 'account' && frame.event === 'removed') {
        delete state.accounts[frame.account_id]; delete state.orders[frame.account_id]; delete state.positions[frame.account_id];
      }
      if (frame.type === 'account' && frame.account_id && frame.account) state.accounts[frame.account_id] = frame.account;
      if (frame.type === 'order' && frame.account_id && frame.order) {
        const book = state.orders[frame.account_id] ||= {};
        if (['filled','canceled','rejected','expired'].includes(frame.event)) delete book[frame.order.id];
        else book[frame.order.id] = frame.order;
      }
      if (frame.type === 'position' && frame.account_id && frame.position) {
        const book = state.positions[frame.account_id] ||= {};
        if (frame.event === 'closed') delete book[frame.position.id];
        else book[frame.position.id] = frame.position;
      }
      if (frame.type === 'fill' && frame.account_id && frame.fill?.id) state.fills[frame.fill.id] = frame.fill;
      if (['account','order','position','fill'].includes(frame.type)) { state.events++; state.lastEventAt = state.lastFrameAt; }
      if (frame.type === 'error') state.lastError = frame.message || frame.code || 'account_stream_error';
      if (frame.type === 'heartbeat' && frame.upstream_connected === false) state.mode = 'upstream_reconnecting';
      publish();
    });
    socket.on('error', err => { state.lastError = err.message || 'account_stream_socket_error'; publish(); });
    socket.on('close', (code) => {
      state.connected = false; state.ready = false;
      if (code === 4001) { state.mode = 'credential_rejected'; state.lastError = 'API credential rejected or expired'; stopped = true; }
      else { state.mode = 'reconnecting'; state.reconnects++; publish(); reconnect(); }
      publish();
    });
  };
  connect();
  return {
    state,
    close() { stopped = true; clearTimeout(retry); if (socket) socket.close(); state.mode = 'stopped'; state.connected = false; publish(); }
  };
}
