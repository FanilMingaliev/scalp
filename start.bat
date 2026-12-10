@echo off
chcp 65001 >nul
title ScalpRadar
cd /d "%~dp0server"
where node >nul 2>nul || (echo Установите Node.js 20+ с https://nodejs.org & pause & exit /b 1)
if not exist node_modules (echo Установка зависимостей... & call npm install)
if not exist .env (copy .env.example .env >nul & echo Создан server\.env - при необходимости отредактируйте настройки.)
node src/server.js %*
pause
