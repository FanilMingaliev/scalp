// Лаборатория: признаки на 1м свечах, сигналы стратегий и трейлинг-стоп (данные — во временной папке)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-lab-'));
const { labFeatures, labMarket, LAB_STRATEGIES, LabEngine } = await import('../src/lab.js');
const { config } = await import('../src/config.js');

// n спокойных минут с малым объёмом, затем 15 минут роста на movePct с объёмом ×vol
function series(n, movePct, vol, seed = 1) {
  const c = [];
  let p = 100, s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647 - 0.5);
  for (let t = 0; t < n; t++) { p *= 1 + rnd() * 0.002; c.push({ time: t * 60, close: p, volume: 1 }); }
  for (let t = n; t < n + 15; t++) { p *= 1 + movePct / 100 / 15; c.push({ time: t * 60, close: p, volume: vol }); }
  return c;
}

test('импульс на объёме: монета растёт вместе с рынком', () => {
  const coins = [1, 2, 3, 4].map(k => series(1600, 3, 20, k));
  const { mk, mz15 } = labMarket(coins);
  const f = labFeatures(coins[0], mk, mz15);
  assert.ok(f.z15 > 3 && f.vr15 > 8, `z15 ${f.z15}, vr15 ${f.vr15}`);
  assert.ok(Math.abs(f.rz30) < 1, `rz30 ${f.rz30}`);
  assert.ok(f.close > f.hi24);
  const ids = LAB_STRATEGIES.filter(s => s.test(f)).map(s => s.id);
  assert.ok(ids.includes('impulse') && ids.includes('high24') && ids.includes('surge'), ids.join());
  assert.ok(!ids.includes('dump') && !ids.includes('rebound'));
});

test('одиночный памп без рынка не даёт «импульса»', () => {
  const coins = [series(1600, 3, 20, 1), ...[2, 3, 4].map(k => series(1600, 0, 1, k))];
  const { mk, mz15 } = labMarket(coins);
  const f = labFeatures(coins[0], mk, mz15);
  assert.ok(f.rz30 > 1, `rz30 ${f.rz30}`);
  assert.ok(!LAB_STRATEGIES.find(s => s.id === 'impulse').test(f));
});

test('мало истории — признаков нет', () => {
  const c = series(100, 3, 20);
  assert.equal(labFeatures(c, labMarket([c]).mk, 0), null);
});

test('трейлинг-стоп подтягивается после +2σ30 и не откатывается назад', async () => {
  const prices = new Map([['BTCUSDT', 100]]);
  const market = { tickers: async () => [...prices].map(([symbol, price]) => ({ symbol, price })), instrument: async () => ({ qtyStep: 0, minQty: 0 }) };
  const lab = new LabEngine({ market, config, getUniverse: () => [], log: { info() {}, warn() {}, error() {} } });
  const st = lab.strat('impulse');
  await lab.onSignal(st, 'BTCUSDT', { close: 100, sig30: 0.01, z15: 4, vr15: 10, rz30: 0, mz15: 1 }, Date.now());
  const p = (await st.trader.positions())[0];
  assert.ok(Math.abs(p.stopLoss - 97) < 1e-9);
  st.trader.prices.set('BTCUSDT', 101.5); await lab.manage();
  assert.ok(Math.abs(p.stopLoss - 97) < 1e-9, 'до +2σ30 стоп на месте');
  st.trader.prices.set('BTCUSDT', 104); await lab.manage();
  assert.ok(Math.abs(p.stopLoss - 104 * 0.97) < 1e-9 && p.trailing);
  st.trader.prices.set('BTCUSDT', 102); await lab.manage();
  assert.ok(Math.abs(p.stopLoss - 104 * 0.97) < 1e-9, 'стоп не опускается');
  lab.stop(); lab.strats.forEach(s => clearInterval(s.trader.timer));
});
