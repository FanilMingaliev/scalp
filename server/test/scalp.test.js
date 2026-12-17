// Скальпинг: сигнал на 1м свечах, бэктест и движок с виртуальным счётом (данные — во временной папке)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-scalp-'));
const { scalpSignal, ScalpEngine, SCALP } = await import('../src/scalp.js');
const { pullbackSignal } = await import('../src/pullback.js');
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

// Режим «Сжатие и пробой»: тренд 30м вверх, сутки широкого хода на 5м, затем узкий час и пробой вверх
function squeezeMarket() {
  const now = Math.floor(Date.now() / 300e3) * 300; // начало текущей 5-минутки
  const c5 = [];
  let p = 100;
  const n = 330;
  for (let i = 0; i < n; i++) {
    const t = now - (n - i) * 300;
    const narrow = i >= n - 40;
    const amp = narrow ? 0.0003 : 0.006;
    const o = p; p = p * (1 + (i % 2 ? amp : -amp));
    c5.push({ time: t, open: o, high: Math.max(o, p) * (1 + amp / 4), low: Math.min(o, p) * (1 - amp / 4), close: p, volume: 1 });
  }
  const last = c5.at(-1); // пробой: последняя закрытая свеча закрывается выше часа
  last.close = last.open * 1.004; last.high = last.close * 1.0001;
  const c30 = Array.from({ length: 160 }, (_, i) => { const t = Math.floor(now / 1800) * 1800 - (160 - i) * 1800; const c = 80 + i * 0.13; return { time: t, open: c - 0.1, high: c + 0.1, low: c - 0.2, close: c, volume: 1 }; });
  const forming = { time: now, open: last.close, high: last.close, low: last.close, close: last.close, volume: 1 };
  return { c5: [...c5, forming], c30, last };
}

test('Скальп-пробой: лимитка, исполнение, 50% на первом тейке, остаток закрывается в безубыток', async () => {
  const { c5, c30, last } = squeezeMarket();
  let price = last.close;
  const market = {
    klines: async (_s, i, limit) => (i === '5' ? c5 : c30).slice(-limit),
    tickers: async () => [{ symbol: 'TESTUSDT', price }],
    instrument: async () => ({ qtyStep: 0, minQty: 0, tickSize: 0 }),
  };
  const cfg = { ...config, scalp: { ...config.scalp, mode: 'breakout', autoTrade: true, startBalance: 10000 } };
  const eng = new ScalpEngine({ market, config: cfg, log: { info() {}, warn() {}, error() {} }, getUniverse: () => ['TESTUSDT'] });
  clearInterval(eng.trader.timer);
  await eng.trader.reset();
  await eng.scanOnce(['TESTUSDT']);
  let st = await eng.state();
  assert.equal(st.mode, 'breakout');
  const sq = st.signals.filter(x => x.strategy === 'squeeze');
  assert.equal(sq.length, 1);
  const s = sq[0];
  assert.equal(s.side, 'LONG');
  assert.equal(s.status, 'order');        // лимитка стоит, позиции ещё нет
  assert.equal(st.positions.length, 0);
  // цена вернулась ниже цены сигнала — лимитка исполняется по цене сигнала
  price = s.entry * 0.9999;
  eng.cache.clear();
  await eng.fillOrders(Date.now());
  st = await eng.state();
  assert.equal(st.positions.length, 1);
  const pos = st.positions[0];
  assert.equal(pos.entryPrice, s.entry);
  const risk = (pos.entryPrice - pos.stopLoss) * pos.qty;
  assert.ok(Math.abs(risk - 100) < 1, `risk ${risk}`);
  // первый тейк: половина закрыта, стоп в безубытке
  price = s.tp1 * 1.0001;
  await eng.trader.tick();
  st = await eng.state();
  assert.equal(st.positions[0].tp1Done, true);
  assert.equal(st.positions[0].stopLoss, pos.entryPrice);
  assert.ok(Math.abs(st.positions[0].qty - pos.qty0 / 2) < 1e-9);
  // откат к цене входа — остаток закрывается в безубыток, итог около +0.5R минус комиссии
  price = pos.entryPrice;
  await eng.trader.tick();
  st = await eng.state();
  assert.equal(st.positions.length, 0);
  const h = st.history[0];
  assert.equal(h.reason, 'BE');
  // +0.5R минус комиссии: вход мейкером, первый тейк мейкером, остаток в безубыток по рынку (тейкер)
  const N = pos.qty0 * pos.entryPrice, mk = config.scalp.makerFee, tk = config.scalp.takerFee;
  const expected = (s.tp1 - pos.entryPrice) * pos.qty0 / 2 - N * mk - (N / 2) * (s.tp1 / pos.entryPrice) * mk - (N / 2) * tk;
  assert.ok(Math.abs(h.pnl - expected) < 1e-6, `pnl ${h.pnl} vs ${expected}`);
  assert.ok(Math.abs(st.account.balance - (10000 + h.pnl)) < 1e-6);
  assert.equal(st.stats.tp1, 1);
  // сброс счёта очищает позиции, историю и список сигналов
  await eng.reset();
  st = await eng.state();
  assert.equal(st.signals.length, 0);
  assert.equal(st.history.length, 0);
  eng.store.flush(); eng.trader.store.flush();
});

// Режим «Лимитки на откате»: тренд 1ч вверх → лимитка на 3 ATR ниже закрытия, исполнение, выход по тейку
test('Скальп-откат: лимитка ниже цены по тренду 1ч, исполнение и тейк', async () => {
  const now = Math.floor(Date.now() / 300e3) * 300;
  const c5 = Array.from({ length: 80 }, (_, i) => { const t = now - (80 - i) * 300; const c = 100 + (i % 2 ? 0.5 : -0.5); return { time: t, open: 100, high: c + 0.5, low: c - 0.5, close: c, volume: 1 }; });
  c5.push({ time: now, open: 100, high: 100, low: 100, close: 100, volume: 1 }); // текущая незакрытая свеча
  const c60 = Array.from({ length: 160 }, (_, i) => { const t = Math.floor(now / 3600) * 3600 - (160 - i) * 3600; const c = 80 + i * 0.13; return { time: t, open: c - 0.1, high: c + 0.1, low: c - 0.2, close: c, volume: 1 }; });
  const closed = c5.slice(0, -1);
  const sig = pullbackSignal(closed, c60.slice(0, -1));
  assert.equal(sig.trend, 'up');
  assert.equal(sig.side, 'LONG');
  assert.ok(Math.abs(sig.levels.entry - (sig.close - 3 * sig.atr)) < 1e-9);
  assert.ok(Math.abs(sig.levels.stopLoss - (sig.levels.entry - 3 * sig.atr)) < 1e-9);
  assert.ok(Math.abs(sig.levels.takeProfit - (sig.levels.entry + 2 * sig.atr)) < 1e-9);

  let price = 100;
  const market = {
    klines: async (_s, i, limit) => (i === '5' ? c5 : c60).slice(-limit),
    tickers: async () => [{ symbol: 'TESTUSDT', price }],
    instrument: async () => ({ qtyStep: 0, minQty: 0, tickSize: 0 }),
  };
  const cfg = { ...config, scalp: { ...config.scalp, mode: 'pullback', autoTrade: true, startBalance: 10000 } };
  const eng = new ScalpEngine({ market, config: cfg, log: { info() {}, warn() {}, error() {} }, getUniverse: () => ['TESTUSDT'] });
  clearInterval(eng.trader.timer);
  await eng.trader.reset();
  await eng.scanOnce(['TESTUSDT']);
  let st = await eng.state();
  assert.equal(st.mode, 'pullback');
  const s = st.signals.find(x => x.strategy === 'pullback');
  assert.equal(s.status, 'order');
  assert.equal(st.positions.length, 0);
  // пока цена выше лимитки — заявка ждёт; ещё один проход не ставит вторую заявку по той же монете
  eng.cache.clear();
  await eng.scanOnce(['TESTUSDT']);
  assert.equal((await eng.state()).signals.filter(x => x.status === 'order').length, 1);
  price = s.entry * 0.9999;
  await eng.fillOrders(Date.now());
  st = await eng.state();
  assert.equal(st.positions.length, 1);
  assert.equal(st.positions[0].entryPrice, s.entry);
  price = s.takeProfit * 1.001;
  await eng.trader.tick();
  st = await eng.state();
  assert.equal(st.positions.length, 0);
  assert.equal(st.history[0].reason, 'TP');
  assert.ok(st.history[0].pnl > 0);
  eng.store.flush(); eng.trader.store.flush();
});
