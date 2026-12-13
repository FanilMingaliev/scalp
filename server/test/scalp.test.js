// Скальпинг: сигнал на 1м свечах, бэктест и движок с виртуальным счётом (данные — во временной папке)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-scalp-'));
const { scalpSignal, ScalpEngine, SCALP } = await import('../src/scalp.js');
const { runScalp } = await import('../src/backtest.js');
const { config } = await import('../src/config.js');

// 800 спокойных минут, затем обвал на dropPct за 30 минут, затем (опц.) отскок
function series(dropPct, bounce = 0) {
  const c = [];
  let p = 100;
  const push = (np, t) => { const o = p; p = np; c.push({ time: t * 60, open: o, high: Math.max(o, p) * 1.0002, low: Math.min(o, p) * 0.9998, close: p, volume: 1 }); };
  let t = 0;
  for (; t < 800; t++) push(p * (1 + (t % 2 ? 0.0005 : -0.0005)), t);
  const step = Math.pow(1 - dropPct / 100, 1 / 30);
  for (let i = 0; i < 30; i++, t++) push(p * step, t);
  for (let i = 0; i < 40; i++, t++) push(p * (1 + bounce / 4000), t);
  return { c, crashEnd: 830 };
}

test('Скальп: обвал на 8% за 30 минут даёт LONG, падение на 1% — нет', () => {
  const { c, crashEnd } = series(8);
  const s = scalpSignal(c.slice(0, crashEnd));
  assert.equal(s.side, 'LONG');
  assert.ok(s.triggered, `z=${s.z}`);
  assert.equal(s.holdMinutes, SCALP.holdBars);
  assert.ok(s.levels.stopLoss < s.levels.entry && s.levels.takeProfit > s.levels.entry);
  // тейк = 1.5 × стоп
  assert.ok(Math.abs((s.levels.takeProfit - s.levels.entry) / (s.levels.entry - s.levels.stopLoss) - SCALP.tpMult) < 1e-9);
  const small = series(1);
  assert.equal(scalpSignal(small.c.slice(0, small.crashEnd)).triggered, false);
});

test('Скальп: бэктест входит на обвале, последняя сделка закрывается по тейку при отскоке', () => {
  const { c } = series(8, 40);
  const r = runScalp(c);
  assert.ok(r.trades >= 1);
  assert.ok(r.list.every(t => t.time >= 800 * 60)); // до обвала сделок нет
  assert.equal(r.list.at(-1).reason, 'tp');
  assert.ok(r.list.at(-1).pnlR > 1);
});

test('Скальп: движок открывает виртуальную сделку и закрывает её по времени', async () => {
  const { c, crashEnd } = series(8);
  let now = crashEnd + 1; // свечи «до текущей минуты»; последняя — формирующаяся
  const market = {
    klines: async (_s, _i, limit) => c.slice(0, now).slice(-limit),
    tickers: async () => [{ symbol: 'TESTUSDT', price: c[now - 1].close }],
    instrument: async () => ({ qtyStep: 0, minQty: 0, tickSize: 0 }),
  };
  const eng = new ScalpEngine({ market, config: { ...config, scalp: { ...config.scalp, autoTrade: true } }, log: { info() {}, warn() {}, error() {} }, getUniverse: () => ['TESTUSDT'] });
  clearInterval(eng.trader.timer);
  await eng.scanOnce(['TESTUSDT']);
  const st = await eng.state();
  assert.equal(st.signals.length, 1);
  assert.equal(st.signals[0].status, 'taken');
  assert.equal(st.positions.length, 1);
  // риск ≈ 1% счёта
  const p = st.positions[0];
  const risk = (p.entryPrice - p.stopLoss) * p.qty;
  assert.ok(Math.abs(risk - config.scalp.startBalance * config.scalp.riskPercent / 100) < 1);
  // повторный проход на том же обвале не открывает вторую сделку
  await eng.scanOnce(['TESTUSDT']);
  assert.equal((await eng.state()).signals.length, 1);
  // выход по времени
  p.closeAt = Date.now() - 1;
  await eng.timeExits();
  const after = await eng.state();
  assert.equal(after.positions.length, 0);
  assert.equal(after.history[0].reason, 'время');
  assert.equal(after.stats.trades, 1);
  eng.store.flush(); eng.trader.store.flush();
});
