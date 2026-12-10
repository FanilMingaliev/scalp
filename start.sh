#!/usr/bin/env bash
cd "$(dirname "$0")/server" || exit 1
command -v node >/dev/null || { echo "Установите Node.js 20+"; exit 1; }
[ -d node_modules ] || npm install
[ -f .env ] || cp .env.example .env
exec node src/server.js "$@"
