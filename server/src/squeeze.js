// Скальп «Сжатие и пробой»: вход на 5м свечах по тренду 30м, лонг и шорт.
//
//   • тренд: закрытие последней закрытой 30м свечи выше EMA50 (30м) — только лонги, ниже — только шорты;
//   • сжатие: ширина полос Боллинджера (20, 2σ) на предыдущей 5м свече не больше 1.1 × минимума за сутки (288 свечей);
//   • пробой: закрытие 5м свечи выше максимума (ниже минимума) 12 предыдущих свечей — последнего часа;
//   • стоп: за противоположной границей этого часа, но не ближе 0.5 × ATR(14) 5м;
//   • вход лимиткой по цене закрытия сигнальной свечи, заявка живёт 5 минут;
//   • 50% позиции закрывается на 1R, стоп остатка переносится в безубыток, второй тейк 2R, максимум 30 минут.
// История 2024–2026 (35 монет, лимитный вход, тейки лимиткой, стоп и время по рынку): около 28 сделок в день
// на 50 монетах, в среднем −0.15R лонг и −0.11R шорт. Это эксперимент по просьбе пользователя, а не проверенная стратегия.
import { ema, bollinger, atr } from './indicators.js';

export const SQUEEZE = { squeeze: 1.1, bbPeriod: 20, widthLookback: 288, rangeBars: 12, emaPeriod: 50, minStopAtr: 0.5, tp1R: 1, tp2R: 2, tp1Share: 0.5, holdMinutes: 30, orderMinutes: 5 };

export const need5 = p => p.widthLookback + p.bbPeriod + 5;
export const need30 = p => p.emaPeriod * 3;

// c5, c30 — только закрытые свечи (старые → новые)
export function squeezeSignal(c5, c30, p = SQUEEZE) {
  const i = c5.length - 1;
  if (i < need5(p) - 1 || c30.length < p.emaPeriod + 1) return null;
  const e50 = ema(c30.map(x => x.close), p.emaPeriod).at(-1);
  const close30 = c30.at(-1).close;
  const width = bollinger(c5.map(x => x.close), p.bbPeriod, 2).width;
  let minW = Infinity;
  for (let j = i - p.widthLookback; j < i; j++) minW = Math.min(minW, width[j] ?? Infinity);
  const prevW = width[i - 1];
  const ratio = prevW != null && Number.isFinite(minW) && minW > 0 ? prevW / minW : null;
  const squeezed = ratio != null && ratio <= p.squeeze;
  let hi = -Infinity, lo = Infinity;
  for (let j = i - p.rangeBars; j < i; j++) { hi = Math.max(hi, c5[j].high); lo = Math.min(lo, c5[j].low); }
  const a = atr(c5, 14)[i];
  const c = c5[i].close;
  const trend = close30 > e50 ? 'up' : close30 < e50 ? 'down' : 'flat';
  let side = null, stopDist = null;
  if (trend === 'up' && squeezed && c > hi) { side = 'LONG'; stopDist = Math.max(c - lo, p.minStopAtr * a); }
  else if (trend === 'down' && squeezed && c < lo) { side = 'SHORT'; stopDist = Math.max(hi - c, p.minStopAtr * a); }
  const res = { time: c5[i].time, close: c, trend, ratio, squeezed, rangeHigh: hi, rangeLow: lo, triggered: !!side, side };
  if (side) {
    const dir = side === 'LONG' ? 1 : -1;
    res.levels = {
      entry: c, stopLoss: c - dir * stopDist, tp1: c + dir * p.tp1R * stopDist, takeProfit: c + dir * p.tp2R * stopDist,
      riskPercent: stopDist / c * 100,
    };
  }
  return res;
}
