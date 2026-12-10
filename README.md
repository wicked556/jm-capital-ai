# JM CAPITAL AI

Multi-agent market-analysis dashboard and read-only MyFundedPerps integration.

## Current operating mode

**PAPER / READ-ONLY ONLY. Live order execution is intentionally disabled.**

The backend receives provider market data, builds candle-based facts, runs specialist AI analysis on demand, applies a deterministic paper risk gate, and reads MyFundedPerps account information. It does not submit, modify, or cancel real orders.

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
- POST /api/agency: authenticated AI analysis; never places orders.

Authenticated routes use the x-admin-key header. Keep all keys in Railway variables only. Never commit secrets or expose them to browser code or AI prompts.

## Tests

Run npm test for deterministic risk-gate and indicator tests. Run npm start to start the backend.

## Remaining requirements before live automation

1. Confirm the official MyFundedPerps order API and account permissions for the exact account/product.
2. Verify symbol mapping, contract multiplier, tick size/value, quantity precision, leverage/margin and reduce-only/close semantics.
3. Use the read-only account, policy, positions, orders and fills endpoints to reconcile authoritative equity, balance, realized/unrealized P/L, open orders and positions.
4. Add durable storage and restart/reconnect recovery; ephemeral Railway storage is not a permanent trade ledger.
5. Add idempotent order handling, status reconciliation, partial-fill handling, cancel/replace, and emergency kill switch.
6. Backtest and paper-forward-test with realistic fees, spread, slippage, latency and outages.
7. Require explicit human approval before enabling any live order route.

A successful deploy, connected feed, or successful account read does not mean the project is live-trading-ready.
