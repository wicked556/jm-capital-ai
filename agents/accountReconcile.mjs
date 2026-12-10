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

// MFP fill history documents "time" (epoch milliseconds) and a unique fill "id".
// Older records may expose settled_at instead. Parse either numeric epoch values
// or ISO timestamps; fail closed when a fill has no usable timestamp.
export function fillTimeMs(fill) {
  const value = fill?.time ?? fill?.settled_at ?? fill?.timestamp;
  if (value == null) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

// Returns stable keys for today's opening fills. Prefer an order-level key so
// partial executions of one order count once. If the provider omits all order
// references, use its unique fill id as a conservative upper bound (each partial
// fill may count separately). Never silently ignore an unidentifiable fill.
export function todayOpeningTradeKeys(rows, startOfUtcDay) {
  const keys = [];
  for (const fill of rows || []) {
    const settledAt = fillTimeMs(fill);
    if (settledAt == null) throw new Error("MFP fill history omitted time/settled_at; daily trade count cannot be verified.");
    if (settledAt < startOfUtcDay || fill?.reduce_only === true) continue;
    const orderKey = fill?.client_order_id || fill?.order_id ||
      fill?.partial_fill_root_order_id || fill?.parent_order_id;
    if (orderKey != null && String(orderKey).length) {
      keys.push("order:" + String(orderKey));
      continue;
    }
    if (fill?.id != null && String(fill.id).length) {
      keys.push("fill:" + String(fill.id));
      continue;
    }
    throw new Error("MFP opening fill omitted its unique fill id and order references; daily trade count cannot be verified.");
  }
  return keys;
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
