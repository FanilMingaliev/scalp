import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = process.env.SR_DATA_DIR || path.join(ROOT, 'data'); // SR_DATA_DIR — для тестов
export const WEB_DIR = path.resolve(ROOT, '..', 'web');

// Простой парсер .env без зависимостей
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadEnvFile(path.join(ROOT, '.env'));

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const num = (k, d) => Number(env(k, d));
const bool = (k, d) => String(env(k, d)).toLowerCase() === 'true';
const list = k => String(env(k, '')).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);

fs.mkdirSync(DATA_DIR, { recursive: true });

// Токен: из .env либо сгенерированный и сохранённый в data/token.json
function resolveToken() {
  const fromEnv = env('API_TOKEN', '');
  if (fromEnv) return fromEnv;
  const f = path.join(DATA_DIR, 'token.json');
  try { return JSON.parse(fs.readFileSync(f, 'utf8')).token; } catch { /* создадим */ }
  const token = crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(f, JSON.stringify({ token }));
  return token;
}

export const config = {
  port: num('PORT', 8787),
  apiToken: resolveToken(),
  mock: process.argv.includes('--mock') || bool('MOCK', 'false'),

  tradingMode: env('TRADING_MODE', 'paper'), // paper | bybit
  bybit: {
    key: env('BYBIT_API_KEY', ''),
    secret: env('BYBIT_API_SECRET', ''),
    testnet: bool('BYBIT_TESTNET', 'true'),
  },

  universeSize: num('UNIVERSE_SIZE', 25),
  extraSymbols: list('EXTRA_SYMBOLS'),
  excludeSymbols: list('EXCLUDE_SYMBOLS'),
  scanIntervalSec: num('SCAN_INTERVAL_SEC', 30),
  strategy: env('STRATEGY', 'reversal'), // reversal | score | both
  reversalK: num('REVERSAL_K', 4),       // порог разворота в сигмах (меньше = больше сделок)
  reversalShorts: bool('REVERSAL_SHORTS', 'false'), // шорт после резкого роста (на истории 2024–2025 убыточен)
  minConfidence: num('MIN_CONFIDENCE', 40),
  signalTtlMin: num('SIGNAL_TTL_MIN', 15),

  defaultRiskPercent: num('DEFAULT_RISK_PERCENT', 1),
  defaultLeverage: num('DEFAULT_LEVERAGE', 10),
  paperStartBalance: num('PAPER_START_BALANCE', 10000),

  timeExit: bool('TIME_EXIT', 'true'),
  autoTrade: bool('AUTO_TRADE', 'false'),
  autoTradeMinConfidence: num('AUTO_TRADE_MIN_CONFIDENCE', 65),
  maxOpenPositions: num('MAX_OPEN_POSITIONS', 3),

  // Вкладка «Скальпинг»: отдельная стратегия на 1м свечах, всегда на своём виртуальном счёте
  scalp: {
    enabled: bool('SCALP_ENABLED', 'true'),
    autoTrade: bool('SCALP_AUTO_TRADE', 'true'),   // начальное значение, дальше переключается на сайте
    k: num('SCALP_K', 6),                          // порог падения за 30 минут, в сигмах
    minMovePct: num('SCALP_MIN_DROP_PCT', 3),      // и не меньше этого процента
    lookback: num('SCALP_LOOKBACK_MIN', 30),
    holdMinutes: num('SCALP_HOLD_MIN', 30),
    stopMult: num('SCALP_STOP_MULT', 2),
    tpMult: num('SCALP_TP_MULT', 1.5),
    shorts: bool('SCALP_SHORTS', 'false'),
    riskPercent: num('SCALP_RISK_PERCENT', 1),
    leverage: num('SCALP_LEVERAGE', 10),
    maxPositions: num('SCALP_MAX_POSITIONS', 5),
    intervalSec: num('SCALP_INTERVAL_SEC', 15),
    startBalance: num('SCALP_START_BALANCE', 10000),
    // Режим: reversal — отскок после обвала на 1м (по умолчанию); breakout — «сжатие и пробой» на 5м с фильтром 30м,
    // лонг и шорт, лимитный вход, 50% на первом тейке и остаток в безубыток (эксперимент, на истории в минусе);
    // pullback — «лимитки на откате по тренду»: тренд 1ч, лимитка на 3 ATR(5м) от цены, стоп 3 ATR, тейк 2 ATR, 30 мин (эксперимент, на истории −0.11R)
    mode: env('SCALP_MODE', 'reversal').toLowerCase(),
    pbOffsetAtr: num('SCALP_PB_OFFSET_ATR', 3),     // на сколько ATR(14, 5м) ниже/выше закрытия стоит лимитка
    pbStopAtr: num('SCALP_PB_STOP_ATR', 3),         // стоп от цены входа, в ATR
    pbTpAtr: num('SCALP_PB_TP_ATR', 2),             // тейк от цены входа, в ATR
    pbHoldMinutes: num('SCALP_PB_HOLD_MIN', 30),
    pbOrderMinutes: num('SCALP_PB_ORDER_MIN', 10),  // сколько живёт заявка
    boSqueeze: num('SCALP_BO_SQUEEZE', 1.1),        // сжатие: ширина полос ≤ 1.1 × минимума за сутки
    boHoldMinutes: num('SCALP_BO_HOLD_MIN', 30),
    boTp1R: num('SCALP_BO_TP1_R', 1),               // первый тейк в R (R = расстояние до стопа)
    boTp2R: num('SCALP_BO_TP2_R', 2),
    boTp1Share: num('SCALP_BO_TP1_SHARE', 0.5),     // доля позиции, которая закрывается на первом тейке
    makerFee: num('SCALP_MAKER_FEE', 0.0002),       // лимитные заявки (вход и тейки в режимах breakout и pullback)
    takerFee: num('SCALP_TAKER_FEE', 0.00055),
  },

  // Вкладка «Лаборатория»: 5 экспериментальных стратегий, у каждой свой виртуальный счёт и журнал
  lab: {
    enabled: bool('LAB_ENABLED', 'true'),
    autoTrade: bool('LAB_AUTO_TRADE', 'true'),     // начальное значение, дальше переключается на сайте для каждой стратегии
    riskPercent: num('LAB_RISK_PERCENT', 1),
    leverage: num('LAB_LEVERAGE', 10),
    maxPositions: num('LAB_MAX_POSITIONS', 10),     // на каждую стратегию
    startBalance: num('LAB_START_BALANCE', 10000),
    takerFee: num('LAB_TAKER_FEE', 0.00055),
  },

  telegram: { token: env('TELEGRAM_BOT_TOKEN', ''), chatId: env('TELEGRAM_CHAT_ID', '') },
};
