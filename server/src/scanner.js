// Движок: раз в N секунд проходит по списку монет, считает факторы и публикует сигналы
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { buildSeries, analyze, technicalFactors, reversalSeries, reversalSignal, REVERSAL } from './strategy.js';
import { JsonStore } from './store.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Ограничение параллельных запросов к API
async function pool(items, size, fn) {
  const res = [];
  let idx = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (idx < items.length) { const k = idx++; res[k] = await fn(items[k]).catch(e => ({ error: e })); }
  }));
  return res;
}

export class Scanner extends EventEmitter {
  constructor({ market, news, config, log = console }) {
    super();
    this.market = market;
    this.news = news;
    this.config = config;
    this.log = log;
    this.universe = [];
    this.tickers = new Map();
    this.overview = new Map();      // последний анализ по каждой монете
    this.store = new JsonStore('signals', { signals: [] });
    this.running = false;
    this.lastScan = null;
    this.scanMs = 0;
    this.status = 'starting';
    this.lastError = null;
  }

  get signals() { return this.store.data.signals; }

  activeSignals() {
    const now = Date.now();
    return this.signals.filter(s => s.status === 'active' && s.expiresAt > now);
  }

  async refreshUniverse() {
    const all = await this.market.tickers();
    all.forEach(t => this.tickers.set(t.symbol, t));
    const ex = new Set(this.config.excludeSymbols);
    const top = all
      .filter(t => t.symbol.endsWith('USDT') && !ex.has(t.symbol))
      .sort((a, b) => b.turnover24h - a.turnover24h)
      .slice(0, this.config.universeSize)
      .map(t => t.symbol);
    this.universe = [...new Set(['BTCUSDT', ...top, ...this.config.extraSymbols])].filter(s => this.tickers.has(s));
  }

  async start() {
    this.running = true;
    let lastNews = 0, lastUniverse = 0;
    while (this.running) {
      const t0 = Date.now();
      try {
        if (t0 - lastUniverse > 15 * 60e3 || !this.universe.length) { await this.refreshUniverse(); lastUniverse = t0; }
        else { (await this.market.tickers()).forEach(t => this.tickers.set(t.symbol, t)); }
        if (t0 - lastNews > 5 * 60e3) {
          await this.news.refresh().catch(e => this.log.warn('[news]', e.message));
          lastNews = t0;
          this.emit('news');
        }
        await this.scanOnce();
        this.status = 'ok';
        this.lastError = null;
      } catch (e) {
        this.status = 'error';
        this.lastError = e.message;
        this.log.error('[scanner]', e.message);
      }
      this.scanMs = Date.now() - t0;
      this.emit('status', this.getStatus());
      await sleep(Math.max(2000, this.config.scanIntervalSec * 1000 - this.scanMs));
    }
  }

  stop() { this.running = false; }

  getStatus() {
    return {
      status: this.status, lastError: this.lastError, lastScan: this.lastScan, scanMs: this.scanMs,
      universe: this.universe.length, activeSignals: this.activeSignals().length,
      fearGreed: this.news.fearGreed, mock: this.config.mock,
    };
  }

  async loadSymbol(symbol) {
    const [c1, c5, c15] = await Promise.all([
      this.market.klines(symbol, '1', 60),
      this.market.klines(symbol, '5', 200),
      this.market.klines(symbol, '15', 200),
    ]);
    // Для 5м и 15м используем только закрытые свечи
    return { c1, s5: buildSeries(c5.slice(0, -1)), s15: buildSeries(c15.slice(0, -1)) };
  }

  async scanOnce() {
    // 1. Режим рынка по BTC
    const btc = await this.loadSymbol('BTCUSDT');
    const btcTech = technicalFactors(btc.s5, btc.s5.candles.length - 1, btc.s15) || [];
    const btcTrend = btcTech.find(x => x.key === 'trend15')?.score ?? 0;

    // 2. Анализ каждой монеты
    const results = await pool(this.universe, 4, async symbol => {
      const data = symbol === 'BTCUSDT' ? btc : await this.loadSymbol(symbol);
      const t = this.tickers.get(symbol);
      const [orderbook, oiHistory] = await Promise.all([
        this.market.orderbook(symbol, 50).catch(() => null),
        this.market.openInterest(symbol, '5min', 13).catch(() => null),
      ]);
      const c5 = data.s5.candles;
      const price = t?.price ?? data.c1.at(-1)?.close ?? c5.at(-1).close;
      const p1h = c5.length > 12 ? price / c5.at(-12).close - 1 : 0;
      const ctx = {
        price, orderbook, oiHistory, funding: t?.fundingRate, priceChange1h: p1h,
        btcTrend, isBtc: symbol === 'BTCUSDT', news: this.news.sentimentFor(symbol), fearGreed: this.news.fearGreed,
      };
      const res = analyze({ s5: data.s5, s15: data.s15, c1: data.c1, ctx, minConfidence: this.config.minConfidence });
      const rev = reversalSignal(reversalSeries(c5), c5.length - 1, price, { ...REVERSAL, k: this.config.reversalK || REVERSAL.k, longOnly: !this.config.reversalShorts });
      return res ? { symbol, price, change24h: t?.change24h, ...res, rev } : null;
    });

    const now = Date.now();
    for (const r of results) {
      if (!r || r.error) { if (r?.error) this.log.warn('[scan]', r.error.message); continue; }
      this.overview.set(r.symbol, {
        symbol: r.symbol, price: r.price, change24h: r.change24h, side: r.side, confidence: r.confidence,
        score: r.score, vetoes: r.vetoes, rsi: r.rsi, atrPct: r.atrPct, updatedAt: now,
        revZ: r.rev ? +r.rev.z.toFixed(2) : null, move1h: r.rev ? +r.rev.movePct.toFixed(2) : null,
      });
      const mode = this.config.strategy;
      if (r.rev?.triggered && (mode === 'reversal' || mode === 'both')) this.upsertSignal(this.fromReversal(r), now);
      else if (r.actionable && (mode === 'score' || mode === 'both')) this.upsertSignal({ ...r, strategy: 'score' }, now);
    }

    // 3. Истечение / отмена сигналов
    for (const s of this.signals) {
      if (s.status !== 'active') continue;
      const ov = this.overview.get(s.symbol);
      if (s.expiresAt <= now) { s.status = 'expired'; this.emit('signal:update', s); continue; }
      const px = ov?.price;
      if (px && ((s.side === 'LONG' && px <= s.stopLoss) || (s.side === 'SHORT' && px >= s.stopLoss))) {
        s.status = 'invalidated'; s.note = 'цена ушла за стоп до входа'; this.emit('signal:update', s); continue;
      }
      if (s.strategy !== 'reversal' && ov && ov.side !== s.side && ov.confidence >= this.config.minConfidence) {
        s.status = 'invalidated'; s.note = 'анализ развернулся'; this.emit('signal:update', s);
      }
    }
    // 4. Статистика: чем закончился бы каждый сигнал (TP, SL или выход по времени), в R
    for (const s of this.signals) {
      if (s.outcome) continue;
      const px = this.overview.get(s.symbol)?.price;
      const window = (s.holdMinutes || 120) * 60e3;
      const dir = s.side === 'LONG' ? 1 : -1;
      const risk = Math.abs(s.entry - s.stopLoss);
      if (!px) { if (now - s.createdAt > window * 2) s.outcome = 'unknown'; continue; }
      const r = (dir * (px - s.entry)) / risk;
      if (dir * (px - s.takeProfit) >= 0) { s.outcome = 'tp'; s.resultR = +(Math.abs(s.takeProfit - s.entry) / risk).toFixed(2); }
      else if (dir * (px - s.stopLoss) <= 0) { s.outcome = 'sl'; s.resultR = -1; }
      else if (now - s.createdAt >= window) { s.outcome = 'time'; s.resultR = +r.toFixed(2); }
    }
    // Храним последние 500 сигналов
    if (this.signals.length > 500) this.store.data.signals = this.signals.slice(-500);
    this.store.save();
    this.lastScan = now;
    this.emit('scan', { at: now, overview: [...this.overview.values()] });
  }

  // Сигнал разворота: уровни и уверенность из правила, факторы — как справочный контекст
  fromReversal(r) {
    const v = r.rev;
    const f = {
      key: 'reversal', name: 'Резкое движение', weight: 0, score: v.side === 'LONG' ? 1 : -1,
      text: `${v.movePct >= 0 ? '+' : ''}${v.movePct.toFixed(2)}% за час = ${Math.abs(v.z).toFixed(1)}σ, ждём откат`,
    };
    return { ...r, strategy: 'reversal', side: v.side, confidence: v.confidence, score: v.z, levels: v.levels, holdMinutes: v.holdMinutes, factors: [f, ...r.factors] };
  }

  upsertSignal(r, now) {
    const ttl = (r.strategy === 'reversal' ? 10 : this.config.signalTtlMin) * 60e3;
    const existing = this.signals.find(s => s.status === 'active' && s.symbol === r.symbol && s.side === r.side);
    const payload = {
      confidence: r.confidence, score: +r.score.toFixed(3), currentPrice: r.price,
      factors: r.factors.map(x => ({ ...x, score: +x.score.toFixed(2) })),
      atrPct: +r.atrPct.toFixed(3), updatedAt: now,
    };
    if (existing) {
      Object.assign(existing, payload, { expiresAt: Math.max(existing.expiresAt, now + ttl / 2) });
      this.emit('signal:update', existing);
      return existing;
    }
    const sig = {
      id: crypto.randomUUID(), symbol: r.symbol, side: r.side, status: 'active',
      entry: r.levels.entry, stopLoss: r.levels.stopLoss, takeProfit: r.levels.takeProfit,
      takeProfit1: r.levels.takeProfit1, riskPercent: +r.levels.riskPercent.toFixed(3),
      strategy: r.strategy, holdMinutes: r.holdMinutes || null,
      createdAt: now, expiresAt: now + ttl, ...payload,
    };
    this.signals.push(sig);
    this.log.info(`[signal] ${sig.side} ${sig.symbol} @ ${sig.entry} уверенность ${sig.confidence}%`);
    this.emit('signal:new', sig);
    return sig;
  }

  stats() {
    const done = this.signals.filter(s => s.resultR != null);
    const sum = done.reduce((t, s) => t + s.resultR, 0);
    const wins = done.filter(s => s.resultR > 0).length;
    return {
      total: this.signals.length, resolved: done.length,
      tp: done.filter(s => s.outcome === 'tp').length, sl: done.filter(s => s.outcome === 'sl').length, time: done.filter(s => s.outcome === 'time').length,
      winRate: done.length ? +(wins / done.length * 100).toFixed(1) : null,
      expectancyR: done.length ? +(sum / done.length).toFixed(2) : null,
    };
  }

  markTaken(id, tradeId) {
    const s = this.signals.find(x => x.id === id);
    if (s) { s.status = 'taken'; s.tradeId = tradeId; this.store.save(); this.emit('signal:update', s); }
    return s;
  }

  dismiss(id) {
    const s = this.signals.find(x => x.id === id);
    if (s && s.status === 'active') { s.status = 'dismissed'; this.store.save(); this.emit('signal:update', s); }
    return s;
  }
}
