"""Выгрузка истории M5 из запущенного терминала MetaTrader 5 в CSV для исследования стратегий.

Запуск (MT5 должен быть открыт и залогинен):
    pip install MetaTrader5
    python mt5/research/export_mt5.py --from 2023-01-01 --to 2025-12-31

Файлы: mt5/research/data/<SYMBOL>_M5.csv (time,open,high,low,close,tick_volume,spread)
и mt5/research/data/symbols.json (point, digits, contract size, server time offset).
Время в файлах — время сервера брокера (для MetaQuotes-Demo это EET, GMT+2/+3).
"""
import argparse, json, os, time
from datetime import datetime, timezone
import MetaTrader5 as mt5

DEFAULT = ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF", "EURJPY", "XAUUSD", "XAGUSD",
           "US500", "US30", "NAS100", "USTEC", "SP500", "DE40", "GER40", "UK100", "BTCUSD", "ETHUSD"]

p = argparse.ArgumentParser()
p.add_argument("--from", dest="start", default="2023-01-01")
p.add_argument("--to", dest="end", default="2025-12-31")
p.add_argument("--symbols", default=",".join(DEFAULT))
a = p.parse_args()

if not mt5.initialize():
    raise SystemExit(f"MT5 не запущен или недоступен: {mt5.last_error()}")
out = os.path.join(os.path.dirname(__file__), "data")
os.makedirs(out, exist_ok=True)
start = datetime.fromisoformat(a.start).replace(tzinfo=timezone.utc)
end = datetime.fromisoformat(a.end).replace(tzinfo=timezone.utc)

# Сдвиг времени сервера относительно UTC (по последнему тику EURUSD)
mt5.symbol_select("EURUSD", True)
time.sleep(1)
tick = mt5.symbol_info_tick("EURUSD")
offset_h = round((tick.time - time.time()) / 3600) if tick else None

meta = {"server": mt5.account_info().server, "offsetHoursNow": offset_h, "symbols": {}}
for s in [x.strip() for x in a.symbols.split(",") if x.strip()]:
    info = mt5.symbol_info(s)
    if info is None:
        print(f"{s}: нет у брокера, пропускаю"); continue
    mt5.symbol_select(s, True)
    rows = []
    # Качаем кусками по 3 месяца, чтобы терминал успел подгрузить историю
    t0 = start
    while t0 < end:
        t1 = min(end, datetime(t0.year + (t0.month + 2) // 12, (t0.month + 2) % 12 + 1, 1, tzinfo=timezone.utc))
        r = None
        for _ in range(5):
            r = mt5.copy_rates_range(s, mt5.TIMEFRAME_M5, t0, t1)
            if r is not None and len(r): break
            time.sleep(2)
        if r is not None: rows.extend(r)
        t0 = t1
    if not rows:
        print(f"{s}: истории нет ({mt5.last_error()})"); continue
    with open(os.path.join(out, f"{s}_M5.csv"), "w") as f:
        f.write("time,open,high,low,close,tick_volume,spread\n")
        last = 0
        for x in rows:
            if x["time"] <= last: continue
            last = x["time"]
            f.write(f'{x["time"]},{x["open"]},{x["high"]},{x["low"]},{x["close"]},{x["tick_volume"]},{x["spread"]}\n')
    meta["symbols"][s] = {"point": info.point, "digits": info.digits, "contractSize": info.trade_contract_size,
                          "first": int(rows[0]["time"]), "last": int(rows[-1]["time"]), "bars": len(rows)}
    print(f"{s}: {len(rows)} свечей, {datetime.utcfromtimestamp(rows[0]['time']):%Y-%m-%d} … {datetime.utcfromtimestamp(rows[-1]['time']):%Y-%m-%d}")

json.dump(meta, open(os.path.join(out, "symbols.json"), "w"), indent=1)
mt5.shutdown()
print("Готово:", out)
