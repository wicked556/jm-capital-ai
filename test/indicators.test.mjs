import test from 'node:test';
import assert from 'node:assert/strict';
import { toCandles, analyze, ema } from '../agents/indicators.mjs';

const bars = Array.from({ length: 65 }, (_, i) => ({
  openTime: i * 60000, open: 100 + i, high: 102 + i, low: 99 + i,
  close: 101 + i, volume: 10, isFinal: true,
}));

test('closed candle filter excludes unfinished bars', () => {
  assert.equal(toCandles([...bars, { ...bars.at(-1), openTime: 999999, isFinal: false }]).length, 65);
});

test('analysis refuses fewer than 60 closed bars', () => {
  assert.equal(analyze(bars.slice(0, 59)).enough, false);
});

test('analysis produces deterministic facts from 60+ closed bars', () => {
  const result = analyze(bars);
  assert.equal(result.enough, true);
  assert.equal(result.bars, 65);
  assert.ok(Number.isFinite(result.atr));
  assert.equal(result.ema.alignment, 'bullish');
});

test('EMA returns no output when there are insufficient values', () => {
  assert.deepEqual(ema([1, 2], 3), []);
});
