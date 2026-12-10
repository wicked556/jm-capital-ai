import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccountStream, applyAccountFrame } from '../agents/mfpAccountStream.mjs';

test('account stream refuses to connect with missing credentials', () => {
  const stream = createAccountStream({ apiKey: '' });
  assert.equal(stream.state.connected, false);
  assert.equal(stream.state.ready, false);
  assert.equal(stream.state.mode, 'waiting_for_valid_api_key');
  stream.close();
});

test('account stream refuses unknown credential prefixes', () => {
  const stream = createAccountStream({ apiKey: 'not-a-real-key' });
  assert.equal(stream.state.connected, false);
  assert.equal(stream.state.ready, false);
  assert.equal(stream.state.mode, 'waiting_for_valid_api_key');
  stream.close();
});

function freshState() {
  return { accounts: {}, orders: {}, positions: {}, fills: {}, priceAlerts: {}, snapshots: 0, events: 0, lastSeq: 0 };
}

test('snapshot must complete with at least one account before stream is ready', () => {
  const state = freshState();
  applyAccountFrame(state, { type: 'snapshot_end' });
  assert.equal(state.ready, false);
  applyAccountFrame(state, { type: 'snapshot', account_id: 'a1', account: { id: 'a1' }, orders: [{ id: 'o1' }], positions: [{ id: 'p1' }] });
  applyAccountFrame(state, { type: 'snapshot_end', replay: { complete: true } });
  assert.equal(state.ready, true);
  assert.equal(state.orders.a1.o1.id, 'o1');
  assert.equal(state.positions.a1.p1.id, 'p1');
});

test('terminal order and closed position events remove them from working state', () => {
  const state = freshState();
  state.orders.a1 = { o1: { id: 'o1' } };
  state.positions.a1 = { p1: { id: 'p1' } };
  applyAccountFrame(state, { type: 'order', event: 'filled', account_id: 'a1', order: { id: 'o1' }, seq: 3 });
  applyAccountFrame(state, { type: 'position', event: 'closed', account_id: 'a1', position: { id: 'p1' }, seq: 4 });
  assert.deepEqual(state.orders.a1, {});
  assert.deepEqual(state.positions.a1, {});
  assert.equal(state.lastSeq, 4);
});

test('fills and price alerts are deduplicated by their event IDs', () => {
  const state = freshState();
  const fill = { id: 'f1', quantity: '1' };
  applyAccountFrame(state, { type: 'fill', account_id: 'a1', fill, seq: 1 });
  applyAccountFrame(state, { type: 'fill', account_id: 'a1', fill: { id: 'f1', quantity: '2' }, seq: 2 });
  applyAccountFrame(state, { type: 'price_alert', fire_id: 'fire1', alert: { id: 'alert1' } });
  applyAccountFrame(state, { type: 'price_alert', fire_id: 'fire1', alert: { id: 'alert1', price: 2 } });
  assert.equal(state.fills.f1.quantity, '1');
  assert.equal(Object.keys(state.priceAlerts).length, 1);
});

test('new stream snapshots clear stale account state while resumed streams preserve it', () => {
  const state = freshState();
  state.streamId = 'old';
  state.snapshotComplete = true;
  state.accounts.a1 = { id: 'a1' };
  applyAccountFrame(state, { type: 'hello', stream_id: 'new', resumed: false });
  assert.equal(state.streamId, 'new');
  assert.equal(state.snapshotComplete, false);
  assert.deepEqual(state.accounts, {});
});
