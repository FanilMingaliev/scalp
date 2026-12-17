import crypto from 'node:crypto';

// Клиент Bybit API v5 (USDT-перпетуалы, category=linear).
// Публичные методы — без ключей; приватные подписываются HMAC-SHA256.
export class BybitClient {
  constructor({ key = '', secret = '', testnet = false, recvWindow = 5000 } = {}) {
    this.key = key;
    this.secret = secret;
    this.recvWindow = recvWindow;
    this.base = testnet ? 'https://api-testnet.bybit.com' : 'https://api.bybit.com';
    this.timeOffset = 0;
  }

  get hasKeys() { return Boolean(this.key && this.secret); }

  async _fetch(url, opts = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch(url, { ...opts, signal: ctrl.signal });
      const text = await res.text();
      let json;
      try { json = JSON.parse(text); } catch { throw new Error(`Bybit HTTP ${res.status}: ${text.slice(0, 200)}`); }
      if (json.retCode !== 0) {
        const err = new Error(`Bybit: ${json.retMsg} (код ${json.retCode})`);
        err.retCode = json.retCode;
        throw err;
      }
      return json.result;
    } finally {
      clearTimeout(t);
    }
  }

  publicGet(path, params = {}) {
    const qs = new URLSearchParams(params).toString();
    return this._fetch(`${this.base}${path}${qs ? '?' + qs : ''}`);
  }

  _sign(payload) {
    const ts = String(Date.now() + this.timeOffset);
    const sign = crypto.createHmac('sha256', this.secret).update(ts + this.key + this.recvWindow + payload).digest('hex');
    return {
      'X-BAPI-API-KEY': this.key,
      'X-BAPI-TIMESTAMP': ts,
      'X-BAPI-RECV-WINDOW': String(this.recvWindow),
      'X-BAPI-SIGN': sign,
    };
  }

  async syncTime() {
    try {
      const r = await this.publicGet('/v5/market/time');
      this.timeOffset = Math.round(Number(r.timeNano) / 1e6) - Date.now();
    } catch { /* не критично */ }
  }

  privateGet(path, params = {}) {
    if (!this.hasKeys) throw new Error('Не заданы BYBIT_API_KEY / BYBIT_API_SECRET');
    const qs = new URLSearchParams(params).toString();
    return this._fetch(`${this.base}${path}${qs ? '?' + qs : ''}`, { headers: this._sign(qs) });
  }

  privatePost(path, body = {}) {
    if (!this.hasKeys) throw new Error('Не заданы BYBIT_API_KEY / BYBIT_API_SECRET');
    const payload = JSON.stringify(body);
    return this._fetch(`${this.base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this._sign(payload) },
      body: payload,
    });
  }

  // ---------- Рыночные данные ----------
  async tickers() {
    const r = await this.publicGet('/v5/market/tickers', { category: 'linear' });
    return r.list.map(t => ({
      symbol: t.symbol,
      price: +t.lastPrice,
      change24h: +t.price24hPcnt * 100,
      turnover24h: +t.turnover24h,
      volume24h: +t.volume24h,
      fundingRate: +t.fundingRate,
      openInterest: +t.openInterest,
      high24h: +t.highPrice24h,
      low24h: +t.lowPrice24h,
    }));
  }

  // interval: '1','3','5','15','60'...; возвращает свечи от старых к новым
  // end — время последней свечи в мс (для загрузки истории глубже 1000 свечей)
  async klines(symbol, interval, limit = 200, end = null) {
    const r = await this.publicGet('/v5/market/kline', { category: 'linear', symbol, interval, limit, ...(end ? { end } : {}) });
    return r.list.reverse().map(k => ({
      time: Math.floor(+k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5],
    }));
  }

  async orderbook(symbol, limit = 50) {
    const r = await this.publicGet('/v5/market/orderbook', { category: 'linear', symbol, limit });
    return { bids: r.b.map(([p, q]) => [+p, +q]), asks: r.a.map(([p, q]) => [+p, +q]) };
  }

  async openInterest(symbol, intervalTime = '5min', limit = 12) {
    const r = await this.publicGet('/v5/market/open-interest', { category: 'linear', symbol, intervalTime, limit });
    return r.list.reverse().map(x => ({ time: +x.timestamp, value: +x.openInterest }));
  }

  async instrument(symbol) {
    const r = await this.publicGet('/v5/market/instruments-info', { category: 'linear', symbol });
    const i = r.list[0];
    if (!i) throw new Error(`Инструмент ${symbol} не найден`);
    return {
      symbol,
      tickSize: +i.priceFilter.tickSize,
      qtyStep: +i.lotSizeFilter.qtyStep,
      minQty: +i.lotSizeFilter.minOrderQty,
      maxQty: +i.lotSizeFilter.maxMktOrderQty || +i.lotSizeFilter.maxOrderQty,
      minNotional: +(i.lotSizeFilter.minNotionalValue || 0),
      maxLeverage: +i.leverageFilter.maxLeverage,
    };
  }

  // ---------- Торговля ----------
  async walletBalance() {
    const r = await this.privateGet('/v5/account/wallet-balance', { accountType: 'UNIFIED' });
    const acc = r.list[0] || {};
    return {
      equity: +acc.totalEquity || 0,
      available: +acc.totalAvailableBalance || 0,
      unrealisedPnl: +acc.totalPerpUPL || 0,
    };
  }

  async positions() {
    const r = await this.privateGet('/v5/position/list', { category: 'linear', settleCoin: 'USDT' });
    return r.list.filter(p => +p.size > 0).map(p => ({
      symbol: p.symbol,
      side: p.side === 'Buy' ? 'LONG' : 'SHORT',
      size: +p.size,
      entryPrice: +p.avgPrice,
      markPrice: +p.markPrice,
      leverage: +p.leverage,
      unrealisedPnl: +p.unrealisedPnl,
      takeProfit: +p.takeProfit || null,
      stopLoss: +p.stopLoss || null,
      positionValue: +p.positionValue,
      createdTime: +p.createdTime,
    }));
  }

  async setLeverage(symbol, leverage) {
    try {
      await this.privatePost('/v5/position/set-leverage', {
        category: 'linear', symbol, buyLeverage: String(leverage), sellLeverage: String(leverage),
      });
    } catch (e) {
      if (e.retCode !== 110043) throw e; // 110043 = плечо уже такое
    }
  }

  async marketOrder({ symbol, side, qty, takeProfit, stopLoss, reduceOnly = false }) {
    const body = {
      category: 'linear', symbol, side, orderType: 'Market', qty: String(qty), positionIdx: 0,
      reduceOnly,
    };
    if (takeProfit) body.takeProfit = String(takeProfit);
    if (stopLoss) body.stopLoss = String(stopLoss);
    if (takeProfit || stopLoss) body.tpslMode = 'Full';
    return this.privatePost('/v5/order/create', body);
  }

  async closePosition(symbol) {
    const pos = (await this.positions()).find(p => p.symbol === symbol);
    if (!pos) throw new Error(`Открытой позиции по ${symbol} нет`);
    return this.marketOrder({ symbol, side: pos.side === 'LONG' ? 'Sell' : 'Buy', qty: pos.size, reduceOnly: true });
  }

  async closedPnl(limit = 50) {
    const r = await this.privateGet('/v5/position/closed-pnl', { category: 'linear', limit });
    return r.list.map(x => ({
      symbol: x.symbol,
      side: x.side === 'Sell' ? 'LONG' : 'SHORT', // закрывающая сторона противоположна позиции
      qty: +x.qty,
      entryPrice: +x.avgEntryPrice,
      exitPrice: +x.avgExitPrice,
      pnl: +x.closedPnl,
      closedAt: +x.updatedTime,
    }));
  }
}

export const roundStep = (x, step) => {
  const decimals = Math.max(0, -Math.floor(Math.log10(step)));
  return Number((Math.floor(x / step + 1e-9) * step).toFixed(decimals));
};
export const roundTick = (x, tick) => {
  const decimals = Math.max(0, -Math.floor(Math.log10(tick)));
  return Number((Math.round(x / tick) * tick).toFixed(decimals));
};
