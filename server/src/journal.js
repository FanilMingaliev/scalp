// Журнал сделок: всё закрытое пишется в CSV и никогда не обрезается и не стирается
// (в отличие от истории в paper.json, где хранится 300 последних и сброс счёта её очищает).
// Файлы: data/journal/crypto.csv (крипта, paper или Bybit), data/journal/scalp.csv (вкладка «Скальпинг»)
// и data/journal/mt5.csv (сделки MetaTrader).
// Открываются в Excel с русской локалью: разделитель «;», десятичная запятая, время UTC.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const DIR = path.join(DATA_DIR, 'journal');
const COLS = {
  crypto: ['closed_at_utc', 'opened_at_utc', 'mode', 'symbol', 'side', 'qty', 'entry', 'exit', 'stop', 'take', 'pnl_usdt', 'r', 'reason', 'source', 'signal_id', 'k'],
  get scalp() { return this.crypto; },
  mt5: ['time_utc', 'ticket', 'symbol', 'side', 'volume', 'price', 'profit', 'magic', 'strategy'],
};
const MAGIC = { 26121001: 'US500 разворот', 26121002: 'DE40 NY ORB', 26121003: 'EURUSD Лондон', 26121004: 'XAUUSD разворот', 26121005: 'USTEC NY ORB' };

const iso = t => (t ? new Date(+t).toISOString().replace('T', ' ').slice(0, 19) : '');
const cell = v => { const s = v == null ? '' : typeof v === 'number' || /^-?\d+\.\d+$/.test(String(v)) ? String(v).replace('.', ',') : String(v); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

function append(kind, row) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const file = path.join(DIR, `${kind}.csv`);
    const cols = COLS[kind] ?? COLS.crypto; // lab-<id> — журналы вкладки «Лаборатория», колонки как у крипты
    const head = fs.existsSync(file) ? '' : '﻿' + cols.join(';') + '\n';
    fs.appendFileSync(file, head + cols.map(c => cell(row[c])).join(';') + '\n');
  } catch (e) { console.error('[journal]', e.message); }
}

export function logCryptoTrade(rec, { mode, k, kind = 'crypto' } = {}) {
  const stop = rec.stopLoss0 ?? rec.stopLoss, qty = rec.qty0 ?? rec.qty; // исходные стоп и объём (после первого тейка они меняются)
  const risk = stop && rec.entryPrice ? Math.abs(rec.entryPrice - stop) * qty : 0;
  append(kind, {
    closed_at_utc: iso(rec.closedAt || Date.now()), opened_at_utc: iso(rec.openedAt), mode, symbol: rec.symbol, side: rec.side,
    qty, entry: rec.entryPrice, exit: rec.exitPrice, stop, take: rec.takeProfit,
    pnl_usdt: rec.pnl != null ? (+rec.pnl).toFixed(4) : '', r: risk ? (rec.pnl / risk).toFixed(3) : '',
    reason: rec.reason, source: rec.source, signal_id: rec.signalId, k,
  });
}

export function logMt5Deal(d) {
  append('mt5', { time_utc: iso(d.time), ticket: d.ticket, symbol: d.symbol, side: d.side, volume: d.volume, price: d.price, profit: d.profit, magic: d.magic, strategy: MAGIC[d.magic] || '' });
}

export function journalFile(kind) { return path.join(DIR, `${kind}.csv`); }
