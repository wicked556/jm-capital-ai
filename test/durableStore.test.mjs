import test from 'node:test';
import assert from 'node:assert/strict';
import { createDurableStore } from '../agents/durableStore.mjs';

test('durable store remains explicitly unavailable without DATABASE_URL', async () => {
  const store = createDurableStore({ connectionString: '' });
  assert.deepEqual(store.status, { configured: false, ready: false, lastError: null });
  assert.deepEqual(await store.initialize(), { configured: false, ready: false });
  await assert.rejects(() => store.persistFrame({}, {}), /not initialized/);
});

test('durable store initializes schema and atomically records frames plus checkpoint', async () => {
  const calls = [];
  const client = {
    async query(sql, params) { calls.push({ sql, params }); return { rows: [] }; },
    release() { calls.push({ release: true }); }
  };
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT stream_id')) return { rows: [{ stream_id: 's1', last_seq: '7', last_seq_at: '2026-12-09T00:00:00.000Z', state: { accounts: { a1: {} } } }] };
      return { rows: [] };
    },
    async connect() { return client; },
    async end() {}
  };
  const store = createDurableStore({ connectionString: 'postgres://unit-test', PoolImpl: class { constructor() { return pool; } } });
  assert.equal(store.status.configured, true);
  await store.initialize();
  assert.equal(store.status.ready, true);
  const saved = await store.load();
  assert.equal(saved.streamId, 's1');
  assert.equal(saved.lastSeq, 7);
  await store.persistFrame({ type: 'heartbeat', seq: 8, stream_id: 's1' }, { streamId: 's1', lastSeq: 8, accounts: {} });
  const statements = calls.filter(x => x.sql).map(x => x.sql);
  assert.ok(statements.some(x => x.includes('INSERT INTO jm_stream_events')));
  assert.ok(statements.some(x => x.includes('INSERT INTO jm_stream_checkpoint')));
  assert.ok(statements.includes('COMMIT'));
  assert.ok(calls.some(x => x.release));
  await store.close();
});

test('durable store writes risk decisions and trade lifecycle records', async () => {
  const calls = [];
  const pool = {
    async query(sql, params) { calls.push({ sql, params }); return { rows: [] }; },
    async connect() { return { async query(sql, params) { calls.push({ sql, params }); return { rows: [] }; }, release() {} }; },
    async end() {}
  };
  const store = createDurableStore({ connectionString: 'postgres://unit-test', PoolImpl: class { constructor() { return pool; } } });
  await store.initialize();
  await store.recordRiskDecision({ decisionId: 'risk-1', accountId: 'acct-1', allowed: false, reason: 'daily stop', payload: { riskUsd: 25 } });
  await store.upsertTradeJournal({ tradeId: 'trade-1', accountId: 'acct-1', clientOrderId: 'jm-1', status: 'decision_approved', decision: { riskUsd: 25 } });
  assert.ok(calls.some(x => x.sql.includes('INSERT INTO jm_risk_decisions')));
  assert.ok(calls.some(x => x.sql.includes('INSERT INTO jm_trade_journal')));
  await store.close();
});

test('durable live-order ledger records idempotent intent and broker outcome', async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('INSERT INTO jm_live_order_intents')) return { rowCount: 1, rows: [{ client_order_id: params[0] }] };
      if (sql.includes('UPDATE jm_live_order_intents')) return { rowCount: 1, rows: [] };
      return { rowCount: 0, rows: [] };
    },
    async connect() { throw new Error('not used'); },
    async end() {}
  };
  const store = createDurableStore({ connectionString: 'postgres://unit-test', PoolImpl: class { constructor() { return pool; } } });
  await store.initialize();
  const created = await store.createIntent({
    clientOrderId: 'stable-signal-1', idempotencyKey: 'idem-1', accountId: 'acct-1',
    marketId: 'binance|XAUUSDT', request: { type: 'limit' }, createdAt: '2026-12-10T00:00:00.000Z'
  });
  assert.equal(created, true);
  await store.markSubmitted('stable-signal-1', { orderId: 'broker-1', status: 'pending', response: { id: 'broker-1' } });
  await store.markUncertain('stable-signal-1', { error: 'connection lost' });
  assert.ok(calls.some((x) => x.sql.includes('INSERT INTO jm_live_order_intents')));
  assert.equal(calls.filter((x) => x.sql.includes('UPDATE jm_live_order_intents')).length, 2);
  await store.close();
});
