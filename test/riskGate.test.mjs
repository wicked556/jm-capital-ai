import test from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS, allowedRisk, checkSetup } from '../agents/riskGate.mjs';

const validLong = { side: 'long', entry: 100, stop: 99, tp: 102 };

test('base risk remains $25 by default', () => {
  assert.equal(allowedRisk({}), 25);
  assert.equal(checkSetup(validLong, {}).riskUsd, 25);
});

test('risk only rises to $50 after $100 profit and explicit human tier approval', () => {
  assert.equal(allowedRisk({ realizedProfit: 100 }), 25);
  assert.equal(allowedRisk({ realizedProfit: 100, approvedRiskTier: 50 }), 50);
  assert.equal(allowedRisk({ realizedProfit: 99.99, approvedRiskTier: 50 }), 25);
  assert.equal(allowedRisk({ realizedProfit: 500, approvedRiskTier: 25 }), 25);
});

test('hard $300 loss limit blocks risk that exceeds remaining room', () => {
  assert.equal(checkSetup(validLong, { totalLoss: 275 }).approved, true);
  assert.equal(checkSetup(validLong, { totalLoss: 276 }).approved, false);
  assert.equal(checkSetup(validLong, { totalLoss: 300 }).approved, false);
  assert.equal(LIMITS.MAX_LOSS, 300);
});

test('daily loss stop blocks risk that would exceed $75', () => {
  assert.equal(checkSetup(validLong, { dailyLoss: 50 }).approved, true);
  assert.equal(checkSetup(validLong, { dailyLoss: 51 }).approved, false);
});

test('at most two trades per day', () => {
  assert.equal(checkSetup(validLong, { tradesToday: 1 }).approved, true);
  assert.equal(checkSetup(validLong, { tradesToday: 2 }).approved, false);
});

test('rejects weak R:R, invalid direction and malformed account state', () => {
  assert.equal(checkSetup({ ...validLong, tp: 101.4 }, {}).approved, false);
  assert.equal(checkSetup({ ...validLong, stop: 101 }, {}).approved, false);
  assert.equal(checkSetup(validLong, { totalLoss: -10 }).approved, false);
  assert.equal(checkSetup(validLong, { dailyLoss: NaN }).approved, false);
});

test('does not approve a third concurrent open position', () => {
  assert.equal(checkSetup(validLong, { openPositions: 2 }).approved, false);
});
