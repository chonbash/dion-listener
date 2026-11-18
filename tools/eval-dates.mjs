#!/usr/bin/env node
// Стенд точности resolveDue (src/lib/dates.mjs): набор формулировок срока и ожидаемые даты.
// База — 18.11.2026; по календарю это среда, хотя в задаче день назван вторником:
// ожидания пересчитаны по реальному календарю (сутки от начала эпохи для 18.11.2026 MSK
// дают остаток 6 при делении на 7 — та же фаза, что у 15.08.2026, а это среда).
// Запуск: node tools/eval-dates.mjs. Выход 0 — все случаи ок.
import { formatFull, resolveDue } from '../src/lib/dates.mjs';

// База — 18.11.2026 (день встречи).
const BASE = new Date(2026, 10, 18, 10, 0).getTime();

const CASES = [
  ['к пятнице', '20.11.2026'],
  ['до среды', '25.11.2026'],
  ['во вторник', '24.11.2026'],
  ['завтра утром', '19.11.2026'],
  ['сегодня', '18.11.2026'],
  ['до конца недели', '20.11.2026'],
  ['до конца месяца', '30.11.2026'],
  ['15 декабря', '15.12.2026'],
  ['3.12', '03.12.2026'],
  ['через неделю', '25.11.2026'],
  ['через два дня', '20.11.2026'],
  ['к следующей пятнице', '27.11.2026'],
  ['к следующей встрече', null],
  ['не указан', null],
];

let failed = 0;
for (const [text, expected] of CASES) {
  const found = resolveDue(text, BASE);
  const actual = found ? formatFull(found.date) : null;
  if (actual === expected) {
    console.log(`ок: «${text}» → ${actual ?? 'null'}`);
  } else {
    failed++;
    console.log(`ОШИБКА: «${text}» → ${actual ?? 'null'}, ожидалось ${expected ?? 'null'}`);
  }
}

console.log(failed ? `Итог: ${failed} ошибок из ${CASES.length}` : `Итог: все ${CASES.length} случаев ок`);
process.exitCode = failed ? 1 : 0;
