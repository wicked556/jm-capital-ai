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
      ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false } });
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

  async function close() {
    if (pool) await pool.end();
    initialized = false;
  }

  return {
    get status() { return { configured: Boolean(pool), ready: initialized, lastError }; },
    initialize, load, persistFrame, close
  };
}
