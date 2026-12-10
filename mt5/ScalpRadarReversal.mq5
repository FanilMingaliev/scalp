//+------------------------------------------------------------------+
//| ScalpRadarReversal.mq5                                           |
//| Советник MT5: покупка после резкого падения (та же логика, что   |
//| стратегия reversal в сервере ScalpRadar).                        |
//|                                                                  |
//| Правило (на закрытии каждой свечи рабочего таймфрейма, по        |
//| умолчанию M5):                                                   |
//|   sigma = ATR(48, Уайлдер) * sqrt(Lookback)                      |
//|   z     = (Close[1] - Close[1+Lookback]) / sigma                 |
//|   z <= -K  -> BUY;  z >= K -> SELL (только если LongOnly=false)  |
//|   стоп = StopMult * ATR * sqrt(HoldBars), тейк = TpMult * стоп   |
//|   выход по времени через HoldBars свечей                         |
//|                                                                  |
//| Проверяйте в Тестере стратегий ("Каждый тик на основе реальных   |
//| тиков") на нужном инструменте до запуска на реальном счёте.      |
//+------------------------------------------------------------------+
#property copyright "ScalpRadar"
#property version   "1.10"

#include <Trade/Trade.mqh>

input group "Сигнал"
input ENUM_TIMEFRAMES InpTimeframe   = PERIOD_M5; // Таймфрейм расчёта
input int             InpLookback    = 12;        // Окно движения, свечей (12 x M5 = 1 час)
input double          InpK           = 4.0;       // Порог, сигм
input int             InpAtrPeriod   = 48;        // Период ATR
input bool            InpLongOnly    = true;      // Только покупки (шорты на истории крипты убыточны)

input group "Выход"
input double          InpStopMult    = 3.0;       // Стоп, в ожидаемых ходах за время удержания
input double          InpTpMult      = 1.0;       // Тейк, в стопах (1.0 = 1:1)
input int             InpHoldBars    = 12;        // Выход по времени, свечей

input group "Риск"
input double          InpRiskPercent = 1.0;       // Риск на сделку, % от средств
input double          InpFixedLots   = 0.0;       // Фиксированный лот (0 = считать по риску)
input int             InpMaxSpread   = 0;         // Макс. спред в пунктах (0 = не проверять)
input ulong           InpMagic       = 26121001;  // Magic number

input group "Связь с сайтом ScalpRadar"
input bool            InpReport      = true;                    // Отправлять данные на сайт
input string          InpServerUrl   = "http://127.0.0.1:8787"; // Адрес сервера (добавьте его в Сервис → Настройки → Советники → WebRequest)
input string          InpToken       = "";                      // Токен (не нужен, если сервер на этом же ПК)
input int             InpReportSec   = 5;                       // Период отправки, секунд

CTrade   trade;
datetime g_lastBar = 0;
double   g_lastZ   = 0;
bool     g_paused  = false;   // пауза с сайта: новые сделки не открываются
bool     g_warned  = false;

//--- ATR по Уайлдеру (как в сервере и в TradingView ta.atr)
bool WilderAtr(const MqlRates &r[], const int n, const int period, double &atrOut)
  {
   // r[] упорядочен как серия: r[0] — текущая, r[1] — последняя закрытая
   if(n < period * 4) return false;
   int start = n - 2;               // самая старая доступная свеча
   double a = 0;
   for(int i = start; i > start - period; i--)
      a += MathMax(r[i].high, r[i+1].close) - MathMin(r[i].low, r[i+1].close);
   a /= period;
   for(int i = start - period; i >= 1; i--)
     {
      double tr = MathMax(r[i].high, r[i+1].close) - MathMin(r[i].low, r[i+1].close);
      a = (a * (period - 1) + tr) / period;
     }
   atrOut = a;
   return true;
  }

bool HasPosition(ulong &ticket)
  {
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong t = PositionGetTicket(i);
      if(t == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) == _Symbol && PositionGetInteger(POSITION_MAGIC) == (long)InpMagic)
        { ticket = t; return true; }
     }
   return false;
  }

double LotsForRisk(const double stopDist)
  {
   double step = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
   double vmin = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double vmax = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
   double lots = InpFixedLots;
   if(lots <= 0)
     {
      double tickSize  = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
      double tickValue = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE_LOSS);
      if(tickValue <= 0) tickValue = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE);
      if(tickSize <= 0 || tickValue <= 0) return 0;
      double lossPerLot = stopDist / tickSize * tickValue;
      lots = AccountInfoDouble(ACCOUNT_EQUITY) * InpRiskPercent / 100.0 / lossPerLot;
     }
   lots = MathFloor(lots / step) * step;
   if(lots < vmin) return 0;
   return MathMin(lots, vmax);
  }

int OnInit()
  {
   trade.SetExpertMagicNumber(InpMagic);
   trade.SetDeviationInPoints(50);
   if(InpReport && !MQLInfoInteger(MQL_TESTER)) EventSetTimer(MathMax(1, InpReportSec));
   return INIT_SUCCEEDED;
  }

//--- ---------- Связь с сайтом ----------
string J(const string s) { string r = s; StringReplace(r, "\\", "\\\\"); StringReplace(r, "\"", "\\\""); return "\"" + r + "\""; }
string D(const double v, const int d = 5) { return DoubleToString(v, d); }

string PositionsJson()
  {
   string out = "[";
   for(int i = 0; i < PositionsTotal(); i++)
     {
      ulong t = PositionGetTicket(i);
      if(t == 0) continue;
      string sym = PositionGetString(POSITION_SYMBOL);
      int dg = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
      if(StringLen(out) > 1) out += ",";
      out += StringFormat("{\"ticket\":%I64u,\"symbol\":%s,\"side\":%s,\"volume\":%s,\"priceOpen\":%s,\"priceCurrent\":%s,\"sl\":%s,\"tp\":%s,\"profit\":%s,\"time\":%I64d,\"magic\":%I64d}",
                          t, J(sym), J(PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY ? "LONG" : "SHORT"),
                          D(PositionGetDouble(POSITION_VOLUME), 2), D(PositionGetDouble(POSITION_PRICE_OPEN), dg),
                          D(PositionGetDouble(POSITION_PRICE_CURRENT), dg), D(PositionGetDouble(POSITION_SL), dg),
                          D(PositionGetDouble(POSITION_TP), dg), D(PositionGetDouble(POSITION_PROFIT), 2),
                          (long)PositionGetInteger(POSITION_TIME) * 1000, PositionGetInteger(POSITION_MAGIC));
     }
   return out + "]";
  }

string DealsJson()
  {
   string out = "[";
   if(!HistorySelect(TimeCurrent() - 7 * 86400, TimeCurrent() + 3600)) return "[]";
   int n = HistoryDealsTotal(), cnt = 0;
   for(int i = n - 1; i >= 0 && cnt < 30; i--)
     {
      ulong t = HistoryDealGetTicket(i);
      if(t == 0 || HistoryDealGetInteger(t, DEAL_ENTRY) != DEAL_ENTRY_OUT) continue;
      string sym = HistoryDealGetString(t, DEAL_SYMBOL);
      double pnl = HistoryDealGetDouble(t, DEAL_PROFIT) + HistoryDealGetDouble(t, DEAL_COMMISSION) + HistoryDealGetDouble(t, DEAL_SWAP);
      if(cnt > 0) out += ",";
      out += StringFormat("{\"ticket\":%I64u,\"symbol\":%s,\"side\":%s,\"volume\":%s,\"price\":%s,\"profit\":%s,\"time\":%I64d,\"magic\":%I64d}",
                          t, J(sym), J(HistoryDealGetInteger(t, DEAL_TYPE) == DEAL_TYPE_SELL ? "LONG" : "SHORT"),
                          D(HistoryDealGetDouble(t, DEAL_VOLUME), 2), D(HistoryDealGetDouble(t, DEAL_PRICE), (int)SymbolInfoInteger(sym, SYMBOL_DIGITS)),
                          D(pnl, 2), (long)HistoryDealGetInteger(t, DEAL_TIME) * 1000, HistoryDealGetInteger(t, DEAL_MAGIC));
      cnt++;
     }
   return out + "]";
  }

void OnTimer()
  {
   string body = StringFormat("{\"chart\":%s,\"account\":{\"login\":%I64d,\"server\":%s,\"currency\":%s,\"balance\":%s,\"equity\":%s,\"margin\":%s,\"freeMargin\":%s,\"leverage\":%I64d,\"demo\":%s},"
                              "\"signal\":{\"symbol\":%s,\"z\":%s,\"k\":%s,\"side\":%s,\"triggered\":%s,\"longOnly\":%s},\"positions\":%s,\"deals\":%s}",
                              J(_Symbol), AccountInfoInteger(ACCOUNT_LOGIN), J(AccountInfoString(ACCOUNT_SERVER)), J(AccountInfoString(ACCOUNT_CURRENCY)),
                              D(AccountInfoDouble(ACCOUNT_BALANCE), 2), D(AccountInfoDouble(ACCOUNT_EQUITY), 2), D(AccountInfoDouble(ACCOUNT_MARGIN), 2),
                              D(AccountInfoDouble(ACCOUNT_MARGIN_FREE), 2), AccountInfoInteger(ACCOUNT_LEVERAGE),
                              AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_REAL ? "false" : "true",
                              J(_Symbol), D(g_lastZ, 2), D(InpK, 1), J(g_lastZ < 0 ? "LONG" : "SHORT"),
                              (g_lastZ <= -InpK || (g_lastZ >= InpK && !InpLongOnly)) ? "true" : "false",
                              InpLongOnly ? "true" : "false", PositionsJson(), DealsJson());
   char data[], result[];
   string resHeaders;
   int len = StringToCharArray(body, data, 0, WHOLE_ARRAY, CP_UTF8) - 1;
   ArrayResize(data, len);
   string headers = "Content-Type: application/json\r\n";
   if(InpToken != "") headers += "Authorization: Bearer " + InpToken + "\r\n";
   ResetLastError();
   int code = WebRequest("POST", InpServerUrl + "/api/mt5/report", headers, 3000, data, result, resHeaders);
   if(code == -1)
     {
      if(!g_warned) Print("ScalpRadar: нет связи с сайтом (ошибка ", GetLastError(), "). Добавьте ", InpServerUrl,
                          " в Сервис → Настройки → Советники → «Разрешить WebRequest» и запустите сервер.");
      g_warned = true;
      return;
     }
   g_warned = false;
   string resp = CharArrayToString(result, 0, WHOLE_ARRAY, CP_UTF8);
   g_paused = StringFind(resp, "\"paused\":true") >= 0;
   // команды вида {"id":1,"action":"close","ticket":123}
   int pos = 0;
   while((pos = StringFind(resp, "\"ticket\":", pos)) >= 0)
     {
      pos += 9;
      int end = pos;
      while(end < StringLen(resp) && StringGetCharacter(resp, end) >= '0' && StringGetCharacter(resp, end) <= '9') end++;
      ulong ticket = (ulong)StringToInteger(StringSubstr(resp, pos, end - pos));
      if(ticket > 0 && PositionSelectByTicket(ticket))
        {
         if(trade.PositionClose(ticket)) Print("ScalpRadar: позиция ", ticket, " закрыта с сайта");
         else Print("ScalpRadar: не удалось закрыть ", ticket, ": ", trade.ResultRetcodeDescription());
        }
     }
  }

void OnTick()
  {
   datetime bar = iTime(_Symbol, InpTimeframe, 0);
   if(bar == 0 || bar == g_lastBar) return;   // работаем один раз на новой свече
   g_lastBar = bar;

   //--- выход по времени
   ulong ticket;
   if(HasPosition(ticket))
     {
      datetime opened = (datetime)PositionGetInteger(POSITION_TIME);
      int held = iBarShift(_Symbol, InpTimeframe, opened);
      if(held >= InpHoldBars)
        {
         if(trade.PositionClose(ticket)) Print("ScalpRadar: выход по времени, тикет ", ticket);
         else Print("ScalpRadar: не удалось закрыть: ", trade.ResultRetcodeDescription());
        }
      return;                                  // одна позиция на инструмент
     }

   //--- данные
   int need = InpAtrPeriod * 10 + InpLookback + 5;
   MqlRates r[];
   ArraySetAsSeries(r, true);
   int n = CopyRates(_Symbol, InpTimeframe, 0, need, r);
   if(n < need) return;

   double atr;
   if(!WilderAtr(r, n, InpAtrPeriod, atr) || atr <= 0) return;
   double sigma = atr * MathSqrt((double)InpLookback);
   double z = (r[1].close - r[1 + InpLookback].close) / sigma;
   g_lastZ = z;
   Comment(StringFormat("ScalpRadar: движение за %d свечей = %.2f сигмы (порог %.1f)%s", InpLookback, z, InpK, g_paused ? " — ПАУЗА с сайта" : ""));
   if(g_paused) return;

   bool buy  = z <= -InpK;
   bool sell = z >= InpK && !InpLongOnly;
   if(!buy && !sell) return;

   if(InpMaxSpread > 0 && SymbolInfoInteger(_Symbol, SYMBOL_SPREAD) > InpMaxSpread)
     { Print("ScalpRadar: сигнал пропущен, спред слишком большой"); return; }

   double stopDist = InpStopMult * atr * MathSqrt((double)InpHoldBars);
   double lots = LotsForRisk(stopDist);
   if(lots <= 0) { Print("ScalpRadar: объём меньше минимального, сигнал пропущен"); return; }

   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   if(buy)
     {
      double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
      double sl = NormalizeDouble(ask - stopDist, digits);
      double tp = NormalizeDouble(ask + stopDist * InpTpMult, digits);
      if(trade.Buy(lots, _Symbol, 0, sl, tp, StringFormat("SR rev z=%.1f", z)))
         PrintFormat("ScalpRadar: BUY %.2f лот, z=%.2f, SL %.*f, TP %.*f", lots, z, digits, sl, digits, tp);
      else Print("ScalpRadar: ошибка BUY: ", trade.ResultRetcodeDescription());
     }
   else
     {
      double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
      double sl = NormalizeDouble(bid + stopDist, digits);
      double tp = NormalizeDouble(bid - stopDist * InpTpMult, digits);
      if(trade.Sell(lots, _Symbol, 0, sl, tp, StringFormat("SR rev z=%.1f", z)))
         PrintFormat("ScalpRadar: SELL %.2f лот, z=%.2f, SL %.*f, TP %.*f", lots, z, digits, sl, digits, tp);
      else Print("ScalpRadar: ошибка SELL: ", trade.ResultRetcodeDescription());
     }
  }

void OnDeinit(const int reason) { EventKillTimer(); Comment(""); }
//+------------------------------------------------------------------+
