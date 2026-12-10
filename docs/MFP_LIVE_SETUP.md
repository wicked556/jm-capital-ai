# JM CAPITAL AI — MyFundedPerps live setup

The dashboard remains paper-only by default. A live order can only be submitted from the explicit **RUN AGENCY + LIVE ORDER** action after the account, policy, risk, market, and durable-ledger checks pass.

## Railway variables

Keep all secrets in Railway. Never paste API keys or admin keys into chat or commit them to GitHub.

Already-used variables:
- `FP_API_KEY`: MyFundedPerps Live API key (must be Read And Trade).
- `ADMIN_KEY`: dashboard admin credential.
- `DATABASE_URL`: PostgreSQL connection.
- `MFP_SYMBOL` / `MFP_PROVIDER`: market-data feed selection.
- `ANTHROPIC_API_KEY`: agency model access.

Set only after the 10K account is purchased:
- `MFP_LIVE_ACCOUNT_ID`: exact account ID returned by `GET /v1/accounts` (the existing `MFP_ACCOUNT_ID` is used as a fallback).
- `MFP_MARKET_ID`: exact selected market ID returned by `GET /v1/markets`; do not guess the venue or symbol.
- `MFP_API_TRADE_SCOPE=true`: confirms the operator checked that the key is Live / Read And Trade.
- `MFP_LEVERAGE=1` (conservative default) and `MFP_MARGIN_MODE=cross` unless a different setting is deliberately selected.

Do not enable these until the account ID, market ID, risk snapshot, and deployment have been verified:
- `MFP_LIVE_EXECUTION_ENABLED=true`
- `MFP_LIVE_TRADING_ACK=true`
- `MFP_LIVE_AUTO_RUN_ENABLED=true` only when unattended scans are explicitly wanted (default false; scans every 5 minutes).

Both live switches default to false. They are independent acknowledgments; setting only one does not enable live order placement.

## Risk limits

The hard-coded JM risk gate starts at $25 risk per trade, $75 maximum daily loss, $300 maximum loss, two trades per day, two open positions, and minimum 1.5R. Risk does not increase to $50 automatically; it requires the saved +$100 profit condition and a separate human approval. MFP account risk, positions, working orders, fills, and trading policy are fetched again before an order.

## What the live action does

1. Reconciles the exact account and today's opening fills.
2. Runs the agency against that live risk state.
3. Requires an A+ setup and deterministic risk approval.
4. Fetches current market sizing and trading-policy metadata.
5. Submits a limit order with attached TP and SL.
6. Requires the response to confirm both protective prices and writes the order lifecycle intent to PostgreSQL.

The dashboard live action is user-triggered. The optional unattended scheduler is disabled by default and requires the separate `MFP_LIVE_AUTO_RUN_ENABLED=true` switch; it scans every five minutes and submits only an A+ setup that passes the same live checks. Do not enable unattended scheduling until post-fill order/position lifecycle recovery and operational monitoring are complete. MyFundedPerps fills are simulated on its own execution engine, not routed to a real exchange.
