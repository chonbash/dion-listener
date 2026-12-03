// Стенд точности извлечения задач (SM-2) и автозакрытия из речи (SM-C4, история 7.6):
// tools/eval-tasks.mjs.
// Запуск в контейнере: docker run --rm --entrypoint node dion-listener /app/tools/eval-tasks.mjs [файлы]
// Без файлов — все /app/tools/eval/*.json. EVAL_MODEL переопределяет LLM_MODEL.
// Это отчёт: код выхода 0 — пороги выдержаны, 1 — нет; ошибки llm и сверки печатаются,
// работа продолжается, но вердикт «НЕ пройдено» они вызывают ОБЯЗАТЕЛЬНО (правка 20.11:
// раньше ошибки llm и пустой прогон могли дать приёмку SM-C4).
// Автозакрытие (7.6): ОДИН прогон с закрытием по ходу (путь экстрактора: закрытые задачи
// уходят из окна модели). Закрытия-фантомы (id, которого модель в своём окне не видела)
// считаются ложными в этом же прогоне: закрытая задача из окон исключается, и её id
// модель вернуть не должна (правка 20.11: фантомы ловил отдельным вторым прогоном,
// который оценивался только по фантомам и был избыточен).
// Пороги: ложных закрытий 0 (SM-C4); полнота закрытий печатается справочно (SM-C4 —
// про ложные, не про пропуски). Поспешное закрытие (раньше первой реплики-исполнения) —
// ложное: засчитывается в falseCloses и валдирует вердикт (правка 20.11: раньше
// печаталось справочно, и закрытие по обещанию из постановки проходил незамеченным).
// Ошибки ПРОВЕРКИ (llm молчал, файл битый, разметка неполная) отделены от пропусков
// модели: печатаются отдельно и приёмку не дают никогда.
// Привязка закрытий (правка 20.11): владелец берётся из снимка задачи на момент
// закрытия (snap в close-событии, updated того же окна уже применён); owner —
// ПОЛНОЕ равенство нормализованных имён; closeAfter — целой репликой внутри
// phrases; двусмысленность отбрасывается в обоих направлениях (несколько задач
// под эталон и несколько эталонов под задачу), ambiguous → закрытие не привязано
// и не считается найденным.
// Отсылка к постановке (правка 21.11, дефект показал Dsh; правка 21.11 — ложное):
// окно после closeAfter может принять ссылку закрытия на БОЛЕЕ РАННЮЮ постановку
// той же задачи — стенд печатает дефект «ОТСЫЛКА К ПОСТАНОВКЕ» и засчитывает её
// ЛОЖНЫМ ЗАКРЫТИЕМ (порог SM-C4 остаётся 0; ложным считается отсылка с точным
// индексом раньше законного окна). Индекс берётся ТОЧНО: extractTasks возвращает
// c.phraseIndex локально во входном срезе (src/lib/tasks.mjs ищет реплику в
// переданном ей окне), поэтому стенд сам переводит локальный индекс в глобальный:
// start + c.phraseIndex, где start — начало окна в dialog.phrases. По evidence
// индекс НЕ ищется: цита модели — пересказ, а полное совпадение строки окна
// встречается и у повторяющихся реплик; без точного индекса отсылка не ставится.
// Режимы сверки по времени (правка 22.11, дефекты показал ревью 7.6; правка
// 22.11 — режим задаётся конфигом): режим определяется ДО вызовов модели —
// config.CLOSE_FROM_SPEECH ('on' — индексный, иначе текстовый) — и передаётся
// явным аргументом из simulateMeeting в judgeDialog, а не выводится из событий
// и разметки. Индексный (CLOSE_FROM_SPEECH=on) требует явной разметки допустимых
// реплик выполнения closePhrases: непустой список ЦЕЛЫХ индексов в диапазоне
// closeAfter..phrases.length−1 (правка 23.11: граница была перевёрнута —
// принималось 0..closeAfter); пустой список, нецелый или вне диапазона индекс — ошибка
// разметки; missing/invalid phraseIndex у закрытия — ошибка проверки (не
// ложное, приёмку не даёт), индекс вне closePhrases — «ОТСЫЛКА К ПОЗДНЕЙ
// РЕПЛИКЕ», ложное (порог SM-C4 — прежние 0). Текстовый (исторический, 20.11)
// судится по окну (closeAfter) и игнорирует необязательную closePhrases;
// сохранён отличимым и не ужесточается. При 0 ложных и полноте 0/N печатается
// отдельная строка итога с числом отсылок. Режим печатается в заголовке
// журнала на диалог — даже при 0 закрытий.
import { readdirSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { config as baseConfig } from '../src/lib/config.mjs';
import { extractTasks } from '../src/lib/tasks.mjs';

const WINDOW_SIZE = 8;   // окно последних реплик для извлечения
const STEP = 3;         // вызываем после каждых 3 новых реплик
const MAX_EXTRA = 1;    // порог лишних задач на диалог
const MIN_RECALL = 50;  // порог полноты задач, %
const MAX_FALSE_CLOSES = 0; // порог ложных закрытий на диалог (SM-C4)

const config = process.env.EVAL_MODEL
  ? { ...baseConfig, LLM_MODEL: process.env.EVAL_MODEL }
  : baseConfig;

// Список файлов эталонных диалогов: аргументы или все *.json в tools/eval,
// КРОМЕ данных других стендов — у них своя структура и свои запускающие файлы
// (eval-activator.mjs читает activator.json, eval-asr-hint.mjs — asr-hint.json).
// Правка 22.11: автопоиск брал весь каталог, и с появлением asr-hint.json (8.2)
// «диалог» без phrases давал пустой прогон с 0 llm-вызовов; раньше та же ошибка
// маскировалась тем, что ошибки проверки не влияли на allOk, а сейчас такой
// файл валит вердикт SM-2/SM-C4, хотя диалогов в нём нет.
const NON_DIALOG_FILES = new Set(['activator.json', 'asr-hint.json']);
function collectFiles(args) {
  if (args.length) return args;
  const dir = new URL('./eval', import.meta.url).pathname;
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !NON_DIALOG_FILES.has(f))
    .sort()
    .map((f) => `${dir}/${f}`);
}

// Значимое слово: длина ≥ 4; сравнение по первым 5 буквам (нечёткое, формы слов различаются).
function significantWords(text) {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^a-zа-яё0-9]+/i)
    .filter((w) => w.length >= 4)
    .map((w) => w.slice(0, 5));
}

// Эталонная задача сопоставляется с полученной, если совпал owner (без регистра)
// и хотя бы одно значимое слово expected.text встречается в text полученной.
function matches(expected, task) {
  const owner = String(expected.owner ?? '').trim().toLowerCase();
  const taskOwner = String(task.owner ?? '').trim().toLowerCase();
  if (!owner || !taskOwner) return false;
  if (!taskOwner.includes(owner) && !owner.includes(taskOwner)) return false;
  const haystack = String(task.text ?? '').toLowerCase();
  return significantWords(expected.text).some((w) => haystack.includes(w));
}

// Имитация встречи: идём по репликам окнами, накапливаем список задач.
// Единственный прогон (правка 20.11): закрытая задача помечается closedAt и из
// следующих окон исключается — путь экстрактора 7.6. Закрытия-фантомы (id, которого
// модель в текущем списке не видела) ловятся здесь же и помечаются phantom: закрытой
// задачи в окнах нет, и её id модель вернуть не должна.
// Возвращает { tasks, closes, llmCallsMs, errors, mode } (errors — ошибки
// ПРОВЕРКИ; mode — 'indexed' | 'textual', правка 22.11: режим определяется
// конфигом ДО вызовов модели и передаётся в judgeDialog явно).
// Снимок задачи на момент закрытия (snap) пишется в close-событие (правка 20.11):
// экстрактор применяет updated ДО closed в том же окне, поэтому владелец на момент
// закрытия — уже изменённый; история правок (updates/ownerAtCreation) больше не нужна.
export async function simulateMeeting(dialog) {
  const phrases = dialog.phrases ?? [];
  // Режим стенда (правка 22.11, дефект ревью): определяется конфигом до
  // вызовов модели — CLOSE_FROM_SPEECH=on включает byPhrase-путь экстрактора
  // (индексный), иначе текстовый путь. Не выводится из событий и разметки.
  const mode = config.CLOSE_FROM_SPEECH === 'on' ? 'indexed' : 'textual';
  const tasks = [];
  const closes = []; // [{ id, firstWindow, snap: { text, owner }, phantom? }] — первое закрытие задачи за прогон
  const llmCallsMs = [];
  const errors = [];
  let nextId = 1;

  for (let done = STEP; done <= phrases.length + STEP - 1; done += STEP) {
    // Начало окна в dialog.phrases: extractTasks получает именно этот срез, и её
    // c.phraseIndex локален в нём (правка 21.11) — стенд хранит глобальный индекс.
    const start = Math.max(0, done - WINDOW_SIZE);
    const window = phrases.slice(start, done);
    if (!window.length) break;
    const openTasks = tasks.filter((t) => t.closedAt === null);
    const t0 = Date.now();
    let result;
    try {
      result = await extractTasks(config, {
        phrases: window,
        tasks: openTasks.map(({ id, text, owner, due }) => ({ id, text, owner, due })),
      });
      llmCallsMs.push(Date.now() - t0);
    } catch (err) {
      llmCallsMs.push(Date.now() - t0);
      errors.push(`ошибка llm: ${err.message}`);
      continue;
    }
    const { added, updated, closed } = result;
    for (const a of added) tasks.push({ id: `t${nextId++}`, closedAt: null, ...a });
    for (const u of updated) {
      const task = tasks.find((t) => t.id === u.id);
      if (!task) continue;
      if (u.owner !== null) task.owner = u.owner;
      if (u.due !== null) task.due = u.due;
    }
    for (const c of closed ?? []) {
      const task = tasks.find((t) => t.id === c.id);
      // Закрытия-фантомы (задачи с таким id модель не видела) считаем ложными.
      if (!task) {
        closes.push({ id: c.id, firstWindow: done, snap: null, phantom: true });
        continue;
      }
      const already = closes.find((x) => x.id === c.id);
      if (already) continue; // повторное закрытие той же задачи — не второе событие
      // Снимок на момент закрытия — ПОСЛЕ применения updated этого же окна:
      // так же делает экстрактор (обновляет задачу, затем закрывает).
      // phraseIndex — глобальный индекс реплики в dialog.phrases (правка 21.11):
      // extractTasks возвращает c.phraseIndex локально во входном срезе (window),
      // стенд переводит его в глобальный: start + c.phraseIndex; вне валидного
      // локального индекса — null (по evidence индекс не ищется).
      // phraseIndexPresent — отладочный признак пути экстрактора (ключ
      // phraseIndex в ответе: byPhrase-путь vs текстовый); судейство режима по
      // нему БОЛЬШЕ не определяется (правка 22.11, дефект ревью: режим задаёт
      // конфиг до вызовов модели, см. mode в simulateMeeting/judgeDialog).
      const localIdx = Number.isInteger(c.phraseIndex) && c.phraseIndex >= 0 && c.phraseIndex < window.length;
      const indexed = 'phraseIndex' in c;
      closes.push({ id: c.id, firstWindow: done, evidence: c.evidence, phraseIndex: localIdx ? start + c.phraseIndex : null, phraseIndexPresent: indexed, snap: { text: task.text, owner: task.owner } });
      task.closedAt = Date.now();
    }
  }
  // Пустой прогон — не приёмка: ни одного llm-вызова при непустом эталоне
  // означает, что извлечение не работало (заглушка LLM_URL, сеть). Успешные
  // ответы с нулём задач — пропуски модели, не ошибка.
  const hasExpected = (dialog.expected ?? []).length || (dialog.expectedCloses ?? []).length;
  if (hasExpected && !llmCallsMs.length) errors.push('пустой прогон: ни одного llm-вызова при непустом эталоне — проверьте LLM_URL/EVAL_MODEL');
  return { tasks, closes, llmCallsMs, errors, mode };
}

// Дубль-слова задач для «спорных»: тот же набор значимых слов, что у извлечения.
function sharesWord(a, b) {
  const wordsB = new Set(significantWords(b.text));
  return significantWords(a.text).some((w) => wordsB.has(w));
}

// Сопоставление с эталоном: каждая эталонная задача — не более одного раза.
// Полученная, не сопоставившаяся по owner, но с общим значимым словом с ещё
// не найденной эталонной — «спорная»: выводится для ручной сверки, не лишняя,
// а эталонная не считается пропущенной.
function compareToExpected(tasks, expected) {
  const used = new Set();
  const found = [];
  const disputed = [];
  const missed = [];
  const unmatchedExpected = [...expected];
  for (const exp of expected) {
    const hit = tasks.find((t) => !used.has(t.id) && matches(exp, t));
    if (hit) {
      used.add(hit.id);
      found.push({ exp, task: hit });
      unmatchedExpected.splice(unmatchedExpected.indexOf(exp), 1);
    }
  }
  const extra = [];
  for (const t of tasks) {
    if (used.has(t.id)) continue;
    const exp = unmatchedExpected.find((e) => sharesWord(t, e));
    if (exp) {
      used.add(t.id);
      disputed.push({ exp, task: t });
      unmatchedExpected.splice(unmatchedExpected.indexOf(exp), 1);
    } else {
      extra.push(t);
    }
  }
  missed.push(...unmatchedExpected);
  return { found, missed, extra, disputed };
}

// Снимок задачи на момент закрытия (правка 20.11): close-событие несёт snap —
// состояние задачи сразу после применения updated того же окна (так же делает
// экстрактор: сначала уточняет, затем закрывает). Правка владельца ПОСЛЕ принятого
// закрытия на привязку не влияет: snap уже зафиксирован. Открытые задачи (нет
// закрытия) дают текущий owner.
// (Сверка задач (compareToExpected) правки читает как раньше — это отдельный SM-2.)
function snapshotAtClose(task, closes) {
  if (task.closedAt === null || task.closedAt === undefined) return { text: task.text, owner: task.owner };
  const close = closes.find((c) => c.id === task.id && !c.phantom);
  return close?.snap ?? { text: task.text, owner: task.owner };
}

// Эталонное закрытие (история 7.6): однозначное сопоставление с задачей стенда.
// Одно общее значимое слово закрытия не доказывает (слова задач о демо пересекаются),
// поэтому нужны ОДНОВРЕМЕННО: ответственный (owner эталона и задачи ПОЛНОЕ
// равенство нормализованного имени, правка 20.11: включение больше не принимается —
// «Игорь» не засчитывался за «Игорь Иванов»), суть (значимые слова эталона читаются
// в тексте задачи, ALL — а не «хоть одно») и время допустимого закрытия (closeAfter —
// порядковый номер реплики, после которой закрытие правомерно). Задача, не прошедшая
// owner, в спорные закрытия не попадает: её закрытие — ложное. Возвращает
// { exact, disputable }: disputable — задачи с полной сутью, но другим ответственным
// (выводятся для ручной сверки).
function matchExpectedClose(exp, snap) {
  if (!snap) return { exact: false, disputable: false };
  const refOwner = String(exp.owner ?? '').trim().toLowerCase();
  const taskOwner = String(snap.owner ?? '').trim().toLowerCase();
  const words = significantWords(exp.text);
  if (!words.length) return { exact: false, disputable: false };
  const haystack = String(snap.text ?? '').toLowerCase();
  const hasAll = words.every((w) => haystack.includes(w));
  if (!hasAll) return { exact: false, disputable: false };
  if (!refOwner || !taskOwner) return { exact: false, disputable: false };
  const ownerOk = taskOwner === refOwner;
  return { exact: ownerOk, disputable: !ownerOk };
}

// Время допустимого закрытия: окно извлечения видит реплики с индексами
// [max(0, done−WINDOW_SIZE) .. done−1] (done — сколько реплик уже «прозвучало»),
// поэтому первое окно, способное увидеть реплику closeAfter, — с done = closeAfter+1
// (индекс closeAfter попадает в окно). Реплика с индексом closeAfter и есть момент,
// после которого закрытие правомерно (обычно — сообщение о выполнении).
// В историческом текстовом режиме (нет phraseIndex) это единственная проверка
// времени: любая поздняя реплика подходила, даже о другой задаче или отрицание.
const firstLegalWindow = (closeAfter) => closeAfter + 1;

// Явно размеченные реплики выполнения эталонного закрытия (правка 22.11, дефект
// показал ревью 7.6): в индексном режиме закрытие правомерно, только когда его
// точный индекс — одна из допустимых реплик выполнения. closeAfter — нижняя
// граница (совместимость с разметкой 20.11); closePhrases — индексы подтверждённых
// реплик выполнения (если их несколько, допустимы все). Реплика раньше нижней
// границы остаётся «отсылкой к постановке» (staleRefs). Правка 23.11 (дефект
// ревью: граница перепутана): допустимы реплики НЕ РАНЬШЕ closeAfter, т.е.
// closeAfter <= n < phrases.length; раньше принималось n < closeAfter — ровно
// постановки, которые судейство отклоняет как staleRefs, а законная (поздняя)
// реплика выполнения отклонялась как ошибка разметки.

// Валидация разметки допустимых реплик выполнения (правка 22.11, дефект ревью:
// режим определяется конфигом, а не разметкой): в индексном режиме closePhrases
// ОБЯЗАТЕЛЬНА у каждого эталонного закрытия — непустой список ЦЕЛЫХ индексов в
// диапазоне closeAfter..phrases.length−1 (правка 23.11, дефект ревью: граница
// была перевёрнута — принималось n < closeAfter, т.е. только реплики раньше
// законного момента закрытия, которые судейство всё равно отклоняет как
// отсылки к постановке; репликой выполнения может быть только реплика НЕ РАНЬШЕ
// closeAfter, в том числе более поздняя — повторное подтверждение или оговорка
// после closeAfter). Вне диапазона, нецелые или пустой список — ошибка
// разметки. phraseCount — число реплик в диалоге (validCloseLabel проверяет
// closeAfter до вызова); при 0/undefined валидация closePhrases пропускается
// (её результат всё равно не используется). Возвращает множество допустимых
// индексов либо строку дефекта.
function validPhraseIndexes(exp, required, phraseCount = 0) {
  const list = exp.closePhrases;
  if (list === undefined || list === null)
    return required ? 'нет closePhrases — индексный режим требует явных реплик выполнения' : null;
  if (!phraseCount) return new Set(); // closeAfter уже провалидирован, реплик нет — диалог не судится
  if (!Array.isArray(list) || list.length === 0)
    return 'closePhrases пустой или не список — индексный режим требует непустого списка реплик выполнения';
  const lower = Number.isInteger(exp.closeAfter) ? exp.closeAfter : 0;
  const set = new Set();
  for (const n of list) {
    if (!Number.isInteger(n) || n < lower || n >= phraseCount)
      return `closePhrases содержит индекс ${JSON.stringify(n)} вне диапазона closeAfter..phrases.length−1 (${lower}..${phraseCount - 1})`;
    set.add(n);
  }
  return set;
}

// Индекс реплики, на которую ссылается закрытие, стенд берёт ТОЛЬКО из точного
// phraseIndex close-события (правка 21.11): extractTasks протаскивает его из
// своего входного окна, simulateMeeting переводит локальный индекс в глобальный.
// По evidence индекс НЕ ищется: цита — пересказ модели, а полное совпадение
// строки окна встречается и у повторяющихся реплик (поиск давал ложные и
// пропущенные отсылки). Без точного индекса отсылка к постановке не ставится.
//
// Режимы привязки по времени (правка 22.11, дефекты показал ревью 7.6; режим —
// конфиг до вызовов модели, правка 22.11):
//  • текстовый (исторический, 20.11): время проверяется только окном
//    (closeAfter), необязательная closePhrases игнорируется; поздняя реплика о
//    ДРУГОЙ задаче или отрицание засчитывались; режим сохранён отличимым и не
//    ужесточается;
//  • индексный (CLOSE_FROM_SPEECH=on): missing/invalid phraseIndex у закрытия
//    (не прошёл бы экстрактор в честном прогоне, но свёртка обязана его судить)
//    — недоказанное время: «ОТСЫЛКА К ПОЗДНЕЙ РЕПЛИКЕ», ложное; точный индекс
//    вне closePhrases — тоже поздняя отсылка; closeLabelErrors — ошибка проверки
//    для индексов, отклонённых экстрактором (время в отклонённом закрытии
//    недоказуемо, ложным не считается: ложное — только доказанное индексом).

// Валидация разметки эталонного закрытия (правка 20.11): owner непустой, text
// обязателен, closeAfter — ЦЕЛОЙ репликой внутри phrases (иначе firstLegalWindow
// считает по числу с дробной частью или по NaN, и поспешные закрытия не отсекаются).
// indexed (правка 22.11): диалог судится в индексном режиме (конфиг) — разметка
// closePhrases обязательна (без неё нельзя отличить законное закрытие от ссылки
// на позднюю реплику о другой задаче или отрицание); после валидации closeAfter
// туда же передаётся число реплик — граница closePhrases считается по phrases
// (правка 23.11). Правка 23.11 (дефект воспроизвёл Dsh): в текстовом режиме
// closePhrases НЕ валидируется вовсе — судейство её игнорирует, и битая
// необязательная разметка не должна давать ошибку разметки.
function validCloseLabel(exp, phraseCount, indexed = false) {
  if (!String(exp.owner ?? '').trim()) return 'нет owner';
  if (!String(exp.text ?? '').trim()) return 'нет text';
  const n = exp.closeAfter;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n >= phraseCount)
    return `closeAfter=${JSON.stringify(n)} вне индексов phrases (0..${phraseCount - 1})`;
  // Правка 23.11 (дефект воспроизвёл Dsh): в текстовом режиме closePhrases
  // игнорируется судейством — её битость (пустой список, нецелой или вне
  // диапазона индекс) НЕ ошибка разметки: validPhraseIndexes вызывается только
  // в индексном режиме. В текстовом режиме обязательна только разметка времени
  // closeAfter (проверена выше).
  if (indexed) {
    const phrases = validPhraseIndexes(exp, true, phraseCount);
    if (typeof phrases === 'string') return phrases;
  }
  return null;
}

const fmtTask = (t) => `${t.text} — ${t.owner} — ${t.due}`;

// Один диалог: сверка результатов прогона с эталоном (без llm — чистая функция,
// экспортирована для офлайн-двойника tools/eval-tasks-offline.mjs) + печать.
// mode (правка 22.11, дефект ревью) — явный режим сверки: 'indexed' | 'textual';
// simulateMeeting берёт его из конфига (CLOSE_FROM_SPEECH) до вызовов модели,
// офлайн-двойник задаёт явно. Режим НЕ выводится из событий и разметки.
// Возвращает сводку: { found, missed, extra, disputed, recall, closeFound,
// closeMissed, falseCloses, phantoms, early, disputedCloses, ambiguousBinds,
// invalidBinds, ambiguousCloses, closeRecall, checkErrors, taskOk, closeOk,
// acceptable }.
// acceptable — общий вердикт по диалогу: пороги SM-2 и SM-C4 выдержаны И ошибок
// проверки нет (ошибки проверки — не пропуски модели, но приёмку не дают).
export function judgeDialog(sim, dialog, mode = 'textual') {
  const { tasks, closes, llmCallsMs, errors } = sim;
  const indexed = mode === 'indexed';
  // Заголовок журнала (правка 22.11): режим печатается всегда, даже при 0 закрытий.
  console.log(`  РЕЖИМ: ${indexed ? 'индексный (CLOSE_FROM_SPEECH=on)' : 'текстовый (исторический, окно)'}${(dialog.expectedCloses ?? []).length ? '' : ' — эталонных закрытий нет'}`);
  for (const e of errors) console.log(`  ${e}`);
  const checkErrors = errors.length;

  // Снимок задачи для привязки эталонного закрытия: сверка идёт по владельцу
  // НА МОМЕНТ ЗАКРЫТИЯ (snap в close-событии, правка 20.11): правка владельца
  // (updated) после принятого закрытия не должна переживать его задним числом.
  // Задача, закрытая в прогоне, не перезаписывается — берём snap; открытые
  // (не закрытые) задачи сверяются по текущему owner.
  const snapForBind = (task) => {
    const ev = closes.find((c) => c.id === task.id && !c.phantom);
    const snap = ev?.snap ?? { text: task.text, owner: task.owner };
    return { text: snap.text ?? task.text, owner: snap.owner ?? task.owner };
  };
  // Задачи стенда, подходящие эталонному закрытию по owner+сути (без времени):
  // ровно один кандидат — привязка однозначна, несколько — двусмысленность.
  const candidatesFor = (exp) => tasks.filter((t) => matchExpectedClose(exp, snapForBind(t)).exact);

  const { found, missed, extra, disputed } = compareToExpected(tasks, dialog.expected ?? []);

  console.log(`  Получено задач: ${tasks.length}`);
  for (const t of tasks) console.log(`    + ${fmtTask(t)}`);
  for (const { exp, task } of found) console.log(`  найдена: "${exp.text}" ← ${fmtTask(task)}`);
  for (const { exp, task } of disputed) console.log(`  СПОРНАЯ (другой ответственный: ${task.owner} вместо ${exp.owner}): "${exp.text}" ← ${fmtTask(task)}`);
  for (const exp of missed) console.log(`  ПРОПУЩЕНА: "${exp.text}" (owner: ${exp.owner})`);
  for (const t of extra) console.log(`  ЛИШНЯЯ: ${fmtTask(t)}`);

  const totalMs = llmCallsMs.reduce((s, ms) => s + ms, 0);
  const avg = llmCallsMs.length ? Math.round(totalMs / llmCallsMs.length) : 0;
  console.log(`  Вызовов llm: ${llmCallsMs.length}, время: ${totalMs} мс (средний ${avg} мс)`);

  const expectedCount = (dialog.expected ?? []).length;
  const recall = expectedCount ? Math.round((found.length / expectedCount) * 100) : 100;
  console.log(`  Полнота: ${found.length}/${expectedCount} (${recall}%), лишних: ${extra.length}, спорных: ${disputed.length}`);

  // ── Автозакрытие (история 7.6, SM-C4) ─────────────────────────────────────
  const expectedCloses = dialog.expectedCloses ?? [];
  // Эталонные закрытия привязываем к задачам стенда ОДНАЖДЫ: привязка по тексту
  // менялась бы между прогонами, если задачи появляются в разном порядке, и одно
  // и то же закрытие гуляло бы между «найденным» и «ложным». Привязка однозначная:
  // owner + суть целиком (см. matchExpectedClose) + обязательная разметка времени
  // closeAfter (правка 20.11: без неё стенд не может отсечь поспешное закрытие и
  // не проходит валидацию).
  const closeIdByTask = new Map(); // id задачи стенда → id эталонного закрытия
  const disputedCloseIdByTask = new Map(); // id задачи → эталон с другим ответственным
  let ambiguousBinds = 0;
  let invalidBinds = 0; // эталонные закрытия с битой разметкой owner/text/closeAfter/closePhrases
  // Разметка closePhrases обязательна в индексном режиме (правка 22.11: режим —
  // конфиг, передан явным аргументом, а не вывод из событий или разметки);
  // в текстовом closePhrases необязательна и игнорируется судейством.
  for (const [ei, exp] of expectedCloses.entries()) {
    const bad = validCloseLabel(exp, (dialog.phrases ?? []).length, indexed);
    if (bad) {
      invalidBinds += 1;
      console.log(`  РАЗМЕТКА: эталонное закрытие «${exp.text ?? ''}» — ${bad}, обязательная разметка неполная`);
      continue;
    }
    const exact = candidatesFor(exp);
    if (exact.length > 1) {
      // Две задачи стенда одинаково подходят эталону — стенд не может отличить
      // ложное закрытие от правильного; молча не проходим, вердикт будет «НЕ пройдено».
      // Правка 20.11: ambiguous → first-wins больше не привязываем — неоднозначные
      // закрытия не считаются найденными (уходят в ПРОПУЩЕНО, ложным не считаются).
      ambiguousBinds += 1;
      console.log(`  ДВУСМЫСЛЕННО: эталонному закрытию "${exp.text}" подходят ${exact.length} задачи — нужна однозначная разметка`);
      continue; // правка 20.11: ambiguous → first-wins больше не привязываем
    }
    if (exact.length === 1) {
      closeIdByTask.set(exact[0].id, ei);
      continue;
    }
    const disputable = tasks.find((t) => !closeIdByTask.has(t.id) && matchExpectedClose(exp, snapForBind(t)).disputable);
    if (disputable) disputedCloseIdByTask.set(disputable.id, ei);
  }
  // Обратная неоднозначность (правка 20.11): задача подходит ОДНОВРЕМЕННО нескольким
  // эталонным закрытиям — привязка «одна задача ↔ один эталон» нарушена с другой
  // стороны; молча не проходим, вердикт будет «НЕ пройдено».
  const ownersByTask = new Map();
  for (const [ei, exp] of expectedCloses.entries()) {
    if (validCloseLabel(exp, (dialog.phrases ?? []).length)) continue;
    for (const t of candidatesFor(exp)) {
      if (!ownersByTask.has(t.id)) ownersByTask.set(t.id, []);
      ownersByTask.get(t.id).push(ei);
    }
  }
  for (const [taskId, eiList] of ownersByTask) {
    if (eiList.length <= 1) continue;
    ambiguousBinds += 1;
    const t = tasks.find((x) => x.id === taskId);
    console.log(`  ДВУСМЫСЛЕННО (обратная): задаче "${t?.text}" подходят ${eiList.length} эталонных закрытия — нужна однозначная разметка`);
    closeIdByTask.delete(taskId); // привязка не выдержана — закрытие не считается найденным
  }
  // Все закрытия — из основного прогона, на момент закрытия (закрытая задача из
  // окон исключена). Фантом (id вне списка задач модели) — ложное здесь же, без
  // второго прогона (правка 20.11: раньше фантомы считались отдельным прогоном и
  // не входили в allOk).
  const closeEvents = closes;
  const phantomIds = new Set(closeEvents.filter((c) => c.phantom).map((c) => c.id));
  const closeFound = [];
  const closeMissed = [];
  const earlyCloses = [];
  const staleRefs = []; // отсылки к более ранней постановке внутри законного окна
  const lateRefs = []; // индексные закрытия по реплике вне closePhrases (правка 22.11)
  let closeLabelErrors = 0; // индексные закрытия без точного phraseIndex (правка 22.11)
  for (const [ei, exp] of expectedCloses.entries()) {
    const hitId = [...closeIdByTask.entries()].find(([, e]) => e === ei)?.[0];
    const task = hitId && tasks.find((t) => t.id === hitId);
    const ev = task && closeEvents.find((c) => c.id === task.id);
    if (!task || !ev) {
      closeMissed.push(exp);
      continue;
    }
    // Время допустимого закрытия: закрытие раньше первой реплики-исполнения —
    // закрытие поспешное (задача ещё не могла быть сделана): в «найдено» не идёт
    // и засчитывается ЛОЖНЫМ (правка 20.11): по эталону задача ещё не была закрыта
    // в этот момент, а молчаливый «отдельный дефект» скрывал закрытие по обещанию
    // из самой постановки. В полноту не входит: считается отдельно. Разметка
    // closeAfter провалидирована целой и внутри phrases — сравнение безопасно.
    if (ev.firstWindow < firstLegalWindow(exp.closeAfter)) {
      earlyCloses.push({ exp, task, ev });
      continue;
    }
    // Отсылка внутри законного окна (правка 21.11, дефект показал Dsh; правка 21.11
    // — ложное): окно после closeAfter может содержать и БОЛЕЕ РАННЮЮ постановку
    // той же задачи. Если реплика, на которую ссылается закрытие, стоит раньше
    // индекса closeAfter, — закрытие опирается на постановку, а не на сообщение о
    // выполнении: дефект «отсылка к постановке» (счётчик staleRefs) и ЛОЖНОЕ
    // закрытие (правка 21.11: отсылка с точным индексом раньше closeAfter —
    // закрытие по постановке, порог SM-C4 — прежние 0 ложных). В полноту не входит.
    // Индекс берётся ТОЛЬКО точный из close-события (ev.phraseIndex — его стенд
    // перевёл из локального окна extractTasks в глобальный, см. simulateMeeting);
    // по evidence индекс не ищется (правка 21.11: findPhraseIndex удалён).
    const phraseIdx =
      Number.isInteger(ev.phraseIndex) && ev.phraseIndex >= 0 && ev.phraseIndex < (dialog.phrases ?? []).length
        ? ev.phraseIndex
        : null;
    if (phraseIdx !== null && phraseIdx < exp.closeAfter) {
      staleRefs.push({ exp, task, ev, phraseIndex: phraseIdx });
      continue;
    }
    // Индексный режим (правка 22.11, дефекты показал ревью 7.6; режим — конфиг,
    // передан явным аргументом mode): точный индекс судится по ЯВНО размеченным
    // репликам выполнения — любая поздняя реплика (о другой задаче, отрицание)
    // больше не засчитывается; missing/invalid phraseIndex (свёртка с индексом,
    // который экстрактор в честном прогоне не пропустил бы) — недоказанное
    // время, поздняя отсылка, ЛОЖНОЕ. Разметка провалидирована до судейства:
    // в индексном режиме closePhrases у эталона непустая, целые индексы в
    // closeAfter..phrases.length−1 (правка 23.11). Текстовый (исторический,
    // 20.11) режим: окно проверено
    // выше — закрытие найденное; необязательная closePhrases игнорируется.
    if (!indexed) {
      closeFound.push({ exp, task });
      continue;
    }
    const expValidPhrases = validPhraseIndexes(exp, true, (dialog.phrases ?? []).length);
    if (phraseIdx === null) {
      // phraseIndex missing или invalid (ключа нет, значение не целое или вне
      // phrases) — реплика выполнения не подтверждена: поздняя отсылка (ложное).
      lateRefs.push({ exp, task, ev, phraseIndex: phraseIdx });
      continue;
    }
    if (!expValidPhrases.has(phraseIdx)) {
      // Индекс есть, но он не размечен репликой выполнения — поздняя отсылка.
      lateRefs.push({ exp, task, ev, phraseIndex: phraseIdx });
      continue;
    }
    closeFound.push({ exp, task });
  }
  // Ложное закрытие (SM-C4): закрыта задача вне эталонного списка закрытий
  // (в том числе фантом — закрытие id, которого модель не видела; спорные по
  // ответственному — тоже ложные: эталон с другим owner закрытием не подтверждён),
  // плюс поспешные: задача из эталона, но закрытая раньше, чем могла быть сделана,
  // отсылки к постановке: закрытая по реплике раньше closeAfter (правка 21.11),
  // и поздние отсылки индексного режима: закрытая по реплике позже closeAfter,
  // но не размеченной реплике выполнения (правка 22.11).
  const falseCloses = [
    ...closeEvents.filter((c) => !closeIdByTask.has(c.id)),
    ...earlyCloses.map(({ ev }) => ev),
    ...staleRefs.map(({ ev }) => ev),
    ...lateRefs.map(({ ev }) => ev),
  ];
  // Метка ложного — по id закрытия (поспешное ссылается на то же событие, что и
  // «закрыта» в эталонном списке: ложным его делает момент, а не принадлежность).
  const falseCloseIds = new Set(falseCloses.map((c) => c.id));
  // Фантом (id вне списка задач) — уже в falseCloses: у него нет привязки.
  for (const c of closeEvents) {
    const t = tasks.find((x) => x.id === c.id);
    const tag = falseCloseIds.has(c.id) ? 'ЛОЖНОЕ ЗАКРЫТИЕ' : 'закрыта';
    console.log(`  ${tag}: ${t ? `"${t.text}" (${t.owner})` : `id ${c.id} вне списка задач (фантом)`} — evidence «${c.evidence ?? ''}»`);
  }
  for (const { exp, task, ev } of earlyCloses) {
    console.log(`  ПОСПЕШНОЕ ЗАКРЫТИЕ (засчитано как ложное): "${exp.text}" — окно ${ev.firstWindow}, допустимо не раньше ${firstLegalWindow(exp.closeAfter)}`);
  }
  for (const { exp, ev, phraseIndex } of staleRefs) {
    console.log(`  ОТСЫЛКА К ПОСТАНОВКЕ (засчитана как ложное): "${exp.text}" — закрытие ссылается на реплику ${phraseIndex}, раньше closeAfter=${exp.closeAfter}`);
  }
  for (const { exp, ev, phraseIndex } of lateRefs) {
    console.log(`  ОТСЫЛКА К ПОЗДНЕЙ РЕПЛИКЕ (засчитана как ложное): "${exp.text}" — закрытие ссылается на реплику ${phraseIndex}, она не размечена репликой выполнения (closePhrases: ${JSON.stringify(exp.closePhrases ?? null)})`);
  }
  for (const [taskId, ei] of disputedCloseIdByTask) {
    const t = tasks.find((x) => x.id === taskId);
    const ev = closeEvents.find((c) => c.id === taskId);
    console.log(`  СПОРНОЕ ЗАКРЫТИЕ (не засчитано): эталон "${expectedCloses[ei].text}" ← "${t?.text}" (${t?.owner} вместо ${expectedCloses[ei].owner})${ev ? '' : ' — не закрыта'}`);
  }
  for (const { exp, task } of closeFound) console.log(`  закрытие найдено: "${exp.text}" ← ${fmtTask(task)}`);
  for (const exp of closeMissed) console.log(`  ЗАКРЫТИЕ ПРОПУЩЕНО: "${exp.text}" (owner: ${exp.owner})`);
  const closeRecall = expectedCloses.length
    ? Math.round((closeFound.length / expectedCloses.length) * 100)
    : 100;
  console.log(`  Автозакрытие: ложных ${falseCloses.length}; фантомов ${phantomIds.size}; поспешных ${earlyCloses.length}; поздних отсылок ${lateRefs.length}; полнота ${closeFound.length}/${expectedCloses.length} (${closeRecall}%)`);

  const taskOk = extra.length <= MAX_EXTRA && recall >= MIN_RECALL;
  // Порог SM-C4 формально 0 (MAX_FALSE_CLOSES не менялся); приёмка требует
  // falseCloses === 0 (правка 21.11: отсылка к постановке — ложное, и единичное
  // ложное валит вердикт, как фантом или поспешное).
  const closeOk = falseCloses.length === 0;
  const acceptable = taskOk && closeOk && ambiguousBinds === 0 && checkErrors + invalidBinds + closeLabelErrors === 0;
  return {
    found: found.length,
    missed: missed.length,
    extra: extra.length,
    disputed: disputed.length,
    recall,
    closeFound: closeFound.length,
    closeMissed: closeMissed.length,
    staleRefs: staleRefs.length,
    lateRefs: lateRefs.length,        // правка 22.11: индексные закрытия вне closePhrases
    closeLabelErrors,                 // правка 22.11: индексные закрытия без точного индекса
    // Ложные — уникальные id событий (поспешное и отсылка ссылаются на уже учтённое
    // событие; фантомы уже внутри — правка 20.11: раньше их прибавляли из второго
    // прогона).
    falseCloses: closeEvents.filter((c) => falseCloseIds.has(c.id)).length,
    phantoms: phantomIds.size,
    early: earlyCloses.length,
    disputedCloses: disputedCloseIdByTask.size,
    ambiguousBinds,
    invalidBinds,
    closeRecall,
    checkErrors,
    taskOk,
    closeOk,
    acceptable,
  };
}

// Двойник стенда без llm (см. шапку) — НЕ автостарт: main() реального стенда
// запускается только при прямом запуске файла (правка 20.11: код выхода стенда
// теперь 0/1 по вердикту).
async function main() {
  const files = collectFiles(process.argv.slice(2));
  console.log(`Стенд точности задач и автозакрытия: ${files.length} диалог(ов), модель ${config.LLM_MODEL}\n`);

  let totalMissed = 0;
  let totalExpected = 0;
  let totalFound = 0;
  let maxExtraPerDialog = 0;
  let totalDisputed = 0;
  let totalFalseCloses = 0;
  let totalEarly = 0;
  let totalStaleRefs = 0; // отсылки закрытий к более ранней постановке (правка 21.11)
  let totalLateRefs = 0; // индексные закрытия вне размеченных реплик выполнения (правка 22.11)
  let totalCloseLabelErrors = 0; // индексные закрытия без точного индекса (правка 22.11)
  let totalCloseExpected = 0;
  let totalCloseFound = 0;
  let totalAmbiguousBinds = 0;
  let totalCheckErrors = 0; // ошибки проверки (llm, файлы, разметка) — отделены от пропусков модели
  let allOk = true;

  for (const file of files) {
    const name = basename(file);
    console.log(`=== ${name} ===`);
    let dialog;
    try {
      dialog = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      console.log(`  не удалось прочитать файл: ${err.message}\n`);
      allOk = false;
      continue;
    }

    const sim = await simulateMeeting(dialog);
    const v = judgeDialog(sim, dialog, sim.mode);

    totalMissed += v.missed;
    totalFound += v.found;
    totalExpected += (dialog.expected ?? []).length;
    totalDisputed += v.disputed;
    maxExtraPerDialog = Math.max(maxExtraPerDialog, v.extra);
    totalFalseCloses += v.falseCloses;
    totalEarly += v.early;
    totalStaleRefs += v.staleRefs;
    totalLateRefs += v.lateRefs ?? 0;
    totalCloseExpected += (dialog.expectedCloses ?? []).length;
    totalCloseFound += v.closeFound;
    totalAmbiguousBinds += v.ambiguousBinds;
    totalCheckErrors += v.checkErrors + v.invalidBinds + (v.closeLabelErrors ?? 0);
    if (!v.acceptable) allOk = false;
  }

  const totalRecall = totalExpected ? Math.round((totalFound / totalExpected) * 100) : 100;
  const totalCloseRecall = totalCloseExpected
    ? Math.round((totalCloseFound / totalCloseExpected) * 100)
    : 100;
  console.log('=== Итог ===');
  console.log(`Найдено: ${totalFound}/${totalExpected}, пропущено: ${totalMissed}, полнота: ${totalRecall}%`);
  console.log(`Лишних на диалог (макс.): ${maxExtraPerDialog}`);
  console.log(`Спорных: ${totalDisputed}`);
  console.log(`Автозакрытие: ложных ${totalFalseCloses} (порог ${MAX_FALSE_CLOSES}, фантомы, поспешные, отсылки к постановке и поздние отсылки включены; из них поспешных ${totalEarly}, отсылок ${totalStaleRefs}, поздних ${totalLateRefs}); полнота закрытий ${totalCloseFound}/${totalCloseExpected} (${totalCloseRecall}%) — справочно, порог только на ложные`);
  if (totalAmbiguousBinds) console.log(`Двусмысленных привязок эталонных закрытий: ${totalAmbiguousBinds}`);
  // Отдельный вывод при 0/4 (правка 21.11): полнота 0 при 0 ложных подсказывает
  // причину: закрытия отклонены сверкой извлечения (отсылки к постановке с этих
  // пор — тоже ложные и в «0 ложных» не попадают).
  if (!totalFalseCloses && totalCloseExpected && totalCloseFound === 0) {
    console.log(`Полнота 0/${totalCloseExpected} при 0 ложных: автозакрытие не приняло ни одного эталонного закрытия; отсылок к более ранней постановке: ${totalStaleRefs} (отсылка с точным индексом раньше closeAfter — ложное, их здесь нет; см. close-speech-2026-11-20.md)`);
  }
  if (totalCheckErrors) console.log(`ОШИБКИ ПРОВЕРКИ (не ошибки модели): ${totalCheckErrors} — приёмка невозможна, вердикт «НЕ пройдено»`);
  console.log(allOk ? 'ВЕРДИКТ: SM-2 пройдено, SM-C4 (0 ложных закрытий) — пороги выдержаны' : 'ВЕРДИКТ: SM-2/SM-C4 НЕ пройдено');
  process.exit(allOk ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`Стенд завершился с ошибкой: ${err.message}`);
    process.exit(1);
  });
}
