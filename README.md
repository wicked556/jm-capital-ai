# JM CAPITAL AI

Multi-agent market-analysis dashboard and read-only MyFundedPerps integration.

## Current operating mode

**PAPER / READ-ONLY ONLY. Live order execution is intentionally disabled.**

The backend receives provider market data, builds candle-based facts, runs specialist AI analysis on demand, applies a deterministic paper risk gate, and reads MyFundedPerps account information. A separate deterministic paper broker can simulate A+ proposals, stop/target exits, duplicate-order rejection and a paper kill switch. It does not submit, modify, or cancel real orders.

## Paper risk guardrails

- Account reference: $10,000.
- Hard maximum loss: $300.
- Initial risk: $25 per trade.
- $50 risk requires at least $100 realized profit AND explicit human approval of the $50 tier.
- Daily loss stop: $75.
- Maximum two trades per day and two simultaneous open positions.
- Minimum reward/risk: 1.5:1.
- Invalid or missing risk state fails closed.

The returned position size is illustrative units only, not a broker lot size. Contract multiplier, tick value, quantity precision, margin rules, and order semantics must be verified before live sizing.

## API endpoints

- GET /health: service/feed/AI health.
- GET /api/readiness: explicit capability and blocker report.
- GET /api/myfundedperps/accounts: authenticated account list (read-only).
- GET /api/myfundedperps/account?account_id=...: authenticated account snapshot (read-only).
- GET /api/myfundedperps/policy?account_id=...: effective account trading policy (read-only).
- GET /api/myfundedperps/positions?account_id=...: open positions (read-only).
- GET /api/myfundedperps/orders?account_id=...: recent orders (read-only).
- GET /api/myfundedperps/fills?account_id=...: recent fills (read-only).
- POST /api/myfundedperps/reconcile?account_id=...: authenticated REST snapshot of account, positions, working orders, and fills; commits the raw snapshot to PostgreSQL and reports mark completeness. It never enables trading.
- POST /api/agency: authenticated AI analysis; may open a simulated paper position only for an A+ setup after the hard risk gate and AI risk review pass.
- GET /api/paper/status: authenticated paper-account and open/closed simulated position status.
- POST /api/paper/kill: authenticated emergency paper kill switch; blocks new paper entries and closes simulated open positions.

Authenticated routes use the x-admin-key header. Keep all keys in Railway variables only. Never commit secrets or expose them to browser code or AI prompts.

## Durable state storage

The backend now includes an optional PostgreSQL store. When `DATABASE_URL` is present, startup creates the event, checkpoint, trade-journal, and risk-decision tables, restores the last account-stream checkpoint, resumes from its stream cursor, and atomically writes each received stream frame with the updated state. If the configured database cannot initialize or a frame cannot be committed, account-stream readiness is forced closed. Without `DATABASE_URL`, the service remains read-only and reports that state is memory-only. No database is provisioned automatically; attach an approved PostgreSQL service and set `DATABASE_URL` as a Railway reference before expecting durable recovery. The trade journal schema and writer methods are groundwork; the current paper broker's in-memory state is not yet restored from PostgreSQL after a restart. There is no live order path.

## Tests

Run `npm test` for deterministic risk-gate, indicator, account-stream, and durable-store tests. Run `npm start` to start the backend.

## Remaining requirements before live automation

1. Confirm the official MyFundedPerps order API and account permissions for the exact account/product.
2. Verify symbol mapping, contract multiplier, tick size/value, quantity precision, leverage/margin and reduce-only/close semantics.
3. Use the read-only account, policy, positions, orders and fills endpoints to reconcile authoritative equity, balance, realized/unrealized P/L, open orders and positions.
4. Add durable storage and restart/reconnect recovery; ephemeral Railway storage is not a permanent trade ledger.
5. Persist paper and future live trade lifecycle state in PostgreSQL and restore it safely after restarts.
6. Add idempotent live order handling, status reconciliation, partial-fill handling, cancel/replace, and broker-side emergency cancel/close safeguards.
6. Backtest and paper-forward-test with realistic fees, spread, slippage, latency and outages.
7. Require explicit human approval before enabling any live order route.

A successful deploy, connected feed, or successful account read does not mean the project is live-trading-ready.
