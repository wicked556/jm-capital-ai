// PostgreSQL-backed durable account-stream state. No database is provisioned by this module.
import { createHash } from 'node:crypto';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jm_stream_events (
  event_key TEXT PRIMARY KEY,
  stream_id TEXT,
  seq BIGINT,
  frame_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS jm_stream_events_received_at_idx ON jm_stream_events (received_at DESC);
CREATE TABLE IF NOT EXISTS jm_stream_checkpoint (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  stream_id TEXT,
  last_seq BIGINT NOT NULL DEFAULT 0,
  last_seq_at TIMESTAMPTZ,
  state JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS jm_trade_journal (
  trade_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  client_order_id TEXT UNIQUE,
  status TEXT NOT NULL,
  decision JSONB NOT NULL,
  broker_payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS jm_trade_journal_account_created_idx ON jm_trade_journal (account_id, created_at DESC);
CREATE TABLE IF NOT EXISTS jm_live_order_intents (
  client_order_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  market_id TEXT NOT NULL,
  request JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'intent_created',
  broker_order_id TEXT,
  broker_response JSONB,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS jm_live_order_intents_account_created_idx ON jm_live_order_intents (account_id, created_at DESC);
CREATE TABLE IF NOT EXISTS jm_risk_decisions (
  decision_id TEXT PRIMARY KEY,
  account_id TEXT,
  allowed BOOLEAN NOT NULL,
  reason TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

const eventKey = (frame) => {
  if (frame?.stream_id && Number.isInteger(frame.seq)) return `${frame.stream_id}:${frame.seq}`;
  const raw = JSON.stringify(frame ?? {});
  return createHash('sha256').update(raw).digest('hex');
};

export function createDurableStore({ connectionString = process.env.DATABASE_URL, PoolImpl } = {}) {
  let pool = null;
  let initialized = false;
  let lastError = null;
  if (connectionString) {
    const Pool = PoolImpl;
    if (!Pool) throw new Error('PostgreSQL Pool implementation is required when DATABASE_URL is configured');
    pool = new Pool({ connectionString, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000,
      });
  }

  async function initialize() {
    if (!pool) return { configured: false, ready: false };
    try {
      await pool.query(SCHEMA);
      initialized = true;
      lastError = null;
      return { configured: true, ready: true };
    } catch (error) {
      lastError = error.message;
      throw error;
    }
  }

  async function load() {
    if (!initialized) return null;
    const result = await pool.query('SELECT stream_id, last_seq, last_seq_at, state FROM jm_stream_checkpoint WHERE singleton = TRUE');
    if (!result.rows.length) return null;
    const row = result.rows[0];
    return { streamId: row.stream_id, lastSeq: Number(row.last_seq || 0), lastSeqAt: row.last_seq_at, state: row.state };
  }

  async function persistFrame(frame, state) {
    if (!initialized) throw new Error('Durable store is not initialized');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO jm_stream_events (event_key, stream_id, seq, frame_type, payload)
         VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (event_key) DO NOTHING`,
        [eventKey(frame), frame?.stream_id || state.streamId || null, Number.isInteger(frame?.seq) ? frame.seq : null,
          String(frame?.type || 'unknown'), JSON.stringify(frame ?? {})]
      );
      await client.query(
        `INSERT INTO jm_stream_checkpoint (singleton, stream_id, last_seq, last_seq_at, state)
         VALUES (TRUE,$1,$2,$3,$4::jsonb)
         ON CONFLICT (singleton) DO UPDATE SET stream_id=EXCLUDED.stream_id,
           last_seq=EXCLUDED.last_seq, last_seq_at=EXCLUDED.last_seq_at,
           state=EXCLUDED.state, updated_at=NOW()`,
        [state.streamId || null, Number(state.lastSeq || 0), state.lastSeqAt || null, JSON.stringify(state)]
      );
      await client.query('COMMIT');
      lastError = null;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      lastError = error.message;
      throw error;
    } finally {
      client.release();
    }
  }

  async function recordRiskDecision({ decisionId, accountId = null, allowed, reason, payload }) {
    if (!initialized) throw new Error('Durable store is not initialized');
    if (!decisionId || typeof allowed !== 'boolean' || !reason) throw new Error('Risk decision fields are incomplete');
    await pool.query(
      `INSERT INTO jm_risk_decisions (decision_id, account_id, allowed, reason, payload)
       VALUES ($1,$2,$3,$4,$5::jsonb)
       ON CONFLICT (decision_id) DO UPDATE SET allowed=EXCLUDED.allowed, reason=EXCLUDED.reason, payload=EXCLUDED.payload`,
      [decisionId, accountId, allowed, String(reason).slice(0, 500), JSON.stringify(payload ?? {})]
    );
  }

  async function upsertTradeJournal({ tradeId, accountId, clientOrderId = null, status, decision, brokerPayload = null }) {
    if (!initialized) throw new Error('Durable store is not initialized');
    if (!tradeId || !accountId || !status) throw new Error('Trade journal fields are incomplete');
    await pool.query(
      `INSERT INTO jm_trade_journal (trade_id, account_id, client_order_id, status, decision, broker_payload)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)
       ON CONFLICT (trade_id) DO UPDATE SET status=EXCLUDED.status, decision=EXCLUDED.decision,
         broker_payload=EXCLUDED.broker_payload, updated_at=NOW()`,
      [tradeId, accountId, clientOrderId, status, JSON.stringify(decision ?? {}), brokerPayload === null ? null : JSON.stringify(brokerPayload)]
    );
  }

  async function createIntent({ clientOrderId, idempotencyKey, accountId, marketId, request, createdAt }) {
    if (!initialized) throw new Error('Durable store is not initialized');
    if (!clientOrderId || !idempotencyKey || !accountId || !marketId || !request || !createdAt) throw new Error('Live order intent fields are incomplete');
    const result = await pool.query(
      `INSERT INTO jm_live_order_intents (client_order_id, idempotency_key, account_id, market_id, request, created_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6)
       ON CONFLICT DO NOTHING RETURNING client_order_id`,
      [clientOrderId, idempotencyKey, accountId, marketId, JSON.stringify(request), createdAt]
    );
    return result.rowCount === 1;
  }

  async function markSubmitted(clientOrderId, { orderId, status, response }) {
    if (!initialized) throw new Error('Durable store is not initialized');
    const result = await pool.query(
      `UPDATE jm_live_order_intents SET status=$2, broker_order_id=$3, broker_response=$4::jsonb,
       updated_at=NOW() WHERE client_order_id=$1`,
      [clientOrderId, String(status), orderId, JSON.stringify(response ?? {})]
    );
    if (result.rowCount !== 1) throw new Error('Live order intent could not be updated after broker response');
  }

  async function markUncertain(clientOrderId, { error }) {
    if (!initialized) throw new Error('Durable store is not initialized');
    await pool.query(
      `UPDATE jm_live_order_intents SET status='submission_uncertain', last_error=$2, updated_at=NOW()
       WHERE client_order_id=$1`,
      [clientOrderId, String(error || 'unknown').slice(0, 1000)]
    );
  }

  async function close() {
    if (pool) await pool.end();
    initialized = false;
  }

  return {
    get status() { return { configured: Boolean(pool), ready: initialized, lastError }; },
    initialize, load, persistFrame, recordRiskDecision, upsertTradeJournal, createIntent, markSubmitted, markUncertain, close
  };
}
