import test from 'node:test';
import assert from 'node:assert/strict';
import { createPaperBroker } from '../agents/paperBroker.mjs';

const proposal = { grade: 'A+', side: 'long', entry: 100, stop: 99, tp: 102, positionSize: 25, riskUsd: 25 };
test('paper broker opens only A+ proposals that pass deterministic risk', () => {
  const broker = createPaperBroker();
  assert.equal(broker.submitProposal({ ...proposal, grade: 'acceptable' }, { clientOrderId: 'x1' }).accepted, false);
  const opened = broker.submitProposal(proposal, { clientOrderId: 'x2' });
  assert.equal(opened.accepted, true);
  assert.equal(broker.status().openPositions.length, 1);
  assert.equal(broker.status().liveOrdersEnabled, false);
});
test('paper broker deduplicates client order IDs and enforces daily trade cap', () => {
  const broker = createPaperBroker();
  assert.equal(broker.submitProposal(proposal, { clientOrderId: 'same' }).accepted, true);
  assert.equal(broker.submitProposal(proposal, { clientOrderId: 'same' }).duplicate, true);
  assert.equal(broker.submitProposal({ ...proposal, entry: 101, stop: 100, tp: 103 }, { clientOrderId: 'second' }).accepted, true);
  assert.equal(broker.submitProposal({ ...proposal, entry: 102, stop: 101, tp: 104 }, { clientOrderId: 'third' }).accepted, false);
});
test('paper broker closes at stop and updates loss accounting', () => {
  const broker = createPaperBroker();
  broker.submitProposal(proposal, { clientOrderId: 'stop-test' });
  const closed = broker.markPrice(98);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].status, 'closed_stop');
  assert.equal(closed[0].pnl, -25);
  assert.equal(broker.riskState().totalLoss, 25);
});
test('paper broker closes at target and records realized profit', () => {
  const broker = createPaperBroker();
  broker.submitProposal(proposal, { clientOrderId: 'target-test' });
  const closed = broker.markPrice(102);
  assert.equal(closed[0].status, 'closed_target');
  assert.equal(closed[0].pnl, 50);
  assert.equal(broker.riskState().realizedProfit, 50);
});
test('kill switch blocks new paper orders and closes open positions', () => {
  const broker = createPaperBroker();
  broker.submitProposal(proposal, { clientOrderId: 'kill-test' });
  broker.activateKillSwitch();
  assert.equal(broker.status().killSwitch, true);
  assert.equal(broker.status().openPositions.length, 0);
  assert.equal(broker.submitProposal(proposal, { clientOrderId: 'after-kill' }).accepted, false);
});
