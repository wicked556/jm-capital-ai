import test from 'node:test';
import assert from 'node:assert/strict';
import { unwrapData, asRecords, summarizeReconciliation } from '../agents/accountReconcile.mjs';

test('normalizes documented data wrappers and array payloads', () => {
  assert.deepEqual(unwrapData({ data: { id: 'a1' } }), { id: 'a1' });
  assert.deepEqual(asRecords({ data: [{ id: 'p1' }] }), [{ id: 'p1' }]);
  assert.deepEqual(asRecords({ items: [{ id: 'o1' }] }), [{ id: 'o1' }]);
});

test('reconciliation remains unverified if account marks are incomplete', () => {
  const summary = summarizeReconciliation({
    account: { data: { id: 'a1', marks_complete: false, equity: null } },
    positions: { data: [{ id: 'p1' }] },
    orders: [{ id: 'o1', status: 'working' }, { id: 'o2', status: 'filled' }],
    fills: { data: [{ id: 'f1' }] },
    reconciledAt: '2026-12-10T00:00:00.000Z'
  });
  assert.equal(summary.verified, false);
  assert.equal(summary.positionCount, 1);
  assert.equal(summary.workingOrderCount, 1);
  assert.equal(summary.fillCount, 1);
});

test('reconciliation only verifies an account with complete marks', () => {
  const summary = summarizeReconciliation({
    account: { id: 'a1', marks_complete: true, equity: '10000', balance: '10000' },
    positions: [], orders: [], fills: []
  });
  assert.equal(summary.verified, true);
  assert.equal(summary.accountId, 'a1');
});
