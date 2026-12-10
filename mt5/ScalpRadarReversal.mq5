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
#property version   "1.00"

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

CTrade   trade;
datetime g_lastBar = 0;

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
   return INIT_SUCCEEDED;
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
   Comment(StringFormat("ScalpRadar: движение за %d свечей = %.2f сигмы (порог %.1f)", InpLookback, z, InpK));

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

void OnDeinit(const int reason) { Comment(""); }
//+------------------------------------------------------------------+
