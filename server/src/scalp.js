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
    this.p = scalpParams(this.cfg);
    this.log = log;
    this.getUniverse = getUniverse;
    this.trader = new PaperTrader({ market, config: { ...config, paperStartBalance: this.cfg.startBalance }, storeName: 'scalp-paper' });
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

  async reset() { await this.trader.reset(); }

  stats() {
    const h = this.trader.d.history;
    const n = h.length, wins = h.filter(x => x.pnl > 0).length;
    const sum = h.reduce((t, x) => t + x.pnl, 0);
    const rs = h.map(x => { const risk = Math.abs(x.entryPrice - x.stopLoss) * x.qty; return risk ? x.pnl / risk : 0; });
    return {
      trades: n, winRate: n ? +(wins / n * 100).toFixed(1) : null, pnl: +sum.toFixed(2),
      avgR: n ? +(rs.reduce((a, b) => a + b, 0) / n).toFixed(3) : null,
      tp: h.filter(x => x.reason === 'TP').length, sl: h.filter(x => x.reason === 'SL').length, time: h.filter(x => x.reason === 'время').length,
    };
  }

  async state() {
    const now = Date.now();
    return {
      status: this.status, lastError: this.lastError, lastScan: this.lastScan, scanMs: this.scanMs, autoTrade: this.autoTrade,
      params: { ...this.p, riskPercent: this.cfg.riskPercent, leverage: this.cfg.leverage, maxPositions: this.cfg.maxPositions, intervalSec: this.cfg.intervalSec },
      radar: [...this.radar.values()].filter(x => now - x.updatedAt < 5 * 60e3).sort((a, b) => (this.p.longOnly ? a.z - b.z : Math.abs(b.z) - Math.abs(a.z))),
      signals: this.signals.slice(-50).reverse(),
      account: await this.trader.account(), positions: await this.trader.positions(),
      history: this.trader.d.history.slice(0, 100), stats: this.stats(),
    };
  }
}
