// Разбор Команды (история 3.1): чистые функции без ввода-вывода (AD-3 — знают только про src/lib).
// Активатор «эй ты любезный друг» ищется в нормализованных словах фразы с допуском на ошибки
// распознавания (AD-6): первое слово — из списка вариантов, «ты» ровно,
// «любезный» ≤ 2, «друг» ≤ 1 по Левенштейну.
// Действия: «покажи задачи» → show_tasks, «добавь задачу …» → add_task, «хронология» → chronology.

// Активатор: [0] — список точных вариантов (ASR слышит «эй» как «и», «хей»…), [1] — точное слово,
// [2] и [3] — с допуском Левенштейна (см. findActivator).
const ACTIVATOR_FIRST_WORDS = ['эй', 'ей', 'и', 'хей', 'эх', 'ой'];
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
      ACTIVATOR_FIRST_WORDS.includes(words[i]) &&
      words[i + 1] === ACTIVATOR[1] &&
      levenshtein(words[i + 2], ACTIVATOR[2]) <= 2 &&
      levenshtein(words[i + 3], ACTIVATOR[3]) <= 1;
    if (ok) return { rest: words.slice(i + ACTIVATOR_LEN).join(' ') };
  }
  return null;
}

// Слова-паразиты, которые пропускаются в начале части фразы после Активатора.
const FILLERS = new Set(['пожалуйста', 'а', 'ну', 'ка']);

// Действие по нормализованной части фразы после Активатора:
// show_tasks | add_task | chronology | empty (пусто) | null (не распознано).
// Для add_task text — исходная (не нормализованная) часть после слова «задачу/задача…».
export function parseAction(rest) {
  const norm = normalize(rest);
  if (!norm) return { action: 'empty' };
  const words = norm.split(' ');
  // Пропускаем слова-паразиты в начале: «пожалуйста покажи задачи», «а покажи ка задачи».
  let start = 0;
  while (start < words.length && FILLERS.has(words[start])) start += 1;
  if (start === words.length) return { action: 'empty' };
  const head = words.slice(start);
  if (head.some((w) => w.startsWith('хронолог'))) return { action: 'chronology' };
  if (
    head.some((w) => w.includes('задач')) &&
    (head[0].startsWith('покаж') || head[0].startsWith('показ') || head[0].startsWith('задач'))
  ) {
    return { action: 'show_tasks' };
  }
  // add_task: первое слово на «добав», а слово на «задач» — в следующих трёх
  // (допускаются «новую», «ещё одну», «одну» между ними).
  if (
    head[0].startsWith('добав') &&
    head.length > 1 &&
    head.slice(1, 4).some((w) => w.startsWith('задач'))
  ) {
    return { action: 'add_task' };
  }
  return { action: null };
}

// Команда из чата (Эпик 6, история 6.2): сообщение начинается с «@друг» или «друг»
// (без регистра и ё), дальше — знак препинания или пробел; остаток разбирается
// parseAction, как часть фразы после Активатора. Текст add_task — после слова
// «задачу/задача» в остатке. Не начинается с префикса — null; префикс есть, действия
// нет — { action: null } (пустое действие в чате не отклоняем: там нет ожидания второй фразы).
// Граница слова после кириллицы в JS-регэкспе не работает (\b считает кириллицу не-словами),
// поэтому конец префикса — «не буква и не цифра» или конец строки: «други» не проходит.
const CHAT_PREFIX_RE = /^@?\s*друг(?![a-zа-я0-9])/iu;

export function parseChatCommand(text) {
  const raw = String(text ?? '').trim();
  const m = CHAT_PREFIX_RE.exec(raw);
  if (!m) return null;
  const rest = raw.slice(m[0].length).trim();
  const result = parseAction(rest);
  if (!result.action || result.action === 'empty' || result.action === null) {
    return { action: null, text: '' };
  }
  if (result.action === 'add_task') {
    // Текст задачи — остаток после слова «задач…»; до него — только префикс,
    // поэтому поиск с нуля безопасен. Пустой остаток — действия нет.
    const taskText = parseAddTaskText(rest);
    if (!taskText) return { action: null, text: '' };
    return { action: 'add_task', text: taskText };
  }
  return { action: result.action, text: rest };
}

// Текст задачи из исходной фразы: остаток после первого вхождения «задача/задачу/…»,
// начинающегося после Активатора (Активатор и слова-паразиты в начале пропускаются),
// с обрезкой ведущих «:.,- » и пробелов.
export function parseAddTaskText(originalText) {
  const raw = String(originalText ?? '');
  // Активатор в начале фразы пропускается: слово «задач…» внутри Активатора не начало задачи.
  const found = findActivator(raw);
  // Окно Активатора может быть длиннее 4 слов (например, «эй ты лубезный друг»):
  // ищем первое вхождение последнего слова окна — поиск начинается сразу после него.
  const lastActivatorWord = ACTIVATOR[ACTIVATOR_LEN - 1];
  const searchFrom = found ? raw.toLowerCase().lastIndexOf(lastActivatorWord) : 0;
  const re = /задач[ауи]?/gi;
  re.lastIndex = Math.max(0, searchFrom);
  let match;
  while ((match = re.exec(raw))) {
    const tail = raw.slice(match.index + match[0].length).replace(/^[:.,\-\s]+/, '');
    if (tail) return tail;
  }
  return '';
}
