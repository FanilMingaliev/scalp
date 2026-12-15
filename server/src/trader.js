// Исполнение сделок: виртуальный счёт (paper) или реальный Bybit (testnet/mainnet).
// Интерфейс одинаковый, поэтому сайт и телефон не знают, какой режим включён.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { JsonStore } from './store.js';
import { roundStep, roundTick } from './bybit.js';

const FEE = 0.00055; // тейкер-комиссия Bybit на сторону

function validateLevels(side, price, sl, tp) {
  if (side === 'LONG' && sl && sl >= price) throw new Error('Стоп-лосс для LONG должен быть ниже текущей цены');
  if (side === 'SHORT' && sl && sl <= price) throw new Error('Стоп-лосс для SHORT должен быть выше текущей цены');
  if (side === 'LONG' && tp && tp <= price) throw new Error('Тейк-профит для LONG должен быть выше текущей цены');
  if (side === 'SHORT' && tp && tp >= price) throw new Error('Тейк-профит для SHORT должен быть ниже текущей цены');
}

// Нормализация запроса: стоп/тейк в цене или в процентах, по умолчанию 1% / 2%
export function resolveLevels(req, price) {
  const dir = req.side === 'LONG' ? 1 : -1;
  const sl = req.stopLoss ? +req.stopLoss : price * (1 - dir * (+req.slPercent || 1) / 100);
  const tp = req.takeProfit ? +req.takeProfit : price * (1 + dir * (+req.tpPercent || 2) / 100);
  validateLevels(req.side, price, sl, tp);
  return { sl, tp };
}

// Размер позиции: либо фиксированная сумма в USDT, либо % риска от баланса до стопа
export function sizePosition({ balance, price, sl, riskPercent, usd, leverage, qtyStep = 0, minQty = 0 }) {
  let notional = usd ? +usd : (balance * riskPercent / 100) / (Math.abs(price - sl) / price);
  notional = Math.min(notional, balance * leverage * 0.95);
  let qty = notional / price;
  if (qtyStep) qty = roundStep(qty, qtyStep);
  if (qty <= 0 || qty < minQty) throw new Error(`Слишком маленький объём (${qty}). Увеличьте риск или сумму.`);
  return { qty, notional: qty * price, margin: (qty * price) / leverage };
}

export class PaperTrader extends EventEmitter {
  constructor({ market, config, storeName = 'paper' }) {
    super();
    this.mode = 'paper';
    this.market = market;
    this.config = config;
    this.store = new JsonStore(storeName, { balance: config.paperStartBalance, positions: [], history: [] });
    // комиссии на сторону: тейкер для рыночных заявок, мейкер для лимиток (лимитный вход и тейки скальпа)
    this.takerFee = config.takerFee ?? FEE;
    this.makerFee = config.makerFee ?? FEE;
    this.prices = new Map();
    this.timer = setInterval(() => this.tick().catch(() => {}), 3000);
    this.timer.unref?.();
  }

  get d() { return this.store.data; }

  async price(symbol) {
    if (!this.prices.has(symbol) || !this.d.positions.length) await this.refreshPrices();
    const p = this.prices.get(symbol);
    if (!p) throw new Error(`Нет цены для ${symbol}`);
    return p;
  }

  async refreshPrices() {
    (await this.market.tickers()).forEach(t => this.prices.set(t.symbol, t.price));
  }

  // Проверка TP/SL по текущим ценам
  async tick() {
    if (!this.d.positions.length) return;
    await this.refreshPrices();
    for (const p of [...this.d.positions]) {
      const px = this.prices.get(p.symbol);
      if (!px) continue;
      p.markPrice = px;
      p.pnl = this._pnl(p, px);
      const long = p.side === 'LONG';
      if (p.stopLoss && (long ? px <= p.stopLoss : px >= p.stopLoss)) this._close(p, p.stopLoss, p.tp1Done ? 'BE' : 'SL');
      else if (p.takeProfit && (long ? px >= p.takeProfit : px <= p.takeProfit)) this._close(p, p.takeProfit, 'TP');
      else if (p.tp1 && !p.tp1Done && (long ? px >= p.tp1 : px <= p.tp1)) this._partial(p);
    }
    this.store.save();
    this.emit('update');
  }

  _exitFee(p, reason) { return reason === 'TP' || reason === 'TP1' ? (p.tpFee ?? this.takerFee) : this.takerFee; }

  // PnL остатка позиции (с комиссиями входа и выхода) плюс уже зафиксированное на первом тейке
  _pnl(p, px, reason = null) {
    const gross = (p.side === 'LONG' ? px - p.entryPrice : p.entryPrice - px) * p.qty;
    return (p.realized || 0) + gross - p.entryPrice * p.qty * (p.feeIn ?? this.takerFee) - px * p.qty * this._exitFee(p, reason);
  }

  // Первый тейк: закрываем долю позиции и переносим стоп остатка в безубыток
  _partial(p) {
    const q = p.qty * (p.tp1Share ?? 0.5);
    const part = { ...p, qty: q, realized: 0 };
    const pnl = this._pnl(part, p.tp1, 'TP1');
    this.d.balance += pnl;
    p.realized = (p.realized || 0) + pnl;
    p.margin *= (p.qty - q) / p.qty;
    p.qty -= q;
    p.tp1Done = true;
    p.stopLoss = p.entryPrice;
    p.pnl = this._pnl(p, p.markPrice);
    this.emit('partial', { ...p, exitPrice: p.tp1, partPnl: pnl });
  }

  _close(p, px, reason) {
    const pnl = this._pnl(p, px, reason);
    this.d.balance += pnl - (p.realized || 0);
    this.d.positions = this.d.positions.filter(x => x.id !== p.id);
    const rec = { ...p, exitPrice: px, pnl, reason, closedAt: Date.now() };
    delete rec.markPrice;
    this.d.history.unshift(rec);
    this.d.history = this.d.history.slice(0, 300);
    this.store.save();
    this.emit('closed', rec);
    return rec;
  }

  async account() {
    const upnl = this.d.positions.reduce((s, p) => s + (p.pnl || 0), 0);
    const used = this.d.positions.reduce((s, p) => s + p.margin, 0);
    return { mode: 'paper', balance: this.d.balance, equity: this.d.balance + upnl, available: this.d.balance - used, unrealisedPnl: upnl };
  }

  async positions() { return this.d.positions; }
  async history() { return this.d.history; }

  async open(req) {
    // req.price — цена исполнения лимитной заявки (только для виртуального счёта), иначе текущая цена
    const price = req.price ? +req.price : await this.price(req.symbol);
    const { sl, tp } = resolveLevels(req, price);
    const inst = await this.market.instrument(req.symbol).catch(() => ({ qtyStep: 0, minQty: 0, tickSize: 0 }));
    const leverage = +req.leverage || this.config.defaultLeverage;
    const acc = await this.account();
    const size = sizePosition({ balance: acc.available, price, sl, riskPercent: +req.riskPercent || this.config.defaultRiskPercent, usd: req.usd, leverage, qtyStep: inst.qtyStep, minQty: inst.minQty });
    if (size.margin > acc.available) throw new Error('Недостаточно свободной маржи');
    const feeIn = req.maker ? this.makerFee : this.takerFee;
    const pos = {
      id: crypto.randomUUID(), symbol: req.symbol, side: req.side, qty: size.qty, entryPrice: price, markPrice: price,
      leverage, margin: size.margin, notional: size.notional, stopLoss: sl, takeProfit: tp,
      pnl: -price * size.qty * feeIn, openedAt: Date.now(), signalId: req.signalId || null, source: req.source || 'manual',
      closeAt: req.closeAt || null, feeIn, tpFee: req.maker ? this.makerFee : this.takerFee,
      // исходные стоп и объём — для расчёта R, когда стоп уже в безубытке, а часть позиции закрыта
      stopLoss0: sl, qty0: size.qty,
      ...(req.tp1 ? { tp1: +req.tp1, tp1Share: +req.tp1Share || 0.5, tp1Done: false, realized: 0 } : {}),
    };
    this.d.positions.push(pos);
    this.store.save();
    this.emit('update');
    return pos;
  }

  async close(id) {
    const p = this.d.positions.find(x => x.id === id || x.symbol === id);
    if (!p) throw new Error('Позиция не найдена');
    const px = await this.price(p.symbol);
    return this._close(p, px, p.closeAt && p.closeAt <= Date.now() ? 'время' : 'manual');
  }

  async update(id, { stopLoss, takeProfit }) {
    const p = this.d.positions.find(x => x.id === id || x.symbol === id);
    if (!p) throw new Error('Позиция не найдена');
    const px = await this.price(p.symbol);
    validateLevels(p.side, px, stopLoss, takeProfit);
    if (stopLoss !== undefined) p.stopLoss = stopLoss ? +stopLoss : null;
    if (takeProfit !== undefined) p.takeProfit = takeProfit ? +takeProfit : null;
    this.store.save();
    this.emit('update');
    return p;
  }

  async reset() {
    this.store.data = { balance: this.config.paperStartBalance, positions: [], history: [] };
    this.store.save();
    this.emit('update');
  }
}

export class BybitTrader extends EventEmitter {
  constructor({ client, config }) {
    super();
    this.mode = 'bybit';
    this.client = client;
    this.config = config;
    this.meta = new JsonStore('bybit-meta', { links: {} }); // symbol -> signalId, source
    this.timer = setInterval(() => this.emit('update'), 5000);
    this.timer.unref?.();
  }

  async account() {
    const b = await this.client.walletBalance();
    return { mode: this.config.bybit.testnet ? 'bybit-testnet' : 'bybit', balance: b.equity - b.unrealisedPnl, equity: b.equity, available: b.available, unrealisedPnl: b.unrealisedPnl };
  }

  async positions() {
    const list = await this.client.positions();
    return list.map(p => ({
      id: p.symbol, symbol: p.symbol, side: p.side, qty: p.size, entryPrice: p.entryPrice, markPrice: p.markPrice,
      leverage: p.leverage, margin: p.positionValue / (p.leverage || 1), notional: p.positionValue,
      stopLoss: p.stopLoss, takeProfit: p.takeProfit, pnl: p.unrealisedPnl, openedAt: p.createdTime,
      ...(this.meta.data.links[p.symbol] || {}),
    }));
  }

  async history() {
    return (await this.client.closedPnl(50)).map(x => ({ ...x, id: `${x.symbol}-${x.closedAt}`, reason: 'bybit' }));
  }

  async open(req) {
    const c = this.client;
    const inst = await c.instrument(req.symbol);
    const t = (await c.tickers()).find(x => x.symbol === req.symbol);
    if (!t) throw new Error(`Нет цены для ${req.symbol}`);
    const price = t.price;

    let lv = req;
    // Сигналы считаются по основной сети. В testnet цены другие — переносим стоп/тейк в процентах.
    if (this.config.bybit.testnet && req.stopLoss && req.refPrice) {
      const k = price / req.refPrice;
      lv = { ...req, stopLoss: req.stopLoss * k, takeProfit: req.takeProfit ? req.takeProfit * k : undefined };
    }
    const { sl, tp } = resolveLevels(lv, price);
    const leverage = Math.min(+req.leverage || this.config.defaultLeverage, inst.maxLeverage);
    const acc = await this.account();
    const size = sizePosition({ balance: acc.available, price, sl, riskPercent: +req.riskPercent || this.config.defaultRiskPercent, usd: req.usd, leverage, qtyStep: inst.qtyStep, minQty: inst.minQty });
    if (inst.minNotional && size.notional < inst.minNotional) throw new Error(`Минимальный объём ордера ${inst.minNotional} USDT`);

    await c.setLeverage(req.symbol, leverage);
    const r = await c.marketOrder({
      symbol: req.symbol, side: req.side === 'LONG' ? 'Buy' : 'Sell', qty: size.qty,
      stopLoss: roundTick(sl, inst.tickSize), takeProfit: roundTick(tp, inst.tickSize),
    });
    this.meta.data.links[req.symbol] = { signalId: req.signalId || null, source: req.source || 'manual', closeAt: req.closeAt || null };
    this.meta.save();
    this.emit('update');
    return { id: req.symbol, orderId: r.orderId, symbol: req.symbol, side: req.side, qty: size.qty, entryPrice: price, stopLoss: sl, takeProfit: tp, leverage };
  }

  async close(id) {
    const r = await this.client.closePosition(id);
    delete this.meta.data.links[id];
    this.meta.save();
    this.emit('update');
    return { id, orderId: r.orderId };
  }

  async update(id, { stopLoss, takeProfit }) {
    const inst = await this.client.instrument(id);
    const body = { category: 'linear', symbol: id, positionIdx: 0, tpslMode: 'Full' };
    if (stopLoss !== undefined) body.stopLoss = stopLoss ? String(roundTick(+stopLoss, inst.tickSize)) : '0';
    if (takeProfit !== undefined) body.takeProfit = takeProfit ? String(roundTick(+takeProfit, inst.tickSize)) : '0';
    await this.client.privatePost('/v5/position/trading-stop', body);
    this.emit('update');
    return { id };
  }

  async reset() { throw new Error('Сброс доступен только для виртуального счёта'); }
}
