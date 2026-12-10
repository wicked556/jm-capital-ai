import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccountStream } from '../agents/mfpAccountStream.mjs';

test('account stream refuses to connect with missing credentials', () => {
  const stream = createAccountStream({ apiKey: '' });
  assert.equal(stream.state.connected, false);
  assert.equal(stream.state.ready, false);
  assert.equal(stream.state.mode, 'waiting_for_valid_api_key');
  stream.close();
});

test('account stream refuses unknown credential prefixes', () => {
  const stream = createAccountStream({ apiKey: 'not-a-real-key' });
  assert.equal(stream.state.connected, false);
  assert.equal(stream.state.ready, false);
  assert.equal(stream.state.mode, 'waiting_for_valid_api_key');
  stream.close();
});
