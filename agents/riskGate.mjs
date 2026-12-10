// JM CAPITAL AI - deterministic hard risk gate. AI agents cannot alter these limits.
export const LIMITS = Object.freeze({
  ACCOUNT_SIZE: 10000,
  MAX_LOSS: 300,
  BASE_RISK: 25,
  RAISED_RISK: 50,
  PROFIT_TO_RAISE: 100,
  MIN_RR: 1.5,
  DAILY_LOSS_STOP: 75,
  MAX_OPEN: 2,
  MAX_TRADES_PER_DAY: 2,
});

const finiteNonNegative = (n) => Number.isFinite(n) && n >= 0;

// Risk is $25 unless profit >= $100 AND a human approved tier 50.
// Never increase risk automatically. No leverage/contract multiplier is assumed here.
export function allowedRisk(state = {}) {
  const { realizedProfit = 0, approvedRiskTier = 25 } = state;
  if (approvedRiskTier === 50 && finiteNonNegative(realizedProfit) && realizedProfit >= LIMITS.PROFIT_TO_RAISE) return LIMITS.RAISED_RISK;
  return LIMITS.BASE_RISK;
}

// state losses are positive dollar amounts already lost (not signed P/L).
export function checkSetup(setup, state = {}) {
  const no = (reason) => ({ approved: false, reason, positionSize: 0, riskUsd: 0, rr: null });
  const { side, entry, stop, tp } = setup || {};
  const {
    totalLoss = 0, dailyLoss = 0, openPositions = 0,
    tradesToday = 0, realizedProfit = 0, approvedRiskTier = 25,
  } = state;

  if (![entry, stop, tp].every((n) => Number.isFinite(n) && n > 0)) return no('entry, stop and tp must be valid positive prices');
  if (side !== 'long' && side !== 'short') return no('side must be long or short');
  if (![totalLoss, dailyLoss, openPositions, tradesToday, realizedProfit].every(Number.isFinite) ||
      ![totalLoss, dailyLoss, openPositions, tradesToday].every(finiteNonNegative) ||
      ![25, 50].includes(approvedRiskTier)) return no('risk state is invalid; trading locked until account state is verified');

  const long = side === 'long';
  if (long && !(stop < entry && tp > entry)) return no('long needs stop below entry and target above');
  if (!long && !(stop > entry && tp < entry)) return no('short needs stop above entry and target below');

  const stopDist = Math.abs(entry - stop);
  if (!(stopDist > 0)) return no('stop distance must be greater than zero');
  const rr = Math.abs(tp - entry) / stopDist;
  if (!Number.isFinite(rr) || rr < LIMITS.MIN_RR) return no(`reward-to-risk ${Number.isFinite(rr) ? rr.toFixed(2) : 'invalid'} is below ${LIMITS.MIN_RR}`);

  if (tradesToday >= LIMITS.MAX_TRADES_PER_DAY) return no('maximum trades per day reached');
  if (openPositions >= LIMITS.MAX_OPEN) return no('max open positions reached');

  const riskUsd = allowedRisk({ realizedProfit, approvedRiskTier });
  const lossRoom = LIMITS.MAX_LOSS - totalLoss;
  if (lossRoom < riskUsd) return no(`risk $${riskUsd} exceeds remaining max-loss room $${Math.max(0, lossRoom).toFixed(2)}`);
  if (dailyLoss + riskUsd > LIMITS.DAILY_LOSS_STOP) return no('daily loss stop would be exceeded');

  // Illustrative units only: actual broker contract/lot multiplier must be verified before any live sizing.
  const positionSize = riskUsd / stopDist;
  return { approved: true, reason: 'passed deterministic paper risk checks', positionSize, riskUsd, rr,
    sizingWarning: 'Illustrative units only; not a broker lot size. Live execution remains disabled.' };
}
