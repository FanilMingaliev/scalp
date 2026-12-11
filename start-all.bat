@echo off
chcp 65001 >nul
rem Запуск всего: сервер ScalpRadar (крипта + сайт) и MetaTrader 5 с профилем ScalpRadar (5 советников).
rem Можно запускать повторно: если сервер или MT5 уже работают, второй экземпляр не открывается.
set "MT5=C:\Program Files\MetaTrader 5\terminal64.exe"

netstat -ano | findstr ":8787 " | findstr LISTENING >nul
if errorlevel 1 (
  echo Запускаю сервер ScalpRadar...
  start "ScalpRadar" cmd /c ""%~dp0start.bat""
) else (
  echo Сервер ScalpRadar уже работает.
)

tasklist /fi "imagename eq terminal64.exe" | findstr /i terminal64.exe >nul
if errorlevel 1 (
  if exist "%MT5%" (
    echo Запускаю MetaTrader 5 с профилем ScalpRadar...
    start "" "%MT5%" /profile:ScalpRadar
  ) else (
    echo MetaTrader 5 не найден: %MT5%
  )
) else (
  echo MetaTrader 5 уже запущен.
)

echo.
echo Сайт: http://localhost:8787
echo В MT5 проверьте, что кнопка «Алго-торговля» зелёная.
timeout /t 8 >nul
start "" http://localhost:8787
