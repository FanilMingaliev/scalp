// Вкладка «Лаборатория»: пять экспериментальных скальп-стратегий на 1м свечах.
// У каждой свой виртуальный счёт (data/lab-<id>-paper.json) и свой журнал (data/journal/lab-<id>.csv),
// поэтому они не мешают ни основной крипте, ни вкладке «Скальпинг».
//
// Общие расчёты по каждой монете (закрытые 1м свечи, история до 4400 минут):
//   σ      — стандартное отклонение 1м лог-доходностей за последние 1440 минут; σ30 = σ·√30;
//   z15    — изменение цены за 15 минут в σ;
//   vr15   — объём за 15 минут к среднему 15-минутному объёму за сутки;
//   рынок  — средняя 1м доходность всех монет радара; mz15 — ход рынка за 15 минут в его σ;
//   rz30   — ход монеты за 30 минут минус β·ход рынка (β по 5м доходностям за 3 суток), в σ;
//   hi24/lo24 — максимум и минимум закрытий за предыдущие сутки.
// История 2024-01…2026-11, Binance 1м, 35 монет, комиссия 0.11% за круг, лимит 10 позиций на стратегию
// (скрипты в project-files scalp/research-2026-12-17). Все пять — эксперимент, а не проверенная прибыль.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { PaperTrader } from './trader.js';
import { JsonStore } from './store.js';

const TRAIL = { stop: 3, act: 2, trail: 3, hold: 240 }; // стоп 3σ30, после +2σ30 стоп тянется на 3σ30 за лучшей ценой, максимум 4 часа

export const LAB_STRATEGIES = [
  {
    id: 'impulse', name: 'Импульс на объёме', side: 'LONG', exit: 'trail',
    test: f => f.vr15 > 8 && f.z15 > 3 && f.rz30 < 1,
    rules: 'Лонг, когда объём за 15 мин в 8+ раз выше обычного, цена выросла больше 3σ и монета идёт вместе с рынком (не одиночный памп).',
    history: '≈1.2 сделки в день, +0.19R на сделку, все три года в плюсе, но почти вся прибыль — в дни сильного роста рынка.',
  },
  {
    id: 'high24', name: 'Пробой суточного максимума', side: 'LONG', exit: 'trail',
    test: f => f.vr15 > 8 && f.z15 > 3 && f.close > f.hi24,
    rules: 'Лонг, когда цена на объёме 8+× и ходе больше 3σ закрылась выше максимума за прошлые сутки.',
    history: '≈1.7 сделки в день, +0.06R на сделку, 2026 год около нуля.',
  },
  {
    id: 'dump', name: 'Шорт на обвале с объёмом', side: 'SHORT', exit: 'trail',
    test: f => f.vr15 > 8 && f.z15 < -3 && f.close < f.lo24,
    rules: 'Шорт, когда цена на объёме 8+× и падении больше 3σ закрылась ниже минимума за прошлые сутки.',
    history: '≈2.3 сделки в день, +0.05R на сделку; 2024 в минусе, 2025 в плюсе — самая нестабильная.',
  },
  {
    id: 'rebound', name: 'Отскок за 15 минут', side: 'LONG', exit: 'fixed', stop: 1.5, tp: 3, hold: 30,
    test: f => f.z15 < -6 && f.r15 < Math.log(0.97),
    rules: 'Лонг, если монета за 15 мин упала больше 6σ и минимум на 3%. Стоп 1.5σ30, тейк 3σ30, выход через 30 мин.',
    history: '≈2.6 сделки в день, +0.04…+0.07R на сделку, 2025 год в минусе.',
  },
  {
    id: 'surge', name: 'Сильный рынок', side: 'LONG', exit: 'trail',
    test: f => f.mz15 > 5 && f.z15 > 3,
    rules: 'Лонг монеты, выросшей больше 3σ за 15 мин, когда весь рынок за те же 15 мин вырос больше 5σ.',
    history: '≈2 сделки в день, +0.06R на сделку, 2026 год в минусе.',
  },
];

const HIST = 4400, DAY = 1440, BETA = 4320;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function pool(items, size, fn) {
  const res = [];
  let idx = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (idx < items.length) { const k = idx++; res[k] = await fn(items[k]).catch(e => ({ error: e })); }
  }));
  return res;
}

function std(a, from, to) {
  let s = 0, s2 = 0, n = 0;
  for (let i = from; i < to; i++) { const x = a[i]; if (Number.isFinite(x)) { s += x; s2 += x * x; n++; } }
  return n > 10 ? Math.sqrt(Math.max(0, (s2 - s * s / n) / (n - 1))) : NaN;
}

// Признаки последней закрытой свечи монеты. c — 1м свечи (старые → новые), mk — Map(time → средняя доходность рынка)
export function labFeatures(c, mk, mz15) {
  const n = c.length;
  if (n < DAY + 40) return null;
  const lr = new Float64Array(n), m = new Float64Array(n);
  for (let i = 1; i < n; i++) { lr[i] = Math.log(c[i].close / c[i - 1].close); m[i] = mk.get(c[i].time) ?? 0; }
  const s = std(lr, n - DAY, n);
  if (!(s > 0)) return null;
  const sum = (a, k) => { let t = 0; for (let i = n - k; i < n; i++) t += a[i]; return t; };
  const r15 = sum(lr, 15), r30 = sum(lr, 30), m30 = sum(m, 30);
  let vol15 = 0, volDay = 0;
  for (let i = n - DAY; i < n; i++) { volDay += c[i].volume; if (i >= n - 15) vol15 += c[i].volume; }
  let hi = -Infinity, lo = Infinity;
  for (let i = n - DAY - 1; i < n - 1; i++) { hi = Math.max(hi, c[i].close); lo = Math.min(lo, c[i].close); }
  // β к рынку по перекрывающимся 5м доходностям за последние 3 суток (сколько есть истории)
  let cov = 0, vm = 0, r5 = 0, m5 = 0;
  const from = Math.max(1, n - BETA);
  for (let i = from; i < n; i++) {
    r5 += lr[i]; m5 += m[i];
    if (i - 5 >= from) { r5 -= lr[i - 5]; m5 -= m[i - 5]; }
    if (i - from >= 4) { cov += r5 * m5; vm += m5 * m5; }
  }
  const beta = vm > 0 ? Math.min(3, Math.max(0, cov / vm)) : 1;
  return {
    time: c[n - 1].time, close: c[n - 1].close, sigma: s, sig30: s * Math.sqrt(30),
    z15: r15 / (s * Math.sqrt(15)), r15, vr15: volDay > 0 ? vol15 / (volDay / 96) : 0,
    rz30: (r30 - beta * m30) / (s * Math.sqrt(30)), beta, hi24: hi, lo24: lo, mz15,
  };
}

// Рынок: средняя 1м лог-доходность всех монет радара и её ход за 15 минут в σ (за сутки)
export function labMarket(series) {
  const acc = new Map();
  for (const c of series) for (let i = 1; i < c.length; i++) {
    const t = c[i].time, r = Math.log(c[i].close / c[i - 1].close);
    const a = acc.get(t); if (a) { a[0] += r; a[1]++; } else acc.set(t, [r, 1]);
  }
  const mk = new Map();
  for (const [t, [s, k]] of acc) if (k >= 3) mk.set(t, s / k);
  const mr = [...mk.keys()].sort((a, b) => a - b).map(t => mk.get(t));
  const ms = std(mr, Math.max(0, mr.length - DAY), mr.length);
  let m15 = 0; for (let i = Math.max(0, mr.length - 15); i < mr.length; i++) m15 += mr[i];
  return { mk, mz15: ms > 0 ? m15 / (ms * Math.sqrt(15)) : 0 };
}

export class LabEngine extends EventEmitter {
  constructor({ market, config, log = console, getUniverse }) {
    super();
    this.market = market;
    this.cfg = config.lab;
    this.log = log;
    this.getUniverse = getUniverse;
    this.store = new JsonStore('lab', { auto: {}, signals: [] });
    this.strats = LAB_STRATEGIES.map(s => {
      const trader = new PaperTrader({
        market, storeName: `lab-${s.id}-paper`,
        config: { ...config, paperStartBalance: this.cfg.startBalance, makerFee: this.cfg.takerFee, takerFee: this.cfg.takerFee },
      });
      trader.on('update', () => this.emit('update'));
      trader.on('closed', rec => this.emit('closed', { ...rec, lab: s.id, labName: s.name }));
      if (this.store.data.auto[s.id] == null) this.store.data.auto[s.id] = this.cfg.autoTrade;
      return { ...s, trader };
    });
    this.candles = new Map();
    this.features = new Map();
    this.lastMinute = 0;
    this.status = 'starting';
    this.lastError = null;
    this.lastScan = null;
    this.loading = 0;
  }

  strat(id) { const s = this.strats.find(x => x.id === id); if (!s) throw new Error('Нет такой стратегии: ' + id); return s; }

  setAuto(id, on) { this.strat(id); this.store.data.auto[id] = !!on; this.store.save(); this.emit('update'); return { id, autoTrade: !!on }; }

  async start() {
    this.running = true;
    this.trailTimer = setInterval(() => this.manage().catch(e => this.log.warn('[lab exit]', e.message)), 3000);
    this.trailTimer.unref?.();
    while (this.running) {
      // считаем один раз в минуту, через 3 секунды после закрытия свечи
      const minute = Math.floor((Date.now() - 3000) / 60e3);
      if (minute > this.lastMinute) {
        try {
          const universe = this.getUniverse();
          if (universe.length) { await this.scanOnce(universe); this.lastMinute = minute; this.status = 'ok'; this.lastError = null; }
        } catch (e) { this.status = 'error'; this.lastError = e.message; this.log.error('[lab]', e.message); }
        this.emit('update');
      }
      await sleep(2000);
    }
  }

  stop() { this.running = false; clearInterval(this.trailTimer); }

  // Первый раз грузим ~3 суток 1м свечей (5 запросов по 1000), дальше только хвост
  async load(symbol) {
    const now = Date.now();
    const closed = x => (x.time + 60) * 1000 <= now;
    let c = this.candles.get(symbol);
    if (c && now / 1000 - c.at(-1).time < 30 * 60) {
      const fresh = (await this.market.klines(symbol, '1', 40)).filter(closed);
      const from = fresh[0]?.time ?? Infinity;
      c = [...c.filter(x => x.time < from), ...fresh];
    } else {
      this.loading++;
      c = [];
      let end = null;
      for (let k = 0; k < 5 && c.length < HIST; k++) {
        const part = await this.market.klines(symbol, '1', 1000, end);
        if (!part.length) break;
        c = [...part.filter(x => !c.length || x.time < c[0].time), ...c];
        end = part[0].time * 1000 - 1;
        if (part.length < 1000) break;
      }
      c = c.filter(closed);
      this.loading--;
    }
    if (c.length > HIST) c = c.slice(-HIST);
    this.candles.set(symbol, c);
    return c;
  }

  async scanOnce(universe) {
    const res = await pool(universe, 4, s => this.load(s));
    res.forEach((r, i) => { if (r?.error) this.log.warn('[lab]', universe[i], r.error.message); });
    for (const s of [...this.candles.keys()]) if (!universe.includes(s)) this.candles.delete(s);
    const { mk, mz15 } = labMarket(this.candles.values());
    this.market15 = +mz15.toFixed(2);

    const now = Date.now();
    this.features.clear();
    for (const [symbol, c] of this.candles) {
      const f = labFeatures(c, mk, mz15);
      if (!f || now / 1000 - f.time > 3 * 60) continue; // устаревшие свечи не торгуем
      this.features.set(symbol, f);
    }
    for (const st of this.strats) {
      for (const [symbol, f] of this.features) if (st.test(f)) await this.onSignal(st, symbol, f, now);
    }
    if (this.store.data.signals.length > 300) this.store.data.signals = this.store.data.signals.slice(-300);
    this.store.save();
    this.lastScan = now;
  }

  async onSignal(st, symbol, f, now) {
    const open = await st.trader.positions();
    if (open.some(p => p.symbol === symbol)) return; // одна позиция на монету, пока не закрылась (как на истории)
    const dir = st.side === 'LONG' ? 1 : -1;
    const stopK = st.exit === 'trail' ? TRAIL.stop : st.stop;
    const tpK = st.exit === 'trail' ? 20 : st.tp; // у трейлинга тейка нет, только далёкая страховка
    const hold = st.exit === 'trail' ? TRAIL.hold : st.hold;
    const price = f.close;
    const sig = {
      id: crypto.randomUUID(), lab: st.id, symbol, side: st.side, createdAt: now, price,
      stopLoss: price * (1 - dir * stopK * f.sig30), takeProfit: price * (1 + dir * tpK * f.sig30),
      riskPercent: +(stopK * f.sig30 * 100).toFixed(2), z15: +f.z15.toFixed(1), vr15: +f.vr15.toFixed(1), rz30: +f.rz30.toFixed(1), mz15: +f.mz15.toFixed(1),
      status: 'signal',
    };
    // не дублируем один и тот же сигнал каждую минуту, если автовход выключен
    const last = this.store.data.signals.findLast?.(s => s.lab === st.id && s.symbol === symbol);
    if (!this.store.data.auto[st.id] && last && now - last.createdAt < hold * 60e3) return;
    this.store.data.signals.push(sig);
    this.emit('signal', { ...sig, labName: st.name });
    if (!this.store.data.auto[st.id]) return;
    try {
      if (open.length >= this.cfg.maxPositions) throw new Error(`лимит ${this.cfg.maxPositions} позиций`);
      // уровни пересчитываем от фактической цены входа: σ30 та же
      const px = await st.trader.price(symbol);
      const pos = await st.trader.open({
        symbol, side: st.side, stopLoss: px * (1 - dir * stopK * f.sig30), takeProfit: px * (1 + dir * tpK * f.sig30),
        riskPercent: this.cfg.riskPercent, leverage: this.cfg.leverage, signalId: sig.id, source: 'lab-' + st.id,
        closeAt: now + hold * 60e3,
      });
      Object.assign(pos, { sig30: f.sig30, best: px, trail: st.exit === 'trail' });
      st.trader.store.save();
      sig.status = 'taken';
      this.log.info(`[lab:${st.id}] ${st.side} ${symbol} z15=${sig.z15} объём ${sig.vr15}×`);
    } catch (e) { sig.status = 'skipped'; sig.note = e.message; }
  }

  // Трейлинг-стоп и выход по времени
  async manage() {
    const now = Date.now();
    for (const st of this.strats) {
      const tr = st.trader;
      for (const p of [...await tr.positions()]) {
        if (p.closeAt && p.closeAt <= now) { await tr.close(p.id); continue; }
        if (!p.trail || !p.sig30) continue;
        const px = tr.prices.get(p.symbol);
        if (!px) continue;
        const dir = p.side === 'LONG' ? 1 : -1;
        if (dir * (px - p.best) > 0) p.best = px;
        if (dir * (p.best - p.entryPrice) >= TRAIL.act * p.sig30 * p.entryPrice) {
          const ns = p.best * (1 - dir * TRAIL.trail * p.sig30);
          if (dir * (ns - p.stopLoss) > 0) { p.stopLoss = ns; p.trailing = true; tr.store.save(); }
        }
      }
    }
  }

  async close(id, posId) { return this.strat(id).trader.close(posId); }
  async reset(id) { await this.strat(id).trader.reset(); }

  stats(tr) {
    const h = tr.d.history;
    const n = h.length, wins = h.filter(x => x.pnl > 0).length;
    const rs = h.map(x => { const risk = Math.abs(x.entryPrice - (x.stopLoss0 ?? x.stopLoss)) * (x.qty0 ?? x.qty); return risk ? x.pnl / risk : 0; });
    return {
      trades: n, winRate: n ? +(wins / n * 100).toFixed(1) : null, pnl: +h.reduce((t, x) => t + x.pnl, 0).toFixed(2),
      avgR: n ? +(rs.reduce((a, b) => a + b, 0) / n).toFixed(3) : null,
      tp: h.filter(x => x.reason === 'TP').length, sl: h.filter(x => x.reason === 'SL' && !x.trailing).length,
      trail: h.filter(x => x.reason === 'SL' && x.trailing).length, time: h.filter(x => x.reason === 'время').length,
    };
  }

  async state() {
    const radar = [...this.features.entries()].map(([symbol, f]) => ({
      symbol, price: f.close, z15: +f.z15.toFixed(2), vr15: +f.vr15.toFixed(1), rz30: +f.rz30.toFixed(1),
      hi: f.close > f.hi24, lo: f.close < f.lo24, move15: +((Math.exp(f.r15) - 1) * 100).toFixed(2),
    })).sort((a, b) => Math.abs(b.z15) - Math.abs(a.z15)).slice(0, 25);
    const strategies = [];
    for (const st of this.strats) {
      strategies.push({
        id: st.id, name: st.name, side: st.side, exit: st.exit, rules: st.rules, history: st.history,
        autoTrade: !!this.store.data.auto[st.id], account: await st.trader.account(), positions: await st.trader.positions(),
        history_: st.trader.d.history.slice(0, 100), stats: this.stats(st.trader),
        signals: this.store.data.signals.filter(s => s.lab === st.id).slice(-30).reverse(),
      });
    }
    return {
      status: this.status, lastError: this.lastError, lastScan: this.lastScan, loading: this.loading, coins: this.features.size,
      market15: this.market15 ?? null, trail: TRAIL, params: { riskPercent: this.cfg.riskPercent, leverage: this.cfg.leverage, maxPositions: this.cfg.maxPositions },
      radar, strategies,
    };
  }
}
