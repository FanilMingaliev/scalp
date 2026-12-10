import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ema, rsi, sma, atr, bollinger } from '../src/indicators.js';
import { scoreText, coinsFor } from '../src/news.js';
import { resolveLevels, sizePosition } from '../src/trader.js';
import { roundStep, roundTick } from '../src/bybit.js';
import { MockMarket } from '../src/mock.js';
import { buildSeries, analyze } from '../src/strategy.js';
import { runBacktest } from '../src/backtest.js';

test('SMA/EMA', () => {
  assert.deepEqual(sma([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5]);
  const e = ema([1, 2, 3, 4, 5], 3);
  assert.equal(e[2], 2);
  assert.equal(e[4], 4);
});

test('RSI растущего ряда = 100, падающего = 0', () => {
  const up = Array.from({ length: 30 }, (_, i) => i);
  assert.equal(rsi(up).at(-1), 100);
  assert.equal(rsi(up.slice().reverse()).at(-1), 0);
});

test('ATR и Боллинджер', () => {
  const c = Array.from({ length: 30 }, (_, i) => ({ open: 10, high: 11, low: 9, close: 10, volume: 1, time: i }));
  assert.equal(atr(c).at(-1), 2);
  const b = bollinger(c.map(x => x.close));
  assert.equal(b.upper.at(-1), 10);
});

test('Тональность новостей', () => {
  assert.ok(scoreText('Bitcoin surges to record as ETF inflows soar').score > 0.5);
  assert.ok(scoreText('Exchange hacked, millions stolen').score < -0.5);
  assert.deepEqual(coinsFor('Solana and Ethereum rally').coins.sort(), ['ETHUSDT', 'SOLUSDT']);
});

test('Уровни и размер позиции', () => {
  const lv = resolveLevels({ side: 'LONG' }, 100);
  assert.equal(lv.sl, 99);
  assert.equal(lv.tp, 102);
  assert.throws(() => resolveLevels({ side: 'SHORT', stopLoss: 90 }, 100));
  // риск 1% от 10000 = 100$, стоп 1% => позиция 10000$
  const s = sizePosition({ balance: 10000, price: 100, sl: 99, riskPercent: 1, leverage: 10, qtyStep: 0.1 });
  assert.equal(s.qty, 100);
  assert.equal(s.margin, 1000);
});

test('Округление под шаг Bybit', () => {
  assert.equal(roundStep(0.12345, 0.001), 0.123);
  assert.equal(roundTick(97123.456, 0.1), 97123.5);
});

test('Анализ и бэктест на синтетике работают', async () => {
  const m = new MockMarket();
  clearInterval(m.timer);
  const c5 = await m.klines('ETHUSDT', '5', 200);
  const c15 = await m.klines('ETHUSDT', '15', 200);
  const res = analyze({ s5: buildSeries(c5), s15: buildSeries(c15), c1: await m.klines('ETHUSDT', '1', 60), ctx: { btcTrend: 0.5 }, minConfidence: 40 });
  assert.ok(res.confidence >= 0 && res.confidence <= 100);
  assert.ok(['LONG', 'SHORT'].includes(res.side));
  const lv = res.levels;
  assert.ok(res.side === 'LONG' ? lv.stopLoss < lv.entry && lv.takeProfit > lv.entry : lv.stopLoss > lv.entry && lv.takeProfit < lv.entry);
  const bt = runBacktest(await m.klines('BTCUSDT', '5', 1000), await m.klines('BTCUSDT', '15', 400));
  assert.ok(bt.trades > 0);
});

test('Разворот: обвал > 4σ за час даёт LONG, памп — не торгуем (longOnly)', async () => {
  const { reversalSeries, reversalSignal } = await import('../src/strategy.js');
  const mk = dir => {
    const c = [];
    let p = 100;
    for (let i = 0; i < 300; i++) { const o = p; p = p * (1 + (i % 2 ? 0.001 : -0.001)); c.push({ time: i * 300, open: o, high: Math.max(o, p) * 1.0005, low: Math.min(o, p) * 0.9995, close: p, volume: 1 }); }
    for (let i = 0; i < 12; i++) { const o = p; p = p * (1 + dir * 0.006); c.push({ time: (300 + i) * 300, open: o, high: Math.max(o, p), low: Math.min(o, p), close: p, volume: 1 }); }
    return c;
  };
  const crash = mk(-1), s1 = reversalSignal(reversalSeries(crash), crash.length - 1);
  assert.equal(s1.side, 'LONG');
  assert.ok(s1.triggered);
  assert.ok(s1.levels.stopLoss < s1.levels.entry && s1.levels.takeProfit > s1.levels.entry);
  const pump = mk(1), s2 = reversalSignal(reversalSeries(pump), pump.length - 1);
  assert.equal(s2.side, 'SHORT');
  assert.equal(s2.triggered, false);
});
