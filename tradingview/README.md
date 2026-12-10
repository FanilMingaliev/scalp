# ScalpRadar для TradingView

`scalpradar_reversal.pine` — стратегия на Pine Script с той же логикой «покупка после резкого падения».

1. Откройте график монеты на таймфрейме **5m** (например BYBIT:SOLUSDT.P).
2. Внизу **Pine Editor** → вставьте код → **Add to chart**.
3. Вкладка **Strategy Tester** покажет сделки и результат на истории, с комиссией 0.055% на сторону.
4. Уведомления: **Alert** → условие «ScalpRadar Reversal» → «alert() function calls only». TradingView пришлёт пуш на телефон или в Telegram через webhook.

Учтите, что глубина истории на 5m зависит от тарифа TradingView. Полноценная проверка за 2 года есть в сервере: `npm run backtest`.
