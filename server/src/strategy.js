// Стратегия краткосрочных сделок (скальпинг/интрадей, горизонт 15–60 минут).
// Каждый фактор даёт оценку от -1 (шорт) до +1 (лонг) и вес. Итог = взвешенное среднее.
// Основной таймфрейм — 5м, тренд — 15м, триггер — 1м, плюс стакан, OI, фандинг, BTC и новости.
import { ema, rsi, macd, bollinger, atr, adx, rollingVwap, sma, clamp } from './indicators.js';

const closes = c => c.map(x => x.close);

// Предрасчёт всех индикаторов для серии свечей (один раз — быстро и для бэктеста)
export function buildSeries(candles) {
  const cl = closes(candles);
  return {
    candles,
    ema9: ema(cl, 9), ema21: ema(cl, 21), ema50: ema(cl, 50),
    rsi: rsi(cl, 14), macd: macd(cl), bb: bollinger(cl, 20, 2),
    atr: atr(candles, 14), adx: adx(candles, 14), vwap: rollingVwap(candles, 96),
    volSma: sma(candles.map(c => c.volume), 20),
  };
}

// Индекс последней 15м свечи, полностью закрытой к моменту закрытия 5м свечи i5
export function alignIndex(series15, closeTime) {
  // бинарный поиск: последняя свеча с time + 900 <= closeTime
  const c = series15.candles;
  let lo = 0, hi = c.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (c[mid].time + 900 <= closeTime) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

const f = (key, name, weight, score, text) => ({ key, name, weight, score: clamp(score), text });

// Технические факторы. s5 — серия 5м, i — индекс закрытой 5м свечи; s15 — серия 15м; c1 — свечи 1м (опц.)
export function technicalFactors(s5, i, s15, c1 = null) {
  const c = s5.candles[i];
  const price = c.close;
  const a = s5.atr[i];
  if (a == null || s5.ema50[i] == null) return null;
  const out = [];

  // 1. Тренд 15м: EMA21 vs EMA50 и цена относительно EMA50, с учётом силы тренда (ADX)
  const j = alignIndex(s15, c.time + 300);
  if (j >= 50 && s15.ema50[j] != null) {
    const e21 = s15.ema21[j], e50 = s15.ema50[j];
    const p15 = s15.candles[j].close;
    const tr = 0.6 * clamp((e21 - e50) / (p15 * 0.004)) + 0.4 * clamp((p15 - e50) / (p15 * 0.006));
    const adxV = s15.adx.adx[j] ?? 20;
    const w = adxV < 18 ? 1 : 2;
    out.push(f('trend15', 'Тренд 15м', w, tr,
      `${tr > 0.2 ? 'восходящий' : tr < -0.2 ? 'нисходящий' : 'боковик'}, ADX ${adxV.toFixed(0)}`));
  }

  // 2. Импульс 5м: EMA9/EMA21 + гистограмма MACD (и её рост)
  const e9 = s5.ema9[i], e21 = s5.ema21[i];
  const h = s5.macd.hist[i], hp = s5.macd.hist[i - 1];
  if (h != null && hp != null) {
    const sEma = clamp((e9 - e21) / (a * 0.6));
    const sMacd = clamp(h / (a * 0.12)) * 0.6 + (h > hp ? 0.4 : -0.4);
    const s = 0.5 * sEma + 0.5 * sMacd;
    out.push(f('momentum5', 'Импульс 5м', 1.5, s, `EMA9 ${e9 > e21 ? 'выше' : 'ниже'} EMA21, MACD ${h > hp ? 'растёт' : 'падает'}`));
  }

  // 3. RSI 5м: перекупленность/перепроданность и импульс
  const r = s5.rsi[i];
  if (r != null) {
    let s;
    if (r < 30) s = (30 - r) / 12;
    else if (r > 70) s = -(r - 70) / 12;
    else s = ((r - 50) / 20) * 0.5;
    out.push(f('rsi5', 'RSI 5м', 1, s, `RSI ${r.toFixed(0)}${r > 70 ? ' — перекупленность' : r < 30 ? ' — перепроданность' : ''}`));
  }

  // 4. Полосы Боллинджера: пробой после сжатия или возврат от границы
  const up = s5.bb.upper[i], lo = s5.bb.lower[i], wd = s5.bb.width[i];
  if (up != null) {
    const widths = s5.bb.width.slice(Math.max(0, i - 50), i).filter(x => x != null);
    const squeeze = widths.length > 20 && wd <= Math.min(...widths) * 1.15;
    const pb = (price - lo) / (up - lo || 1);
    let s, text;
    if (squeeze && (pb > 1 || pb < 0)) { s = pb > 1 ? 1 : -1; text = `пробой после сжатия ${pb > 1 ? 'вверх' : 'вниз'}`; }
    else { s = (0.5 - pb) * 1.2; text = `цена в ${(pb * 100).toFixed(0)}% канала`; }
    out.push(f('bb5', 'Боллинджер 5м', 1, s, text));
  }

  // 5. VWAP: где цена относительно средневзвешенной по объёму
  const vw = s5.vwap[i];
  if (vw != null) {
    out.push(f('vwap', 'VWAP', 1, (price - vw) / (a * 2), `цена ${price > vw ? 'выше' : 'ниже'} VWAP на ${(Math.abs(price - vw) / price * 100).toFixed(2)}%`));
  }

  // 6. Всплеск объёма в сторону свечи
  const vs = s5.volSma[i];
  if (vs) {
    const ratio = c.volume / vs;
    const dir = Math.sign(c.close - c.open);
    const s = ratio > 1.4 ? dir * Math.min(1, (ratio - 1) / 2) : 0;
    out.push(f('volume', 'Объём', 1, s, `x${ratio.toFixed(1)} от среднего`));
  }

  // 7. Триггер 1м: краткосрочное направление прямо сейчас
  if (c1 && c1.length > 30) {
    const cl1 = closes(c1);
    const e9a = ema(cl1, 9), e21a = ema(cl1, 21);
    const n = cl1.length - 1;
    const a1 = atr(c1, 14)[n] || price * 0.001;
    const last3 = cl1[n] - cl1[n - 3];
    const s = 0.6 * clamp((e9a[n] - e21a[n]) / (a1 * 0.5)) + 0.4 * clamp(last3 / (a1 * 1.5));
    out.push(f('trigger1', 'Триггер 1м', 1, s, `последние 3 минуты ${last3 >= 0 ? '+' : ''}${(last3 / price * 100).toFixed(2)}%`));
  }
  return out;
}

// Внешние факторы рынка: стакан, открытый интерес, фандинг, BTC, новости, страх/жадность
export function marketFactors(ctx) {
  const out = [];
  const { orderbook, oiHistory, funding, priceChange1h, btcTrend, isBtc, news, fearGreed, price } = ctx;

  if (orderbook) {
    const band = price * 0.005;
    const bidN = orderbook.bids.filter(([p]) => p >= price - band).reduce((s, [p, q]) => s + p * q, 0);
    const askN = orderbook.asks.filter(([p]) => p <= price + band).reduce((s, [p, q]) => s + p * q, 0);
    if (bidN + askN > 0) {
      const imb = (bidN - askN) / (bidN + askN);
      out.push(f('orderbook', 'Стакан', 0.75, imb * 2, `покупатели ${(bidN / (bidN + askN) * 100).toFixed(0)}% в ±0.5%`));
    }
  }

  if (oiHistory && oiHistory.length > 2 && priceChange1h != null) {
    const oiChg = oiHistory.at(-1).value / oiHistory[0].value - 1;
    const s = oiChg > 0 ? Math.sign(priceChange1h) * clamp(oiChg / 0.02, 0, 1) : 0;
    out.push(f('oi', 'Открытый интерес', 0.75, s, `OI ${oiChg >= 0 ? '+' : ''}${(oiChg * 100).toFixed(2)}% за час, цена ${priceChange1h >= 0 ? '+' : ''}${(priceChange1h * 100).toFixed(2)}%`));
  }

  if (funding != null) {
    const s = Math.abs(funding) > 0.0003 ? -clamp(funding / 0.0008) : 0;
    out.push(f('funding', 'Фандинг', 0.5, s, `${(funding * 100).toFixed(4)}%${Math.abs(funding) > 0.0003 ? (funding > 0 ? ' — перегрев лонгов' : ' — перегрев шортов') : ''}`));
  }

  if (!isBtc && btcTrend != null) {
    out.push(f('btc', 'Рынок (BTC)', 1, btcTrend, `BTC ${btcTrend > 0.2 ? 'растёт' : btcTrend < -0.2 ? 'падает' : 'во флэте'}`));
  }

  if (news) {
    out.push(f('news', 'Новости', 1.25, news.score * 1.5,
      news.count ? `${news.count} новостей, тон ${news.score > 0.05 ? 'позитивный' : news.score < -0.05 ? 'негативный' : 'нейтральный'}` : 'значимых новостей нет'));
  }

  if (fearGreed) {
    out.push(f('feargreed', 'Страх/Жадность', 0.25, (50 - fearGreed.value) / 50, `${fearGreed.value} (${fearGreed.label})`));
  }
  return out;
}

export function combine(factors) {
  const W = factors.reduce((s, x) => s + x.weight, 0);
  if (!W) return 0;
  return factors.reduce((s, x) => s + x.weight * x.score, 0) / W;
}

// Уверенность 0..100. Поправка на согласованность факторов
export function confidenceOf(score, factors) {
  const dir = Math.sign(score);
  const strong = factors.filter(x => Math.abs(x.score) > 0.25);
  const agree = strong.length ? strong.filter(x => Math.sign(x.score) === dir).length / strong.length : 0;
  return Math.round(Math.min(100, Math.abs(score) * 200 * (0.5 + agree / 2)));
}

// Уровни входа/стопа/тейков по ATR и ближайшему экстремуму
export function levels(s5, i, side, price) {
  const a = s5.atr[i];
  const recent = s5.candles.slice(Math.max(0, i - 5), i + 1);
  const dir = side === 'LONG' ? 1 : -1;
  const swing = side === 'LONG' ? Math.min(...recent.map(c => c.low)) : Math.max(...recent.map(c => c.high));
  let risk = Math.max(1.2 * a, Math.abs(price - swing) + 0.2 * a);
  risk = Math.min(Math.max(risk, price * 0.0025), price * 0.025);
  return {
    entry: price,
    stopLoss: price - dir * risk,
    takeProfit: price + dir * risk * 2,   // основная цель 1:2
    takeProfit1: price + dir * risk * 1,  // частичная фиксация 1:1
    riskPercent: (risk / price) * 100,
  };
}

// Полный анализ одного символа → { score, confidence, side, factors, levels, vetoes }
export function analyze({ s5, s15, c1, ctx, minConfidence }) {
  const i = s5.candles.length - 1;
  const tech = technicalFactors(s5, i, s15, c1);
  if (!tech) return null;
  const factors = [...tech, ...marketFactors({ ...ctx, price: ctx.price ?? s5.candles[i].close })];
  const score = combine(factors);
  const side = score > 0 ? 'LONG' : 'SHORT';
  const confidence = confidenceOf(score, factors);
  const price = ctx.price ?? s5.candles[i].close;

  const vetoes = [];
  const get = k => factors.find(x => x.key === k);
  const atrPct = s5.atr[i] / price * 100;
  if (atrPct < 0.08) vetoes.push('слишком низкая волатильность');
  if (atrPct > 3) vetoes.push('слишком высокая волатильность');
  const rsiV = s5.rsi[i];
  if (side === 'LONG' && rsiV > 80) vetoes.push('RSI > 80, поздно покупать');
  if (side === 'SHORT' && rsiV < 20) vetoes.push('RSI < 20, поздно продавать');
  const trig = get('trigger1');
  if (trig && Math.sign(trig.score) !== Math.sign(score) && Math.abs(trig.score) > 0.3) vetoes.push('1м движение против сигнала');
  if (side === 'LONG' && ctx.news?.shock) vetoes.push(`негативная новость: ${ctx.news.shock.title}`);
  const tr = get('trend15');
  if (tr && Math.sign(tr.score) !== Math.sign(score) && Math.abs(tr.score) > 0.6 && tr.weight > 1) vetoes.push('против сильного тренда 15м');

  return {
    score, confidence, side, factors, vetoes,
    actionable: confidence >= minConfidence && vetoes.length === 0,
    levels: levels(s5, i, side, price),
    atrPct, rsi: rsiV,
  };
}

// ---------------------------------------------------------------------------
// Стратегия «Разворот после резкого движения» (основная, проверена на истории 2024–2025).
// Если за последний час цена ушла дальше, чем на K «нормальных часовых отклонений»
// (ATR 5м за 4 часа × √12), входим ПРОТИВ движения и держим до 1 часа.
// Стоп = 3 × ожидаемого часового хода, тейк = 1 × стоп. Выход по времени — через 60 минут.
// ---------------------------------------------------------------------------
// longOnly: на истории покупки после обвалов в плюсе оба года, а шорты после пампов — в минусе
export const REVERSAL = { lookback: 12, k: 4, holdBars: 12, stopMult: 3, tpMult: 1, atrPeriod: 48, longOnly: true, barMinutes: 5 };

export function reversalSeries(candles, p = REVERSAL) {
  return { candles, atr: atr(candles, p.atrPeriod) };
}

// i — индекс последней ЗАКРЫТОЙ 5м свечи
export function reversalSignal(rs, i, price = null, p = REVERSAL) {
  const c = rs.candles;
  if (i < p.lookback || rs.atr[i] == null) return null;
  const sigma = rs.atr[i] * Math.sqrt(p.lookback);
  const move = c[i].close - c[i - p.lookback].close;
  const z = move / sigma;
  const side = z < 0 ? 'LONG' : 'SHORT';
  const entry = price ?? c[i].close;
  const stopDist = p.stopMult * rs.atr[i] * Math.sqrt(p.holdBars);
  const dir = side === 'LONG' ? 1 : -1;
  return {
    z, side, triggered: Math.abs(z) >= p.k && !(p.longOnly && side === 'SHORT') && Math.abs(move / c[i - p.lookback].close) * 100 >= (p.minMovePct || 0),
    // уверенность: 4σ → 60%, 6σ и больше → 100%
    confidence: Math.round(Math.max(0, Math.min(100, 60 + (Math.abs(z) - p.k) * 20))),
    movePct: (move / c[i - p.lookback].close) * 100,
    levels: {
      entry,
      stopLoss: entry - dir * stopDist,
      takeProfit: entry + dir * stopDist * p.tpMult,
      takeProfit1: entry + dir * stopDist * p.tpMult * 0.5,
      riskPercent: (stopDist / entry) * 100,
    },
    holdMinutes: p.holdBars * (p.barMinutes || 5),
  };
}
