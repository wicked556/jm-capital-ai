// JM CAPITAL AI - market facts computed from REAL candles. No AI, no guessing.
// Candle: { openTime, open, high, low, close, volume, isFinal }. Input order: oldest -> newest.

export function toCandles(source) {
  // accepts a Map (server.js candles[interval]) or an array; keeps closed bars only
  const arr = source instanceof Map ? [...source.values()] : [...(source || [])];
  return arr.filter((c) => c && c.isFinal !== false).sort((a, b) => a.openTime - b.openTime);
}

export function ema(values, period) {
  if (values.length < period) return [];
  const k = 2 / (period + 1);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const out = new Array(period - 1).fill(null);
  out.push(prev);
  for (let i = period; i < values.length; i++) { prev = values[i] * k + prev * (1 - k); out.push(prev); }
  return out;
}

export function atr(c, period = 14) {
  if (c.length < period + 1) return null;
  const tr = [];
  for (let i = 1; i < c.length; i++) {
    tr.push(Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close)));
  }
  return tr.slice(-period).reduce((a, b) => a + b, 0) / period;
}

// Swing points confirmed k bars after they form.
export function swings(c, k = 2) {
  const highs = [], lows = [];
  for (let i = k; i < c.length - k; i++) {
    let h = true, l = true;
    for (let j = 1; j <= k; j++) {
      if (!(c[i].high > c[i - j].high && c[i].high > c[i + j].high)) h = false;
      if (!(c[i].low < c[i - j].low && c[i].low < c[i + j].low)) l = false;
    }
    if (h) highs.push({ idx: i, price: c[i].high });
    if (l) lows.push({ idx: i, price: c[i].low });
  }
  return { highs, lows };
}

export function equalLevels(points, tol) {
  const out = [];
  for (let a = 0; a < points.length; a++) {
    for (let b = a + 1; b < points.length; b++) {
      if (Math.abs(points[a].price - points[b].price) <= tol) {
        out.push({ price: (points[a].price + points[b].price) / 2, idxs: [points[a].idx, points[b].idx] });
      }
    }
  }
  return out;
}

export function displacementBars(c, a) {
  if (!a) return [];
  const out = [];
  for (let i = 0; i < c.length; i++) {
    const body = Math.abs(c[i].close - c[i].open);
    const range = c[i].high - c[i].low;
    if (range > 0 && body >= 1.5 * a && body / range >= 0.7) {
      out.push({ idx: i, dir: c[i].close > c[i].open ? 'up' : 'down' });
    }
  }
  return out;
}

// Fair value gaps and inverse FVGs (a gap that price later closed through).
export function fvgs(c) {
  const out = [];
  for (let i = 2; i < c.length; i++) {
    let g = null;
    if (c[i - 2].high < c[i].low) g = { type: 'bull', low: c[i - 2].high, high: c[i].low, idx: i - 1 };
    else if (c[i - 2].low > c[i].high) g = { type: 'bear', low: c[i].high, high: c[i - 2].low, idx: i - 1 };
    if (!g) continue;
    g.filled = false; g.inverted = false;
    for (let j = i + 1; j < c.length; j++) {
      if (g.type === 'bull') {
        if (c[j].low <= g.low) g.filled = true;
        if (c[j].close < g.low) { g.inverted = true; g.invertedIdx = j; break; }
      } else {
        if (c[j].high >= g.high) g.filled = true;
        if (c[j].close > g.high) { g.inverted = true; g.invertedIdx = j; break; }
      }
    }
    out.push(g);
  }
  return out;
}

// Market structure: BOS (continuation break) and CHoCH (first break against the trend).
export function structure(c, k = 2) {
  const events = [];
  let trend = null, lastHigh = null, lastLow = null;
  for (let i = 0; i < c.length; i++) {
    const p = i - k; // swing at p is confirmed once bar i exists
    if (p >= k) {
      let h = true, l = true;
      for (let j = 1; j <= k; j++) {
        if (!(c[p].high > c[p - j].high && c[p].high > c[p + j].high)) h = false;
        if (!(c[p].low < c[p - j].low && c[p].low < c[p + j].low)) l = false;
      }
      if (h) lastHigh = { idx: p, price: c[p].high };
      if (l) lastLow = { idx: p, price: c[p].low };
    }
    if (lastHigh && c[i].close > lastHigh.price) {
      events.push({ kind: trend === 'down' ? 'CHoCH' : 'BOS', dir: 'bull', idx: i, level: lastHigh.price });
      trend = 'up'; lastHigh = null;
    } else if (lastLow && c[i].close < lastLow.price) {
      events.push({ kind: trend === 'up' ? 'CHoCH' : 'BOS', dir: 'bear', idx: i, level: lastLow.price });
      trend = 'down'; lastLow = null;
    }
  }
  return { trend, events };
}

// Order block = last opposite candle before a displacement move. Mitigated once price closes through it.
export function orderBlocks(c, disp) {
  const out = [];
  for (const d of disp) {
    for (let j = d.idx - 1; j >= Math.max(0, d.idx - 5); j--) {
      const bearishCandle = c[j].close < c[j].open;
      const bullishCandle = c[j].close > c[j].open;
      if ((d.dir === 'up' && bearishCandle) || (d.dir === 'down' && bullishCandle)) {
        const ob = { type: d.dir === 'up' ? 'bull' : 'bear', high: c[j].high, low: c[j].low, idx: j, mitigated: false };
        for (let m = d.idx + 1; m < c.length; m++) {
          if (ob.type === 'bull' && c[m].close < ob.low) { ob.mitigated = true; break; }
          if (ob.type === 'bear' && c[m].close > ob.high) { ob.mitigated = true; break; }
        }
        out.push(ob);
        break;
      }
    }
  }
  return out;
}

// Sweep: wick takes a prior swing level, candle closes back inside.
export function sweeps(c, sw, lookback = 30) {
  const out = [];
  for (let i = Math.max(1, c.length - lookback); i < c.length; i++) {
    for (const h of sw.highs) {
      if (h.idx < i - 1 && c[i].high > h.price && c[i].close < h.price) out.push({ side: 'buyside', dir: 'bear', idx: i, level: h.price });
    }
    for (const l of sw.lows) {
      if (l.idx < i - 1 && c[i].low < l.price && c[i].close > l.price) out.push({ side: 'sellside', dir: 'bull', idx: i, level: l.price });
    }
  }
  return out;
}

export function analyze(candles, opts = {}) {
  const c = toCandles(candles);
  if (c.length < 60) return { enough: false, bars: c.length, needs: 60 };
  const closes = c.map((x) => x.close);
  const e9 = ema(closes, 9).at(-1), e21 = ema(closes, 21).at(-1), e50 = ema(closes, 50).at(-1);
  const last = c.at(-1).close;
  const a = atr(c, 14);
  const sw = swings(c, 2);
  const tol = a * 0.15;
  const disp = displacementBars(c, a);
  const st = structure(c, 2);
  const recent = c.length - (opts.recent || 40);
  const recentHighs = sw.highs.filter((s) => s.idx >= c.length - 100);
  const recentLows = sw.lows.filter((s) => s.idx >= c.length - 100);
  const win = c.slice(-60);
  const hi = Math.max(...win.map((x) => x.high)), lo = Math.min(...win.map((x) => x.low));
  const mid = (hi + lo) / 2;
  const align = e9 > e21 && e21 > e50 ? 'bullish' : e9 < e21 && e21 < e50 ? 'bearish' : 'mixed';
  return {
    enough: true,
    bars: c.length,
    lastClose: last,
    lastBarTime: c.at(-1).openTime,
    atr: a,
    volume: (() => {
      const recentVolumes = c.slice(-21, -1).map((x) => Number(x.volume)).filter((x) => Number.isFinite(x) && x >= 0);
      const average = recentVolumes.length ? recentVolumes.reduce((sum, x) => sum + x, 0) / recentVolumes.length : null;
      const current = Number(c.at(-1).volume);
      return { current: Number.isFinite(current) && current >= 0 ? current : null, average, ratio: average > 0 && Number.isFinite(current) ? current / average : null, expanding: average > 0 && Number.isFinite(current) && current >= average * 1.2 };
    })(),
    ema: { e9, e21, e50, alignment: align, priceVsEma50: last > e50 ? 'above' : 'below' },
    structure: { trend: st.trend, recentEvents: st.events.filter((e) => e.idx >= recent).slice(-5) },
    swingHighs: recentHighs.slice(-4),
    swingLows: recentLows.slice(-4),
    equalHighs: equalLevels(recentHighs, tol).slice(-3),
    equalLows: equalLevels(recentLows, tol).slice(-3),
    sweeps: sweeps(c, sw).slice(-3),
    displacement: disp.filter((d) => d.idx >= recent).slice(-3),
    fvg: fvgs(c).filter((g) => !g.filled && !g.inverted && g.idx >= c.length - 80).slice(-4),
    inverseFvg: fvgs(c).filter((g) => g.inverted && g.invertedIdx >= recent).slice(-3),
    orderBlocks: orderBlocks(c, disp).filter((o) => !o.mitigated && o.idx >= c.length - 80).slice(-4),
    range: { high: hi, low: lo, equilibrium: mid, zone: last > mid ? 'premium' : 'discount' },
  };
}