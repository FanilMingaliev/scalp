// Синтетический рынок для запуска без интернета/Bybit (флаг --mock).
// Те же методы, что и у BybitClient для публичных данных.
const BASE = {
  BTCUSDT: 97000, ETHUSDT: 3600, SOLUSDT: 210, XRPUSDT: 2.3, DOGEUSDT: 0.38, BNBUSDT: 700,
  ADAUSDT: 1.0, LINKUSDT: 24, AVAXUSDT: 45, SUIUSDT: 4.2, TONUSDT: 6.1, LTCUSDT: 120,
};

function rnd(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

export class MockMarket {
  constructor() {
    this.series = {};
    const now = Math.floor(Date.now() / 60000) * 60;
    Object.entries(BASE).forEach(([sym, p], idx) => {
      const r = rnd(idx * 7919 + 13);
      const candles = [];
      let price = p, drift = 0;
      for (let i = 3000; i > 0; i--) {
        if (r() < 0.02) drift = (r() - 0.5) * 0.0012; // смена режима (тренд/флет)
        const vol = p * 0.0012;
        const open = price;
        const close = open * (1 + drift) + (r() - 0.5) * vol;
        const high = Math.max(open, close) + r() * vol * 0.6;
        const low = Math.min(open, close) - r() * vol * 0.6;
        candles.push({ time: now - i * 60, open, high, low, close, volume: 50 + r() * 100 * (1 + Math.abs(drift) * 800) });
        price = close;
      }
      this.series[sym] = { candles, r, drift: 0, oi: 1e6 };
    });
    this.timer = setInterval(() => this.tick(), 2000);
    this.timer.unref?.();
  }

  // Каждые 2с двигаем последнюю свечу, каждую минуту — новая свеча
  tick() {
    const nowMin = Math.floor(Date.now() / 60000) * 60;
    for (const s of Object.values(this.series)) {
      const c = s.candles;
      let lastC = c[c.length - 1];
      if (lastC.time < nowMin) {
        if (s.r() < 0.05) s.drift = (s.r() - 0.5) * 0.002;
        lastC = { time: nowMin, open: lastC.close, high: lastC.close, low: lastC.close, close: lastC.close, volume: 0 };
        c.push(lastC);
        if (c.length > 4000) c.shift();
      }
      const p = lastC.close * (1 + s.drift / 30 + (s.r() - 0.5) * 0.0006);
      lastC.close = p;
      lastC.high = Math.max(lastC.high, p);
      lastC.low = Math.min(lastC.low, p);
      lastC.volume += s.r() * 10;
      s.oi *= 1 + (s.r() - 0.5) * 0.002 + s.drift;
    }
  }

  async tickers() {
    return Object.entries(this.series).map(([symbol, s]) => {
      const c = s.candles;
      const p = c[c.length - 1].close;
      const p24 = c[Math.max(0, c.length - 1440)].open;
      return {
        symbol, price: p, change24h: ((p - p24) / p24) * 100, turnover24h: p * 1e6 * (1 + s.r()),
        volume24h: 1e6, fundingRate: (s.r() - 0.5) * 0.0008, openInterest: s.oi, high24h: p * 1.03, low24h: p * 0.97,
      };
    });
  }

  async klines(symbol, interval, limit = 200, end = null) {
    const s = this.series[symbol];
    if (!s) throw new Error('mock: нет символа ' + symbol);
    const m = Number(interval);
    const out = [];
    for (const c of s.candles) {
      const t = Math.floor(c.time / (m * 60)) * m * 60;
      const lastC = out[out.length - 1];
      if (lastC && lastC.time === t) {
        lastC.high = Math.max(lastC.high, c.high); lastC.low = Math.min(lastC.low, c.low);
        lastC.close = c.close; lastC.volume += c.volume;
      } else out.push({ ...c, time: t });
    }
    const upto = end ? out.filter(c => c.time * 1000 <= end) : out;
    return upto.slice(-limit);
  }

  async orderbook(symbol) {
    const s = this.series[symbol];
    const p = s.candles[s.candles.length - 1].close;
    const skew = 1 + s.drift * 300;
    const bids = [], asks = [];
    for (let i = 1; i <= 50; i++) {
      bids.push([p * (1 - i * 0.0001), (1 + s.r()) * skew]);
      asks.push([p * (1 + i * 0.0001), (1 + s.r()) / skew]);
    }
    return { bids, asks };
  }

  async openInterest(symbol, _i, limit = 12) {
    const s = this.series[symbol];
    const out = [];
    let v = s.oi;
    for (let i = 0; i < limit; i++) { out.unshift({ time: Date.now() - i * 300000, value: v }); v /= 1 + s.drift * 2; }
    return out;
  }

  async instrument(symbol) {
    const p = this.series[symbol].candles.at(-1).close;
    const tick = p > 1000 ? 0.1 : p > 10 ? 0.01 : 0.0001;
    const step = p > 1000 ? 0.001 : p > 10 ? 0.1 : 1;
    return { symbol, tickSize: tick, qtyStep: step, minQty: step, maxQty: 1e9, minNotional: 5, maxLeverage: 50 };
  }
}
