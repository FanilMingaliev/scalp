// ScalpRadar — клиент для ПК и телефона. Общается с сервером на ПК по REST + WebSocket.
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtP = x => x == null ? '—' : x >= 1000 ? x.toFixed(1) : x >= 100 ? x.toFixed(2) : x >= 1 ? x.toFixed(4) : x.toPrecision(4);
const fmtUsd = x => x == null || isNaN(x) ? '—' : `${x < 0 ? '-' : ''}$${Math.abs(x).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sign = x => (x > 0 ? '+' : '') ;
const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'только что' : m < 60 ? `${m} мин назад` : `${Math.round(m / 60)} ч назад`; };

// ---------- Подключение ----------
const isNative = !!window.Capacitor?.isNativePlatform?.();
const servedByServer = !isNative && location.protocol.startsWith('http');
const settings = {
  get server() { return localStorage.getItem('sr_server') || (servedByServer ? location.origin : ''); },
  get token() { return localStorage.getItem('sr_token') || new URLSearchParams(location.search).get('token') || ''; },
  save(server, token) { localStorage.setItem('sr_server', server.replace(/\/+$/, '')); localStorage.setItem('sr_token', token.trim()); },
};

async function api(path, opts = {}) {
  if (!settings.server) throw new Error('Не указан адрес сервера');
  const res = await fetch(settings.server + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.token}`, ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
  return data;
}

function toast(text, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

// ---------- Состояние ----------
const state = { signals: new Map(), positions: [], account: null, overview: [], status: null, selected: null, chartSymbol: 'BTCUSDT', tf: '5', firstLoad: true };

// ---------- WebSocket ----------
let ws, wsRetry = 1000;
function connectWs() {
  if (!settings.server) return;
  const url = settings.server.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(settings.token);
  ws = new WebSocket(url);
  ws.onopen = () => { wsRetry = 1000; setConn(true); };
  ws.onclose = () => { setConn(false); setTimeout(connectWs, wsRetry); wsRetry = Math.min(wsRetry * 2, 15000); };
  ws.onmessage = e => {
    const { type, data } = JSON.parse(e.data);
    switch (type) {
      case 'hello':
        state.signals.clear();
        data.signals.forEach(s => state.signals.set(s.id, s));
        renderStatus(data.status); renderSignals(); break;
      case 'signal:new':
        state.signals.set(data.id, { ...data, _fresh: true });
        renderSignals(); notifySignal(data); break;
      case 'signal:update':
        if (data.status === 'active') state.signals.set(data.id, data); else state.signals.delete(data.id);
        renderSignals();
        if (state.selected === data.id) renderDetail(); break;
      case 'positions':
        if (data.error) { $('#positions').innerHTML = `<div class="empty red">${esc(data.error)}</div>`; break; }
        state.account = data.account; state.positions = data.positions; renderAccount(); renderPositions(); break;
      case 'trade:closed':
        toast(`${data.symbol} закрыта (${data.reason}): ${fmtUsd(data.pnl)}`, data.pnl >= 0 ? 'ok' : 'err');
        loadHistory(); break;
      case 'status': renderStatus(data); break;
      case 'overview': state.overview = data; renderOverview(); break;
      case 'news': renderNews(data); break;
      case 'mt5': state.mt5 = data; renderMt5(); break;
      case 'scalp': state.scalp = data; renderScalp(); break;
      case 'lab': state.lab = data; renderLab(); break;
      case 'lab:closed': toast(`Лаборатория, ${data.labName}: ${data.symbol} закрыта, ${fmtUsd(data.pnl)}`, data.pnl >= 0 ? 'ok' : 'err'); break;
      case 'scalp:signal': notifySignal({ ...data, symbol: data.symbol + ' (скальп)' }); break;
      case 'scalp:closed': toast(`Скальп: ${data.symbol} закрыта (${data.reason}), ${fmtUsd(data.pnl)}`, data.pnl >= 0 ? 'ok' : 'err'); break;
      case 'mt5:deal': toast(`MT5: ${data.symbol} закрыта, ${data.profit >= 0 ? '+' : ''}${data.profit.toFixed(2)} ${state.mt5?.account?.currency || ''}`, data.profit >= 0 ? 'ok' : 'err'); break;
      case 'mt5:signal': notifySignal({ id: 'mt5-' + data.symbol + Date.now(), side: data.side, symbol: data.symbol + ' (MT5)', confidence: Math.round(Math.min(100, 60 + (Math.abs(data.z) - data.k) * 20)), entry: NaN }); break;
    }
  };
}

function setConn(ok) {
  $('#conn').className = 'dot ' + (ok ? 'ok' : 'err');
  $('#conn-text').textContent = ok ? 'Онлайн' : 'Нет связи с ПК';
}

// ---------- Рендер ----------
function renderStatus(s) {
  if (!s) return;
  state.status = { ...state.status, ...s };
  const st = state.status;
  $('#scan-info').textContent = st.lastScan ? `скан ${new Date(st.lastScan).toLocaleTimeString('ru-RU')} · ${st.universe} монет${st.mock ? ' · СИНТЕТИКА' : ''}` : 'анализ запускается…';
  if (st.lastError) $('#scan-info').textContent += ' · ошибка: ' + st.lastError;
  if (st.fearGreed) $('#fg-badge').textContent = `F&G ${st.fearGreed.value}`;
  if (st.tradingMode) {
    const b = $('#mode-badge');
    b.textContent = st.tradingMode === 'paper' ? 'Виртуальный счёт' : st.testnet ? 'Bybit TESTNET' : 'Bybit РЕАЛЬНЫЙ';
    b.className = 'badge ' + (st.tradingMode === 'paper' ? '' : st.testnet ? 'test' : 'live');
    $('#reset-paper').hidden = st.tradingMode !== 'paper';
  }
}

function renderAccount() {
  const a = state.account;
  if (!a) return;
  $('#acc-equity').textContent = fmtUsd(a.equity);
  $('#acc-available').textContent = fmtUsd(a.available);
  const u = $('#acc-upnl');
  u.textContent = fmtUsd(a.unrealisedPnl);
  u.className = a.unrealisedPnl >= 0 ? 'green' : 'red';
}

function topReasons(s, n = 3) {
  const dir = s.side === 'LONG' ? 1 : -1;
  return s.factors.filter(f => f.score * dir > 0.25).sort((a, b) => b.score * dir * b.weight - a.score * dir * a.weight).slice(0, n);
}

function renderSignals() {
  const list = [...state.signals.values()].filter(s => s.status === 'active' && s.expiresAt > Date.now()).sort((a, b) => b.confidence - a.confidence);
  $('#sig-count').textContent = list.length;
  const tab = document.querySelector('.tabbar [data-tab="signals"] span');
  tab.textContent = list.length ? `Сигналы (${list.length})` : 'Сигналы';
  if (!list.length) { $('#signals').innerHTML = '<div class="empty">Сейчас подходящих сделок нет.<br>Анализ идёт постоянно — новые появятся здесь.</div>'; return; }
  $('#signals').innerHTML = list.map(s => {
    const left = Math.max(0, Math.round((s.expiresAt - Date.now()) / 60000));
    const moved = s.currentPrice ? ((s.currentPrice - s.entry) / s.entry * 100) : 0;
    return `<div class="sig ${s.side} ${state.selected === s.id ? 'sel' : ''} ${s._fresh ? 'fresh' : ''}" data-id="${s.id}">
      <div class="sig-top"><div><span class="sig-sym">${esc(s.symbol)}</span><span class="side ${s.side}">${s.side}</span></div><span class="conf">${s.confidence}%</span></div>
      <div class="bar"><i style="width:${s.confidence}%;background:${s.side === 'LONG' ? 'var(--long)' : 'var(--short)'}"></i></div>
      <div class="lv"><span><small>Вход</small>${fmtP(s.entry)}</span><span class="red"><small>Стоп</small>${fmtP(s.stopLoss)}</span><span class="green"><small>Тейк</small>${fmtP(s.takeProfit)}</span></div>
      <ul class="reasons">${topReasons(s).map(f => `<li>${esc(f.name)}: ${esc(f.text)}</li>`).join('')}</ul>
      <div class="sig-actions">
        <button class="btn sm ${s.side === 'LONG' ? 'long' : 'short'}" data-act="open">Открыть</button>
        <button class="btn sm ghost" data-act="dismiss">Скрыть</button>
        <span class="ttl">${s.strategy === 'reversal' ? 'разворот · держать до ' + s.holdMinutes + ' мин · ' : ''}цена ${sign(moved)}${moved.toFixed(2)}% · риск ${s.riskPercent}% · ещё ${left} мин</span>
      </div></div>`;
  }).join('');
  list.forEach(s => delete s._fresh);
}

function renderDetail() {
  const s = state.signals.get(state.selected);
  if (!s) { $('#detail').innerHTML = '<div class="empty">Выберите сигнал из списка</div>'; return; }
  const rr = Math.abs(s.takeProfit - s.entry) / Math.abs(s.entry - s.stopLoss);
  $('#detail').innerHTML = `
    <div style="margin-bottom:8px"><b>${esc(s.symbol)}</b> <span class="side ${s.side}">${s.side}</span> · уверенность <b>${s.confidence}%</b> · R:R 1:${rr.toFixed(1)} · частичная фиксация ${fmtP(s.takeProfit1)}</div>
    ${s.factors.map(f => {
      const w = Math.abs(f.score) * 50;
      const style = f.score >= 0 ? `left:50%;width:${w}%;background:var(--long)` : `right:50%;width:${w}%;background:var(--short)`;
      return `<div class="factor"><span>${esc(f.name)} <small class="muted">×${f.weight}</small></span><div class="fbar"><i style="${style}"></i></div><span class="mono small">${sign(f.score)}${f.score.toFixed(2)}</span><div class="ftext">${esc(f.text)}</div></div>`;
    }).join('')}
    <p class="muted small">Сигнал создан ${ago(s.createdAt)}. Зелёное — за рост, красное — за падение.</p>`;
}

function renderPositions() {
  const ps = state.positions || [];
  $('#pos-count').textContent = ps.length;
  if (!ps.length) { $('#positions').innerHTML = '<div class="empty">Нет открытых позиций</div>'; return; }
  $('#positions').innerHTML = ps.map(p => `
    <div class="pos ${p.side}">
      <div class="sig-top"><div><span class="sig-sym">${esc(p.symbol)}</span><span class="side ${p.side}">${p.side} ${p.leverage}x</span></div>
        <span class="pnl ${p.pnl >= 0 ? 'green' : 'red'}">${fmtUsd(p.pnl)}</span></div>
      <div class="pos-grid">
        <span><small>Вход</small>${fmtP(p.entryPrice)}</span><span><small>Сейчас</small>${fmtP(p.markPrice)}</span><span><small>Объём</small>${+p.qty.toPrecision(6)}</span>
        <span class="red"><small>Стоп</small>${fmtP(p.stopLoss)}</span><span class="green"><small>Тейк</small>${fmtP(p.takeProfit)}</span><span><small>${p.closeAt ? 'Выход через' : 'Маржа'}</small>${p.closeAt ? Math.max(0, Math.round((p.closeAt - Date.now()) / 60000)) + ' мин' : fmtUsd(p.margin)}</span>
      </div>
      <div class="sig-actions">
        <button class="btn sm short" data-close="${esc(p.id)}">Закрыть по рынку</button>
        <button class="btn sm ghost" data-be="${esc(p.id)}" title="Перенести стоп в точку входа">Стоп в б/у</button>
        <button class="btn sm ghost" data-chart="${esc(p.symbol)}">График</button>
      </div>
    </div>`).join('');
}

async function loadHistory() {
  try {
    const [h, st] = await Promise.all([api('/api/history'), api('/api/stats')]);
    const pnl = h.reduce((s, x) => s + x.pnl, 0);
    const wins = h.filter(x => x.pnl > 0).length;
    $('#stats').textContent = h.length ? `сделок ${h.length} · win ${(wins / h.length * 100).toFixed(0)}% · ${fmtUsd(pnl)}` : '';
    if (st.resolved) $('#stats').title = `Все сигналы: ${st.resolved} завершились, TP ${st.tp} / SL ${st.sl} / по времени ${st.time}, прибыльных ${st.winRate}%, в среднем ${st.expectancyR}R`;
    $('#history').innerHTML = h.length ? h.slice(0, 40).map(x => `
      <div class="row"><span><b>${esc(x.symbol)}</b> <span class="side ${x.side}">${x.side}</span> <span class="muted">${esc(x.reason || '')}</span></span>
      <span class="mono ${x.pnl >= 0 ? 'green' : 'red'}">${fmtUsd(x.pnl)}</span></div>`).join('') : '<div class="empty">Пока пусто</div>';
  } catch (e) { /* не критично */ }
}

function renderOverview() {
  const syms = state.overview.map(o => o.symbol);
  $('#symbols-list').innerHTML = syms.map(s => `<option value="${esc(s)}">`).join('');
  $('#overview').innerHTML = state.overview.map(o => `
    <div class="row click" data-chart="${esc(o.symbol)}">
      <span><b>${esc(o.symbol.replace('USDT', ''))}</b> <span class="muted">${fmtP(o.price)}</span> <span class="${o.change24h >= 0 ? 'green' : 'red'}">${sign(o.change24h)}${(o.change24h ?? 0).toFixed(1)}%</span></span>
      <span class="mono"><span class="side ${o.side}">${o.side}</span> ${o.confidence}%${o.vetoes?.length ? ' <span class="veto" title="' + esc(o.vetoes.join('; ')) + '">⚠</span>' : ''}</span>
    </div>`).join('') || '<div class="empty">Ждём анализ…</div>';
}

function renderNews(d) {
  if (d.fearGreed) $('#fg-badge').textContent = `F&G ${d.fearGreed.value}`;
  $('#news').innerHTML = (d.articles || []).slice(0, 40).map(a => {
    const t = a.sentiment > 0.1 ? 'pos' : a.sentiment < -0.1 ? 'neg' : '';
    const url = /^https?:\/\//.test(a.url) ? a.url : '#';
    return `<div class="news-item"><span class="muted">${esc(a.source)} · ${ago(a.time)}</span> <span class="tone ${t}">${t === 'pos' ? 'позитив' : t === 'neg' ? 'негатив' : 'нейтрально'}</span>
      ${a.coins?.length ? `<span class="muted">${a.coins.map(c => esc(c.replace('USDT', ''))).join(', ')}</span>` : ''}
      <a href="${esc(url)}" target="_blank" rel="noopener">${esc(a.title)}</a></div>`;
  }).join('') || '<div class="empty">Новостей нет</div>';
}

// ---------- MetaTrader 5 ----------
function renderMt5() {
  const m = state.mt5;
  if (!m) return;
  $('#mt5-dot').className = 'dot ' + (m.online ? 'ok' : m.lastReport ? 'err' : '');
  const st = $('#mt5-status');
  st.textContent = m.online ? (m.paused ? 'на паузе' : 'советник работает') : m.lastReport ? `нет связи с ${new Date(m.lastReport).toLocaleTimeString('ru-RU')}` : 'нет связи';
  st.className = 'badge ' + (m.online && !m.paused ? '' : 'test');
  $('#mt5-pause').textContent = m.paused ? 'Снять с паузы' : 'Пауза советника';
  $('#mt5-pause').className = 'btn sm ' + (m.paused ? 'long' : 'ghost');
  $('#mt5-charts').textContent = m.charts?.length ? 'графики: ' + m.charts.join(', ') : '';
  const a = m.account, cur = a?.currency || '';
  const money = x => x == null ? '—' : `${x.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${esc(cur)}`;
  if (a) $('#mt5-account').innerHTML = `
    <div style="margin-bottom:8px">Счёт <b>${esc(a.login)}</b> · ${esc(a.server)} · 1:${esc(a.leverage)} ${a.demo ? '<span class="badge test">ДЕМО</span>' : '<span class="badge live">РЕАЛЬНЫЙ</span>'}</div>
    <div class="kv"><span><small>Баланс</small>${money(a.balance)}</span><span><small>Средства</small>${money(a.equity)}</span><span><small>Свободная маржа</small>${money(a.freeMargin)}</span></div>`;

  $('#mt5-signals').innerHTML = (m.signals || []).map(sg => {
    const w = Math.min(Math.abs(sg.z) / (sg.k * 1.5), 1) * 50, hit = sg.triggered;
    const style = sg.z < 0 ? `right:50%;width:${w}%;background:var(--short)` : `left:50%;width:${w}%;background:var(--long)`;
    const mark = (sg.k / (sg.k * 1.5)) * 50;
    const label = sg.strategy || 'Разворот';
    const value = sg.strategy
      ? (sg.rangeHigh > 0 ? `${hit ? 'пробой · ' + sg.side : esc(sg.note || '')}` : esc(sg.note || ''))
      : `${sg.z >= 0 ? '+' : ''}${(+sg.z).toFixed(2)}σ${hit ? ' · ' + sg.side : ''}`;
    return `<div class="row"><b style="min-width:80px" title="${esc(label)}">${esc(sg.symbol)}<br><small class="muted">${esc(label)}</small></b>
      <div class="zbar"><i style="${style}"></i><b style="left:${50 - mark}%"></b>${sg.longOnly ? '' : `<b style="left:${50 + mark}%"></b>`}</div>
      <span class="mono ${hit ? (sg.side === 'LONG' ? 'green' : 'red') : 'muted'}">${value}</span></div>`;
  }).join('') || '<div class="empty">Нет данных. Каждый график с советником появится здесь.</div>';

  const ps = m.positions || [];
  $('#mt5-pos-count').textContent = ps.length;
  $('#mt5-positions').innerHTML = ps.map(p => `
    <div class="pos ${p.side}">
      <div class="sig-top"><div><span class="sig-sym">${esc(p.symbol)}</span><span class="side ${p.side}">${p.side} ${(+p.volume).toFixed(2)}</span>${String(p.magic) === '26121001' ? ' <span class="badge">ScalpRadar</span>' : ''}</div>
        <span class="pnl ${p.profit >= 0 ? 'green' : 'red'}">${p.profit >= 0 ? '+' : ''}${money(p.profit)}</span></div>
      <div class="pos-grid">
        <span><small>Вход</small>${esc(p.priceOpen)}</span><span><small>Сейчас</small>${esc(p.priceCurrent)}</span><span><small>Открыта</small>${new Date(p.time).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</span>
        <span class="red"><small>Стоп</small>${+p.sl ? esc(p.sl) : '—'}</span><span class="green"><small>Тейк</small>${+p.tp ? esc(p.tp) : '—'}</span><span><small>Тикет</small>${esc(p.ticket)}</span>
      </div>
      <div class="sig-actions"><button class="btn sm short" data-mt5close="${esc(p.ticket)}">Закрыть</button></div>
    </div>`).join('') || '<div class="empty">Нет открытых позиций</div>';

  const ds = m.deals || [];
  const sum = ds.reduce((t, d) => t + d.profit, 0), wins = ds.filter(d => d.profit > 0).length;
  $('#mt5-stats').textContent = ds.length ? `сделок ${ds.length} · win ${(wins / ds.length * 100).toFixed(0)}% · ${sum >= 0 ? '+' : ''}${sum.toFixed(2)} ${cur}` : '';
  $('#mt5-deals').innerHTML = ds.slice(0, 50).map(d => `
    <div class="row"><span><b>${esc(d.symbol)}</b> <span class="side ${d.side}">${d.side}</span> <span class="muted">${new Date(d.time).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span></span>
    <span class="mono ${d.profit >= 0 ? 'green' : 'red'}">${d.profit >= 0 ? '+' : ''}${d.profit.toFixed(2)}</span></div>`).join('') || '<div class="empty">Пока пусто</div>';
}

$('#mt5-pause').addEventListener('click', async () => {
  try { state.mt5 = { ...state.mt5, ...(await api('/api/mt5/pause', { method: 'POST', body: { paused: !state.mt5?.paused } })) }; renderMt5(); toast(state.mt5.paused ? 'Советник на паузе: новые сделки не открываются' : 'Советник снова торгует', 'ok'); }
  catch (e) { toast(e.message, 'err'); }
});
$('#mt5-positions').addEventListener('click', async e => {
  const t = e.target.dataset.mt5close;
  if (!t || !confirm(`Закрыть позицию MT5 #${t}?`)) return;
  e.target.disabled = true;
  try { await api('/api/mt5/close', { method: 'POST', body: { ticket: t } }); toast('Команда отправлена советнику, позиция закроется в течение нескольких секунд', 'ok'); }
  catch (err) { toast(err.message, 'err'); e.target.disabled = false; }
});

// ---------- Скальпинг ----------
const loadScalp = () => api('/api/scalp').then(d => { state.scalp = d; renderScalp(); }).catch(e => { state.scalpError = e.message; renderScalp(); });
const REASON = { TP: 'тейк', SL: 'стоп', BE: 'безубыток', 'время': 'по времени', manual: 'вручную' };
const scalpReason = h => (h.tp1Done ? 'тейк 1 → ' : '') + (REASON[h.reason] || h.reason);
function renderScalp() {
  const d = state.scalp;
  const st = $('#scalp-status');
  if (!d) { st.textContent = state.scalpError ? 'выключен' : '—'; if (state.scalpError) $('#scalp-rules').textContent = state.scalpError; return; }
  const p = d.params;
  const fresh = d.lastScan && Date.now() - d.lastScan < (p.intervalSec * 4 + 30) * 1000;
  st.textContent = d.status === 'error' ? 'ошибка' : fresh ? `радар ${new Date(d.lastScan).toLocaleTimeString('ru-RU')}` : 'ждём данные';
  st.className = 'badge ' + (d.status === 'error' || !fresh ? 'test' : '');
  $('#scalp-dot').className = 'dot ' + (d.positions.length ? 'ok' : '');
  const bo = d.mode === 'breakout' ? d.bo : null;
  const pb = d.mode === 'pullback' ? d.bo : null;
  $('#scalp-title').textContent = pb ? 'Скальпинг: лимитки на откате' : bo ? 'Скальпинг: сжатие и пробой' : 'Скальпинг: отскок после обвала';
  $('#scalp-radar-title').textContent = bo || pb ? 'Радар 5м' : 'Радар 1м';
  $('#scalp-radar-hint').textContent = pb ? 'тренд 1ч и где сейчас стоит лимитка' : bo ? 'ширина полос к суточному минимуму, сжатие — до ' + bo.squeeze + '×' : 'падение за 30 мин в сигмах, жёлтая черта — вход';
  $('#scalp-rules').innerHTML = (pb
    ? `Лонг и шорт по тренду 1ч (цена выше или ниже EMA50). После каждой 5м свечи ставится лимитка на <b>${pb.offsetAtr} ATR</b> ниже цены ` +
      `(в шорт — выше), заявка живёт ${pb.orderMinutes} мин. Стоп ${pb.stopAtr} ATR от входа, тейк ${pb.tpAtr} ATR лимиткой, выход через <b>${pb.holdMinutes} мин</b>. ` +
      `Риск ${p.riskPercent}% на сделку, до ${p.maxPositions} позиций. Только виртуальный счёт. Эксперимент: на истории 2024–2026 в среднем −0.11R на сделку, прибыльных около половины.`
    : bo
    ? `Лонг и шорт по тренду 30м (цена выше или ниже EMA50). Вход, когда 5м свеча после сжатия полос Боллинджера ` +
      `(ширина ≤ ${bo.squeeze}× суточного минимума) закрылась за пределами последнего часа. Вход лимиткой по цене закрытия, заявка живёт ${bo.orderMinutes} мин. ` +
      `Стоп за другой границей часа, ${Math.round(bo.tp1Share * 100)}% закрывается на ${bo.tp1R}R, остаток в безубыток, второй тейк ${bo.tp2R}R, выход через <b>${bo.holdMinutes} мин</b>. ` +
      `Риск ${p.riskPercent}% на сделку, до ${p.maxPositions} позиций. Только виртуальный счёт. Эксперимент: на истории 2024–2026 в среднем −0.1…−0.15R на сделку.`
    : `Покупка по рынку, если монета за ${p.lookback} мин упала сильнее <b>${p.k}σ</b> и минимум на <b>${p.minMovePct}%</b>${p.longOnly ? '' : ' (и шорт после такого же роста)'}. ` +
      `Стоп ${p.stopMult}σ, тейк ${p.tpMult}× стопа, выход через <b>${p.holdBars} мин</b>. Риск ${p.riskPercent}% на сделку, до ${p.maxPositions} позиций. ` +
      `Только виртуальный счёт. Сделок мало и они идут пачками во время обвалов: в спокойный месяц может не быть ни одной.`) +
    (d.lastError ? `<br><span class="red">${esc(d.lastError)}</span>` : '');
  const a = d.account;
  $('#scalp-account').innerHTML = `<span><small>Баланс</small>${fmtUsd(a.balance)}</span><span><small>Капитал</small>${fmtUsd(a.equity)}</span><span><small>PnL открытых</small><b class="${a.unrealisedPnl >= 0 ? 'green' : 'red'}">${fmtUsd(a.unrealisedPnl)}</b></span>`;
  const s = d.stats;
  $('#scalp-stats').innerHTML = s.trades ? `Сделок ${s.trades} · прибыльных ${s.winRate}% · в среднем ${s.avgR >= 0 ? '+' : ''}${s.avgR}R · итог <b class="${s.pnl >= 0 ? 'green' : 'red'}">${fmtUsd(s.pnl)}</b> · ${bo ? `тейк 1: ${s.tp1}, тейк 2: ${s.tp}, безубыток ${s.be}, ` : `тейк ${s.tp}, `}стоп ${s.sl}, по времени ${s.time}` : '<span class="muted">Сделок пока не было</span>';
  const auto = $('#scalp-auto');
  auto.textContent = d.autoTrade ? 'Автовход: ВКЛ' : 'Автовход: выкл';
  auto.className = 'btn sm ' + (d.autoTrade ? 'long' : 'ghost');

  const span = p.k * 1.5;
  if (pb) $('#scalp-radar').innerHTML = d.radar.slice(0, 20).map(r => `
    <div class="row"><b style="min-width:90px">${esc(r.symbol.replace('USDT', ''))}<br><small class="muted">тренд 1ч ${r.trend === 'up' ? '↑ лонг' : r.trend === 'down' ? '↓ шорт' : '—'}</small></b>
      <small class="muted">ATR ${r.atrPct != null ? r.atrPct + '%' : '—'}</small>
      <span class="mono ${r.trend === 'up' ? 'green' : r.trend === 'down' ? 'red' : 'muted'}">${r.limit != null ? fmtP(r.limit) : '—'}</span></div>`).join('') || '<div class="empty">Ждём первый проход…</div>';
  else if (bo) $('#scalp-radar').innerHTML = d.radar.slice(0, 20).map(r => `
    <div class="row"><b style="min-width:90px">${esc(r.symbol.replace('USDT', ''))}<br><small class="muted">тренд 30м ${r.trend === 'up' ? '↑ лонг' : r.trend === 'down' ? '↓ шорт' : '—'}</small></b>
      <small class="muted">час: ${fmtP(r.rangeLow)} – ${fmtP(r.rangeHigh)}</small>
      <span class="mono ${r.squeezed ? 'green' : 'muted'}">${r.ratio != null ? r.ratio.toFixed(2) + '×' : '—'}${r.squeezed ? ' сжатие' : ''}</span></div>`).join('') || '<div class="empty">Ждём первый проход…</div>';
  else $('#scalp-radar').innerHTML = d.radar.slice(0, 20).map(r => {
    const w = Math.min(Math.abs(r.z) / span, 1) * 50, hit = r.z <= -p.k && -r.move >= p.minMovePct;
    const style = r.z < 0 ? `right:50%;width:${w}%;background:var(--short)` : `left:50%;width:${w}%;background:var(--long)`;
    const mark = (p.k / span) * 50;
    return `<div class="row"><b style="min-width:90px">${esc(r.symbol.replace('USDT', ''))}<br><small class="muted">${r.move >= 0 ? '+' : ''}${r.move}% за ${p.lookback}м</small></b>
      <div class="zbar"><i style="${style}"></i><b style="left:${50 - mark}%"></b>${p.longOnly ? '' : `<b style="left:${50 + mark}%"></b>`}</div>
      <span class="mono ${hit ? 'green' : 'muted'}">${r.z >= 0 ? '+' : ''}${r.z.toFixed(1)}σ</span></div>`;
  }).join('') || '<div class="empty">Ждём первый проход…</div>';

  $('#scalp-pos-count').textContent = d.positions.length;
  $('#scalp-positions').innerHTML = d.positions.map(x => `
    <div class="pos ${x.side}">
      <div class="sig-top"><div><span class="sig-sym">${esc(x.symbol)}</span><span class="side ${x.side}">${x.side} ${x.leverage}x</span></div>
        <span class="pnl ${x.pnl >= 0 ? 'green' : 'red'}">${fmtUsd(x.pnl)}</span></div>
      <div class="pos-grid">
        <span><small>Вход</small>${fmtP(x.entryPrice)}</span><span><small>Сейчас</small>${fmtP(x.markPrice)}</span><span><small>Выход через</small>${x.closeAt ? Math.max(0, Math.round((x.closeAt - Date.now()) / 60000)) + ' мин' : '—'}</span>
        <span class="red"><small>${x.tp1Done ? 'Стоп (безубыток)' : 'Стоп'}</small>${fmtP(x.stopLoss)}</span><span class="green"><small>Тейк${x.tp1 ? ' 1 / 2' : ''}</small>${x.tp1 ? `${x.tp1Done ? '✓' : fmtP(x.tp1)} / ` : ''}${fmtP(x.takeProfit)}</span><span><small>Объём</small>${fmtUsd(x.notional)}</span>
      </div>
      <div class="sig-actions"><button class="btn sm short" data-scalpclose="${esc(x.id)}">Закрыть по рынку</button></div>
    </div>`).join('') || '<div class="empty">Нет открытых позиций</div>';

  $('#scalp-signals').innerHTML = d.signals.slice(0, 15).map(g => `
    <div class="row"><span><b>${esc(g.symbol)}</b> <span class="side ${g.side}">${g.side}</span> <span class="muted">${new Date(g.createdAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
      <br><small class="muted">${g.strategy === 'squeeze' || g.strategy === 'pullback' ? `лимитка ${fmtP(g.entry)}, стоп ${g.riskPercent}%` : `${g.movePct}% = ${Math.abs(g.z)}σ`}${g.note ? ' · ' + esc(g.note) : ''}</small></span>
      ${g.status === 'active' ? `<button class="btn sm long" data-scalpopen="${esc(g.id)}">Открыть</button>` : `<span class="muted small">${{ taken: 'открыта', order: 'лимитка стоит' }[g.status] || 'истёк'}</span>`}</div>`).join('') || '<div class="empty">Пока не было</div>';

  $('#scalp-history').innerHTML = d.history.slice(0, 50).map(h => `
    <div class="row"><span><b>${esc(h.symbol)}</b> <span class="side ${h.side}">${h.side}</span> <span class="muted">${new Date(h.closedAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · ${esc(scalpReason(h))}</span></span>
    <span class="mono ${h.pnl >= 0 ? 'green' : 'red'}">${fmtUsd(h.pnl)}</span></div>`).join('') || '<div class="empty">Пока пусто</div>';
}
$('#scalp-auto').addEventListener('click', async () => {
  try { const r = await api('/api/scalp/auto', { method: 'POST', body: { enabled: !state.scalp?.autoTrade } }); state.scalp.autoTrade = r.autoTrade; renderScalp(); toast(r.autoTrade ? 'Автовход скальпинга включён' : 'Автовход скальпинга выключен', 'ok'); }
  catch (e) { toast(e.message, 'err'); }
});
$('#scalp-reset').addEventListener('click', async () => {
  if (!confirm('Сбросить виртуальный счёт скальпинга? Журнал CSV сохранится.')) return;
  try { await api('/api/scalp/reset', { method: 'POST' }); loadScalp(); } catch (e) { toast(e.message, 'err'); }
});
document.querySelector('.scalp-view').addEventListener('click', async e => {
  const c = e.target.dataset.scalpclose, o = e.target.dataset.scalpopen;
  if (!c && !o) return;
  e.target.disabled = true;
  try {
    if (c) await api('/api/scalp/close', { method: 'POST', body: { id: c } });
    else await api('/api/scalp/open', { method: 'POST', body: { signalId: o } });
    loadScalp(); loadLab();
  } catch (err) { toast(err.message, 'err'); e.target.disabled = false; }
});

// ---------- Лаборатория ----------
const loadLab = () => api('/api/lab').then(d => { state.lab = d; renderLab(); }).catch(e => { state.labError = e.message; renderLab(); });
const LAB_REASON = h => h.reason === 'SL' && h.trailing ? 'трейлинг-стоп' : (REASON[h.reason] || h.reason);
const fmtR = x => x == null ? '—' : `${x >= 0 ? '+' : ''}${x}R`;
function renderLab() {
  const d = state.lab;
  const st = $('#lab-status');
  if (!d) { st.textContent = state.labError ? 'выключена' : '—'; if (state.labError) $('#lab-compare').innerHTML = `<div class="empty">${esc(state.labError)}</div>`; return; }
  const fresh = d.lastScan && Date.now() - d.lastScan < 3 * 60e3;
  st.textContent = d.status === 'error' ? 'ошибка' : d.loading ? `загрузка истории…` : fresh ? `расчёт ${new Date(d.lastScan).toLocaleTimeString('ru-RU')} · ${d.coins} монет` : 'ждём данные';
  st.className = 'badge ' + (d.status === 'error' || !fresh ? 'test' : '');
  $('#lab-dot').className = 'dot ' + (d.strategies.some(s => s.positions.length) ? 'ok' : '');
  if (!state.labSel || !d.strategies.some(s => s.id === state.labSel)) state.labSel = localStorage.getItem('sr_lab') || d.strategies[0]?.id;
  if (!d.strategies.some(s => s.id === state.labSel)) state.labSel = d.strategies[0]?.id;

  $('#lab-compare').innerHTML = `<div class="row muted small"><span style="flex:2">Стратегия</span><span style="flex:1">Сделок</span><span style="flex:1">Прибыльных</span><span style="flex:1">Средний R</span><span style="flex:1;text-align:right">Итог</span></div>` +
    d.strategies.map(s => `<div class="row lab-row ${s.id === state.labSel ? 'sel' : ''}" data-lab="${s.id}">
      <span style="flex:2"><b>${esc(s.name)}</b> <span class="side ${s.side}">${s.side}</span>${s.positions.length ? ` <span class="count">${s.positions.length}</span>` : ''}${s.autoTrade ? '' : ' <small class="muted">автовход выкл</small>'}</span>
      <span style="flex:1" class="mono">${s.stats.trades}</span><span style="flex:1" class="mono">${s.stats.winRate ?? '—'}${s.stats.winRate != null ? '%' : ''}</span>
      <span style="flex:1" class="mono ${s.stats.avgR > 0 ? 'green' : s.stats.avgR < 0 ? 'red' : ''}">${fmtR(s.stats.avgR)}</span>
      <span style="flex:1;text-align:right" class="mono ${s.stats.pnl > 0 ? 'green' : s.stats.pnl < 0 ? 'red' : ''}">${fmtUsd(s.stats.pnl)}</span></div>`).join('') +
    (d.lastError ? `<div class="empty red">${esc(d.lastError)}</div>` : '');
  $('#lab-tabs').innerHTML = d.strategies.map(s => `<button data-lab="${s.id}" class="${s.id === state.labSel ? 'on' : ''}">${esc(s.name)}</button>`).join('');

  const s = d.strategies.find(x => x.id === state.labSel);
  if (!s) return;
  const t = d.trail;
  $('#lab-title').textContent = s.name;
  $('#lab-side').textContent = s.side; $('#lab-side').className = 'side ' + s.side;
  $('#lab-rules').innerHTML = esc(s.rules) + (s.exit === 'trail'
    ? ` Стоп ${t.stop}σ30 от входа; когда прибыль дошла до ${t.act}σ30, стоп тянется за лучшей ценой на расстоянии ${t.trail}σ30; максимум ${t.hold / 60} ч.` : '') +
    ` Риск ${d.params.riskPercent}% на сделку, до ${d.params.maxPositions} позиций, вход по рынку сразу после закрытия минутной свечи. Только виртуальный счёт.`;
  $('#lab-history-note').textContent = 'На истории 2024–2026 (35 монет, комиссия 0.11%): ' + s.history;
  const a = s.account;
  $('#lab-account').innerHTML = `<span><small>Баланс</small>${fmtUsd(a.balance)}</span><span><small>Капитал</small>${fmtUsd(a.equity)}</span><span><small>PnL открытых</small><b class="${a.unrealisedPnl >= 0 ? 'green' : 'red'}">${fmtUsd(a.unrealisedPnl)}</b></span>`;
  const k = s.stats;
  $('#lab-stats').innerHTML = k.trades ? `Сделок ${k.trades} · прибыльных ${k.winRate}% · в среднем ${fmtR(k.avgR)} · итог <b class="${k.pnl >= 0 ? 'green' : 'red'}">${fmtUsd(k.pnl)}</b> · стоп ${k.sl}, трейлинг ${k.trail}, тейк ${k.tp}, по времени ${k.time}` : '<span class="muted">Сделок пока не было</span>';
  const auto = $('#lab-auto');
  auto.textContent = s.autoTrade ? 'Автовход: ВКЛ' : 'Автовход: выкл';
  auto.className = 'btn sm ' + (s.autoTrade ? 'long' : 'ghost');
  $('#lab-journal').dataset.journal = 'lab-' + s.id;

  $('#lab-radar-hint').textContent = `ход за 15 мин в σ и объём к обычному · рынок ${d.market15 != null ? (d.market15 >= 0 ? '+' : '') + d.market15 + 'σ' : '—'}`;
  $('#lab-radar').innerHTML = d.radar.slice(0, 20).map(r => {
    const w = Math.min(Math.abs(r.z15) / 6, 1) * 50;
    const style = r.z15 < 0 ? `right:50%;width:${w}%;background:var(--short)` : `left:50%;width:${w}%;background:var(--long)`;
    return `<div class="row"><b style="min-width:90px">${esc(r.symbol.replace('USDT', ''))}<br><small class="muted">${r.move15 >= 0 ? '+' : ''}${r.move15}% · объём ${r.vr15}×${r.hi ? ' · выше макс. 24ч' : r.lo ? ' · ниже мин. 24ч' : ''}</small></b>
      <div class="zbar"><i style="${style}"></i><b style="left:25%"></b><b style="left:75%"></b></div>
      <span class="mono ${Math.abs(r.z15) >= 3 && r.vr15 >= 8 ? 'green' : 'muted'}">${r.z15 >= 0 ? '+' : ''}${r.z15.toFixed(1)}σ</span></div>`;
  }).join('') || `<div class="empty">${d.loading ? 'Загружаем 3 суток минутных свечей…' : 'Ждём первый расчёт…'}</div>`;

  $('#lab-pos-count').textContent = s.positions.length;
  $('#lab-positions').innerHTML = s.positions.map(x => `
    <div class="pos ${x.side}">
      <div class="sig-top"><div><span class="sig-sym">${esc(x.symbol)}</span><span class="side ${x.side}">${x.side} ${x.leverage}x</span></div>
        <span class="pnl ${x.pnl >= 0 ? 'green' : 'red'}">${fmtUsd(x.pnl)}</span></div>
      <div class="pos-grid">
        <span><small>Вход</small>${fmtP(x.entryPrice)}</span><span><small>Сейчас</small>${fmtP(x.markPrice)}</span><span><small>Выход через</small>${x.closeAt ? Math.max(0, Math.round((x.closeAt - Date.now()) / 60000)) + ' мин' : '—'}</span>
        <span class="red"><small>${x.trailing ? 'Стоп (тянется)' : 'Стоп'}</small>${fmtP(x.stopLoss)}</span><span class="green"><small>${x.trail ? 'Лучшая цена' : 'Тейк'}</small>${fmtP(x.trail ? x.best : x.takeProfit)}</span><span><small>Объём</small>${fmtUsd(x.notional)}</span>
      </div>
      <div class="sig-actions"><button class="btn sm short" data-labclose="${esc(x.id)}">Закрыть по рынку</button></div>
    </div>`).join('') || '<div class="empty">Нет открытых позиций</div>';
  $('#lab-signals').innerHTML = s.signals.slice(0, 15).map(g => `
    <div class="row"><span><b>${esc(g.symbol)}</b> <span class="side ${g.side}">${g.side}</span> <span class="muted">${new Date(g.createdAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
      <br><small class="muted">${g.z15 >= 0 ? '+' : ''}${g.z15}σ за 15 мин · объём ${g.vr15}× · рынок ${g.mz15}σ · стоп ${g.riskPercent}%${g.note ? ' · ' + esc(g.note) : ''}</small></span>
      <span class="muted small">${{ taken: 'открыта', skipped: 'пропущен', signal: 'без автовхода' }[g.status] || ''}</span></div>`).join('') || '<div class="empty">Пока не было</div>';
  $('#lab-history').innerHTML = s.history_.slice(0, 50).map(h => `
    <div class="row"><span><b>${esc(h.symbol)}</b> <span class="side ${h.side}">${h.side}</span> <span class="muted">${new Date(h.closedAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · ${esc(LAB_REASON(h))}</span></span>
    <span class="mono ${h.pnl >= 0 ? 'green' : 'red'}">${fmtUsd(h.pnl)}</span></div>`).join('') || '<div class="empty">Пока пусто</div>';
}
document.querySelector('.lab-view').addEventListener('click', async e => {
  const sel = e.target.closest('[data-lab]');
  if (sel) { state.labSel = sel.dataset.lab; localStorage.setItem('sr_lab', state.labSel); renderLab(); return; }
  const c = e.target.dataset.labclose;
  if (!c) return;
  e.target.disabled = true;
  try { await api(`/api/lab/${state.labSel}/close`, { method: 'POST', body: { id: c } }); loadLab(); } catch (err) { toast(err.message, 'err'); e.target.disabled = false; }
});
$('#lab-auto').addEventListener('click', async () => {
  const s = state.lab?.strategies.find(x => x.id === state.labSel);
  if (!s) return;
  try { const r = await api(`/api/lab/${s.id}/auto`, { method: 'POST', body: { enabled: !s.autoTrade } }); s.autoTrade = r.autoTrade; renderLab(); toast(`${s.name}: автовход ${r.autoTrade ? 'включён' : 'выключен'}`, 'ok'); }
  catch (e) { toast(e.message, 'err'); }
});
$('#lab-reset').addEventListener('click', async () => {
  const s = state.lab?.strategies.find(x => x.id === state.labSel);
  if (!s || !confirm(`Сбросить виртуальный счёт «${s.name}»? Журнал CSV сохранится.`)) return;
  try { await api(`/api/lab/${s.id}/reset`, { method: 'POST' }); loadLab(); } catch (e) { toast(e.message, 'err'); }
});

function setMode(mode) {
  document.body.dataset.mode = mode;
  localStorage.setItem('sr_mode', mode);
  document.querySelectorAll('#mode-seg button').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
  if (mode === 'crypto') setTimeout(loadChart, 50);
}
$('#mode-seg').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setMode(b.dataset.mode); });

// ---------- График ----------
let chart, candleSeries, priceLines = [];
function initChart() {
  if (!window.LightweightCharts) { $('#chart').innerHTML = '<div class="empty">График недоступен без интернета</div>'; return; }
  const el = $('#chart');
  chart = LightweightCharts.createChart(el, {
    layout: { background: { type: 'solid', color: 'transparent' }, textColor: '#7d8aa0' },
    grid: { vertLines: { color: 'rgba(255,255,255,.03)' }, horzLines: { color: 'rgba(255,255,255,.03)' } },
    timeScale: { timeVisible: true, borderColor: '#222c3d' }, rightPriceScale: { borderColor: '#222c3d' },
    localization: { locale: 'ru-RU' },
  });
  candleSeries = chart.addCandlestickSeries({ upColor: '#16c784', downColor: '#ea3943', borderVisible: false, wickUpColor: '#16c784', wickDownColor: '#ea3943' });
  new ResizeObserver(([e]) => { const { width, height } = e.contentRect; if (width && height) chart.resize(width, height); }).observe(el);
}

async function loadChart() {
  $('#chart-title').textContent = state.chartSymbol;
  if (!chart) return;
  try {
    const c = await api(`/api/candles?symbol=${state.chartSymbol}&interval=${state.tf}&limit=300`);
    const tzOffset = -new Date().getTimezoneOffset() * 60; // показываем местное время
    candleSeries.setData(c.map(x => ({ ...x, time: x.time + tzOffset })));
    priceLines.forEach(l => candleSeries.removePriceLine(l));
    priceLines = [];
    const s = state.signals.get(state.selected);
    const p = state.positions.find(x => x.symbol === state.chartSymbol);
    const add = (price, color, title) => price && priceLines.push(candleSeries.createPriceLine({ price, color, lineWidth: 1, lineStyle: 2, title }));
    if (p) { add(p.entryPrice, '#3b82f6', 'вход'); add(p.stopLoss, '#ea3943', 'SL'); add(p.takeProfit, '#16c784', 'TP'); }
    else if (s && s.symbol === state.chartSymbol) { add(s.entry, '#3b82f6', 'вход'); add(s.stopLoss, '#ea3943', 'SL'); add(s.takeProfit, '#16c784', 'TP'); }
  } catch (e) { toast('График: ' + e.message, 'err'); }
}

function showChart(symbol) {
  state.chartSymbol = symbol;
  loadChart();
  $('#manual-form').symbol.value = symbol;
}

// ---------- Действия ----------
let pendingSignal = null;
function openSignalDialog(s) {
  pendingSignal = s;
  const d = $('#open-dialog'), f = $('#open-form');
  $('#open-title').textContent = `${s.side} ${s.symbol}`;
  $('#open-summary').innerHTML = `Вход ≈ ${fmtP(s.currentPrice || s.entry)}<br>Стоп ${fmtP(s.stopLoss)} · Тейк ${fmtP(s.takeProfit)}<br>Уверенность ${s.confidence}%`;
  f.riskPercent.value = state.status?.defaultRiskPercent ?? 1;
  f.leverage.value = state.status?.defaultLeverage ?? 10;
  $('#open-confirm').className = 'btn ' + (s.side === 'LONG' ? 'long' : 'short');
  const calc = () => {
    const bal = state.account?.available || 0;
    const risk = bal * f.riskPercent.value / 100;
    const notional = risk / (s.riskPercent / 100);
    const rr = Math.abs(s.takeProfit - s.entry) / Math.abs(s.entry - s.stopLoss);
    $('#open-calc').textContent = bal ? `При стопе потеряете ≈ ${fmtUsd(risk)}, при тейке получите ≈ ${fmtUsd(risk * rr)}.${s.holdMinutes ? ` Сделка закроется сама через ${s.holdMinutes} мин.` : ''} Размер позиции ≈ ${fmtUsd(Math.min(notional, bal * f.leverage.value * 0.95))}.` : '';
  };
  f.oninput = calc; calc();
  d.showModal();
}

$('#open-dialog').addEventListener('close', async () => {
  if ($('#open-dialog').returnValue !== 'ok' || !pendingSignal) return;
  const f = $('#open-form');
  try {
    await api('/api/trades', { method: 'POST', body: { signalId: pendingSignal.id, riskPercent: +f.riskPercent.value, leverage: +f.leverage.value } });
    toast(`Открыта ${pendingSignal.side} ${pendingSignal.symbol}`, 'ok');
    state.signals.delete(pendingSignal.id); renderSignals();
  } catch (e) { toast(e.message, 'err'); }
});

$('#signals').addEventListener('click', async e => {
  const card = e.target.closest('.sig');
  if (!card) return;
  const s = state.signals.get(card.dataset.id);
  const act = e.target.dataset.act;
  if (act === 'open') return openSignalDialog(s);
  if (act === 'dismiss') {
    await api(`/api/signals/${s.id}/dismiss`, { method: 'POST' }).catch(err => toast(err.message, 'err'));
    state.signals.delete(s.id); renderSignals(); return;
  }
  state.selected = s.id;
  renderSignals(); renderDetail(); showChart(s.symbol);
  if (matchMedia('(max-width: 900px)').matches) setTab('chart');
});

$('#positions').addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.chart) { showChart(b.dataset.chart); if (matchMedia('(max-width: 900px)').matches) setTab('chart'); return; }
  const p = state.positions.find(x => x.id === (b.dataset.close || b.dataset.be));
  if (!p) return;
  try {
    if (b.dataset.close) {
      if (!confirm(`Закрыть ${p.symbol} по рынку?`)) return;
      b.disabled = true;
      await api(`/api/trades/${encodeURIComponent(p.id)}/close`, { method: 'POST' });
      toast(`${p.symbol} закрыта`, 'ok'); loadHistory();
    } else {
      await api(`/api/trades/${encodeURIComponent(p.id)}`, { method: 'PATCH', body: { stopLoss: p.entryPrice } });
      toast(`${p.symbol}: стоп перенесён в безубыток`, 'ok');
    }
  } catch (err) { toast(err.message, 'err'); b.disabled = false; }
});

document.addEventListener('click', e => {
  const r = e.target.closest('#overview [data-chart]');
  if (r) { showChart(r.dataset.chart); if (matchMedia('(max-width: 900px)').matches) setTab('chart'); }
});

let manualSide = 'LONG';
$('#manual-form').addEventListener('click', e => { if (e.target.dataset.side) manualSide = e.target.dataset.side; });
$('#manual-form').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  const body = { symbol: f.symbol.value.trim().toUpperCase(), side: manualSide, riskPercent: +f.riskPercent.value, leverage: +f.leverage.value, slPercent: +f.slPercent.value, tpPercent: +f.tpPercent.value };
  if (+f.usd.value) body.usd = +f.usd.value;
  if (!body.symbol.endsWith('USDT')) body.symbol += 'USDT';
  if (!confirm(`Открыть ${body.side} ${body.symbol}?`)) return;
  try { await api('/api/trades', { method: 'POST', body }); toast(`Открыта ${body.side} ${body.symbol}`, 'ok'); showChart(body.symbol); }
  catch (err) { toast(err.message, 'err'); }
});

$('#reset-paper').addEventListener('click', async () => {
  if (!confirm('Сбросить виртуальный счёт и историю?')) return;
  await api('/api/paper/reset', { method: 'POST' }).catch(e => toast(e.message, 'err'));
  loadHistory();
});

$('#tf-seg').addEventListener('click', e => {
  const tf = e.target.dataset.tf;
  if (!tf) return;
  state.tf = tf;
  [...$('#tf-seg').children].forEach(b => b.classList.toggle('on', b.dataset.tf === tf));
  loadChart();
});

function setTab(tab) {
  document.body.dataset.tab = tab;
  document.querySelectorAll('.tabbar button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  if (tab === 'chart') setTimeout(loadChart, 50);
}
document.querySelector('.tabbar').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });

// ---------- Настройки ----------
function openSettings() {
  const f = $('#settings-form');
  f.server.value = settings.server; f.token.value = settings.token;
  $('#settings-dialog').showModal();
}
$('#settings-btn').addEventListener('click', openSettings);
$('#settings-dialog').addEventListener('close', () => {
  if ($('#settings-dialog').returnValue !== 'ok') return;
  const f = $('#settings-form');
  let server = f.server.value.trim();
  if (server && !/^https?:\/\//.test(server)) server = 'http://' + server;
  settings.save(server, f.token.value);
  location.reload();
});

// ---------- Уведомления ----------
async function notifySignal(s) {
  const text = `${s.side} ${s.symbol} · ${s.confidence}%${isNaN(s.entry) ? '' : ` · вход ${fmtP(s.entry)}`}`;
  toast('Новый сигнал: ' + text);
  if (localStorage.getItem('sr_notify') !== '1') return;
  const LN = window.Capacitor?.Plugins?.LocalNotifications;
  try {
    if (LN) await LN.schedule({ notifications: [{ id: Date.now() % 2147483647, title: 'ScalpRadar: новый сигнал', body: text }] });
    else if ('Notification' in window && Notification.permission === 'granted') new Notification('ScalpRadar: новый сигнал', { body: text, tag: s.id });
  } catch { /* ignore */ }
}
$('#notify-btn').addEventListener('click', async () => {
  const on = localStorage.getItem('sr_notify') === '1';
  if (on) { localStorage.setItem('sr_notify', '0'); toast('Уведомления выключены'); }
  else {
    const LN = window.Capacitor?.Plugins?.LocalNotifications;
    if (LN) await LN.requestPermissions().catch(() => {});
    else if ('Notification' in window) await Notification.requestPermission();
    localStorage.setItem('sr_notify', '1'); toast('Уведомления включены', 'ok');
  }
  updateNotifyBtn();
});
const updateNotifyBtn = () => { $('#notify-btn').style.opacity = localStorage.getItem('sr_notify') === '1' ? 1 : 0.45; };

// ---------- Старт ----------
async function boot() {
  setTab('signals');
  setMode(localStorage.getItem('sr_mode') || 'crypto');
  updateNotifyBtn();
  initChart();
  if (!settings.server) { openSettings(); return; }
  try {
    const [st, ov, nw] = await Promise.all([api('/api/status'), api('/api/overview'), api('/api/news')]);
    renderStatus(st); state.overview = ov; renderOverview(); renderNews(nw);
    api('/api/mt5').then(m => { state.mt5 = m; renderMt5(); }).catch(() => {});
    loadScalp(); loadLab();
  } catch (e) {
    toast('Нет связи с сервером: ' + e.message, 'err');
    if (/токен|401/i.test(e.message) || isNative) openSettings();
  }
  connectWs(); loadChart(); loadHistory();
  setInterval(renderSignals, 30000);           // обновить таймеры «ещё N мин»
  setInterval(() => { if (document.visibilityState === 'visible') { loadScalp(); loadLab(); } }, 20000);
  setInterval(() => { if (document.visibilityState === 'visible') api('/api/mt5').then(m => { state.mt5 = m; renderMt5(); }).catch(() => {}); }, 15000);
  setInterval(() => { if (document.visibilityState === 'visible') loadChart(); }, 20000);
}
boot();

if ('serviceWorker' in navigator && servedByServer) navigator.serviceWorker.register('sw.js').catch(() => {});

// Журнал всех закрытых сделок (CSV, не обрезается и не стирается при сбросе счёта)
document.querySelectorAll('.journal-link').forEach(a => a.addEventListener('click', e => {
  e.preventDefault();
  window.open(`${settings.server}/api/journal/${a.dataset.journal}.csv?token=${encodeURIComponent(settings.token)}`, '_blank');
}));
