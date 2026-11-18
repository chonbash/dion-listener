// Календарные сроки задач (src/lib/dates.mjs): относительные формулировки срока
// («к пятнице», «через два дня», «до конца месяца») → точная дата.
// Чистые функции: без ввода-вывода и без импорта других модулей.

// Границы слова для кириллицы: \b в JS работает только по ASCII и не срабатывает
// у русского текста, поэтому — lookbehind/lookahead по буквам и цифрам (флаг u).
const L = '(?<![\\p{L}\\p{N}])';
const R = '(?![\\p{L}\\p{N}])';

// Корни месяцев: индекс = номер месяца (0..11). «ма» обрабатывается отдельно (слишком короткое).
const MONTH_STEMS = [
  'январ', 'феврал', 'март', 'апрел', null, 'июн',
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

// Корень месяца по названию в тексте → 0..11, −1 если не найден.
function monthIndex(word) {
  for (let i = 0; i < MONTH_STEMS.length; i++) {
    const stem = MONTH_STEMS[i];
    if (stem && new RegExp(`^${stem}[\\p{L}]*$`, 'u').test(word)) return i;
  }
  // Май: короткое слово целиком («мая», «мае»), иначе «ма…» ловит мусор («маме»).
  if (/^м[аы][яе]$|^мая$/.test(word)) return 4;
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
  if (/конца?\s+месяца/u.test(t)) {
    return { date: new Date(base.getFullYear(), base.getMonth() + 1, 0, 12), approx: false };
  }

  // «до конца недели», «к концу недели» → ближайшая пятница не раньше base;
  // если base — суббота или воскресенье, то сам base.
  if (/конца?\s+недели/u.test(t)) {
    const dow = isoDay(base);
    return { date: dow >= 6 ? new Date(base) : nextWeekday(base, 5), approx: false };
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
    const n = cherez[1] === undefined || cherez[1] === '' ? 1 : parseCount(cherez[1]);
    if (n === null) return null;
    const days = cherez[2].startsWith('недел') ? 7 * n : n;
    return { date: addDays(base, days), approx: false };
  }

  // Явная дата.
  // «15.12», «15.12.2026» (разделители . / -) — ближайшая такая дата не раньше base; год из текста, если есть.
  const dot = new RegExp(`${L}(\\d{1,2})[./-](\\d{1,2})(?:[./-](\\d{2,4}))?${R}`, 'u').exec(t);
  if (dot) {
    const day = Number(dot[1]);
    const month = Number(dot[2]) - 1;
    if (day >= 1 && day <= 31 && month >= 0 && month <= 11) {
      let year;
      if (dot[3] !== undefined) {
        year = Number(dot[3]);
        if (year < 100) year += 2000;
      }
      let d = new Date(year ?? base.getFullYear(), month, day, 12);
      if (year === undefined && d < base) d = new Date(base.getFullYear() + 1, month, day, 12);
      return { date: d, approx: false };
    }
  }
  // «15 декабря», «1 января» — тот же принцип; месяц названием.
  const named = new RegExp(`${L}(\\d{1,2})\\s+([\\p{L}]+)`, 'u').exec(t);
  if (named) {
    const day = Number(named[1]);
    const month = monthIndex(named[2]);
    if (day >= 1 && day <= 31 && month >= 0) {
      const year = new RegExp(`${L}(20\\d{2})${R}`, 'u').exec(t);
      let d = new Date(year ? Number(year[1]) : base.getFullYear(), month, day, 12);
      if (!year && d < base) d = new Date(base.getFullYear() + 1, month, day, 12);
      return { date: d, approx: false };
    }
  }

  // День недели в любой форме («пятница», «к пятнице», «до среды», «в понедельник») →
  // ближайший такой день СТРОГО после base; «следующ… <день>» → на неделю позже ближайшего.
  const wd = weekdayWord(t);
  if (wd) {
    let d = nextWeekday(base, wd.idx + 1);
    // «следующий/следующей/следующую… <день>» перед названием дня → плюс неделя.
    const next = new RegExp(`${L}след[\\p{L}]*${R}[^\\p{L}]+${WEEKDAY_STEMS[wd.idx]}`, 'u').exec(t);
    if (next && next.index < wd.pos) d = addDays(d, 7);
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
