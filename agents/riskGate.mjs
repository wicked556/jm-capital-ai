// JM CAPITAL AI - hard risk gate. Plain code, no AI. Agents cannot change these limits.
export const LIMITS = Object.freeze({
  ACCOUNT_SIZE: 10000,
  MAX_LOSS: 300,
  BASE_RISK: 25,
  RAISED_RISK: 50,
  PROFIT_TO_RAISE: 100,
  MIN_RR: 1.5,
  DAILY_LOSS_STOP: 75,
  MAX_OPEN: 2,
});

// Risk is $25 unless profit >= $100 AND the human approved tier 50. Never above $50.
export function allowedRisk(state = {}) {
  const { realizedProfit = 0, approvedRiskTier = 25 } = state;
  if (approvedRiskTier === 50 && realizedProfit >= LIMITS.PROFIT_TO_RAISE) return LIMITS.RAISED_RISK;
  return LIMITS.BASE_RISK;
}

// setup: { side:'long'|'short', entry, stop, tp }
// state: { totalLoss, dailyLoss, openPositions, realizedProfit, approvedRiskTier }
// totalLoss and dailyLoss are positive dollar amounts lost so far.
export function checkSetup(setup, state = {}) {
  const no = (reason) => ({ approved: false, reason, positionSize: 0, riskUsd: 0, rr: null });
  const { side, entry, stop, tp } = setup || {};
  const { totalLoss = 0, dailyLoss = 0, openPositions = 0 } = state;

  if (![entry, stop, tp].every((n) => Number.isFinite(n) && n > 0)) return no('entry, stop and tp must be valid prices');
  if (side !== 'long' && side !== 'short') return no('side must be long or short');

  const long = side === 'long';
  if (long && !(stop < entry && tp > entry)) return no('long needs stop below entry and target above');
  if (!long && !(stop > entry && tp < entry)) return no('short needs stop above entry and target below');

  const stopDist = Math.abs(entry - stop);
  const rr = Math.abs(tp - entry) / stopDist;
  if (rr < LIMITS.MIN_RR) return no(`reward-to-risk ${rr.toFixed(2)} is below ${LIMITS.MIN_RR}`);

  const riskUsd = allowedRisk(state);
  const lossRoom = LIMITS.MAX_LOSS - totalLoss;
  if (lossRoom <= 0) return no('max loss limit reached, trading locked');
  if (riskUsd > lossRoom) return no(`risk $${riskUsd} exceeds remaining loss room $${lossRoom.toFixed(2)}`);
  if (dailyLoss + riskUsd > LIMITS.DAILY_LOSS_STOP) return no('daily loss stop would be exceeded');
  if (openPositions >= LIMITS.MAX_OPEN) return no('max open positions reached');

  // Units where a $1 price move = $1 per unit. Confirm contract size with MyFundedPerps before live use.
  const positionSize = riskUsd / stopDist;
  return { approved: true, reason: 'passed all risk checks', positionSize, riskUsd, rr };
}