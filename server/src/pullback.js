// Скальп «Лимитки на откате по тренду»: 5м свечи, фильтр тренда 1ч, лонг и шорт.
//
//   • тренд: закрытие последней закрытой часовой свечи выше EMA50 (1ч) — только лонги, ниже — только шорты;
//   • после закрытия каждой 5м свечи ставится лимитка на 3 × ATR(14, 5м) ниже закрытия (для шорта — выше),
//     заявка живёт 10 минут; исполнение — только если цена прошла уровень заявки;
//   • стоп 3 × ATR за ценой входа, тейк 2 × ATR от входа (лимитка), максимум 30 минут, потом выход по рынку.
// История 2024-01…2026-11 (20 монет, 1м свечи для пути цены, мейкер 0.02% на вход и тейк, тейкер 0.055% на стоп и время):
// около 44 сделок в день на 20 монетах, прибыльных 51%, в среднем −0.11R (2024 −0.09R, 2025 −0.12R, 2026 −0.13R),
// до комиссий около нуля. Это эксперимент по просьбе пользователя, а не проверенная стратегия.
import { ema, atr } from './indicators.js';

export const PULLBACK = { offsetAtr: 3, stopAtr: 3, tpAtr: 2, atrPeriod: 14, emaPeriod: 50, holdMinutes: 30, orderMinutes: 10 };

export const needPb5 = p => p.atrPeriod * 4 + 2;
export const needPb60 = p => p.emaPeriod * 3;

// c5, c60 — только закрытые свечи (старые → новые)
export function pullbackSignal(c5, c60, p = PULLBACK) {
  const i = c5.length - 1;
  if (i < p.atrPeriod + 1 || c60.length < p.emaPeriod + 1) return null;
  const e50 = ema(c60.map(x => x.close), p.emaPeriod).at(-1);
  const close60 = c60.at(-1).close;
  const a = atr(c5, p.atrPeriod)[i];
  const c = c5[i].close;
  const trend = close60 > e50 ? 'up' : close60 < e50 ? 'down' : 'flat';
  const side = a > 0 ? (trend === 'up' ? 'LONG' : trend === 'down' ? 'SHORT' : null) : null;
  const res = { time: c5[i].time, close: c, trend, atr: a, atrPct: a ? a / c * 100 : null, triggered: !!side, side };
  if (side) {
    const dir = side === 'LONG' ? 1 : -1;
    const entry = c - dir * p.offsetAtr * a;
    res.levels = {
      entry, stopLoss: entry - dir * p.stopAtr * a, takeProfit: entry + dir * p.tpAtr * a,
      riskPercent: p.stopAtr * a / entry * 100,
    };
  }
  return res;
}
