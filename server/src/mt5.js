// Мост с MetaTrader 5: советник присылает отчёт (счёт, позиции, сделки, сигналы),
// сервер отвечает командами (пауза, закрыть позицию). Связь — HTTP с того же ПК.
import { EventEmitter } from 'node:events';
import { JsonStore } from './store.js';

export class Mt5Bridge extends EventEmitter {
  constructor() {
    super();
    this.store = new JsonStore('mt5', { paused: false, deals: [] });
    this.account = null;
    this.positions = [];
    this.signals = {};       // symbol -> { z, k, side, time }
    this.instances = {};     // symbol графика -> время последнего отчёта
    this.lastReport = 0;
    this.commands = [];      // { id, action: 'close', ticket }
    this.seq = 1;
  }

  get paused() { return this.store.data.paused; }

  report(body) {
    const now = Date.now();
    this.lastReport = now;
    if (body.chart) this.instances[body.chart] = now;
    if (body.account) this.account = body.account;
    if (Array.isArray(body.positions)) this.positions = body.positions;
    if (body.signal?.symbol) {
      const prev = this.signals[body.signal.symbol];
      this.signals[body.signal.symbol] = { ...body.signal, time: now };
      if (body.signal.triggered && !(prev?.triggered)) this.emit('signal', body.signal);
    }
    if (Array.isArray(body.deals) && body.deals.length) {
      const known = new Set(this.store.data.deals.map(d => d.ticket));
      const fresh = body.deals.filter(d => !known.has(d.ticket));
      if (fresh.length) {
        this.store.data.deals = [...fresh, ...this.store.data.deals].sort((a, b) => b.time - a.time).slice(0, 300);
        this.store.save();
        fresh.forEach(d => this.emit('deal', d));
      }
    }
    // Отдаём накопленные команды один раз
    const commands = this.commands;
    this.commands = [];
    this.emit('update', this.state());
    return { paused: this.paused, commands };
  }

  setPaused(p) {
    this.store.data.paused = Boolean(p);
    this.store.save();
    this.emit('update', this.state());
    return { paused: this.paused };
  }

  close(ticket) {
    const t = Number(ticket);
    if (!this.positions.some(p => Number(p.ticket) === t)) throw new Error('Позиция MT5 не найдена');
    const cmd = { id: this.seq++, action: 'close', ticket: t };
    this.commands.push(cmd);
    return { queued: true, ...cmd };
  }

  state() {
    const now = Date.now();
    return {
      online: now - this.lastReport < 30000,
      lastReport: this.lastReport || null,
      paused: this.paused,
      account: this.account,
      positions: this.positions,
      signals: Object.values(this.signals).sort((a, b) => Math.abs(b.z) - Math.abs(a.z)),
      charts: Object.entries(this.instances).filter(([, t]) => now - t < 60000).map(([c]) => c),
      deals: this.store.data.deals.slice(0, 100),
      pendingCommands: this.commands.length,
    };
  }
}
