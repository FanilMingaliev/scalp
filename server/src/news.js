// Новости и настроение рынка: RSS крипто-СМИ + CryptoCompare + индекс страха/жадности.
// Тональность считается словарём ключевых слов (без внешних ИИ-сервисов).

const RSS_FEEDS = [
  { source: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { source: 'Cointelegraph', url: 'https://cointelegraph.com/rss' },
  { source: 'Decrypt', url: 'https://decrypt.co/feed' },
  { source: 'The Block', url: 'https://www.theblock.co/rss.xml' },
];

// Вес слова: >0 бычье, <0 медвежье
const LEXICON = {
  // бычьи
  surge: 2, surges: 2, soar: 2, soars: 2, rally: 2, rallies: 2, breakout: 2, 'all-time high': 3, ath: 2,
  bullish: 2, gain: 1, gains: 1, jumps: 1.5, jump: 1.5, rises: 1, rise: 1, climbs: 1, record: 1,
  approval: 2, approved: 2, approves: 2, etf: 0.5, inflow: 1.5, inflows: 1.5, adoption: 1.5, partnership: 1,
  upgrade: 1, launch: 0.5, launches: 0.5, accumulate: 1.5, accumulation: 1.5, buy: 0.5, buys: 1, reserve: 1,
  'rate cut': 2, 'rate cuts': 2, recover: 1, recovers: 1, rebound: 1.5, rebounds: 1.5, listing: 1, lists: 0.5,
  // медвежьи
  crash: -3, crashes: -3, plunge: -2.5, plunges: -2.5, dump: -2, dumps: -2, tumble: -2, tumbles: -2,
  bearish: -2, drop: -1.5, drops: -1.5, falls: -1.5, fall: -1, slides: -1.5, sink: -1.5, sinks: -1.5,
  hack: -3, hacked: -3, exploit: -3, exploited: -3, stolen: -2.5, breach: -2.5, scam: -2, fraud: -2.5,
  lawsuit: -2, sues: -2, sued: -2, sec: -0.5, ban: -2.5, bans: -2.5, banned: -2.5, crackdown: -2,
  liquidation: -1.5, liquidations: -1.5, outflow: -1.5, outflows: -1.5, delist: -2.5, delisting: -2.5,
  'rate hike': -2, inflation: -0.5, recession: -2, bankruptcy: -3, insolvent: -3, selloff: -2, 'sell-off': -2,
  fear: -1, warning: -1, risk: -0.5, investigation: -1.5, charges: -1.5, arrested: -1.5,
};

// Привязка новостей к монетам
const COIN_ALIASES = {
  BTCUSDT: ['bitcoin', 'btc'], ETHUSDT: ['ethereum', 'ether', 'eth'], SOLUSDT: ['solana', 'sol'],
  XRPUSDT: ['xrp', 'ripple'], DOGEUSDT: ['dogecoin', 'doge'], BNBUSDT: ['bnb', 'binance coin'],
  ADAUSDT: ['cardano', 'ada'], LINKUSDT: ['chainlink', 'link'], AVAXUSDT: ['avalanche', 'avax'],
  SUIUSDT: ['sui'], TONUSDT: ['toncoin', 'ton'], LTCUSDT: ['litecoin', 'ltc'], DOTUSDT: ['polkadot', 'dot'],
  TRXUSDT: ['tron', 'trx'], SHIBUSDT: ['shiba', 'shib'], PEPEUSDT: ['pepe'], NEARUSDT: ['near protocol'],
  APTUSDT: ['aptos', 'apt'], ARBUSDT: ['arbitrum', 'arb'], OPUSDT: ['optimism'], WIFUSDT: ['dogwifhat', 'wif'],
};
const MARKET_WIDE = ['crypto', 'market', 'fed', 'sec', 'etf', 'stablecoin', 'regulation', 'trump', 'tariff', 'powell'];

export function scoreText(text) {
  const t = ' ' + text.toLowerCase().replace(/[^a-z0-9\- ]/g, ' ') + ' ';
  let s = 0;
  const hits = [];
  for (const [w, v] of Object.entries(LEXICON)) {
    if (t.includes(' ' + w + ' ')) { s += v; hits.push(w); }
  }
  return { score: Math.max(-1, Math.min(1, s / 4)), hits };
}

export function coinsFor(text) {
  const t = ' ' + text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ') + ' ';
  const coins = Object.entries(COIN_ALIASES).filter(([, al]) => al.some(a => t.includes(' ' + a + ' '))).map(([c]) => c);
  const wide = MARKET_WIDE.some(w => t.includes(' ' + w + ' '));
  return { coins, marketWide: wide || coins.length === 0 };
}

function parseRss(xml, source) {
  const items = [];
  const re = /<item[\s>][\s\S]*?<\/item>/g;
  const pick = (block, tag) => {
    const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
    return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, '').trim() : '';
  };
  for (const block of xml.match(re) || []) {
    const title = pick(block, 'title');
    if (!title) continue;
    const date = Date.parse(pick(block, 'pubDate')) || Date.now();
    items.push({ title: decode(title), url: pick(block, 'link'), source, time: date, body: decode(pick(block, 'description')).slice(0, 400) });
  }
  return items;
}

const decode = s => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#039;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#8217;/g, "'");

async function get(url, asJson = false) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 ScalpRadar' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return asJson ? r.json() : r.text();
  } finally { clearTimeout(t); }
}

export class NewsEngine {
  constructor({ mock = false, log = console } = {}) {
    this.mock = mock;
    this.log = log;
    this.articles = [];
    this.fearGreed = null; // { value: 0..100, label }
    this.lastUpdate = 0;
  }

  async refresh() {
    if (this.mock) return this._mockRefresh();
    const results = await Promise.allSettled([
      ...RSS_FEEDS.map(f => get(f.url).then(x => parseRss(x, f.source))),
      get('https://min-api.cryptocompare.com/data/v2/news/?lang=EN', true).then(j =>
        (j.Data || []).map(a => ({ title: a.title, url: a.url, source: a.source_info?.name || a.source, time: a.published_on * 1000, body: (a.body || '').slice(0, 400) }))),
    ]);
    const all = results.filter(r => r.status === 'fulfilled').flatMap(r => r.value);
    const failed = results.filter(r => r.status === 'rejected').length;
    if (failed === results.length) this.log.warn?.('[news] все источники новостей недоступны');

    const seen = new Set();
    const dayAgo = Date.now() - 24 * 3600e3;
    this.articles = all
      .filter(a => a.time > dayAgo)
      .filter(a => { const k = a.title.toLowerCase().slice(0, 60); if (seen.has(k)) return false; seen.add(k); return true; })
      .map(a => this._enrich(a))
      .sort((a, b) => b.time - a.time)
      .slice(0, 150);

    try {
      const fg = await get('https://api.alternative.me/fng/?limit=1', true);
      const d = fg.data?.[0];
      if (d) this.fearGreed = { value: +d.value, label: d.value_classification };
    } catch { /* необязательно */ }
    this.lastUpdate = Date.now();
  }

  _enrich(a) {
    const text = `${a.title}. ${a.body || ''}`;
    const { score, hits } = scoreText(a.title + ' ' + a.title + ' ' + (a.body || '')); // заголовок важнее
    const { coins, marketWide } = coinsFor(text);
    return { ...a, sentiment: score, keywords: hits.slice(0, 5), coins, marketWide };
  }

  // Взвешенное настроение по монете: свежие новости весят больше (полураспад 3 часа)
  sentimentFor(symbol) {
    const now = Date.now();
    let sum = 0, w = 0, count = 0;
    const top = [];
    for (const a of this.articles) {
      const rel = a.coins.includes(symbol) ? 1 : a.marketWide ? 0.35 : 0;
      if (!rel || a.sentiment === 0) continue;
      const ageH = (now - a.time) / 3600e3;
      const weight = rel * Math.pow(0.5, ageH / 3);
      sum += a.sentiment * weight; w += weight; count++;
      if (a.coins.includes(symbol) && top.length < 3) top.push(a);
    }
    const score = w > 0 ? sum / Math.max(w, 1) : 0; // при малом числе новостей не раздуваем
    // Свежая сильно негативная новость по монете (взлом, делистинг) — блок на лонги
    const shock = this.articles.find(a => a.coins.includes(symbol) && a.sentiment <= -0.6 && now - a.time < 2 * 3600e3);
    return { score: Math.max(-1, Math.min(1, score)), count, top, shock: shock || null };
  }

  globalSentiment() {
    return this.sentimentFor('__MARKET__');
  }

  _mockRefresh() {
    const samples = [
      ['Bitcoin surges as ETF inflows hit record', ['BTCUSDT']],
      ['Ethereum upgrade approved, ETH rallies', ['ETHUSDT']],
      ['Solana DEX exploited, millions stolen', ['SOLUSDT']],
      ['Crypto market sees liquidations as Fed warning spooks traders', []],
      ['XRP jumps after partnership announcement', ['XRPUSDT']],
      ['Dogecoin falls as whales dump', ['DOGEUSDT']],
    ];
    const now = Date.now();
    this.articles = samples.map(([title], i) => this._enrich({ title, url: '#', source: 'Mock News', time: now - i * 40 * 60e3, body: '' }));
    this.fearGreed = { value: 55, label: 'Greed' };
    this.lastUpdate = now;
  }
}
