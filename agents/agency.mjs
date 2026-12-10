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
  {
  // Zero-cost deterministic confluence engine: combine every available timeframe and structure input.
  // Only closed candles are analyzed. This creates a proposal, never submits an order.
  const h = usable['1h'], m = usable['30m'], q = usable['15m'], f = usable['5m'];
  const align = (x) => x?.ema?.alignment || 'unavailable';
  const bullishBias = h.ema.alignment === 'bullish' && m.ema.alignment === 'bullish';
  const bearishBias = h.ema.alignment === 'bearish' && m.ema.alignment === 'bearish';
  const side = bullishBias ? 'long' : bearishBias ? 'short' : null;
  const recent = (items, maxAge = 6) => (items || []).filter(x => Number.isFinite(x.idx) && x.idx >= f.bars - maxAge);
  const sweepsNow = recent(f.sweeps);
  const breaksNow = recent(f.structure.recentEvents);
  const displacementNow = recent(f.displacement);
  // Require FVG/OB evidence to be recent as well as unfilled/unmitigated.
  // Older zones can remain valid context, but must not independently trigger a fresh entry.
  const fvgNow = (f.fvg || []).filter(x => !x.filled && !x.inverted && Number.isFinite(x.idx) && x.idx >= f.bars - 6);
  const obNow = (f.orderBlocks || []).filter(x => !x.mitigated && Number.isFinite(x.idx) && x.idx >= f.bars - 6);
  const sweep = sweepsNow.slice(-1)[0] || null;
  const structureEvent = breaksNow.slice(-1)[0] || null;
  const displacement = displacementNow.slice(-1)[0] || null;
  const directional = (x, bull, bear) => x === bull ? 'long' : x === bear ? 'short' : null;
  const triggerSides = [
    directional(sweep?.dir, 'bull', 'bear'),
    directional(structureEvent?.dir, 'bull', 'bear'),
    directional(displacement?.dir, 'up', 'down'),
    directional(fvgNow.at(-1)?.type, 'bull', 'bear'),
    directional(obNow.at(-1)?.type, 'bull', 'bear')
  ].filter(Boolean);
  const triggerSide = triggerSides.length ? triggerSides[triggerSides.length - 1] : null;
  const volumeConfirmed = f.volume?.expanding === true;
  const sideAllowed = side && (!ctx.preferredSide || ctx.preferredSide === side);
  const trigger = sideAllowed && triggerSides.includes(side);
  const confirmations = [];
  if (side) confirmations.push('1h and 30m EMA 9/21/50 alignment agrees');
  if (q?.ema?.alignment === (side === 'long' ? 'bullish' : 'bearish')) confirmations.push('15m EMA alignment agrees');
  if (f.ema.alignment === (side === 'long' ? 'bullish' : 'bearish')) confirmations.push('5m EMA alignment agrees');
  if (sweep && directional(sweep.dir, 'bull', 'bear') === side) confirmations.push('recent 5m liquidity sweep');
  if (structureEvent && directional(structureEvent.dir, 'bull', 'bear') === side) confirmations.push('recent 5m BOS/CHoCH');
  if (displacement && directional(displacement.dir, 'up', 'down') === side) confirmations.push('recent 5m displacement');
  if (fvgNow.some(x => directional(x.type, 'bull', 'bear') === side)) confirmations.push('unfilled directional 5m FVG');
  if (obNow.some(x => directional(x.type, 'bull', 'bear') === side)) confirmations.push('unmitigated directional 5m order block');
  if (volumeConfirmed) confirmations.push('5m volume expansion >= 1.2x prior 20-bar average');
  if (q && q.structure?.trend === (side === 'long' ? 'up' : 'down')) confirmations.push('15m market structure agrees');
  if (f.structure?.trend === (side === 'long' ? 'up' : 'down')) confirmations.push('5m market structure agrees');
  const opposing = side === 'long' ? 'bearish' : 'bullish';
  const higherConflict = [h, m].some(x => x.ema.alignment === opposing);
  const score = confirmations.length;
  const eligible = Boolean(sideAllowed && trigger && !higherConflict && volumeConfirmed && score >= 5);

  // Prefer a nearby unmitigated FVG/OB midpoint as a limit-entry reference; otherwise use live price.
  const zones = [...fvgNow, ...obNow]
    .filter(z => directional(z.type, 'bull', 'bear') === side && Number.isFinite(z.low) && Number.isFinite(z.high) && z.high > z.low)
    .map(z => ({ ...z, midpoint: (z.low + z.high) / 2, source: z.idx !== undefined && fvgNow.some(g => g.idx === z.idx && g.type === z.type) ? 'FVG' : 'order block' }))
    .filter(z => Math.abs(z.midpoint - price) <= 0.6 * f.atr && (side === 'long' ? z.midpoint <= price : z.midpoint >= price))
    .sort((a,b) => Math.abs(a.midpoint-price) - Math.abs(b.midpoint-price));
  const entry = eligible ? (zones[0]?.midpoint ?? price) : null;
  const swingCandidates = side === 'long'
    ? [...f.swingLows.map(x => x.price), ...obNow.filter(x => x.type === 'bull').map(x => x.low), ...fvgNow.filter(x => x.type === 'bull').map(x => x.low)]
    : side === 'short'
      ? [...f.swingHighs.map(x => x.price), ...obNow.filter(x => x.type === 'bear').map(x => x.high), ...fvgNow.filter(x => x.type === 'bear').map(x => x.high)]
      : [];
  const validAnchors = swingCandidates.filter(x => Number.isFinite(x) && Math.abs(x - entry) <= 3 * f.atr && (side === 'long' ? x < entry : x > entry));
  const anchor = validAnchors.length ? (side === 'long' ? Math.min(...validAnchors) : Math.max(...validAnchors)) : null;
  const minStopDistance = Math.max(f.atr * 0.8, entry * 0.0005);
  const stop = eligible ? (side === 'long'
    ? Math.min(anchor ?? (entry - minStopDistance), entry - minStopDistance)
    : Math.max(anchor ?? (entry + minStopDistance), entry + minStopDistance)) : null;
  const riskDistance = eligible ? Math.abs(entry - stop) : null;
  const tp = eligible ? (side === 'long' ? entry + 2 * riskDistance : entry - 2 * riskDistance) : null;
  const scanner = eligible && Number.isFinite(stop) && Number.isFinite(tp)
    ? { setupForming: true, grade: score >= 7 ? 'A+' : 'acceptable', side, entry, stop, tp, rr: 2, confirmations, score, maxScore: 11, entryType: zones[0] ? 'nearby ' + zones[0].source + ' midpoint' : 'current market reference', missing: [], reasoning: 'Multi-timeframe confluence, fresh 5m trigger, volume confirmation and structural stop.' }
    : { setupForming: false, grade: 'rejected', side: null, entry: null, stop: null, tp: null, rr: null, confirmations, score, maxScore: 11, missing: [!side ? '1h and 30m trend alignment' : null, !trigger ? 'fresh 5m directional trigger' : null, higherConflict ? 'remove higher-timeframe conflict' : null, !volumeConfirmed ? '5m relative volume expansion' : null, score < 5 ? 'at least five independent confirmations' : null].filter(Boolean), reasoning: 'Confluence threshold not met; wait for a cleaner entry.' };
  const gate = scanner.grade !== 'rejected' ? checkSetup({ side: scanner.side, entry: scanner.entry, stop: scanner.stop, tp: scanner.tp }, activeRiskState)
    : { approved: false, reason: 'confluence threshold not met', positionSize: 0, riskUsd: 0, rr: null };
  const tradable = gate.approved && scanner.grade !== 'rejected';
  const proposal = tradable ? { ...scanner, positionSize: gate.positionSize, riskUsd: gate.riskUsd, rr: gate.rr } : null;
  if (proposal) proposal.clientOrderId = createHash('sha256').update([f.lastBarTime, m.lastBarTime, h.lastBarTime, proposal.side, proposal.entry, proposal.stop, proposal.tp].join('|')).digest('hex').slice(0, 32);
  const outlookBias = side || (h.ema.alignment === m.ema.alignment ? h.ema.alignment : 'neutral');
  const decision = tradable ? 'propose_paper_trade' : 'wait';
  const result = {
    status: 'ok', livePrice: price, asOf: new Date().toISOString(), analysisMode: 'deterministic_no_paid_ai',
    reports: {
      market: { bias: outlookBias, timeframes: { '1h': align(h), '30m': align(m), '15m': align(q), '5m': align(f) }, ema: Object.fromEntries(['1h','30m','15m','5m'].filter(tf => usable[tf]).map(tf => [tf, usable[tf].ema])), volatility: { '1h': h.atr, '30m': m.atr, '15m': q?.atr ?? null, '5m': f.atr }, volume: { '1h': h.volume, '30m': m.volume, '15m': q?.volume ?? null, '5m': f.volume }, range: { '1h': h.range, '30m': m.range, '15m': q?.range ?? null, '5m': f.range }, swingHighs: f.swingHighs, swingLows: f.swingLows, equalHighs: f.equalHighs, equalLows: f.equalLows, structureEvents: f.structure.recentEvents, structureTrend: f.structure.trend, confirmations },
      liquidity: { recentSweeps: f.sweeps, equalHighs: f.equalHighs, equalLows: f.equalLows, directionalTrigger: triggerSide || 'none' },
      smc: { fvg: f.fvg, inverseFvg: f.inverseFvg, orderBlocks: f.orderBlocks, structure: f.structure, premiumDiscount: f.range.zone },
      scanner
    },
    riskGate: gate, riskManager: { veto: false, concerns: [], explanation: 'Rule-based analysis; hard risk gate has final authority.' },
    ceo: { answer: tradable ? 'Confluence setup passed the hard risk gate; review the marked entry before any order.' : 'No trade: the full confluence threshold is not met.', outlook: { bias: outlookBias, confidence: Math.min(0.95, 0.35 + score * 0.055), summary: 'Deterministic multi-timeframe analysis of closed candles; not a prediction.', evidence: confirmations, invalidation: 'A close through the structural stop invalidates the setup.' }, setup: { status: tradable ? 'ready' : 'none', grade: scanner.grade, side: proposal?.side || null, entry: proposal?.entry || null, stop: proposal?.stop || null, tp: proposal?.tp || null, rr: gate.rr, whyTakeOrSkip: gate.reason }, decision },
    decision, proposal, paperExecution: { accepted: false, reason: 'Analysis only; explicit click-to-trade confirmation is required.' },
    paperClosures, paperAccount: paperBroker.status(), executionMode: 'analysis_only', liveOrderExecution: false
  };
  await log({ command, ...result });
  return result;
  }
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