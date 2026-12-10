// Deterministic paper broker. This module never calls an exchange or prop-firm API.
import { randomUUID } from 'node:crypto';
import { checkSetup } from './riskGate.mjs';

const utcDay = (date) => date.toISOString().slice(0, 10);
export function createPaperBroker({ now = () => new Date() } = {}) {
  const state = {
    mode: 'paper_only', killSwitch: false, day: utcDay(now()), tradesToday: 0,
    totalLoss: 0, dailyLoss: 0, realizedProfit: 0, approvedRiskTier: 25,
    positions: {}, orders: {}, seenClientIds: new Set(), lastMark: null
  };
  function rollDay() {
    const today = utcDay(now());
    if (today !== state.day) { state.day = today; state.dailyLoss = 0; state.tradesToday = 0; }
  }
  function riskState() {
    rollDay();
    return { totalLoss: state.totalLoss, dailyLoss: state.dailyLoss,
      openPositions: Object.values(state.positions).filter(p => p.status === 'open').length,
      tradesToday: state.tradesToday, realizedProfit: state.realizedProfit,
      approvedRiskTier: state.approvedRiskTier };
  }
  function submitProposal(proposal, { clientOrderId } = {}) {
    rollDay();
    if (state.killSwitch) return { accepted: false, reason: 'paper kill switch is active' };
    if (!clientOrderId || typeof clientOrderId !== 'string') return { accepted: false, reason: 'client_order_id is required' };
    if (state.seenClientIds.has(clientOrderId)) return { accepted: false, duplicate: true, reason: 'duplicate proposal ignored' };
    const { grade, side, entry, stop, tp, positionSize, riskUsd } = proposal || {};
    if (grade !== 'A+') return { accepted: false, reason: 'only A+ setups qualify for paper execution' };
    if (![entry, stop, tp, positionSize, riskUsd].every(n => Number.isFinite(n) && n > 0))
      return { accepted: false, reason: 'proposal sizing or prices are invalid' };
    const gate = checkSetup({ side, entry, stop, tp }, riskState());
    if (!gate.approved) return { accepted: false, reason: gate.reason };
    if (Math.abs(gate.riskUsd - riskUsd) > 0.01 || Math.abs(gate.positionSize - positionSize) > 1e-8)
      return { accepted: false, reason: 'proposal sizing does not match current hard risk gate' };
    state.seenClientIds.add(clientOrderId);
    const id = randomUUID();
    const position = { id, clientOrderId, symbol: 'XAUUSDT', side, entry, stop, tp,
      positionSize, riskUsd, status: 'open', openedAt: now().toISOString(), exitPrice: null, pnl: null };
    state.positions[id] = position;
    state.orders[id] = { id, clientOrderId, status: 'filled_paper', side, entry, quantity: positionSize };
    state.tradesToday += 1;
    return { accepted: true, order: state.orders[id], position };
  }
  function markPrice(price) {
    if (!Number.isFinite(price) || price <= 0) return [];
    state.lastMark = { price, at: now().toISOString() };
    const closed = [];
    for (const p of Object.values(state.positions)) {
      if (p.status !== 'open') continue;
      const stopHit = p.side === 'long' ? price <= p.stop : price >= p.stop;
      const targetHit = p.side === 'long' ? price >= p.tp : price <= p.tp;
      if (!stopHit && !targetHit) continue;
      const exitPrice = stopHit ? p.stop : p.tp;
      const pnl = (p.side === 'long' ? exitPrice - p.entry : p.entry - exitPrice) * p.positionSize;
      p.status = stopHit ? 'closed_stop' : 'closed_target';
      p.exitPrice = exitPrice; p.pnl = Number(pnl.toFixed(2)); p.closedAt = now().toISOString();
      if (pnl < 0) { state.totalLoss += Math.abs(pnl); state.dailyLoss += Math.abs(pnl); }
      else state.realizedProfit += pnl;
      closed.push({ ...p });
    }
    return closed;
  }
  function activateKillSwitch() {
    state.killSwitch = true;
    for (const p of Object.values(state.positions)) {
      if (p.status === 'open') { p.status = 'closed_kill_switch'; p.closedAt = now().toISOString(); p.exitPrice = state.lastMark?.price ?? p.entry; p.pnl = Number(((p.side === 'long' ? p.exitPrice - p.entry : p.entry - p.exitPrice) * p.positionSize).toFixed(2)); }
    }
    return status();
  }
  function status() {
    return { mode: state.mode, killSwitch: state.killSwitch, day: state.day, tradesToday: state.tradesToday,
      totalLoss: Number(state.totalLoss.toFixed(2)), dailyLoss: Number(state.dailyLoss.toFixed(2)),
      realizedProfit: Number(state.realizedProfit.toFixed(2)), approvedRiskTier: state.approvedRiskTier,
      openPositions: Object.values(state.positions).filter(p => p.status === 'open'),
      closedPositions: Object.values(state.positions).filter(p => p.status !== 'open'),
      lastMark: state.lastMark, liveOrdersEnabled: false };
  }
  return { riskState, submitProposal, markPrice, activateKillSwitch, status };
}
