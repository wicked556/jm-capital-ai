// JM CAPITAL AI - the agency. Specialist agents -> Setup Scanner -> Risk Manager -> CEO.
// Agents reason over computed facts from real candles. Risk gate is plain code and has the final word.
import { appendFile, mkdir } from 'node:fs/promises';
import { askAgent } from './llm.mjs';
import { analyze } from './indicators.mjs';
import { checkSetup } from './riskGate.mjs';
import { createHash } from 'node:crypto';
import { createPaperBroker } from './paperBroker.mjs';

const paperBroker = createPaperBroker();
export const getPaperBrokerStatus = () => paperBroker.status();
export const activatePaperKillSwitch = () => paperBroker.activateKillSwitch();
export const markPaperPrice = (price) => paperBroker.markPrice(price);

const DATA_DIR = process.env.DATA_DIR || './data';
const TFS = ['1h', '30m', '15m', '5m'];

const STRATEGY = `Trader's strategy for XAUUSDT (gold): 30m and 1h give directional bias; 5m is for execution.
Tools: EMA alignment (9/21/50), liquidity sweeps, equal highs/lows, fair value gaps (FVG), inverse FVGs, order blocks, break of structure (BOS), change of character (CHoCH), displacement, premium/discount.
Rules for you: use ONLY the facts provided. Never invent prices or levels. If a field is empty or data is missing, say so. Facts come from closed candles only.
Always include: what the market is doing, evidence, what would invalidate your view, and confidence (0-1).`;

const PROMPTS = {
  marketAnalyst: `You are the Market Analyst of JM CAPITAL AI. ${STRATEGY}
Job: trend direction, market structure, support/resistance (from swings), volatility (ATR) and momentum across 1h, 30m, 15m, 5m.
Return JSON: {"bias":"bullish|bearish|neutral","timeframes":{"1h":"...","30m":"...","15m":"...","5m":"..."},"support":[numbers],"resistance":[numbers],"volatility":"low|normal|high","evidence":[strings],"invalidation":"string","confidence":0.0}`,
  liquidityAnalyst: `You are the Liquidity Analyst of JM CAPITAL AI. ${STRATEGY}
Job: liquidity sweeps, equal highs/lows, liquidity pools, displacement, likely stop hunts.
Return JSON: {"pools":[{"side":"buyside|sellside","price":0,"note":"string"}],"recentSweeps":[strings],"displacement":"string","stopHuntRisk":"low|medium|high","bias":"bullish|bearish|neutral","evidence":[strings],"invalidation":"string","confidence":0.0}`,
  smcAnalyst: `You are the Smart Money (SMC) Analyst of JM CAPITAL AI. ${STRATEGY}
Job: order blocks, FVGs, inverse FVGs, BOS, CHoCH, premium/discount.
Return JSON: {"zones":[{"type":"orderblock|fvg|ifvg","dir":"bull|bear","low":0,"high":0,"timeframe":"string"}],"structure":"string","premiumDiscount":"premium|discount|equilibrium","bias":"bullish|bearish|neutral","evidence":[strings],"invalidation":"string","confidence":0.0}`,
  setupScanner: `You are the Setup Scanner of JM CAPITAL AI. ${STRATEGY}
Job: combine the three analyst reports. Require MULTIPLE confirmations: 30m/1h bias agrees, a 5m trigger (sweep, CHoCH/BOS, displacement or FVG/OB retest), and price in a sensible premium/discount zone. Reject weak setups; most of the time the right answer is no setup. If input.preferredSide is "long", only return a long setup; if it is "short", only return a short setup. If the evidence does not support that exact side, reject the setup rather than flipping direction.
Grades: "A+" (all confirmations agree), "acceptable" (most agree), "rejected".
Return JSON: {"setupForming":true,"grade":"A+|acceptable|rejected","side":"long|short|null","entry":0,"stop":0,"tp":0,"confirmations":[strings],"missing":[strings],"reasoning":"string"}. Use null for side/entry/stop/tp when grade is rejected. Entry must be near the current price.`,
  riskManager: `You are the Risk Manager of JM CAPITAL AI. You can only VETO or approve a proposed setup, never loosen limits. A separate hard gate already checked the numbers. Judge the quality: is the stop beyond the nearest liquidity or inside noise (compare with ATR)? Is the target realistic? Any conflict between timeframes?
Return JSON: {"veto":false,"concerns":[strings],"explanation":"string"}`,
  ceo: `You are the CEO / Chief Orchestrator of JM CAPITAL AI. ${STRATEGY}
You receive the specialist reports, the scanner result, the hard risk gate result and the user's request. Resolve conflicts between agents and answer the user's request directly using only the data given.
Return JSON: {"answer":"string responding to the user's request","outlook":{"bias":"bullish|bearish|neutral","confidence":0.0,"summary":"string","whatMarketIsDoing":"string","evidence":[strings],"invalidation":"string"},"conflicts":[strings],"setup":{"status":"none|forming|ready","grade":"A+|acceptable|rejected","side":null,"entry":null,"stop":null,"tp":null,"rr":null,"whyTakeOrSkip":"string"},"decision":"wait|skip|propose_paper_trade"}
Never propose a trade the risk gate rejected or the Risk Manager vetoed.`,
};

let cache = { key: null, reports: null };

async function log(record) {
  try {
    await mkdir(DATA_DIR, { recursive: true });
    await appendFile(`${DATA_DIR}/analyses.jsonl`, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n');
  } catch { /* storage is best effort */ }
}

// ctx: { candles: { '5m': Map, ... }, price, state: riskGate state, command }
export async function runAgency(ctx) {
  const { candles, price, command = 'CEO, analyze gold.' } = ctx;
  if (!Number.isFinite(price)) return { status: 'no_live_price' };
  const paperClosures = paperBroker.markPrice(price);
  const activeRiskState = ctx.riskState || paperBroker.riskState();

  const facts = {};
  for (const tf of TFS) facts[tf] = analyze(candles[tf]);
  const missing = TFS.filter((tf) => !facts[tf].enough).map((tf) => ({ timeframe: tf, bars: facts[tf].bars, needs: 60 }));
  const required = ['30m', '1h', '5m'];
  if (missing.some((m) => required.includes(m.timeframe))) {
    return { status: 'insufficient_data', message: 'Not enough closed candles yet. The agents will not guess.', missing };
  }

  const usable = Object.fromEntries(TFS.filter((tf) => facts[tf].enough).map((tf) => [tf, facts[tf]]));
  const input = { symbol: 'XAUUSDT', livePrice: price, facts: usable };
  const barKey = `${facts['5m'].lastBarTime}:${facts['30m'].lastBarTime}:${facts['1h'].lastBarTime}:${price}`;

  let reports;
  if (cache.key === barKey && cache.reports) {
    reports = cache.reports;
  } else {
    const [market, liquidity, smc] = await Promise.all([
      askAgent({ system: PROMPTS.marketAnalyst, input, model: 'fast' }),
      askAgent({ system: PROMPTS.liquidityAnalyst, input, model: 'fast' }),
      askAgent({ system: PROMPTS.smcAnalyst, input, model: 'fast' }),
    ]);
    const firstBad = [market, liquidity, smc].find((r) => r.status !== 'ok');
    if (firstBad) return { status: firstBad.status, error: firstBad.error, needs: firstBad.needs };
    const scanner = await askAgent({
      system: PROMPTS.setupScanner,
      input: { ...input, ...(ctx.preferredSide ? { preferredSide: ctx.preferredSide } : {}), reports: { market: market.data, liquidity: liquidity.data, smc: smc.data } },
      model: 'fast',
    });
    if (scanner.status !== 'ok') return { status: scanner.status, error: scanner.error, needs: scanner.needs };
    reports = { market: market.data, liquidity: liquidity.data, smc: smc.data, scanner: scanner.data };
    cache = { key: barKey, reports };
  }

  // Hard risk gate (code) + Risk Manager review (AI can only veto)
  const s = reports.scanner;
  let gate = { approved: false, reason: 'no setup proposed', positionSize: 0, riskUsd: 0, rr: null };
  let risk = { veto: false, concerns: [], explanation: 'no setup to review' };
  if (s && s.grade !== 'rejected' && s.side && [s.entry, s.stop, s.tp].every(Number.isFinite)) {
    if (ctx.preferredSide && s.side !== ctx.preferredSide) {
      gate = { approved: false, reason: 'setup side does not match the requested ' + ctx.preferredSide + ' direction', positionSize: 0, riskUsd: 0, rr: null };
    } else {
    const atr5 = facts['5m'].atr;
    if (Math.abs(s.entry - price) > 2 * atr5) {
      gate = { approved: false, reason: 'entry is not near the live price', positionSize: 0, riskUsd: 0, rr: null };
    } else {
      gate = checkSetup({ side: s.side, entry: s.entry, stop: s.stop, tp: s.tp }, activeRiskState);
    }
    if (gate.approved) {
      const r = await askAgent({ system: PROMPTS.riskManager, input: { ...input, proposed: s, gate }, model: 'fast' });
      if (r.status === 'ok') risk = r.data; else risk = { veto: true, concerns: ['risk review unavailable'], explanation: r.error || r.status };
    }
    }
  }
  const tradable = gate.approved && !risk.veto;

  const ceo = await askAgent({
    system: PROMPTS.ceo,
    input: { request: command, livePrice: price, reports, riskGate: gate, riskManager: risk, riskState: activeRiskState },
    model: 'ceo',
    maxTokens: 1800,
  });
  if (ceo.status !== 'ok') return { status: ceo.status, error: ceo.error, needs: ceo.needs };

  const proposal = tradable ? { ...s, positionSize: gate.positionSize, riskUsd: gate.riskUsd, rr: gate.rr } : null;
  if (proposal) {
    proposal.clientOrderId = createHash('sha256')
      .update([facts['5m'].lastBarTime, facts['30m'].lastBarTime, facts['1h'].lastBarTime, proposal.side, proposal.entry, proposal.stop, proposal.tp].join('|'))
      .digest('hex').slice(0, 32);
  }
  let paperExecution = { accepted: false, reason: 'no qualifying A+ paper proposal' };
  const decision = tradable && ceo.data.decision === 'propose_paper_trade' ? 'propose_paper_trade' : ceo.data.decision === 'wait' ? 'wait' : 'skip';
  if (!ctx.liveExecutionRequested && decision === 'propose_paper_trade' && proposal?.grade === 'A+') {
    paperExecution = paperBroker.submitProposal(proposal, { clientOrderId: proposal.clientOrderId });
  }
  const result = {
    status: 'ok',
    livePrice: price,
    asOf: new Date().toISOString(),
    reports,
    riskGate: gate,
    riskManager: risk,
    ceo: ceo.data,
    decision,
    proposal,
    paperExecution,
    paperClosures,
    paperAccount: paperBroker.status(),
    executionMode: ctx.liveExecutionRequested ? 'live_candidate_pending_execution' : 'paper_simulation_only',
    liveOrderExecution: false
  };
  await log({ command, ...result });
  return result;
}