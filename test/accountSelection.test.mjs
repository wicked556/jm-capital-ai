import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAccountId, configuredAccountId, validAccountId } from '../agents/accountSelection.mjs';

const params = (qs) => new URLSearchParams(qs);
const TRACKED = 'jh7dfskph8rxjtav0pe5gvgszh8ktxxv';

test('no MFP_ACCOUNT_ID configured means no default account', () => {
  assert.deepEqual(configuredAccountId(undefined), { id: null, error: null });
  assert.deepEqual(configuredAccountId('   '), { id: null, error: null });
  assert.equal(resolveAccountId(params(''), null), null);
});

test('configured MFP_ACCOUNT_ID is used when no query account_id is given', () => {
  const cfg = configuredAccountId(` ${TRACKED} `);
  assert.equal(cfg.id, TRACKED);
  assert.equal(cfg.error, null);
  assert.equal(resolveAccountId(params(''), cfg.id), TRACKED);
});

test('query account_id takes precedence over the configured default', () => {
  assert.equal(resolveAccountId(params('account_id=other-1'), TRACKED), 'other-1');
});

test('invalid query account_id fails closed even when a default exists', () => {
  assert.equal(resolveAccountId(params('account_id=bad%20id'), TRACKED), null);
});

test('invalid configured MFP_ACCOUNT_ID is rejected and never used as default', () => {
  const cfg = configuredAccountId('bad id; rm');
  assert.equal(cfg.id, null);
  assert.match(cfg.error, /does not match/);
  assert.equal(resolveAccountId(params(''), cfg.id), null);
});

test('account id format matches the existing regex and length limit', () => {
  assert.equal(validAccountId('a'.repeat(160)), true);
  assert.equal(validAccountId('a'.repeat(161)), false);
  assert.equal(validAccountId('../x'), false);
  assert.equal(validAccountId(''), false);
});

