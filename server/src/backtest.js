// Бэктест технической части стратегии на истории Bybit.
// Запуск: npm run backtest -- BTCUSDT,ETHUSDT 14   (символы, дней истории)
// Новости, стакан и OI в истории недоступны, поэтому проверяются только факторы по свечам.
import { BybitClient } from './bybit.js';
import { MockMarket } from './mock.js';
import { buildSeries, technicalFactors, combine, confidenceOf, levels } from './strategy.js';

const FEE = 0.00055 * 2;

async function history(client, symbol, interval, days) {
  const out = [];
  let end = Date.now();
  const need = Math.ceil((days * 1440) / Number(interval));
  while (out.length < need) {
    const r = await client.publicGet('/v5/market/kline', { category: 'linear', symbol, interval, limit: 1000, end });
    const batch = r.list.map(k => ({ time: Math.floor(+k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }));
    if (!batch.length) break;
    out.push(...batch);
    end = +r.list.at(-1)[0] - 1;
  }
  return out.reverse().slice(-need);
}

export function runBacktest(c5, c15, { minConfidence = 40, maxBars = 12 } = {}) {
  const s5 = buildSeries(c5), s15 = buildSeries(c15);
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
    const entry = c5[i + 1].open;
    const lv = levels(s5, i, side, entry);
    const risk = Math.abs(entry - lv.stopLoss);
    let exit = null, j = i + 1;
    for (; j < Math.min(c5.length, i + 1 + maxBars); j++) {
      const c = c5[j];
      const hitSl = side === 'LONG' ? c.low <= lv.stopLoss : c.high >= lv.stopLoss;
      const hitTp = side === 'LONG' ? c.high >= lv.takeProfit : c.low <= lv.takeProfit;
      if (hitSl) { exit = lv.stopLoss; break; }   // при обоих касаниях считаем худший случай
      if (hitTp) { exit = lv.takeProfit; break; }
    }
    if (exit == null) { j = Math.min(c5.length - 1, i + maxBars); exit = c5[j].close; }
    const pnlR = ((side === 'LONG' ? exit - entry : entry - exit) - entry * FEE) / risk;
    trades.push({ time: c5[i].time, side, conf, pnlR });
    i = j; // одна позиция одновременно
  }
  const wins = trades.filter(t => t.pnlR > 0).length;
  const sumR = trades.reduce((s, t) => s + t.pnlR, 0);
  return { trades: trades.length, winRate: trades.length ? wins / trades.length * 100 : 0, totalR: sumR, avgR: trades.length ? sumR / trades.length : 0 };
}

const aggregate = (c5, minutes) => {
  const out = [];
  for (const c of c5) {
    const t = Math.floor(c.time / (minutes * 60)) * minutes * 60;
    const l = out.at(-1);
    if (l && l.time === t) { l.high = Math.max(l.high, c.high); l.low = Math.min(l.low, c.low); l.close = c.close; l.volume += c.volume; }
    else out.push({ ...c, time: t });
  }
  return out;
};

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('backtest.js')) {
  const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
  const mock = process.argv.includes('--mock');
  const symbols = (args[0] || 'BTCUSDT,ETHUSDT,SOLUSDT').split(',');
  const days = +(args[1] || 14);
  const client = mock ? new MockMarket() : new BybitClient();
  console.log(`Бэктест ${symbols.join(', ')} за ${days} дн. (5м, цель 1:2, выход по времени через 1 час)\n`);
  for (const sym of symbols) {
    const c5 = mock ? await client.klines(sym, '5', 1000) : await history(client, sym, '5', days);
    const c15 = aggregate(c5, 15);
    for (const mc of [30, 40, 50, 60]) {
      const r = runBacktest(c5, c15, { minConfidence: mc });
      console.log(`${sym.padEnd(10)} порог ${mc}%: сделок ${String(r.trades).padStart(4)}, прибыльных ${r.winRate.toFixed(1)}%, итог ${r.totalR.toFixed(1)}R, в среднем ${r.avgR.toFixed(3)}R`);
    }
  }
  console.log('\nR = риск на сделку. Итог > 0 после комиссий — стратегия на этой истории в плюсе.');
  process.exit(0);
}
