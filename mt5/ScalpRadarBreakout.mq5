//+------------------------------------------------------------------+
//| ScalpRadarBreakout.mq5                                           |
//| Советник MT5: пробой утреннего диапазона, одна сделка в день.    |
//|                                                                  |
//| Режимы (время — время сервера брокера, EET GMT+2/+3):            |
//|  • NY ORB  — диапазон 16:30–16:45 (первые 15 минут Нью-Йорка),   |
//|              вход 16:45–19:00, выход до 22:45. Для DE40/US500.   |
//|  • London  — азиатский диапазон 00:00–09:00, вход 10:00–14:00,   |
//|              выход до 22:00. Для EURUSD.                          |
//|  • Свои    — время из параметров ниже.                           |
//|                                                                  |
//| Правило: первая закрытая свеча M5 в окне входа, закрывшаяся выше |
//| максимума диапазона -> BUY, ниже минимума -> SELL. Стоп — другая |
//| граница диапазона, тейк = TpRange x ширина диапазона от входа.   |
//| Не больше одной сделки в день на инструмент; всё закрывается в   |
//| время выхода.                                                     |
//|                                                                  |
//| Та же логика, что в mt5/research/research.mjs. Проверяйте в      |
//| Тестере («Каждый тик на основе реальных тиков») перед реалом.    |
//+------------------------------------------------------------------+
#property copyright "ScalpRadar"
#property version   "1.02"

#include <Trade/Trade.mqh>

enum ENUM_BO_MODE
  {
   BO_NY_ORB = 0,   // NY ORB: 16:30–16:45, вход до 19:00, выход 22:45
   BO_LONDON = 1,   // Лондон: Азия 00:00–09:00, вход 10:00–14:00, выход 22:00
   BO_CUSTOM = 2    // Своё время (параметры ниже)
  };

input group "Стратегия"
input ENUM_BO_MODE InpMode       = BO_NY_ORB; // Режим
input double       InpTpRange    = 1.0;       // Тейк, в ширинах диапазона (0 = без тейка)
input bool         InpAllowLong  = true;      // Разрешить покупки
input bool         InpAllowShort = true;      // Разрешить продажи

input group "Своё время (только для режима «Своё»), ЧЧ:ММ сервера"
input string       InpRangeStart = "16:30";   // Начало диапазона
input string       InpRangeEnd   = "16:45";   // Конец диапазона
input string       InpEntryStart = "16:45";   // Начало окна входа
input string       InpEntryEnd   = "19:00";   // Конец окна входа
input string       InpExitTime   = "22:45";   // Время выхода

input group "Риск"
input double       InpRiskPercent = 1.0;      // Риск на сделку, % от средств
input double       InpFixedLots   = 0.0;      // Фиксированный лот (0 = считать по риску)
input double       InpMinLotRisk  = 0.0;      // Если расчётный лот меньше минимального: брать минимальный, пока риск не больше этого % (0 = пропускать)
input int          InpMaxSpread   = 0;        // Макс. спред в пунктах (0 = не проверять)
input ulong        InpMagic       = 26121002; // Magic number

input group "Связь с сайтом ScalpRadar"
input bool         InpReport      = true;                    // Отправлять данные на сайт
input string       InpServerUrl   = "http://127.0.0.1:8787"; // Адрес сервера (разрешите в WebRequest)
input string       InpToken       = "";                      // Токен (не нужен, если сервер на этом же ПК)
input int          InpReportSec   = 5;                       // Период отправки, секунд

CTrade   trade;
datetime g_lastBar   = 0;
int      g_tradedDay = -1;     // день (номер дня от 1970), в который уже была сделка
bool     g_paused    = false;
bool     g_warned    = false;
int      g_rs, g_re, g_es, g_ee, g_ex;   // минуты от полуночи
double   g_hi = 0, g_lo = 0;             // диапазон текущего дня (0 = ещё нет)
double   g_lastPrice = 0;

int ParseHm(const string s)
  {
   string p[];
   if(StringSplit(s, ':', p) != 2) return -1;
   return (int)StringToInteger(p[0]) * 60 + (int)StringToInteger(p[1]);
  }

int DayOf(const datetime t) { return (int)(t / 86400); }
int HmOf(const datetime t)  { return (int)((t % 86400) / 60); }

string ModeName()
  {
   if(InpMode == BO_NY_ORB) return "NY ORB";
   if(InpMode == BO_LONDON) return "Лондон";
   return "Пробой";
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
      if(tickSize <= 0 || tickValue <= 0 || stopDist <= 0) return 0;
      double lossPerLot = stopDist / tickSize * tickValue;
      lots = AccountInfoDouble(ACCOUNT_EQUITY) * InpRiskPercent / 100.0 / lossPerLot;
     }
   lots = MathFloor(lots / step) * step;
   if(lots < vmin && InpFixedLots <= 0 && InpMinLotRisk > 0)
     {
      double tickSize  = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
      double tickValue = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE_LOSS);
      if(tickValue <= 0) tickValue = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE);
      double riskPct = stopDist / tickSize * tickValue * vmin / AccountInfoDouble(ACCOUNT_EQUITY) * 100.0;
      if(riskPct <= InpMinLotRisk) { PrintFormat("ScalpRadar: минимальный лот, риск %.1f%%", riskPct); return vmin; }
     }
   if(lots < vmin) return 0;
   return MathMin(lots, vmax);
  }

int OnInit()
  {
   if(InpMode == BO_NY_ORB)      { g_rs = 990; g_re = 1005; g_es = 1005; g_ee = 1140; g_ex = 1365; }
   else if(InpMode == BO_LONDON) { g_rs = 0;   g_re = 540;  g_es = 600;  g_ee = 840;  g_ex = 1320; }
   else
     {
      g_rs = ParseHm(InpRangeStart); g_re = ParseHm(InpRangeEnd);
      g_es = ParseHm(InpEntryStart); g_ee = ParseHm(InpEntryEnd); g_ex = ParseHm(InpExitTime);
      if(g_rs < 0 || g_re <= g_rs || g_es < g_re || g_ee <= g_es || g_ex <= g_ee)
        { Print("ScalpRadar: неверное время, нужно ЧЧ:ММ и диапазон < вход < выход"); return INIT_PARAMETERS_INCORRECT; }
     }
   if(PeriodSeconds(PERIOD_M5) <= 0) return INIT_FAILED;
   trade.SetExpertMagicNumber(InpMagic);
   trade.SetDeviationInPoints(50);
   if(InpReport && !MQLInfoInteger(MQL_TESTER)) EventSetTimer(MathMax(1, InpReportSec));
   return INIT_SUCCEEDED;
  }

//--- диапазон дня по свечам M5 с временем [g_rs, g_re)
bool DayRange(const datetime dayStart, double &hi, double &lo)
  {
   MqlRates r[];
   int n = CopyRates(_Symbol, PERIOD_M5, dayStart + g_rs * 60, dayStart + g_re * 60 - 1, r);
   if(n <= 0) return false;
   hi = -DBL_MAX; lo = DBL_MAX;
   for(int i = 0; i < n; i++)
     {
      int hm = HmOf(r[i].time);
      if(hm < g_rs || hm >= g_re || DayOf(r[i].time) != DayOf(dayStart)) continue;
      hi = MathMax(hi, r[i].high); lo = MathMin(lo, r[i].low);
     }
   return hi > lo && hi > -DBL_MAX;
  }

//--- был ли пробой на закрытых свечах окна входа до свечи lastBar
bool EarlierBreakToday(const datetime dayStart, const datetime lastBar)
  {
   datetime from = dayStart + g_es * 60;
   if(lastBar <= from) return false;
   MqlRates r[];
   int n = CopyRates(_Symbol, PERIOD_M5, from, lastBar - 1, r);
   for(int i = 0; i < n; i++)
      if(r[i].time < lastBar && (r[i].close > g_hi || r[i].close < g_lo)) return true;
   return false;
  }

//--- ---------- Связь с сайтом (тот же формат, что у ScalpRadarReversal) ----------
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
   // Положение цены относительно диапазона: -1 = нижняя граница, +1 = верхняя; за ±1 — пробой.
   double price = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double z = 0;
   bool haveRange = g_hi > g_lo;
   if(haveRange && price > 0) z = (price - (g_hi + g_lo) / 2) / ((g_hi - g_lo) / 2);
   int hm = HmOf(TimeCurrent());
   bool inWindow = hm >= g_es && hm < g_ee && g_tradedDay != DayOf(TimeCurrent());
   bool hit = haveRange && inWindow && ((z > 1 && InpAllowLong) || (z < -1 && InpAllowShort));
   string note = !haveRange ? "диапазон ещё не сформирован" :
                 g_tradedDay == DayOf(TimeCurrent()) ? "сделка сегодня уже была" :
                 inWindow ? "ждём пробой" : "вне окна входа";
   int dg = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);

   string body = StringFormat("{\"chart\":%s,\"account\":{\"login\":%I64d,\"server\":%s,\"currency\":%s,\"balance\":%s,\"equity\":%s,\"margin\":%s,\"freeMargin\":%s,\"leverage\":%I64d,\"demo\":%s},"
                              "\"signal\":{\"symbol\":%s,\"strategy\":%s,\"z\":%s,\"k\":1,\"side\":%s,\"triggered\":%s,\"longOnly\":%s,\"rangeHigh\":%s,\"rangeLow\":%s,\"note\":%s},\"positions\":%s,\"deals\":%s}",
                              J(_Symbol), AccountInfoInteger(ACCOUNT_LOGIN), J(AccountInfoString(ACCOUNT_SERVER)), J(AccountInfoString(ACCOUNT_CURRENCY)),
                              D(AccountInfoDouble(ACCOUNT_BALANCE), 2), D(AccountInfoDouble(ACCOUNT_EQUITY), 2), D(AccountInfoDouble(ACCOUNT_MARGIN), 2),
                              D(AccountInfoDouble(ACCOUNT_MARGIN_FREE), 2), AccountInfoInteger(ACCOUNT_LEVERAGE),
                              AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_REAL ? "false" : "true",
                              J(_Symbol), J(ModeName()), D(z, 2), J(z >= 0 ? "LONG" : "SHORT"), hit ? "true" : "false",
                              InpAllowShort ? "false" : "true", D(g_hi, dg), D(g_lo, dg), J(note), PositionsJson(), DealsJson());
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
   int pos = 0;
   while((pos = StringFind(resp, "\"ticket\":", pos)) >= 0)
     {
      pos += 9;
      int end = pos;
      while(end < StringLen(resp) && StringGetCharacter(resp, end) >= '0' && StringGetCharacter(resp, end) <= '9') end++;
      ulong ticket = (ulong)StringToInteger(StringSubstr(resp, pos, end - pos));
      // команду получает тот советник, который первым отчитался, поэтому закрываем любую позицию счёта
      if(ticket > 0 && PositionSelectByTicket(ticket))
        {
         if(trade.PositionClose(ticket)) Print("ScalpRadar: позиция ", ticket, " закрыта с сайта");
         else Print("ScalpRadar: не удалось закрыть ", ticket, ": ", trade.ResultRetcodeDescription());
        }
     }
  }

void OnTick()
  {
   //--- выход по времени проверяем на каждом тике
   ulong ticket;
   datetime now = TimeCurrent();
   if(HasPosition(ticket))
     {
      datetime opened = (datetime)PositionGetInteger(POSITION_TIME);
      if(HmOf(now) >= g_ex || DayOf(now) != DayOf(opened))
        {
         if(trade.PositionClose(ticket)) Print("ScalpRadar: выход по времени, тикет ", ticket);
         else Print("ScalpRadar: не удалось закрыть: ", trade.ResultRetcodeDescription());
        }
     }

   datetime bar = iTime(_Symbol, PERIOD_M5, 0);
   if(bar == 0 || bar == g_lastBar) return;
   g_lastBar = bar;

   MqlRates last[];
   if(CopyRates(_Symbol, PERIOD_M5, 1, 1, last) != 1) return;
   datetime t = last[0].time;
   int hm = HmOf(t), day = DayOf(t);
   datetime dayStart = (datetime)((long)day * 86400);

   // диапазон дня
   if(hm >= g_re) { if(!DayRange(dayStart, g_hi, g_lo)) { g_hi = 0; g_lo = 0; } }
   else           { g_hi = 0; g_lo = 0; }

   string state = g_hi > g_lo ? StringFormat("диапазон %s–%s", DoubleToString(g_lo, _Digits), DoubleToString(g_hi, _Digits)) : "диапазон ещё не сформирован";
   Comment(StringFormat("ScalpRadar %s: %s%s%s", ModeName(), state, g_tradedDay == day ? " · сделка сегодня была" : "", g_paused ? " — ПАУЗА с сайта" : ""));

   if(hm < g_es || hm >= g_ee) return;              // вне окна входа
   if(g_tradedDay == day || !(g_hi > g_lo)) return; // одна попытка в день
   if(HasPosition(ticket)) return;

   // после перезапуска советника: если пробой сегодня уже был на более ранней свече, день пропускаем
   if(EarlierBreakToday(dayStart, t)) { g_tradedDay = day; return; }

   bool buy  = last[0].close > g_hi;
   bool sell = last[0].close < g_lo;
   if(!buy && !sell) return;
   g_tradedDay = day;                               // первый пробой дня — единственный, как в исследовании
   if((buy && !InpAllowLong) || (sell && !InpAllowShort)) return;
   if(g_paused) { Print("ScalpRadar: пробой пропущен, советник на паузе"); return; }
   if(InpMaxSpread > 0 && SymbolInfoInteger(_Symbol, SYMBOL_SPREAD) > InpMaxSpread)
     { Print("ScalpRadar: пробой пропущен, спред слишком большой"); return; }

   double rng = g_hi - g_lo;
   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   if(buy)
     {
      double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
      double sl = NormalizeDouble(g_lo, digits);
      double tp = InpTpRange > 0 ? NormalizeDouble(ask + rng * InpTpRange, digits) : 0;
      double lots = LotsForRisk(ask - sl);
      if(lots <= 0) { Print("ScalpRadar: объём меньше минимального, пробой пропущен"); return; }
      if(trade.Buy(lots, _Symbol, 0, sl, tp, "SR " + ModeName()))
         PrintFormat("ScalpRadar: BUY %.2f лот, пробой %s, SL %.*f, TP %.*f", lots, DoubleToString(g_hi, digits), digits, sl, digits, tp);
      else Print("ScalpRadar: ошибка BUY: ", trade.ResultRetcodeDescription());
     }
   else
     {
      double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
      double sl = NormalizeDouble(g_hi, digits);
      double tp = InpTpRange > 0 ? NormalizeDouble(bid - rng * InpTpRange, digits) : 0;
      double lots = LotsForRisk(sl - bid);
      if(lots <= 0) { Print("ScalpRadar: объём меньше минимального, пробой пропущен"); return; }
      if(trade.Sell(lots, _Symbol, 0, sl, tp, "SR " + ModeName()))
         PrintFormat("ScalpRadar: SELL %.2f лот, пробой %s, SL %.*f, TP %.*f", lots, DoubleToString(g_lo, digits), digits, sl, digits, tp);
      else Print("ScalpRadar: ошибка SELL: ", trade.ResultRetcodeDescription());
     }
  }

void OnDeinit(const int reason) { EventKillTimer(); Comment(""); }
//+------------------------------------------------------------------+
