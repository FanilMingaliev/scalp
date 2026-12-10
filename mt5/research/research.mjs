// Подбор стратегии для MetaTrader на выгруженной истории M5 (см. export_mt5.py).
// Запуск:  node mt5/research/research.mjs [--train=2023,2024] [--test=2025] [--slip=0]
// Время в данных — время сервера брокера (EET, GMT+2/+3), поэтому сессии заданы в нём:
//   Азия 00:00–09:00, Лондон 10:00, Нью-Йорк (акции) 16:30, закрытие дня 23:00.
// Издержки: спред брокера из истории на свече входа + опционально проскальзывание (в пунктах).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');
const opt = Object.fromEntries(process.argv.slice(2).filter(a => a.startsWith('--')).map(a => { const [k, v] = a.slice(2).split('='); return [k, v ?? true]; }));
const TRAIN = String(opt.train || '2023,2024').split(',').map(Number);
const TEST = String(opt.test || '2025').split(',').map(Number);
const SLIP = +(opt.slip || 0);

// ---------- данные ----------
function load(sym, meta) {
  const txt = fs.readFileSync(path.join(DIR, `${sym}_M5.csv`), 'utf8').trim().split('\n').slice(1);
  const pt = meta.point;
  return txt.map(l => { const p = l.split(','); const t = +p[0]; const d = new Date(t * 1000);
    return { t, o: +p[1], h: +p[2], l: +p[3], c: +p[4], v: +p[5], spr: +p[6] * pt, y: d.getUTCFullYear(), hm: d.getUTCHours() * 60 + d.getUTCMinutes(), day: Math.floor(t / 86400), dow: d.getUTCDay() }; });
}
function aggregate(b, minutes) {
  const out = [];
  for (const x of b) { const k = Math.floor(x.t / (minutes * 60)); const l = out.at(-1);
    if (l && l.k === k) { l.h = Math.max(l.h, x.h); l.l = Math.min(l.l, x.l); l.c = x.c; l.last = x.i; }
    else out.push({ k, t: k * minutes * 60, o: x.o, h: x.h, l: x.l, c: x.c, first: x.i, last: x.i, y: x.y }); }
  return out;
}
function atrArr(b, n) { const out = new Array(b.length).fill(null); let a = null;
  for (let i = 1; i < b.length; i++) { const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    a = a == null ? tr : (a * (n - 1) + tr) / n; if (i >= n) out[i] = a; } return out; }
function smaArr(v, n) { const out = new Array(v.length).fill(null); let s = 0; for (let i = 0; i < v.length; i++) { s += v[i]; if (i >= n) s -= v[i - n]; if (i >= n - 1) out[i] = s / n; } return out; }
function rsiArr(v, n) { const out = new Array(v.length).fill(null); let g = 0, l = 0;
  for (let i = 1; i < v.length; i++) { const d = v[i] - v[i - 1]; if (i <= n) { g += Math.max(d, 0); l += Math.max(-d, 0); if (i === n) { g /= n; l /= n; out[i] = l ? 100 - 100 / (1 + g / l) : 100; } continue; }
    g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; out[i] = l ? 100 - 100 / (1 + g / l) : 100; } return out; }

// ---------- исполнение сделки по M5 ----------
// Вход по открытию свечи e; стоп/тейк проверяются по high/low; при касании обоих — худший случай.
function simulate(b, e, side, stop, target, exitIdx) {
  const dir = side === 'LONG' ? 1 : -1;
  const risk = Math.abs(b[e].o - stop);
  if (!(risk > 0)) return null;
  let exit = null, j = e;
  for (; j <= Math.min(exitIdx, b.length - 1); j++) {
    const x = b[j];
    if (dir > 0 ? x.l <= stop : x.h >= stop) { exit = stop; break; }
    if (target && (dir > 0 ? x.h >= target : x.l <= target)) { exit = target; break; }
  }
  if (exit == null) { j = Math.min(exitIdx, b.length - 1); exit = b[j].c; }
  const cost = b[e].spr + SLIP;
  const pnl = dir * (exit - b[e].o) - cost;
  return { y: b[e].y, t: b[e].t, side, r: pnl / risk, pct: pnl / b[e].o * 100, exitIdx: j };
}

// ---------- стратегии ----------
const S = {};

// 1. Разворот после резкого движения за час (как в советнике)
for (const K of [3, 3.5, 4, 4.5]) for (const both of [false, true]) {
  S[`Разворот K=${K}${both ? ' (лонг+шорт)' : ' (лонг)'}`] = b => {
    const a = atrArr(b, 48), out = [];
    for (let i = 300; i < b.length - 13; i++) {
      if (a[i] == null) continue;
      const sig = a[i] * Math.sqrt(12), z = (b[i].c - b[i - 12].c) / sig;
      const side = z <= -K ? 'LONG' : (both && z >= K ? 'SHORT' : null);
      if (!side) continue;
      const sd = 3 * a[i] * Math.sqrt(12), dir = side === 'LONG' ? 1 : -1, e = i + 1;
      const tr = simulate(b, e, side, b[e].o - dir * sd, b[e].o + dir * sd, e + 11);
      if (tr) { out.push(tr); i = tr.exitIdx; }
    }
    return out;
  };
}

// 2. Пробой азиатского диапазона на открытии Лондона
for (const tpM of [1, 2]) S[`Пробой Лондона, тейк ${tpM}×диапазон`] = b => {
  const out = []; let i = 0;
  while (i < b.length) {
    const day = b[i].day; let hi = -Infinity, lo = Infinity, j = i;
    for (; j < b.length && b[j].day === day; j++) if (b[j].hm < 9 * 60) { hi = Math.max(hi, b[j].h); lo = Math.min(lo, b[j].l); }
    const end = j;
    if (isFinite(hi) && hi > lo) {
      for (let k = i; k < end - 1; k++) {
        if (b[k].hm < 10 * 60 || b[k].hm >= 14 * 60) continue;
        const side = b[k].c > hi ? 'LONG' : b[k].c < lo ? 'SHORT' : null;
        if (!side) continue;
        const rng = hi - lo, dir = side === 'LONG' ? 1 : -1, e = k + 1;
        let exitIdx = e; while (exitIdx < end - 1 && b[exitIdx].hm < 22 * 60) exitIdx++;
        const tr = simulate(b, e, side, side === 'LONG' ? lo : hi, b[e].o + dir * rng * tpM, exitIdx);
        if (tr) out.push(tr);
        break;
      }
    }
    i = end;
  }
  return out;
};

// 3. Пробой диапазона первых 15 минут Нью-Йорка (16:30–16:45)
for (const tpM of [1, 2]) S[`Пробой открытия NY 15м, тейк ${tpM}×`] = b => {
  const out = []; let i = 0;
  while (i < b.length) {
    const day = b[i].day; let j = i, hi = -Infinity, lo = Infinity;
    for (; j < b.length && b[j].day === day; j++) if (b[j].hm >= 990 && b[j].hm < 1005) { hi = Math.max(hi, b[j].h); lo = Math.min(lo, b[j].l); }
    const end = j;
    if (isFinite(hi) && hi > lo) for (let k = i; k < end - 1; k++) {
      if (b[k].hm < 1005 || b[k].hm >= 19 * 60) continue;
      const side = b[k].c > hi ? 'LONG' : b[k].c < lo ? 'SHORT' : null;
      if (!side) continue;
      const rng = hi - lo, dir = side === 'LONG' ? 1 : -1, e = k + 1;
      let exitIdx = e; while (exitIdx < end - 1 && b[exitIdx].hm < 22 * 60 + 45) exitIdx++;
      const tr = simulate(b, e, side, side === 'LONG' ? lo : hi, b[e].o + dir * rng * tpM, exitIdx);
      if (tr) out.push(tr);
      break;
    }
    i = end;
  }
  return out;
};

// 4. RSI(2) Коннорса на H1: откат в направлении тренда (SMA200)
S['RSI(2) H1 по тренду'] = b => {
  b.forEach((x, i) => { x.i = i; });
  const h = aggregate(b, 60), cl = h.map(x => x.c), r = rsiArr(cl, 2), s200 = smaArr(cl, 200), s5 = smaArr(cl, 5), a = atrArr(h, 14), out = [];
  for (let i = 200; i < h.length - 11; i++) {
    if (s200[i] == null || a[i] == null) continue;
    const side = r[i] < 10 && cl[i] > s200[i] ? 'LONG' : r[i] > 90 && cl[i] < s200[i] ? 'SHORT' : null;
    if (!side) continue;
    let k = i + 1; while (k < i + 10 && !(side === 'LONG' ? cl[k] > s5[k] : cl[k] < s5[k])) k++;
    const e = h[i + 1].first, dir = side === 'LONG' ? 1 : -1;
    const tr = simulate(b, e, side, b[e].o - dir * 2 * a[i], null, h[k].last);
    if (tr) { out.push(tr); i = k; }
  }
  return out;
};

// 5. Дневной тренд: цена выше/ниже SMA50 дневок, держим день
S['Тренд D1 (SMA50)'] = b => {
  b.forEach((x, i) => { x.i = i; });
  const d = aggregate(b, 1440), cl = d.map(x => x.c), s = smaArr(cl, 50), a = atrArr(d, 20), out = [];
  for (let i = 50; i < d.length - 1; i++) {
    if (s[i] == null || a[i] == null) continue;
    const side = cl[i] > s[i] ? 'LONG' : 'SHORT', dir = side === 'LONG' ? 1 : -1, e = d[i + 1].first;
    const tr = simulate(b, e, side, b[e].o - dir * 2 * a[i], null, d[i + 1].last);
    if (tr) out.push(tr);
  }
  return out;
};

// 6. Ночной дрейф (индексы): покупка в 23:00 сервера, продажа в 16:30 следующего дня
S['Ночной дрейф (лонг 23:00→16:30)'] = b => {
  const out = [];
  for (let i = 0; i < b.length - 1; i++) {
    if (b[i].hm !== 22 * 60 + 55 || b[i].dow === 5) continue;
    const e = i + 1; let x = e; while (x < b.length - 1 && !(b[x].day > b[i].day && b[x].hm >= 16 * 60 + 30)) x++;
    const a = Math.abs(b[i].c) * 0.02; // стоп 2% — только для расчёта R
    const tr = simulate(b, e, 'LONG', b[e].o - a, null, x);
    if (tr) out.push(tr);
  }
  return out;
};

// 7. Внутридневной моментум (Gao и др. 2018): первые 30 мин NY → последние 30 мин сессии
S['Моментум: первые 30м NY → последний час'] = b => {
  const out = []; let i = 0;
  while (i < b.length) {
    const day = b[i].day; let j = i, o = null, c30 = null, eIdx = null, xIdx = null;
    for (; j < b.length && b[j].day === day; j++) {
      if (b[j].hm === 990) o = b[j].o;
      if (b[j].hm === 1015) c30 = b[j].c;
      if (b[j].hm === 22 * 60) eIdx = j;
      if (b[j].hm === 22 * 60 + 55) xIdx = j;
    }
    if (o && c30 && eIdx && xIdx && c30 !== o) {
      const side = c30 > o ? 'LONG' : 'SHORT', dir = side === 'LONG' ? 1 : -1;
      const tr = simulate(b, eIdx, side, b[eIdx].o - dir * Math.abs(c30 - o) * 2, null, xIdx);
      if (tr) out.push(tr);
    }
    i = j;
  }
  return out;
};

// ---------- отчёт ----------
const stat = v => { if (!v.length) return null; const sum = v.reduce((s, t) => s + t.r, 0); const w = v.filter(t => t.r > 0);
  const gp = w.reduce((s, t) => s + t.r, 0), gl = -v.filter(t => t.r <= 0).reduce((s, t) => s + t.r, 0);
  let eq = 0, pk = 0, dd = 0; for (const t of v) { eq += t.r; pk = Math.max(pk, eq); dd = Math.min(dd, eq - pk); }
  return { n: v.length, avg: sum / v.length, total: sum, win: w.length / v.length * 100, pf: gl ? gp / gl : Infinity, dd }; };
const f = s => s ? `${String(s.n).padStart(5)} сд ${s.avg.toFixed(3).padStart(7)}R PF ${s.pf.toFixed(2).padStart(5)} итог ${s.total.toFixed(1).padStart(7)}R` : '     — нет сделок —';

const meta = JSON.parse(fs.readFileSync(path.join(DIR, 'symbols.json'), 'utf8'));
console.log(`Сервер: ${meta.server}, сдвиг от UTC сейчас: ${meta.offsetHoursNow} ч. Подбор: ${TRAIN.join('+')}, проверка: ${TEST.join('+')}. Проскальзывание: ${SLIP}\n`);
const robust = [];
for (const [sym, m] of Object.entries(meta.symbols)) {
  const b = load(sym, m);
  const avgSpr = b.reduce((s, x) => s + x.spr, 0) / b.length;
  console.log(`=== ${sym}: ${b.length} свечей, средний спред ${(avgSpr / b.at(-1).c * 100).toFixed(4)}% цены`);
  for (const [name, fn] of Object.entries(S)) {
    const tr = fn(b);
    const a = stat(tr.filter(t => TRAIN.includes(t.y))), c = stat(tr.filter(t => TEST.includes(t.y)));
    const ok = a && c && a.avg > 0 && c.avg > 0 && a.n >= 30 && c.n >= 15;
    if (ok) robust.push({ sym, name, a, c });
    console.log(`  ${(ok ? '✓ ' : '  ') + name.padEnd(40)} подбор: ${f(a)} | проверка: ${f(c)}`);
  }
}
console.log('\nВ плюсе и на подборе, и на проверке (≥30 и ≥15 сделок):');
robust.sort((x, y) => y.c.avg - x.c.avg).forEach(x => console.log(`  ${x.sym.padEnd(8)} ${x.name.padEnd(40)} подбор ${x.a.avg.toFixed(3)}R (${x.a.n}) · проверка ${x.c.avg.toFixed(3)}R (${x.c.n}), PF ${x.c.pf.toFixed(2)}`));
if (!robust.length) console.log('  ничего');
console.log(`\nПроверено комбинаций: ${Object.keys(S).length * Object.keys(meta.symbols).length}. Чем больше вариантов перебрано, тем выше шанс случайной удачи: смотрите на стабильность, а не на лучший результат.`);
