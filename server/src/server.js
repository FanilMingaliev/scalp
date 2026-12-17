// ScalpRadar — сервер на вашем ПК: анализ рынка, сигналы, сделки, API для сайта и Android
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { config, WEB_DIR } from './config.js';
import { BybitClient } from './bybit.js';
import { MockMarket } from './mock.js';
import { NewsEngine } from './news.js';
import { Scanner } from './scanner.js';
import { PaperTrader, BybitTrader } from './trader.js';
import { Mt5Bridge } from './mt5.js';
import { ScalpEngine } from './scalp.js';
import { LabEngine } from './lab.js';
import { logCryptoTrade, logMt5Deal, journalFile } from './journal.js';

const log = {
  info: (...a) => console.log(new Date().toLocaleTimeString(), ...a),
  warn: (...a) => console.warn(new Date().toLocaleTimeString(), ...a),
  error: (...a) => console.error(new Date().toLocaleTimeString(), ...a),
};

// Рыночные данные всегда с основной сети Bybit (или синтетика в режиме --mock)
const market = config.mock ? new MockMarket() : new BybitClient();
const news = new NewsEngine({ mock: config.mock, log });
const scanner = new Scanner({ market, news, config, log });
const mt5 = new Mt5Bridge();
const scalp = config.scalp.enabled ? new ScalpEngine({ market, config, log, getUniverse: () => scanner.universe }) : null;
const lab = config.lab.enabled ? new LabEngine({ market, config, log, getUniverse: () => scanner.universe }) : null;

let trader;
if (config.tradingMode === 'bybit' && !config.mock) {
  const client = new BybitClient({ ...config.bybit });
  if (!client.hasKeys) { log.error('TRADING_MODE=bybit, но ключи не заданы. Переключаюсь на paper.'); trader = new PaperTrader({ market, config }); }
  else { await client.syncTime(); trader = new BybitTrader({ client, config }); }
} else {
  trader = new PaperTrader({ market, config });
}

// ---------------- HTTP ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const isLocal = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
function authorized(req, url) {
  if (isLocal(req)) return true;
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token');
  return token === config.apiToken;
}

function send(res, code, body) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
  });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 1e5) throw new Error('Слишком большой запрос'); }
  return raw ? JSON.parse(raw) : {};
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(WEB_DIR, rel);
  if (!file.startsWith(WEB_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler });

async function openTrade(body) {
  let req = { ...body };
  if (body.signalId) {
    const s = scanner.signals.find(x => x.id === body.signalId);
    if (!s) throw new Error('Сигнал не найден');
    if (s.status !== 'active') throw new Error(`Сигнал уже неактуален (${s.status})`);
    req = { symbol: s.symbol, side: s.side, stopLoss: s.stopLoss, takeProfit: s.takeProfit, refPrice: s.currentPrice || s.entry, source: 'signal', ...body };
    if (s.holdMinutes && config.timeExit) req.closeAt = Date.now() + s.holdMinutes * 60e3;
  }
  if (!req.symbol || !['LONG', 'SHORT'].includes(req.side)) throw new Error('Нужны symbol и side (LONG/SHORT)');
  req.symbol = String(req.symbol).toUpperCase();
  const open = await trader.positions();
  if (open.length >= config.maxOpenPositions && !body.force) throw new Error(`Лимит открытых позиций: ${config.maxOpenPositions}`);
  if (open.some(p => p.symbol === req.symbol)) throw new Error(`По ${req.symbol} уже есть открытая позиция`);
  const pos = await trader.open(req);
  if (body.signalId) scanner.markTaken(body.signalId, pos.id);
  log.info(`[trade] открыта ${req.side} ${req.symbol} qty=${pos.qty}`);
  broadcast('positions', await snapshotPositions());
  return pos;
}

route('GET', '/api/status', async () => ({ ...scanner.getStatus(), tradingMode: trader.mode, testnet: config.bybit.testnet, autoTrade: config.autoTrade, minConfidence: config.minConfidence, defaultRiskPercent: config.defaultRiskPercent, defaultLeverage: config.defaultLeverage, maxOpenPositions: config.maxOpenPositions, serverTime: Date.now() }));
route('GET', '/api/signals', async (_p, url) => {
  const all = url.searchParams.get('status') === 'all';
  const list = all ? scanner.signals.slice(-200) : scanner.activeSignals();
  return list.slice().sort((a, b) => all ? b.createdAt - a.createdAt : b.confidence - a.confidence);
});
route('POST', '/api/signals/:id/dismiss', async p => scanner.dismiss(p.id));
route('GET', '/api/overview', async () => [...scanner.overview.values()].sort((a, b) => b.confidence - a.confidence));
route('GET', '/api/news', async () => ({ fearGreed: news.fearGreed, articles: news.articles.slice(0, 60) }));
route('GET', '/api/stats', async () => scanner.stats());
route('GET', '/api/account', async () => trader.account());
route('GET', '/api/positions', async () => trader.positions());
route('GET', '/api/history', async () => trader.history());
route('POST', '/api/trades', async (_p, _u, body) => openTrade(body));
route('POST', '/api/trades/:id/close', async p => {
  const r = await trader.close(decodeURIComponent(p.id));
  broadcast('positions', await snapshotPositions());
  return r;
});
route('PATCH', '/api/trades/:id', async (p, _u, body) => trader.update(decodeURIComponent(p.id), body));
// MetaTrader 5: советник шлёт отчёт и получает команды
route('POST', '/api/mt5/report', async (_p, _u, body) => mt5.report(body));
route('GET', '/api/mt5', async () => mt5.state());
route('POST', '/api/mt5/pause', async (_p, _u, body) => mt5.setPaused(body.paused));
route('POST', '/api/mt5/close', async (_p, _u, body) => mt5.close(body.ticket));
route('POST', '/api/paper/reset', async () => { await trader.reset(); return { ok: true }; });
// Скальпинг: отдельная стратегия и отдельный виртуальный счёт
const needScalp = () => { if (!scalp) throw new Error('Скальпинг выключен (SCALP_ENABLED=false)'); return scalp; };
route('GET', '/api/scalp', async () => needScalp().state());
route('POST', '/api/scalp/open', async (_p, _u, body) => { const r = await needScalp().open(body.signalId); pushScalp(); return r; });
route('POST', '/api/scalp/close', async (_p, _u, body) => { const r = await needScalp().close(body.id); pushScalp(); return r; });
route('POST', '/api/scalp/auto', async (_p, _u, body) => needScalp().setAuto(body.enabled));
route('POST', '/api/scalp/reset', async () => { await needScalp().reset(); return { ok: true }; });
const needLab = () => { if (!lab) throw new Error('Лаборатория выключена (LAB_ENABLED=false)'); return lab; };
route('GET', '/api/lab', async () => needLab().state());
route('POST', '/api/lab/:id/close', async (p, _u, body) => { const r = await needLab().close(p.id, body.id); pushLab(); return r; });
route('POST', '/api/lab/:id/auto', async (p, _u, body) => needLab().setAuto(p.id, body.enabled));
route('POST', '/api/lab/:id/reset', async p => { await needLab().reset(p.id); pushLab(); return { ok: true }; });
route('GET', '/api/candles', async (_p, url) => {
  const symbol = (url.searchParams.get('symbol') || 'BTCUSDT').toUpperCase();
  const interval = url.searchParams.get('interval') || '5';
  return market.klines(symbol, interval, Math.min(+url.searchParams.get('limit') || 200, 1000));
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (!url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);
  if (!authorized(req, url)) return send(res, 401, { error: 'Неверный токен доступа' });
  const jm = req.method === 'GET' && url.pathname.match(/^\/api\/journal\/(crypto|scalp|mt5|lab-[a-z0-9]+)\.csv$/);
  if (jm) {
    const file = journalFile(jm[1]);
    if (!fs.existsSync(file)) return send(res, 404, { error: 'Журнал пока пуст: закрытых сделок ещё не было' });
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="scalpradar-${jm[1]}.csv"` });
    return fs.createReadStream(file).pipe(res);
  }
  for (const r of routes) {
    const m = r.method === req.method && url.pathname.match(r.re);
    if (!m) continue;
    try {
      const body = ['POST', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      return send(res, 200, await r.handler(m.groups || {}, url, body));
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  send(res, 404, { error: 'Нет такого метода API' });
});

// ---------------- WebSocket ----------------
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws' || !authorized(req, url)) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
});

function broadcast(type, data) {
  const msg = JSON.stringify({ type, data });
  for (const c of wss.clients) if (c.readyState === 1) c.send(msg);
}

async function snapshotPositions() {
  try { return { account: await trader.account(), positions: await trader.positions() }; }
  catch (e) { return { error: e.message }; }
}

wss.on('connection', async ws => {
  ws.send(JSON.stringify({ type: 'hello', data: { status: scanner.getStatus(), signals: scanner.activeSignals() } }));
  ws.send(JSON.stringify({ type: 'positions', data: await snapshotPositions() }));
  ws.send(JSON.stringify({ type: 'mt5', data: mt5.state() }));
});

scanner.on('signal:new', s => broadcast('signal:new', s));
scanner.on('signal:update', s => broadcast('signal:update', s));
scanner.on('status', s => broadcast('status', s));
scanner.on('scan', s => broadcast('overview', s.overview));
scanner.on('news', () => broadcast('news', { fearGreed: news.fearGreed, articles: news.articles.slice(0, 60) }));
trader.on('closed', rec => { logCryptoTrade(rec, { mode: trader.mode, k: config.reversalK }); broadcast('trade:closed', rec); });
let mt5Timer = null;
mt5.on('update', st => { clearTimeout(mt5Timer); mt5Timer = setTimeout(() => broadcast('mt5', st), 300); });
mt5.on('deal', d => { logMt5Deal(d); broadcast('mt5:deal', d); });
mt5.on('signal', s => { log.info(`[mt5] сигнал ${s.side} ${s.symbol} z=${s.z}`); broadcast('mt5:signal', s); });
let scalpTimer = null, scalpBusy = false;
function pushScalp() {
  if (!scalp || !wss.clients.size) return;
  clearTimeout(scalpTimer);
  scalpTimer = setTimeout(async () => {
    if (scalpBusy) return;
    scalpBusy = true;
    try { broadcast('scalp', await scalp.state()); } catch (e) { log.warn('[scalp ws]', e.message); } finally { scalpBusy = false; }
  }, 500);
}
if (scalp) {
  scalp.on('update', pushScalp);
  scalp.on('signal', s => broadcast('scalp:signal', s));
  scalp.on('closed', rec => { logCryptoTrade(rec, { mode: 'paper', k: config.scalp.mode === 'breakout' ? 'squeeze' : config.scalp.k, kind: 'scalp' }); broadcast('scalp:closed', rec); pushScalp(); });
}
let labTimer = null, labBusy = false;
function pushLab() {
  if (!lab || !wss.clients.size) return;
  clearTimeout(labTimer);
  labTimer = setTimeout(async () => {
    if (labBusy) return;
    labBusy = true;
    try { broadcast('lab', await lab.state()); } catch (e) { log.warn('[lab ws]', e.message); } finally { labBusy = false; }
  }, 300);
}
if (lab) {
  lab.on('update', pushLab);
  lab.on('signal', s => broadcast('lab:signal', s));
  lab.on('closed', rec => { logCryptoTrade(rec, { mode: 'paper', k: rec.lab, kind: 'lab-' + rec.lab }); broadcast('lab:closed', rec); pushLab(); });
}
let posBusy = false;
trader.on('update', async () => {
  if (posBusy || !wss.clients.size) return;
  posBusy = true;
  try { broadcast('positions', await snapshotPositions()); } finally { posBusy = false; }
});

// ---------------- Выход по времени ----------------
// Сделки по стратегии разворота закрываются через holdMinutes, если не сработали стоп/тейк
setInterval(async () => {
  try {
    for (const p of await trader.positions()) {
      if (p.closeAt && p.closeAt <= Date.now()) {
        log.info(`[time-exit] закрываю ${p.symbol}: истекло время удержания`);
        const r = await trader.close(p.id);
        if (trader.mode !== 'paper') { const rec = { ...p, reason: 'время', pnl: p.pnl, closedAt: Date.now(), ...r }; logCryptoTrade(rec, { mode: trader.mode, k: config.reversalK }); broadcast('trade:closed', rec); }
      }
    }
  } catch (e) { log.warn('[time-exit]', e.message); }
}, 15000).unref();

// ---------------- Telegram и автоторговля ----------------
const fmt = x => (x >= 100 ? x.toFixed(2) : x >= 1 ? x.toFixed(4) : x.toPrecision(4));
scanner.on('signal:new', async s => {
  if (config.telegram.token && config.telegram.chatId) {
    const text = `${s.side === 'LONG' ? '🟢 LONG' : '🔴 SHORT'} ${s.symbol} — ${s.confidence}%\nВход: ${fmt(s.entry)}\nSL: ${fmt(s.stopLoss)}  TP: ${fmt(s.takeProfit)}\n` +
      s.factors.filter(x => Math.abs(x.score) > 0.3).slice(0, 5).map(x => `• ${x.name}: ${x.text}`).join('\n');
    fetch(`https://api.telegram.org/bot${config.telegram.token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: config.telegram.chatId, text }),
    }).catch(e => log.warn('[telegram]', e.message));
  }
  if (config.autoTrade && s.confidence >= config.autoTradeMinConfidence) {
    openTrade({ signalId: s.id, source: 'auto' }).catch(e => log.warn('[auto]', e.message));
  }
});

server.listen(config.port, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log('\n================ ScalpRadar ================');
  console.log(` Сайт на этом ПК:   http://localhost:${config.port}`);
  ips.forEach(ip => console.log(` Для телефона:      http://${ip}:${config.port}`));
  console.log(` Токен доступа:     ${config.apiToken}`);
  console.log(` Торговля:          ${trader.mode}${trader.mode === 'bybit' ? (config.bybit.testnet ? ' (TESTNET)' : ' (РЕАЛЬНЫЙ СЧЁТ!)') : ' (виртуальный счёт)'}`);
  console.log(` Данные рынка:      ${config.mock ? 'СИНТЕТИКА (--mock)' : 'Bybit'}`);
  console.log(` Автоторговля:      ${config.autoTrade ? 'ВКЛ' : 'выкл'}`);
  console.log('============================================\n');
  scanner.start();
  if (scalp) {
    console.log(config.scalp.mode === 'pullback'
      ? ` Скальпинг:         лимитки на откате по тренду 1ч (5м), лонг и шорт, автовход ${scalp.autoTrade ? 'ВКЛ' : 'выкл'} (виртуальный счёт)`
      : config.scalp.mode === 'breakout'
      ? ` Скальпинг:         сжатие и пробой 5м/30м, лонг и шорт, лимитный вход, автовход ${scalp.autoTrade ? 'ВКЛ' : 'выкл'} (виртуальный счёт)`
      : ` Скальпинг:         K=${config.scalp.k}σ за ${config.scalp.lookback} мин, выход через ${config.scalp.holdMinutes} мин, автовход ${scalp.autoTrade ? 'ВКЛ' : 'выкл'} (виртуальный счёт)`);
    scalp.start();
  }
  if (lab) {
    console.log(` Лаборатория:       5 экспериментальных стратегий на 1м, у каждой свой виртуальный счёт (${config.lab.maxPositions} позиций, риск ${config.lab.riskPercent}%)`);
    lab.start();
  }
});

const shutdown = () => { scanner.stop(); scanner.store.flush(); mt5.store.flush(); trader.store?.flush?.(); if (scalp) { scalp.stop(); scalp.store.flush(); scalp.trader.store.flush(); } if (lab) { lab.stop(); lab.store.flush(); lab.strats.forEach(s => s.trader.store.flush()); } process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
