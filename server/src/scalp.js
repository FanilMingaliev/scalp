// Вкладка «Скальпинг»: отдельная стратегия на 1-минутных свечах со своим виртуальным счётом.
//
// Правило «отскок после обвала за минуты» (проверено на истории 2024–2025, 1м свечи, 20 монет):
//   • σ = ATR(240) по 1м свечам × √30 — обычный ход цены за 30 минут;
//   • если за последние 30 минут цена упала сильнее 6σ и минимум на 3%, покупаем по рынку;
//   • стоп = 2 × ATR × √30, тейк = 1.5 × стопа, максимум 30 минут, потом выход по рынку.
// На истории (лимит 5 позиций, комиссия 0.11%): 208 сделок, +0.26R в среднем, 2024 +0.25R, 2025 +0.29R;
// с проскальзыванием 0.2% на сделку +0.16R. Сделки идут кучно во время обвалов, в спокойные месяцы их почти нет.
// Классический скальп (полосы Боллинджера, пробои уровней с объёмом, короткие откаты) на тех же данных
// до комиссий давал около нуля, после комиссий — минус, поэтому здесь его нет.
// Всё торгуется только на виртуальном счёте, независимо от TRADING_MODE.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { reversalSeries, reversalSignal } from './strategy.js';
import { PaperTrader } from './trader.js';
import { JsonStore } from './store.js';
import { squeezeSignal, SQUEEZE, need5, need30 } from './squeeze.js';
import { pullbackSignal, PULLBACK, needPb5, needPb60 } from './pullback.js';

export const SCALP = { lookback: 30, k: 6, minMovePct: 3, holdBars: 30, stopMult: 2, tpMult: 1.5, atrPeriod: 240, longOnly: true, barMinutes: 1 };

export const scalpParams = c => ({
  ...SCALP, k: c.k ?? SCALP.k, lookback: c.lookback ?? SCALP.lookback, holdBars: c.holdMinutes ?? SCALP.holdBars,
  minMovePct: c.minMovePct ?? SCALP.minMovePct, stopMult: c.stopMult ?? SCALP.stopMult, tpMult: c.tpMult ?? SCALP.tpMult, longOnly: !c.shorts,
});

// candles — закрытые 1м свечи (старые → новые); price — текущая цена для уровней
export function scalpSignal(candles, price = null, p = SCALP) {
  const rs = reversalSeries(candles, p);
  return reversalSignal(rs, candles.length - 1, price, p);
}

export const pullbackParams = c => ({
  ...PULLBACK, offsetAtr: c.pbOffsetAtr ?? PULLBACK.offsetAtr, stopAtr: c.pbStopAtr ?? PULLBACK.stopAtr, tpAtr: c.pbTpAtr ?? PULLBACK.tpAtr,
  holdMinutes: c.pbHoldMinutes ?? PULLBACK.holdMinutes, orderMinutes: c.pbOrderMinutes ?? PULLBACK.orderMinutes,
});

// Режимы с лимитным входом на 5м свечах: какие свечи нужны и как считать сигнал
const LIMIT_MODES = {
  breakout: { tf: '30', tfSec: 1800, need: p => [need5(p), need30(p)], signal: squeezeSignal, strategy: 'squeeze' },
  pullback: { tf: '60', tfSec: 3600, need: p => [needPb5(p), needPb60(p)], signal: pullbackSignal, strategy: 'pullback' },
};

export const squeezeParams = c => ({
  ...SQUEEZE, squeeze: c.boSqueeze ?? SQUEEZE.squeeze, holdMinutes: c.boHoldMinutes ?? SQUEEZE.holdMinutes,
  tp1R: c.boTp1R ?? SQUEEZE.tp1R, tp2R: c.boTp2R ?? SQUEEZE.tp2R, tp1Share: c.boTp1Share ?? SQUEEZE.tp1Share,
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function pool(items, size, fn) {
  const res = [];
  let idx = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (idx < items.length) { const k = idx++; res[k] = await fn(items[k]).catch(e => ({ error: e })); }
  }));
  return res;
}

export class ScalpEngine extends EventEmitter {
  constructor({ market, config, log = console, getUniverse }) {
    super();
    this.market = market;
    this.cfg = config.scalp;
    this.mode = LIMIT_MODES[this.cfg.mode] ? this.cfg.mode : 'reversal';
    this.p = scalpParams(this.cfg);
    this.bo = this.mode === 'pullback' ? pullbackParams(this.cfg) : squeezeParams(this.cfg);
    this.log = log;
    this.getUniverse = getUniverse;
    this.trader = new PaperTrader({
      market, storeName: 'scalp-paper',
      config: { ...config, paperStartBalance: this.cfg.startBalance, makerFee: this.cfg.makerFee, takerFee: this.cfg.takerFee },
    });
    this.store = new JsonStore('scalp', { signals: [], autoTrade: this.cfg.autoTrade });
    this.radar = new Map();
    this.cache = new Map();
    this.running = false;
    this.status = 'starting';
    this.lastError = null;
    this.lastScan = null;
    this.scanMs = 0;
    this.trader.on('update', () => this.emit('update'));
    this.trader.on('closed', rec => this.emit('closed', rec));
  }

  get signals() { return this.store.data.signals; }
  get autoTrade() { return this.store.data.autoTrade; }

  setAuto(on) { this.store.data.autoTrade = !!on; this.store.save(); this.emit('update'); return { autoTrade: this.autoTrade }; }

  async start() {
    this.running = true;
    this.exitTimer = setInterval(() => this.timeExits().catch(e => this.log.warn('[scalp exit]', e.message)), 5000);
    this.exitTimer.unref?.();
    while (this.running) {
      const t0 = Date.now();
      try {
        const universe = this.getUniverse();
        if (universe.length) { await this.scanOnce(universe); this.status = 'ok'; this.lastError = null; }
      } catch (e) {
        this.status = 'error'; this.lastError = e.message; this.log.error('[scalp]', e.message);
      }
      this.scanMs = Date.now() - t0;
      this.emit('update');
      await sleep(Math.max(2000, this.cfg.intervalSec * 1000 - this.scanMs));
    }
  }

  stop() { this.running = false; clearInterval(this.exitTimer); }

  async scanOnce(universe) {
    if (LIMIT_MODES[this.mode]) return this.scanLimit(universe);
    const p = this.p;
    const need = p.atrPeriod * 3 + p.lookback; // запас, чтобы ATR Уайлдера успел «прогреться»
    const results = await pool(universe, 4, async symbol => {
      const c = await this.candles(symbol, Math.min(1000, need));
      const closed = c.slice(0, -1);
      if (closed.length < p.atrPeriod + p.lookback + 2) return null;
      const price = c.at(-1).close;
      const sig = scalpSignal(closed, price, p);
      return sig && { symbol, price, sig, atrPct: sig.levels.riskPercent / p.stopMult };
    });
    const now = Date.now();
    for (const r of results) {
      if (!r || r.error) { if (r?.error) this.log.warn('[scalp]', r.error.message); continue; }
      this.radar.set(r.symbol, { symbol: r.symbol, price: r.price, z: +r.sig.z.toFixed(2), move: +r.sig.movePct.toFixed(2), riskPct: +r.sig.levels.riskPercent.toFixed(2), updatedAt: now });
      if (r.sig.triggered) await this.onTrigger(r, now);
    }
    for (const s of this.signals) if (s.status === 'active' && s.expiresAt <= now) { s.status = 'expired'; }
    if (this.signals.length > 300) this.store.data.signals = this.signals.slice(-300);
    this.store.save();
    this.lastScan = now;
  }

  // Полная история один раз, дальше только последние свечи (меньше нагрузки на API)
  async candles(symbol, need) {
    const cached = this.cache.get(symbol);
    let c;
    if (cached && Date.now() / 1000 - cached.at(-1).time < 5 * 60) {
      const fresh = await this.market.klines(symbol, '1', 10);
      const from = fresh[0]?.time ?? Infinity;
      c = [...cached.filter(x => x.time < from), ...fresh].slice(-need);
    } else c = await this.market.klines(symbol, '1', need);
    this.cache.set(symbol, c);
    return c;
  }

  // ---------- Режимы с лимитным входом на 5м: «Сжатие и пробой» (фильтр 30м) и «Лимитки на откате» (фильтр 1ч) ----------
  async scanLimit(universe) {
    const p = this.bo, M = LIMIT_MODES[this.mode];
    const [n5, nTf] = M.need(p);
    const now = Date.now();
    const bar = Math.floor(now / 300e3); // текущая 5-минутка: свечи перечитываем один раз за 5 минут
    const results = await pool(universe, 4, async symbol => {
      const cached = this.cache.get(symbol);
      if (cached?.bar === bar) return null;
      const [k5, kTf] = await Promise.all([this.market.klines(symbol, '5', n5 + 2), this.market.klines(symbol, M.tf, nTf + 2)]);
      const c5 = k5.filter(c => (c.time + 300) * 1000 <= now);    // только закрытые свечи
      const cTf = kTf.filter(c => (c.time + M.tfSec) * 1000 <= now);
      this.cache.set(symbol, { bar });
      const sig = M.signal(c5, cTf, p);
      return sig && { symbol, price: k5.at(-1)?.close ?? sig.close, sig };
    });
    for (const r of results) {
      if (!r || r.error) { if (r?.error) this.log.warn('[scalp]', r.error.message); continue; }
      const v = r.sig;
      this.radar.set(r.symbol, {
        symbol: r.symbol, price: r.price, trend: v.trend, ratio: v.ratio != null ? +v.ratio.toFixed(2) : null, squeezed: v.squeezed,
        rangeHigh: v.rangeHigh, rangeLow: v.rangeLow, atrPct: v.atrPct != null ? +v.atrPct.toFixed(3) : null,
        limit: v.levels?.entry ?? null, updatedAt: now,
      });
      if (v.triggered) await this.onLimitSignal(r.symbol, v, now);
    }
    await this.fillOrders(now);
    for (const s of this.signals) if (s.status === 'active' && s.expiresAt <= now) s.status = 'expired';
    if (this.signals.length > 300) this.store.data.signals = this.signals.slice(-300);
    this.store.save();
    this.lastScan = now;
  }

  async onLimitSignal(symbol, v, now) {
    const strategy = LIMIT_MODES[this.mode].strategy;
    if (this.signals.some(s => s.symbol === symbol && s.barTime === v.time && s.strategy === strategy)) return;
    // по монете уже стоит заявка или открыта позиция — новую не ставим (так же считалась история)
    if (this.signals.some(s => s.symbol === symbol && s.status === 'order')) return;
    if ((await this.trader.positions()).some(p => p.symbol === symbol)) return;
    const L = v.levels;
    const sig = {
      id: crypto.randomUUID(), symbol, side: v.side, status: 'active', strategy, barTime: v.time,
      entry: L.entry, stopLoss: L.stopLoss, tp1: L.tp1, takeProfit: L.takeProfit, riskPercent: +L.riskPercent.toFixed(3),
      ratio: v.ratio != null ? +v.ratio.toFixed(2) : null, trend: v.trend, holdMinutes: this.bo.holdMinutes,
      createdAt: now, expiresAt: now + this.bo.orderMinutes * 60e3,
    };
    this.signals.push(sig);
    if (this.mode === 'breakout') this.log.info(`[scalp] ${sig.side} ${symbol}: пробой после сжатия, лимитка ${sig.entry}`);
    this.emit('signal', sig);
    if (this.autoTrade) await this.open(sig.id, 'scalp-auto').catch(e => { sig.note = e.message; });
  }

  // Лимитная заявка исполняется, когда цена вернулась к цене сигнала (для лонга — опустилась ниже)
  async fillOrders(now) {
    const orders = this.signals.filter(s => s.status === 'order');
    if (!orders.length) return;
    await this.trader.refreshPrices();
    for (const s of orders) {
      if (s.expiresAt <= now) { s.status = 'expired'; s.note = `лимитка не исполнилась за ${this.bo.orderMinutes} мин`; continue; }
      const px = this.trader.prices.get(s.symbol);
      if (px == null || (s.side === 'LONG' ? px >= s.entry : px <= s.entry)) continue;
      try { await this.fill(s, s.source || 'scalp-auto'); }
      catch (e) { s.status = 'expired'; s.note = e.message; this.log.warn('[scalp fill]', e.message); }
    }
  }

  async fill(s, source) {
    const open = await this.trader.positions();
    if (open.length >= this.cfg.maxPositions) throw new Error(`Лимит позиций скальпинга: ${this.cfg.maxPositions}`);
    if (open.some(p => p.symbol === s.symbol)) throw new Error(`По ${s.symbol} уже есть позиция`);
    const pos = await this.trader.open({
      symbol: s.symbol, side: s.side, price: s.entry, maker: true, stopLoss: s.stopLoss, takeProfit: s.takeProfit,
      tp1: s.tp1, tp1Share: this.bo.tp1Share ?? 0.5, riskPercent: this.cfg.riskPercent, leverage: this.cfg.leverage,
      signalId: s.id, source, closeAt: Date.now() + s.holdMinutes * 60e3,
    });
    s.status = 'taken'; s.tradeId = pos.id;
    this.store.save();
    this.emit('update');
    return pos;
  }

  async onTrigger(r, now) {
    // одна сделка на монету за окно удержания: каскад падения не должен открывать позицию каждые 15 секунд
    const recent = this.signals.find(s => s.symbol === r.symbol && now - s.createdAt < this.p.holdBars * 60e3);
    if (recent) return;
    const v = r.sig;
    const sig = {
      id: crypto.randomUUID(), symbol: r.symbol, side: v.side, status: 'active', strategy: 'scalp',
      entry: v.levels.entry, stopLoss: v.levels.stopLoss, takeProfit: v.levels.takeProfit, riskPercent: +v.levels.riskPercent.toFixed(3),
      z: +v.z.toFixed(2), movePct: +v.movePct.toFixed(2), confidence: v.confidence, holdMinutes: v.holdMinutes,
      createdAt: now, expiresAt: now + 2 * 60e3,
    };
    this.signals.push(sig);
    this.log.info(`[scalp] ${sig.side} ${sig.symbol} ${sig.movePct}% за ${this.p.lookback} мин = ${Math.abs(sig.z)}σ`);
    this.emit('signal', sig);
    if (this.autoTrade) {
      try { await this.open(sig.id, 'scalp-auto'); }
      catch (e) { sig.note = e.message; this.log.warn('[scalp auto]', e.message); }
    }
  }

  async open(signalId, source = 'scalp-manual') {
    const s = this.signals.find(x => x.id === signalId);
    if (!s) throw new Error('Сигнал не найден');
    if (s.status !== 'active') throw new Error(`Сигнал уже неактуален (${s.status})`);
    if (LIMIT_MODES[this.mode]) { // ставим лимитку, исполнит fillOrders
      const open = await this.trader.positions();
      if (open.some(p => p.symbol === s.symbol)) throw new Error(`По ${s.symbol} уже есть позиция`);
      s.status = 'order'; s.source = source; this.store.save(); this.emit('update');
      return { order: s.id };
    }
    const open = await this.trader.positions();
    if (open.length >= this.cfg.maxPositions) throw new Error(`Лимит позиций скальпинга: ${this.cfg.maxPositions}`);
    if (open.some(p => p.symbol === s.symbol)) throw new Error(`По ${s.symbol} уже есть позиция`);
    const pos = await this.trader.open({
      symbol: s.symbol, side: s.side, stopLoss: s.stopLoss, takeProfit: s.takeProfit,
      riskPercent: this.cfg.riskPercent, leverage: this.cfg.leverage, signalId: s.id, source,
      closeAt: Date.now() + s.holdMinutes * 60e3,
    });
    s.status = 'taken'; s.tradeId = pos.id;
    this.store.save();
    this.emit('update');
    return pos;
  }

  async close(id) { return this.trader.close(id); }

  async timeExits() {
    for (const p of await this.trader.positions()) {
      if (p.closeAt && p.closeAt <= Date.now()) await this.trader.close(p.id);
    }
  }

  // Сброс счёта очищает и список сигналов: иначе после сброса на экране остаются старые «открыта»
  async reset() {
    await this.trader.reset();
    this.store.data.signals = [];
    this.radar.clear();
    this.cache.clear();
    this.store.save();
    this.emit('update');
  }

  // К сигналу подклеиваем его сделку: объём, текущий или итоговый результат, причину закрытия
  withTrades(list) {
    const open = new Map(this.trader.d.positions.map(p => [p.id, p]));
    const closed = new Map(this.trader.d.history.map(h => [h.id, h]));
    return list.map(s => {
      const t = s.tradeId && (open.get(s.tradeId) || closed.get(s.tradeId));
      if (!t) return s;
      const risk = Math.abs(t.entryPrice - (t.stopLoss0 ?? t.stopLoss)) * (t.qty0 ?? t.qty);
      return { ...s, trade: { open: open.has(s.tradeId), notional: (t.qty0 ?? t.qty) * t.entryPrice, entry: t.entryPrice, pnl: t.pnl, r: risk ? t.pnl / risk : null, reason: t.reason, tp1Done: !!t.tp1Done, closedAt: t.closedAt } };
    });
  }

  stats() {
    const h = this.trader.d.history;
    const n = h.length, wins = h.filter(x => x.pnl > 0).length;
    const sum = h.reduce((t, x) => t + x.pnl, 0);
    const rs = h.map(x => { const risk = Math.abs(x.entryPrice - (x.stopLoss0 ?? x.stopLoss)) * (x.qty0 ?? x.qty); return risk ? x.pnl / risk : 0; });
    return {
      trades: n, winRate: n ? +(wins / n * 100).toFixed(1) : null, pnl: +sum.toFixed(2),
      avgR: n ? +(rs.reduce((a, b) => a + b, 0) / n).toFixed(3) : null,
      tp: h.filter(x => x.reason === 'TP').length, sl: h.filter(x => x.reason === 'SL').length, time: h.filter(x => x.reason === 'время').length,
      tp1: h.filter(x => x.tp1Done).length, be: h.filter(x => x.reason === 'BE').length,
    };
  }

  async state() {
    const now = Date.now();
    return {
      status: this.status, lastError: this.lastError, lastScan: this.lastScan, scanMs: this.scanMs, autoTrade: this.autoTrade,
      mode: this.mode, bo: this.bo,
      params: { ...this.p, riskPercent: this.cfg.riskPercent, leverage: this.cfg.leverage, maxPositions: this.cfg.maxPositions, intervalSec: this.cfg.intervalSec },
      radar: [...this.radar.values()].filter(x => now - x.updatedAt < (LIMIT_MODES[this.mode] ? 11 : 5) * 60e3)
        .sort(this.mode === 'breakout' ? (a, b) => (a.ratio ?? 99) - (b.ratio ?? 99)
          : this.mode === 'pullback' ? (a, b) => (b.atrPct ?? 0) - (a.atrPct ?? 0)
          : (a, b) => (this.p.longOnly ? a.z - b.z : Math.abs(b.z) - Math.abs(a.z))),
      signals: this.withTrades(this.signals.slice(-50).reverse()),
      account: await this.trader.account(), positions: await this.trader.positions(),
      history: this.trader.d.history.slice(0, 100), stats: this.stats(),
    };
  }
}
