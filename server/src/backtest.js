// Бэктест технической части стратегии на истории.
// Примеры:
//   npm run backtest -- BTCUSDT,ETHUSDT --strategy=scalp --from=2024-01 --to=2025-12  (скальпинг на 1м свечах)
//   npm run backtest -- BTCUSDT,ETHUSDT --from=2025-01 --to=2025-12            (архив Binance, по умолчанию)
//   npm run backtest -- BTCUSDT --source=bybit --days=30                        (Bybit API)
//   npm run backtest -- BTCUSDT --mock                                          (синтетика)
// Новости, стакан и OI в истории недоступны, поэтому проверяются только факторы по свечам.
import { BybitClient } from './bybit.js';
import { MockMarket } from './mock.js';
import { buildSeries, technicalFactors, combine, confidenceOf, levels, reversalSeries, reversalSignal, REVERSAL } from './strategy.js';
import { binanceMonths, monthRange, bybitHistory, aggregate } from './history.js';
import { SCALP } from './scalp.js';

// Скальпинг (вкладка «Скальпинг»): то же правило отскока, но на 1м свечах, окно 30 минут
export const runScalp = (c1, opt = {}) => runReversal(c1, { base: SCALP, ...opt });

const FEE = 0.00055 * 2; // тейкер Bybit, вход + выход

export function runBacktest(c5, c15, { minConfidence = 40, maxBars = 12, s5, s15 } = {}) {
  s5 = s5 || buildSeries(c5);
  s15 = s15 || buildSeries(c15);
  const trades = [];
  for (let i = 60; i < c5.length - 1; i++) {
    const fs = technicalFactors(s5, i, s15);
    if (!fs) continue;
    const score = combine(fs);
    const conf = confidenceOf(score, fs);
    if (conf < minConfidence) continue;
    const side = score > 0 ? 'LONG' : 'SHORT';
    const r = s5.rsi[i];
    if ((side === 'LONG' && r > 80) || (side === 'SHORT' && r < 20)) continue;
    const atrPct = s5.atr[i] / c5[i].close * 100;
    if (atrPct < 0.08 || atrPct > 3) continue;
    const tr = fs.find(x => x.key === 'trend15');
    if (tr && Math.sign(tr.score) !== Math.sign(score) && Math.abs(tr.score) > 0.6 && tr.weight > 1) continue;

    const entry = c5[i + 1].open;
    const lv = levels(s5, i, side, entry);
    const risk = Math.abs(entry - lv.stopLoss);
    let exit = null, j = i + 1, reason = 'time';
    for (; j < Math.min(c5.length, i + 1 + maxBars); j++) {
      const c = c5[j];
      const hitSl = side === 'LONG' ? c.low <= lv.stopLoss : c.high >= lv.stopLoss;
      const hitTp = side === 'LONG' ? c.high >= lv.takeProfit : c.low <= lv.takeProfit;
      if (hitSl) { exit = lv.stopLoss; reason = 'sl'; break; } // при обоих касаниях — худший случай
      if (hitTp) { exit = lv.takeProfit; reason = 'tp'; break; }
    }
    if (exit == null) { j = Math.min(c5.length - 1, i + maxBars); exit = c5[j].close; }
    const pnlR = ((side === 'LONG' ? exit - entry : entry - exit) - entry * FEE) / risk;
    trades.push({ time: c5[i].time, side, conf, pnlR, reason, riskPct: risk / entry * 100 });
    i = j; // одна позиция одновременно
  }
  return summarize(trades);
}

// Стратегия разворота: вход на открытии следующей свечи, выход по SL/TP или через holdBars
export function runReversal(c5, { base = REVERSAL, k = base.k, slippage = 0, longOnly = base.longOnly } = {}) {
  const p = { ...base, k, longOnly };
  const rs = reversalSeries(c5, p);
  const trades = [];
  for (let i = Math.max(300, p.atrPeriod * 3); i < c5.length - 1; i++) {
    const sig = reversalSignal(rs, i, null, p);
    if (!sig || !sig.triggered) continue;
    const entry = c5[i + 1].open;
    const dir = sig.side === 'LONG' ? 1 : -1;
    const stopDist = Math.abs(sig.levels.entry - sig.levels.stopLoss);
    const sl = entry - dir * stopDist, tp = entry + dir * stopDist * p.tpMult;
    let exit = null, j = i + 1, reason = 'time';
    for (; j <= Math.min(c5.length - 1, i + p.holdBars); j++) {
      const c = c5[j];
      if (dir > 0 ? c.low <= sl : c.high >= sl) { exit = sl; reason = 'sl'; break; }
      if (dir > 0 ? c.high >= tp : c.low <= tp) { exit = tp; reason = 'tp'; break; }
    }
    if (exit == null) { j = Math.min(c5.length - 1, i + p.holdBars); exit = c5[j].close; }
    const pnlPct = dir * (exit - entry) / entry - FEE - slippage;
    trades.push({ time: c5[i].time, side: sig.side, conf: sig.confidence, pnlR: pnlPct / (stopDist / entry), pnlPct, reason, riskPct: stopDist / entry * 100 });
    i = j;
  }
  return summarize(trades);
}

export function summarize(trades) {
  const wins = trades.filter(t => t.pnlR > 0).length;
  const sumR = trades.reduce((s, t) => s + t.pnlR, 0);
  // максимальная просадка в R
  let peak = 0, eq = 0, dd = 0;
  for (const t of trades) { eq += t.pnlR; peak = Math.max(peak, eq); dd = Math.min(dd, eq - peak); }
  return { trades: trades.length, winRate: trades.length ? wins / trades.length * 100 : 0, totalR: sumR, avgR: trades.length ? sumR / trades.length : 0, maxDD: dd, list: trades };
}

const fmt = r => `${r.list[0]?.pnlPct != null ? `ср. ${(r.list.reduce((s, t) => s + t.pnlPct, 0) / (r.trades || 1) * 100).toFixed(2).padStart(5)}% | ` : ''}сделок ${String(r.trades).padStart(5)} | прибыльных ${r.winRate.toFixed(1).padStart(5)}% | итог ${r.totalR.toFixed(1).padStart(7)}R | в среднем ${r.avgR.toFixed(3).padStart(6)}R | просадка ${r.maxDD.toFixed(1)}R`;

async function main() {
  const argv = process.argv.slice(2);
  const opt = Object.fromEntries(argv.filter(a => a.startsWith('--')).map(a => { const [k, v] = a.slice(2).split('='); return [k, v ?? true]; }));
  const pos = argv.filter(a => !a.startsWith('--'));
  const symbols = (pos[0] || 'BTCUSDT,ETHUSDT,SOLUSDT,XRPUSDT,DOGEUSDT,BNBUSDT').split(',');
  const source = opt.mock ? 'mock' : opt.source || 'binance';
  const strategy = opt.strategy || 'reversal';
  const scalp = strategy === 'scalp';
  const thresholds = scalp ? String(opt.k || '5,6').split(',').map(Number)
    : strategy === 'reversal'
    ? String(opt.k || '3.5,4,4.5').split(',').map(Number)
    : String(opt.thresholds || '30,40,50,60').split(',').map(Number);
  const slippage = (+opt.slippage || 0) / 100;
  const label = strategy === 'reversal' || scalp ? 'K' : 'порог';
  const lastYear = new Date().getFullYear() - 1;
  const from = opt.from || `${lastYear}-01`, to = opt.to || `${lastYear}-12`;

  console.log(`Бэктест: ${symbols.join(', ')}`);
  console.log(`Источник: ${source}${source === 'binance' ? `, ${from} … ${to}` : source === 'bybit' ? `, ${opt.days || 30} дн.` : ''}`);
  console.log(scalp
    ? `Стратегия: скальпинг, падение > Kσ и > 3% за 30 мин на 1м свечах, стоп 2σ, тейк 1.5×, выход через 30 мин, комиссия 0.11%${slippage ? ` + проскальзывание ${(slippage * 100).toFixed(2)}%` : ''}\n`
    : strategy === 'reversal'
    ? `Стратегия: разворот после движения > Kσ за час, стоп 3σ, тейк 1:1, выход через 60 мин, комиссия 0.11%${slippage ? ` + проскальзывание ${(slippage * 100).toFixed(2)}%` : ''}\n`
    : 'Стратегия: оценка факторов, 5м свечи, тренд 15м, цель 1:2, выход через 1 час, комиссия 0.11%\n');

  const all = Object.fromEntries(thresholds.map(t => [t, []]));
  for (const sym of symbols) {
    let c5;
    const tf = scalp ? '1' : '5';
    if (source === 'mock') { const m = new MockMarket(); clearInterval(m.timer); c5 = await m.klines(sym, tf, 3000); }
    else if (source === 'bybit') c5 = await bybitHistory(new BybitClient(), sym, tf, +(opt.days || 30));
    else c5 = await binanceMonths(sym, tf + 'm', monthRange(from, to));
    if (c5.length < 500) { console.log(`${sym}: мало данных (${c5.length})`); continue; }
    const c15 = strategy === 'reversal' || scalp ? null : aggregate(c5, 15);
    const s5 = c15 && buildSeries(c5), s15 = c15 && buildSeries(c15);
    console.log(`${sym}  (${c5.length} свечей)`);
    for (const t of thresholds) {
      const r = scalp ? runScalp(c5, { k: t, slippage, longOnly: opt.side !== 'both' })
        : strategy === 'reversal' ? runReversal(c5, { k: t, slippage, longOnly: opt.side !== 'both' }) : runBacktest(c5, c15, { minConfidence: t, s5, s15 });
      all[t].push(...r.list);
      console.log(`  ${label} ${t}: ${fmt(r)}`);
    }
  }

  console.log('\nИТОГО по всем монетам:');
  for (const t of thresholds) {
    const r = summarize(all[t].sort((a, b) => a.time - b.time));
    const L = summarize(r.list.filter(x => x.side === 'LONG')), S = summarize(r.list.filter(x => x.side === 'SHORT'));
    console.log(`  ${label} ${t}: ${fmt(r)}`);
    console.log(`      LONG ${L.trades} сд., ${L.avgR.toFixed(3)}R/сд. · SHORT ${S.trades} сд., ${S.avgR.toFixed(3)}R/сд. · ` +
      `TP ${r.list.filter(x => x.reason === 'tp').length}, SL ${r.list.filter(x => x.reason === 'sl').length}, по времени ${r.list.filter(x => x.reason === 'time').length}`);
  }
  const best = thresholds.map(t => [t, summarize(all[t])]).sort((a, b) => b[1].avgR - a[1].avgR)[0];
  if (best && best[1].trades) {
    console.log(`\nПо месяцам (${label} ${best[0]}):`);
    const byM = {};
    for (const x of best[1].list) { const k = new Date(x.time * 1000).toISOString().slice(0, 7); (byM[k] ||= []).push(x); }
    for (const [k, v] of Object.entries(byM).sort()) { const s = summarize(v); console.log(`  ${k}: ${String(s.trades).padStart(4)} сд., ${s.totalR.toFixed(1).padStart(6)}R`); }
  }
  console.log('\nR = риск на сделку (расстояние до стопа). Средний результат > 0 после комиссий означает плюс на этой истории.');
}

if (process.argv[1]?.endsWith('backtest.js')) main().then(() => process.exit(0)).catch(e => { console.error(e.message); process.exit(1); });
