// Загрузка исторических свечей: Bybit API (постранично) или месячные архивы Binance Futures
// (data.binance.vision — публичные, доступны без ключей и без геоблокировки).
// Скачанное кешируется в server/data/history/.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DATA_DIR } from './config.js';

const CACHE = path.join(DATA_DIR, 'history');

// Минимальная распаковка zip с одним файлом (формат архивов Binance)
export function unzipSingle(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('zip: нет EOCD');
  const cd = buf.readUInt32LE(eocd + 16);
  const method = buf.readUInt16LE(cd + 10);
  const compSize = buf.readUInt32LE(cd + 20);
  const local = buf.readUInt32LE(cd + 42);
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const data = buf.subarray(start, start + compSize);
  return method === 0 ? data : zlib.inflateRawSync(data);
}

export function parseBinanceCsv(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('open_time')) continue;
    const p = line.split(',');
    out.push({ time: Math.floor(+p[0] / 1000), open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5] });
  }
  return out;
}

async function download(url) {
  const r = await fetch(url);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return Buffer.from(await r.arrayBuffer());
}

// months: ['2025-01', ...]
export async function binanceMonths(symbol, interval, months) {
  fs.mkdirSync(CACHE, { recursive: true });
  const all = [];
  for (const m of months) {
    const file = path.join(CACHE, `${symbol}-${interval}-${m}.csv`);
    let csv;
    if (fs.existsSync(file)) csv = fs.readFileSync(file, 'utf8');
    else {
      const zip = await download(`https://data.binance.vision/data/futures/um/monthly/klines/${symbol}/${interval}/${symbol}-${interval}-${m}.zip`);
      if (!zip) { console.warn(`  нет архива ${symbol} ${m}`); continue; }
      csv = unzipSingle(zip).toString('utf8');
      fs.writeFileSync(file, csv);
    }
    all.push(...parseBinanceCsv(csv));
  }
  return all.sort((a, b) => a.time - b.time);
}

export function monthRange(from, to) {
  const out = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

export async function bybitHistory(client, symbol, interval, days) {
  const out = [];
  let end = Date.now();
  const need = Math.ceil((days * 1440) / Number(interval));
  while (out.length < need) {
    const r = await client.publicGet('/v5/market/kline', { category: 'linear', symbol, interval, limit: 1000, end });
    const batch = r.list.map(k => ({ time: Math.floor(+k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }));
    if (!batch.length) break;
    out.push(...batch);
    end = +r.list.at(-1)[0] - 1;
  }
  return out.reverse().slice(-need);
}

export const aggregate = (candles, minutes) => {
  const out = [];
  for (const c of candles) {
    const t = Math.floor(c.time / (minutes * 60)) * minutes * 60;
    const l = out.at(-1);
    if (l && l.time === t) { l.high = Math.max(l.high, c.high); l.low = Math.min(l.low, c.low); l.close = c.close; l.volume += c.volume; }
    else out.push({ ...c, time: t });
  }
  return out;
};
