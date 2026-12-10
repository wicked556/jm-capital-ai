// Normalization helpers for read-only MyFundedPerps REST reconciliation.
export function unwrapData(payload) {
  if (payload && typeof payload === 'object' && 'data' in payload) return payload.data;
  return payload;
}
export function asRecords(payload) {
  const value = unwrapData(payload);
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.items)) return value.items;
  if (value && Array.isArray(value.results)) return value.results;
  return [];
}
export function summarizeReconciliation({ account, positions, orders, fills, reconciledAt = new Date().toISOString() }) {
  const accountData = unwrapData(account);
  const positionRows = asRecords(positions);
  const orderRows = asRecords(orders);
  const fillRows = asRecords(fills);
  return {
    reconciledAt,
    accountId: accountData?.id || accountData?.account_id || null,
    marksComplete: accountData?.marks_complete === true,
    equity: accountData?.equity ?? null,
    balance: accountData?.balance ?? null,
    realizedPnl: accountData?.realized_pnl ?? null,
    unrealizedPnl: accountData?.unrealized_pnl ?? null,
    positionCount: positionRows.length,
    workingOrderCount: orderRows.filter(x => !['filled','canceled','rejected','expired'].includes(String(x.status || '').toLowerCase())).length,
    fillCount: fillRows.length,
    verified: Boolean(accountData?.id || accountData?.account_id) && accountData?.marks_complete === true
  };
}
