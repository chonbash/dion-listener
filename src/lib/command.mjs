// Разбор Команды (история 3.1): чистые функции без ввода-вывода (AD-3 — знают только про src/lib).
// Активатор «эй ты любезный друг» ищется в нормализованных словах фразы с допуском на ошибки
// распознавания (AD-6): «эй» и «ты» ровно, «любезный» ≤ 2, «друг» ≤ 1 по Левенштейну.
// Действия: «покажи задачи» → show_tasks, «добавь задачу …» → add_task, «хронология» → chronology.

// Активатор: [0] и [1] — точные слова, [2] и [3] — с допуском Левенштейна (см. findActivator).
const ACTIVATOR = ['эй', 'ты', 'любезный', 'друг'];
const ACTIVATOR_LEN = 4;
// Окно Активатора может начинаться не позже чем в этих словах фразы.
const MAX_START = 2;

// Расстояние Левенштейна между строками (динамическое программирование, одна строка памяти).
export function levenshtein(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[b.length];
}

// Нормализация: нижний регистр, ё→е, всё кроме букв и цифр — пробел, пробелы схлопнуты, trim.
export function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .trim();
}

// Слово из нормализованного текста, начинающееся с префикса.
function startsWord(words, prefix) {
  return words.some((w) => w.startsWith(prefix));
}

// Активатор в фразе → { rest } (нормализованный текст после окна), иначе null.
export function findActivator(text) {
  const norm = normalize(text);
  const words = norm.split(' ').filter(Boolean);
  for (let i = 0; i <= MAX_START; i += 1) {
    if (i + ACTIVATOR_LEN > words.length) break;
    const ok =
      words[i] === ACTIVATOR[0] &&
      words[i + 1] === ACTIVATOR[1] &&
      levenshtein(words[i + 2], ACTIVATOR[2]) <= 2 &&
      levenshtein(words[i + 3], ACTIVATOR[3]) <= 1;
    if (ok) return { rest: words.slice(i + ACTIVATOR_LEN).join(' ') };
  }
  return null;
}

// Действие по нормализованной части фразы после Активатора:
// show_tasks | add_task | chronology | empty (пусто) | null (не распознано).
// Для add_task text — исходная (не нормализованная) часть после слова «задачу/задача…».
export function parseAction(rest) {
  const norm = normalize(rest);
  if (!norm) return { action: 'empty' };
  const words = norm.split(' ');
  if (words.some((w) => w.startsWith('хронолог'))) return { action: 'chronology' };
  if (
    words.some((w) => w.includes('задач')) &&
    (words[0].startsWith('покаж') || words[0].startsWith('показ') || norm.startsWith('задач'))
  ) {
    return { action: 'show_tasks' };
  }
  if (words[0].startsWith('добав') && words.length > 1 && words[1].startsWith('задач')) {
    return { action: 'add_task' };
  }
  return { action: null };
}

// Текст задачи из исходной фразы: остаток после первого вхождения «задача/задачу/…»
// (Активатор в начале фразы пропускается), с обрезкой ведущих «:.,- » и пробелов.
export function parseAddTaskText(originalText) {
  const raw = String(originalText ?? '');
  const re = /задач[ауи]?/gi;
  let match;
  while ((match = re.exec(raw))) {
    const tail = raw.slice(match.index + match[0].length).replace(/^[:.,\-\s]+/, '');
    if (tail) return tail;
  }
  return '';
}
