// Календарные сроки задач (src/lib/dates.mjs): относительные формулировки срока
// («к пятнице», «через два дня», «до конца месяца») → точная дата.
// Чистые функции: без ввода-вывода и без импорта других модулей.

// Границы слова для кириллицы: \b в JS работает только по ASCII и не срабатывает
// у русского текста, поэтому — lookbehind/lookahead по буквам и цифрам (флаг u).
const L = '(?<![\\p{L}\\p{N}])';
const R = '(?![\\p{L}\\p{N}])';

// Корни месяцев: индекс = номер месяца (0..11). «ма» обрабатывается отдельно (слишком короткое).
// May — «ма», а не «май»: иначе дательный падеж «к 15 маю» не ловится (stem «май» к «маю» не подходит).
const MONTH_STEMS = [
  'январ', 'феврал', 'март', 'апрел', 'ма', 'июн',
  'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр',
];

// Корни названий дней недели: индекс = ISO-день − 1 (0 = пн … 6 = вс).
const WEEKDAY_STEMS = [
  'понедельн', 'вторн', 'сред', 'четверг', 'пятниц', 'суббот', 'воскрес',
];

// Числительные словами один..десять → N (с окончаниями: «через два дня»).
const WORD_NUMBERS = [
  ['один', 1], ['одна', 1], ['одну', 1],
  ['два', 2], ['две', 2], ['двумя', 2],
  ['три', 3], ['четыре', 4], ['пять', 5], ['шесть', 6], ['семь', 7],
  ['восемь', 8], ['девять', 9], ['десять', 10],
];

// Нормализация текста срока: нижний регистр, ё → е.
function normalize(text) {
  return String(text ?? '').toLowerCase().replace(/ё/g, 'е');
}

// Полночь локального времени для epoch ms.
function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d;
}

// День недели ISO: 1 = понедельник … 7 = воскресенье.
function isoDay(d) {
  const dow = d.getDay();
  return dow === 0 ? 7 : dow;
}

// Дата с прибавкой N календарных дней (полдень как база: безопаснее для переходов DST).
function addDays(d, n) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12);
}

// Ближайший день с ISO-днем targetIso СТРОГО после base.
function nextWeekday(base, targetIso) {
  const diff = (targetIso - isoDay(base) + 7) % 7;
  return addDays(base, diff === 0 ? 7 : diff);
}

// Дата для «к/до/в <день недели>»: ближайший такой день СТРОГО после base (+7,
// если base — сам этот день). Это правило, а не ошибка: срок «до пятницы»,
// сказанный в пятницу, понимается как следующая пятница.

// exists: true, если год-месяц-день — реальная календарная дата (31.02 → false).
// Без проверки new Date перекатывает невалидную дату в соседний месяц.
function isValidDay(year, month, day) {
  if (!(day >= 1 && month >= 0 && month <= 11)) return { exists: false };
  const d = new Date(year, month, day, 12);
  return { exists: d.getMonth() === month && d.getDate() === day, date: d };
}

// Корень месяца по названию в тексте → 0..11, −1 если не найден.
function monthIndex(word) {
  for (let i = 0; i < MONTH_STEMS.length; i++) {
    const stem = MONTH_STEMS[i];
    if (stem && new RegExp(`^${stem}[\\p{L}]*$`, 'u').test(word)) return i;
  }
  // Май: stem «ма» требует гласный после себя («мая», «маю», «мае»),
  // иначе «ма…» ловит мусор («маме»).
  if (/^м[аы][яеу]$/.test(word)) return 4;
  return -1;
}

// «один..десять» словами или цифрами → N | null.
function parseCount(word) {
  if (/^\d{1,2}$/.test(word)) {
    const n = Number(word);
    return n >= 1 && n <= 10 ? n : null;
  }
  for (const [w, n] of WORD_NUMBERS) {
    if (word === w) return n;
  }
  return null;
}

// Первый по позиции день недели в тексте → {idx (0-based), pos} | null.
function weekdayWord(t) {
  let best = null;
  for (let i = 0; i < WEEKDAY_STEMS.length; i++) {
    const m = new RegExp(`${L}${WEEKDAY_STEMS[i]}[\\p{L}]*`, 'u').exec(t);
    if (m && (best === null || m.index < best.pos)) best = { idx: i, pos: m.index };
  }
  return best;
}

/**
 * Срок из текстовой формулировки → точная календарная дата.
 * @param {string} text исходная формулировка срока (task.due)
 * @param {number} baseMs день встречи (joinedAt), epoch ms; считать в локальном времени Node
 * @returns {{date: Date, approx: false} | null} null — срок не удалось свести к дате
 *   («не указан», «к следующей встрече», «скоро»…)
 */
export function resolveDue(text, baseMs) {
  const t = normalize(text);
  if (!t.trim()) return null;
  const base = Number.isFinite(baseMs) ? startOfDay(baseMs) : startOfDay(Date.now());

  // «до конца месяца», «к концу месяца» → последний день месяца base.
  // Слова между («до конца этого месяца») допускаются.
  if (/конц[ау]\s+(?:\p{L}+\s+)?месяца/u.test(t)) {
    return { date: new Date(base.getFullYear(), base.getMonth() + 1, 0, 12), approx: false };
  }

  // «до конца недели», «к концу недели» → ближайшая пятница не раньше base:
  // в пятницу — сама пятница (base), в субботу/воскресенье — сам base
  // (правила, а не ошибка: остаток недели/выходные считать некуда).
  // Слова между («до конца рабочей недели») допускаются.
  if (/конц[ау]\s+(?:\p{L}+\s+)?недели/u.test(t)) {
    const dow = isoDay(base);
    // Пятница — сама пятница; суббота/воскресенье — сам base; иначе ближайшая пятница.
    return { date: dow >= 5 ? new Date(base) : nextWeekday(base, 5), approx: false };
  }

  // «послезавтра» (проверяется раньше «завтра»: содержит его как подстроку).
  if (/послезавтра/u.test(t)) return { date: addDays(base, 2), approx: false };

  // «завтра…», «сегодня…» → base + 1 / base.
  if (/завтра/u.test(t)) return { date: addDays(base, 1), approx: false };
  if (/сегодня/u.test(t)) return { date: new Date(base), approx: false };

  // «через N дней/неделю/недели» (N цифрами или словами один..десять);
  // «через неделю/недели» без числительного = одна неделя.
  const cherez = new RegExp(
    `через\\s+(?:(${L}(?:\\d{1,2}|одн[\\p{L}]*|дв[\\p{L}]*|три|четыре|пять|шесть|семь|восемь|девять|десять)${R})\\s+)?(день|дня|дней|недел[\\p{L}]*)`,
    'u',
  ).exec(t);
  if (cherez) {
    // Числительное не распознано («через двенадцать дней») — дату дать нельзя,
    // но и остаток строки разбирать нечего: возвращаем null сразу.
    const n = cherez[1] === undefined || cherez[1] === '' ? 1 : parseCount(cherez[1]);
    if (n === null) return null;
    const days = cherez[2].startsWith('недел') ? 7 * n : n;
    return { date: addDays(base, days), approx: false };
  }

  // Явная дата.
  // ISO «2026-12-15» — год обязателен; проверяется раньше короткого формата,
  // иначе «2026-12» не матчится, а «26-12» читалось бы как день 26 месяц 12.
  const iso = new RegExp(`${L}(20\\d{2})-(\\d{1,2})-(\\d{1,2})${R}`, 'u').exec(t);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]) - 1;
    const found = isValidDay(year, month, Number(iso[3]));
    if (!found.exists) return null;
    let d = found.date;
    if (d < base) d = new Date(year + 1, month, Number(iso[3]), 12);
    return { date: d, approx: false };
  }
  // «15.12», «15.12.2026» (разделители . / -) — ближайшая такая дата не раньше base; год из текста, если есть.
  // Невалидная дата (31.02, 32.01) → null, а не перекат в соседний месяц.
  const dot = new RegExp(`${L}(\\d{1,2})[./-](\\d{1,2})(?:[./-](\\d{2,4}))?${R}`, 'u').exec(t);
  if (dot) {
    const day = Number(dot[1]);
    const month = Number(dot[2]) - 1;
    let year;
    if (dot[3] !== undefined) {
      year = Number(dot[3]);
      if (year < 100) year += 2000;
    }
    const y = year ?? base.getFullYear();
    const found = isValidDay(y, month, day);
    if (found.exists) {
      let d = found.date;
      if (year === undefined && d < base) d = new Date(base.getFullYear() + 1, month, day, 12);
      return { date: d, approx: false };
    }
  }
  // «15 декабря», «1 января» — тот же принцип; месяц названием.
  // Число и месяц в любой падежной форме: именительный («15 декабрь»… не встречается),
  // родительный («15 мая»), дательный — «к 15 маю» (корни в MONTH_STEMS покрывают и его).
  const named = new RegExp(`${L}(\\d{1,2})\\s+([\\p{L}]+)`, 'u').exec(t);
  if (named) {
    const day = Number(named[1]);
    const month = monthIndex(named[2]);
    if (month >= 0) {
      const year = new RegExp(`${L}(20\\d{2})${R}`, 'u').exec(t);
      const y = year ? Number(year[1]) : base.getFullYear();
      const found = isValidDay(y, month, day);
      if (!found.exists) return null;
      let d = found.date;
      if (!year && d < base) d = new Date(base.getFullYear() + 1, month, day, 12);
      return { date: d, approx: false };
    }
  }

  // День недели в любой форме («пятница», «к пятнице», «до среды», «в понедельник») →
  // ближайший такой день СТРОГО после base (правило, см. комментарий у nextWeekday);
  // «следующ… <день>» → на неделю позже ближайшего, но если base — сам этот день,
  // то base + 7 (nextWeekday уже перескочил на неделю, второй раз прибавлять нельзя).
  const wd = weekdayWord(t);
  if (wd) {
    let d = nextWeekday(base, wd.idx + 1);
    // «следующий/следующей/следующую… <день>» перед названием дня → плюс неделя.
    const next = new RegExp(`${L}след[\\p{L}]*${R}[^\\p{L}]+${WEEKDAY_STEMS[wd.idx]}`, 'u').exec(t);
    if (next && next.index < wd.pos && isoDay(base) !== wd.idx + 1) d = addDays(d, 7);
    return { date: d, approx: false };
  }

  // Не указано, к следующей встрече, скоро… — дату дать нельзя.
  return null;
}

// Краткий формат для Показа: «21.11 (пт)».
const SHORT_WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

export function formatShort(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(date.getDate())}.${p(date.getMonth() + 1)} (${SHORT_WEEKDAYS[date.getDay()]})`;
}

// Полный формат для Протокола: «21.11.2026».
export function formatFull(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(date.getDate())}.${p(date.getMonth() + 1)}.${date.getFullYear()}`;
}
