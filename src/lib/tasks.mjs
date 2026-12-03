// Извлечение задач из окна реплик (src/lib/tasks.mjs): чистый вызов chatJson, ошибок не глотает.
// Вызывающий (обработчик встречи) превращает ошибку llm в событие model.error (AD-9).
import { chatJson } from './models.mjs';
import { levenshtein, findActivator, hasChatPrefix } from './command.mjs';

// Реплики с Активатором в извлечение задач не идут (там команда, а не договорённость) —
// фильтр в extractTasks по findActivator (см. isCommandPhrase). Регэксп оставлен как
// якорь для свёртки протокола (src/lib/chronicle.mjs), которая убирает из протокола
// фразы, где Активатор прозвучал целиком; там ASR-допуски правил Исполнителя не нужны.
export const ACTIVATOR_RE = /эй,?\s*ты,?\s*любезн/i;

// Автозакрытие из речи (история 7.6, FR-18): добавлено в тот же промпт и ту же схему
// (addendum §: «автозакрытие идёт тем же путём, что извлечение») — отдельного запроса нет.
const SYSTEM_PROMPT =
  'Ты ведёшь список задач встречи. Задача — только то, что кто-то явно взял на себя или кому явно поручили и он не возразил: есть исполнитель и действие. ' +
  'НЕ задачи: обсуждения, гипотезы («может быть», «можно было бы», «было бы неплохо»), вопросы, решения без исполнителя («релиз в понедельник»), ' +
  'действия, отложенные на «потом решим», отклонённые предложения. ' +
  'Ответственный — тот, кто будет делать, по смыслу фразы, а не тот, кто говорит. ' +
  'Срок — как прозвучал («к пятнице», «завтра утром»), иначе «не указан». ' +
  'Если задача уже есть в текущем списке — не добавляй её снова; если в разговоре уточнили её срок или ответственного — верни это в updated с её id. ' +
  'Для каждой новой задачи укажи confidence: high — прозвучало явное намерение или поручение с согласием; low — сомневаешься. ' +
  'evidence — точная цитата реплики. ' +
  'Одна и та же задача, сказанная другими словами («сделать оффер» и «отправить оффер», «подготовить черновик» и «сделать черновик»), — это та же задача, не добавляй её второй раз. ' +
  'Закрытия: если в репликах кто-то сообщает, что работа по задаче из ТЕКУЩЕГО СПИСКА уже сделана и завершена целиком («смету я уже отправил», ' +
  '«доступ дал», «черновик готов, отправил») — верни её id в closed с confidence и evidence. ' +
  'Глагол закрытия ищется ТОЛЬКО в репликах, идущих ПОСЛЕ постановки задачи; слова самой постановки («сделаю к среде», «напишу до вторника», ' +
  '«возьму, сделаю к четвергу») — обещание, а не выполнение. ' +
  'НЕ закрывай: планы и обещания («сделаю завтра», «будет готово к среде», «задача будет выполнена»), намерения («могу закрыть», ' +
  '«давайте закроем», «надо закрыть»), частично сделанное («наполовину», «почти», «осталось немного», «примерно наполовину»), ' +
  'отрицания («ещё не готово», «так и не отправил»), обсуждение задачи без сообщения о завершении, работу, которой нет в текущем списке. ' +
  'Сомневаешься — не закрывай: закрытая по ошибке задача хуже незакрытой; для каждого закрытия confidence: high или low. ' +
  'Закрытую задачу не обновляй и не добавляй её дубль: её нет в текущем списке, а повторное обсуждение закрытого — не новая задача.';

// Вариант промпта с номерами реплик (эксперимент 7.6, CLOSE_FROM_SPEECH=on): закрытие
// закрывает НЕ пересказом (замер 20.11: модель пишет в evidence пересказ, строгая
// сверка цитаты отсекает и истинные закрытия — полнота 0/4), а индексом реплики из
// окна; приложение само берёт текст реплики по индексу. Замечание ревью 7.6: общий
// SYSTEM_PROMPT требует evidence от каждого закрытия, а схема on-пути evidence
// запрещает (additionalProperties: false) — противоречие снимается переписанным
// блоком закрытий: он повторяет общие правила и заменяет требование цитаты на номер
// phrase. Для off-пути SYSTEM_PROMPT не меняется ни байтом (эталонные реплики стендов).
// Замечание ревью 7.6 (3): если replace не сработал (промт переписан, а регулярку не
// обновили), on-путь молча остался бы с противоречием — падаем явно, а не тихо.
// Якорь без ^.../m: SYSTEM_PROMPT — одна строка, «Закрытия:» в её середине.
const CLOSE_BLOCK_RE = /Закрытия: [\s\S]*?для каждого закрытия confidence: high или low\. /;
const CLOSE_EVIDENCE_LINE = 'evidence — точная цитата реплики. ';
if (!CLOSE_BLOCK_RE.test(SYSTEM_PROMPT) || !SYSTEM_PROMPT.includes(CLOSE_EVIDENCE_LINE)) {
  throw new Error('CLOSE_BY_INDEX_PROMPT: блоки SYSTEM_PROMPT не найдены — обнови регулярку/строку');
}
// Запрет цитаты в on-пути снимает и общее требование «evidence — точная цитата
// реплики» (оно про added и закрытия сразу); для off-пути фраза не меняется.
const CLOSE_BY_INDEX_PROMPT = SYSTEM_PROMPT.replace(CLOSE_EVIDENCE_LINE,
  'evidence новой задачи — точная цитата реплики; в закрытиях (closed) evidence не нужен. ',
).replace(
  CLOSE_BLOCK_RE,
  'Закрытия: если в репликах кто-то сообщает, что работа по задаче из ТЕКУЩЕГО СПИСКА уже сделана и завершена целиком ' +
    '(«смету я уже отправил», «доступ дал», «черновик готов, отправил») — верни её id в closed с confidence. ' +
    'Вместо цитаты укажи номер (поле phrase, целое) той реплики из списка «№N:», которая сообщает о завершении; ' +
    'evidence в closed не возвращай — цитату берёт приложение по номеру. ' +
    'Глагол закрытия ищется ТОЛЬКО в репликах, идущих ПОСЛЕ постановки задачи; слова самой постановки («сделаю к среде», «напишу до вторника», ' +
    '«возьму, сделаю к четвергу») — обещание, а не выполнение. ' +
    'НЕ закрывай: планы и обещания («сделаю завтра», «будет готово к среде», «задача будет выполнена»), намерения («могу закрыть», ' +
    '«давайте закроем», «надо закрыть»), частично сделанное («наполовину», «почти», «осталось немного», «примерно наполовину»), ' +
    'отрицания («ещё не готово», «так и не отправил»), обсуждение задачи без сообщения о завершении, работу, которой нет в текущем списке. ' +
    'Если номер реплики не ясен или реплика не одна — не закрывай. ' +
    'Сомневаешься — не закрывай: закрытая по ошибке задача хуже незакрытой; для каждого закрытия confidence: high или low. ',
);

// Схема closed для эксперимента с номерами реплик (CLOSE_FROM_SPEECH=on): вместо
// цитаты-evidence модель обязана вернуть целое поле phrase — номер реплики из окна
// («№N:» в промпте). Evidence берёт приложение, а не модель.
const CLOSED_BY_PHRASE_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'phrase', 'confidence'],
    properties: {
      id: { type: 'string' },
      phrase: { type: 'integer' },
      confidence: { type: 'string', enum: ['high', 'low'] },
    },
  },
};

// Жёсткая схема ответа: все поля обязательны, additionalProperties: false везде.
// closed (история 7.6): id закрытой из речи задачи из текущего списка + уверенность.
const TASKS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['added', 'updated', 'closed'],
  properties: {
    added: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'owner', 'due', 'confidence', 'evidence'],
        properties: {
          text: { type: 'string' },
          owner: { type: 'string' },
          due: { type: 'string' },
          confidence: { type: 'string', enum: ['high', 'low'] },
          evidence: { type: 'string' },
        },
      },
    },
    updated: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'owner', 'due'],
        properties: {
          id: { type: 'string' },
          owner: { type: ['string', 'null'] },
          due: { type: ['string', 'null'] },
        },
      },
    },
    closed: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'confidence', 'evidence'],
        properties: {
          id: { type: 'string' },
          confidence: { type: 'string', enum: ['high', 'low'] },
          evidence: { type: 'string' },
        },
      },
    },
  },
};

// Стоп-слова для сравнения текстов задач (существенную часть фразы не несут).
const STOP_WORDS = new Set(['нужно', 'надо', 'сделать', 'будет', 'пожалуйста', 'который', 'этот']);

// Значимые слова текста: длина ≥ 4, без стоп-слов, по первым 5 буквам в нижнем регистре
// (словоформы вроде «оффер»/«оффера» совпадают).
function significantWords(text) {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^a-zа-яё0-9]+/i)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w))
    .map((w) => w.slice(0, 5));
}

// Дубль: в list есть задача со совпавшим владельцем (тот же owner без регистра
// либо у одной из задач owner «не указан») и хотя бы одним общим значимым
// словом в text (сравнение по первым 5 буквам).
// extra (история 7.6) — дополнительные задачи, с которыми сверяем дополнительно к
// list (экстрактор передаёт задачи, принятые в этом же ответе, против свежего
// журнала); без него сверка шла бы только по списку вызывающего.
export function isDuplicate(task, list, extra = []) {
  const owner = String(task?.owner ?? '').trim().toLowerCase();
  const words = significantWords(task?.text);
  if (!words.length) return false;
  return [...(list ?? []), ...extra].some((t) => {
    const otherOwner = String(t?.owner ?? '').trim().toLowerCase();
    const ownerMatches =
      owner === otherOwner ||
      owner === 'не указан' ||
      otherOwner === 'не указан';
    if (!ownerMatches) return false;
    const otherWords = significantWords(t?.text);
    return words.some((w) => otherWords.includes(w));
  });
}

// Фраза-Команда (история 7.6): Активатор или чат-префикс «друг» — это Команда, а не
// речевое закрытие. Активатор отсекаем тем же правилом, что читает Исполнитель
// (findActivator из src/lib/command.mjs), — иначе окно модели живёт по одному регэкспу,
// а Исполнитель по другому: регэксп ниже слышал только «эй ты любезн…» в начале, а
// findActivator принимает ASR-варианты («и любезной друг») и якорь в середине склеенной
// фразы. Реплика, которую Исполнитель считает Командой, не должна попадать в извлечение
// и автозакрытие. Чат-префикс (hasChatPrefix) в окне появляется, когда фраза склеена с
// репликой, продиктованной в чат, — такую тоже не считаем речью (закрытие делает
// Исполнитель команд, а не Экстрактор).
const COMMAND_RE = /эй,?\s*ты,?\s*любезн/i;
const isCommandPhrase = (text) => {
  const raw = String(text ?? '');
  return Boolean(findActivator(raw)) || COMMAND_RE.test(raw) || hasChatPrefix(raw);
};

// Псевдонимы id в промпте (история 7.6): модель путает позиционные T1/T2 в списке и
// в ответе (стенд 20.11: закрытие «обратной связи» вернулось id задачи «сервера»).
// Окно и задачи стенда метятся буквенными id («A», «B», …) — не арифметика, шанс
// перепутать меньше; вызывающий (extractor) отображает их обратно в id журнала.
// id-псевдоним задачи в промпте: 0→«A», 25→«Z», 26→«AA», 27→«AB», …
// Деление на 26 с префиксом, а не остаток (i % 26): на остатке 26-я задача получала
// псевдоним «A» вместе с нулевой, alias-таблица схлопывалась (Map перезаписывал
// «A» → id последней), и закрытие первой задачи возвращало id последней (замер 20.11).
const taskAlias = (i) => {
  const s = [];
  for (let n = i; n >= 0; n = Math.floor(n / 26) - 1) {
    s.unshift(String.fromCharCode(65 + (n % 26)));
  }
  return s.join('');
};

// Окно реплик [{speaker, text}] и текущий список задач [{id, text, owner, due}] →
// { added: [{text, owner, due, evidence}], updated: [{id, owner, due}],
//   closed: [{id, evidence}] } (closed — история 7.6, автозакрытие из речи).
// В окне и в задачах id — псевдонимы («A», …): вызывающий обязан вернуть их через
// aliases обратно в id журнала (см. extractor).
// В окно не попадают реплики с Активатором и чат-команды; в added — только confidence
// 'high'; в closed — только confidence 'high' (тот же порог FR-6, что у создания) и
// только id из входных ОТКРЫТЫХ tasks; пустые owner/due заменяются на «не указан»;
// в updated — только id из входных tasks.
// Эксперимент 7.6 (флаг config.CLOSE_FROM_SPEECH === 'on'): закрытие по НОМЕРУ
// реплики — окно нумеруется «№N:», модель возвращает int-поле phrase, evidence для
// сверки берётся из окна приложением (текст реплики, а не пересказ модели). Флаг
// читается здесь; при 'off' (штатный путь) схема, промпт и окно — прежние.

export async function extractTasks(config, { phrases, tasks }) {
  const byPhrase = config?.CLOSE_FROM_SPEECH === 'on';
  const window = (phrases ?? []).filter((p) => !isCommandPhrase(p.text ?? ''));
  // Автозакрытие (7.6): модель видит только открытые задачи — закрытые не обновляются,
  // не переоткрываются и не получают дублей (FR-6/FR-18).
  const open = (tasks ?? []).filter((t) => t.closedAt === null || t.closedAt === undefined);
  const alias = new Map(open.map((t, i) => [taskAlias(i), t.id])); // псевдоним → id журнала
  const current = open.map((t, i) => ({ ...t, id: taskAlias(i) }));

  const userLines = [
    'Текущий список задач:',
    current.length ? JSON.stringify(current) : 'пусто',
    'Реплики:',
    // Нумерация с единицы: «№1:» у первой реплики; индекс в ответе модели — phrase,
    // окно для evidence приложение индексирует как window[phrase-1].
    ...(byPhrase
      ? window.map((p, i) => `№${i + 1}: ${p.speaker}: ${p.text}`)
      : window.map((p) => `${p.speaker}: ${p.text}`)),
  ];

  const schema = byPhrase
    ? { ...TASKS_SCHEMA, properties: { ...TASKS_SCHEMA.properties, closed: CLOSED_BY_PHRASE_SCHEMA } }
    : TASKS_SCHEMA;
  const result = await chatJson(config, [
    {
      role: 'system',
      content: byPhrase ? CLOSE_BY_INDEX_PROMPT : SYSTEM_PROMPT,
    },
    { role: 'user', content: userLines.join('\n') },
  ], schema);

  const knownIds = new Set(current.map((t) => t.id));
  const norm = (v) => (typeof v === 'string' && v.trim() ? v.trim() : 'не указан');

  const updated = (Array.isArray(result?.updated) ? result.updated : [])
    .filter((u) => knownIds.has(u?.id))
    .map((u) => ({
      id: alias.get(u.id),
      owner: typeof u.owner === 'string' && u.owner.trim() ? u.owner.trim() : null,
      due: typeof u.due === 'string' && u.due.trim() ? u.due.trim() : null,
    }));

  // FR-6: модель в одном ответе может и обновить существующую задачу (updated),
  // и добавить её дубль под новым именем. Дубли added сравниваем с projected —
  // списком current уже с применёнными updated, — иначе проверка видит старого
  // владельца (например, Елену) и пропускает дубль, переведённый на Павла.
  const updatesById = new Map(updated.map((u) => [u.id, u]));
  const projected = current.map((t) => {
    const u = updatesById.get(t.id);
    if (!u) return t;
    return {
      ...t,
      owner: u.owner !== null ? u.owner : t.owner,
      due: u.due !== null ? u.due : t.due,
    };
  });

  const added = [];
  for (const t of (Array.isArray(result?.added) ? result.added : [])
    .filter((t) => t?.confidence === 'high')
    .map((t) => ({
      text: String(t.text ?? '').trim(),
      owner: norm(t.owner),
      due: norm(t.due),
      evidence: String(t.evidence ?? '').trim(),
    }))) {
    // FR-6: не добавляем дубль ни против projected-списка (с учётом updated),
    // ни против уже принятых в этом ответе.
    if (isDuplicate(t, projected) || isDuplicate(t, added)) continue;
    added.push(t);
  }

  // Автозакрытие из речи (история 7.6, FR-18): только confidence 'high' — та же
  // уверенность, что у создания задачи (FR-6); сомневается — задача остаётся открытой.
  // Принимаем только id из открытого входа (как updated) и не закрываем одну задачу
  // дважды в одном ответе. id закрытых задач во входном списке нет (см. extractor),
  // поэтому повторное закрытие фантомом model.error и не считается: схема strict
  // обязана вернуть id из входных задач, а нарушение схемы — сбой llm (AD-9),
  // который вызывающий пишет в журнал один раз без повтора.
  // id закрытий сверяем по evidence (история 7.6): модель путает позиционные id —
  // на стенде 20.11 одно и то же закрытие «обратной связи» возвращалось то id «B»,
  // то id «C». Правильная задача закрытия — та, чьи значимые слова ЦЕЛИКОМ читаются
  // в цитате evidence (регэксп значимых слов как в matches стенда); совпадение с id
  // модели — подтверждение, а не условие. Пустая цита — не доказательство: закрытие
  // не принимается (закрытая наугад задача хуже незакрытой).
  //
  // ВНИМАНИЕ (замер 20.11.2026, локальная Qwen): evidence — ПЕРЕСКАЗ реплики, а не
  // её цитата: «Игорь сообщил, что уже собрал обратную связь и отправил её Даше»
  // при задаче «собрать обратную связь первых клиентов» — слово «первых»/«клиен…»
  // в пересказе теряется, совпадение по всем значимым словам не проходит. Строгий
  // вариант сверки (ниже, без морфологии) даёт 0 ложных закрытий, но и полноту 0/4
  // на стенде eval-tasks (см. eval/close-speech-2026-11-20.md): в путь закрытия не
  // проходят. Автозакрытие в основную ветку не сливается (решение по SM-C4), код и
  // стенд оставлены для повтора на другой модели.
  // Замечание ревью 7.6: fallback alias (закрытие по единственному hit'у в обход
  // id модели) оставлен только в off-пути; в byPhrase-ветке закрытие требует
  // одновременно один hit и совпадение id модели (см. цикл ниже). В byPhrase
  // сверка идёт по ТЕКСТУ реплики без говорящего (говорящий в окне — шум ASR-
  // разметки), а evidence в результат уходит полной строкой «говорящий: реплика».
  const wordsRe = (text) => {
    const ws = significantWords(text).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return ws.length ? new RegExp(ws.map((w) => `(?=.*${w})`).join('')) : null;
  };
  // Допуск словоизменения для глаголов циты («собрал»/«собрать», «поднял»/«поднять»):
  // согласная матрица слова (гласные выброшены) с Левенштейном ≤ 1. Примечание:
  // «собрал»→«сбрл» против «собр…» матрица НЕ спасает (матрицы расходятся), на
  // полноту 20.11 допуск не повлиял — оставлен как разумный минимум.
  const matrix = (w) => w.replace(/[^bcdfghjklmnpqrstvwxzцвгдждклмнпрстфхцчшщй]/g, '');
  const looseWord = (taskWord, evWords) => {
    const m = matrix(taskWord);
    if (m.length < 4) return false;
    return evWords.some((ew) => {
      const em = matrix(ew);
      return em.length >= m.length - 1 && levenshtein(m, em.slice(0, m.length)) <= 1;
    });
  };
  const closedIds = new Set();
  const closed = [];
  // Эксперимент 7.6 (byPhrase): evidence строит приложение из окна по валидному
  // int-индексу phrase (1-Based, «№N:» в промпте); вне окна — закрытие отклоняется.
  // В окне реплики лежат без говорящего: id закрытия сверяется с ТЕКСТОМ реплики
  // (говорящий в окне — шум ASR-разметки); в результат evidence уходит полной
  // строкой «говорящий: реплика» (см. комментарий у закрытия off-пути).
  // phraseIndex (правка 21.11) — точный индекс реплики в ЭТАЛОННОМ окне dialog.phrases,
  // переданным в extractTasks (0-based): стенд и диагностика видят окно целым срезом
  // dialog.phrases, а экстрактор режет окно по времени и фильтр отбрасывает Команды,
  // поэтому номер phrase в общем случае в эталонный индекс не отображается;
  // экстрактор индекс не читает — штатный журнал и путь Команды не затронуты.
  const phraseEvidence = (phrase) => {
    if (!Number.isInteger(phrase) || phrase < 1 || phrase > window.length) return null;
    const p = window[phrase - 1];
    return { text: String(p.text ?? ''), evidence: `${p.speaker}: ${p.text}` };
  };
  const sourceIndex = (filteredIndex) => {
    const p = window[filteredIndex];
    return p ? phrases.indexOf(p) : -1;
  };
  for (const c of Array.isArray(result?.closed) ? result.closed : []) {
    if (c?.confidence !== 'high') continue;
    const id = typeof c.id === 'string' ? c.id.trim() : null;
    if (!id || !knownIds.has(id) || closedIds.has(id)) continue;
    const named = current.find((t) => t.id === id);
    if (!named) continue;
    if (byPhrase) {
      // byPhrase (эксперимент 7.6): закрытие требует ОДИН hit по значимым словам
      // сути и совпадение id модели (замечание ревью 7.6: fallback alias запрещён —
      // модель путает позиционные id). Диагноз 21.11 (tools/close-diag.mjs): локальная
      // Qwen выбирает правильную реплику и id, но реплики-выполнения в разметке не
      // содержат слов задачи («Сервер поднял»), строгая сверка отклоняет истинные
      // закрытия — полнота 0/4 при 0 ложных. Эксперимент 21.11 с классом реплики
      // («сообщение о выполнении») убран из штатного исходника: полнота осталась 0/4,
      // недоказанное не живёт в production (журналы — eval/eval-tasks-2026-11-21-*.txt).
      const filteredIdx = c.phrase - 1;
      const byIndex = phraseEvidence(c.phrase);
      if (!byIndex) continue;
      const norm = byIndex.text.toLowerCase().replace(/ё/g, 'е');
      const hit = (t) => Boolean(wordsRe(t.text)?.test(norm));
      const hits = current.filter(hit);
      if (hits.length !== 1 || hits[0].id !== id) continue;
      closedIds.add(id);
      closed.push({
        id: alias.get(id),
        evidence: byIndex.evidence,
        // Точный индекс реплики в исходном массиве phrases (см. sourceIndex).
        phraseIndex: sourceIndex(filteredIdx),
      });
      continue;
    }
    // off-путь — без изменений: сверка по цитате evidence, единственный hit в
    // обход id модели принимается (замечание ревью 7.6: модель путает id).
    const evidence = String(c.evidence ?? '').trim();
    if (!evidence) continue;
    const evWords = evidence.toLowerCase().replace(/ё/g, 'е').split(/[^a-zа-яё0-9]+/).filter(Boolean);
    const hit = (t) =>
      wordsRe(t.text)?.test(evidence.toLowerCase().replace(/ё/g, 'е')) ||
      (significantWords(t.text).length > 0 && significantWords(t.text).every((w) => looseWord(w, evWords)));
    if (hit(named)) {
      closedIds.add(id);
      closed.push({ id: alias.get(id), evidence });
      continue;
    }
    const hits = current.filter(hit);
    if (hits.length !== 1) continue;
    closedIds.add(id);
    closed.push({ id: alias.get(hits[0].id), evidence });
  }

  return { added, updated, closed };
}

const MANUAL_TASK_PROMPT =
  'Разбери продиктованную задачу на суть, ответственного и срок. ' +
  'Ответственный — кто будет делать (имя как прозвучало), срок — как прозвучал („к понедельнику“). ' +
  'Если не прозвучало — «не указан». ' +
  'Суть — действие без имени и срока, с глаголом, например „обновить презентацию“.';

// Жёсткая схема ручной задачи: три обязательные строки.
const MANUAL_TASK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'owner', 'due'],
  properties: {
    text: { type: 'string' },
    owner: { type: 'string' },
    due: { type: 'string' },
  },
};

// Текст команды «добавь задачу …» → { text, owner, due }; пустые поля → «не указан».
// priority 'high': путь Команды (NFR-2) обходит очередью обычные фоновые вызовы llm.
// Ошибки llm не глотает — превращает в model.error вызывающий (src/commands.mjs, AD-9).
export async function parseManualTask(config, text) {
  const result = await chatJson(config, [
    { role: 'system', content: MANUAL_TASK_PROMPT },
    { role: 'user', content: text },
  ], MANUAL_TASK_SCHEMA, { priority: 'high' });

  const norm = (v) => (typeof v === 'string' && v.trim() ? v.trim() : 'не указан');
  return {
    text: norm(result?.text),
    owner: norm(result?.owner),
    due: norm(result?.due),
  };
}

const CLOSE_MATCH_PROMPT =
  'Команда встречи: «задача выполнена» с описанием. Сопоставь описание с одной из ОТКРЫТЫХ задач списка. ' +
  'Описание может быть пустым — тогда закрывай только когда по контексту ясно, о какой задаче идёт речь, иначе id: null. ' +
  'Верни id задачи из списка, только если совпадение однозначное: описание относится к этой задаче и ни к какой другой. ' +
  'Совпадение по одному общему слову, несколько подходящих задач или полное непонимание — id: null. ' +
  'Наугад закрытая задача хуже незакрытой. Причина отказа — по-русски, одно короткое предложение.';

// Жёсткая схема сопоставления: id строки (null — не сопоставлено) плюс причина.
const CLOSE_MATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'reason'],
  properties: {
    id: { type: ['string', 'null'] },
    reason: { type: 'string' },
  },
};

// Текст Команды «задача выполнена: …» и открытые задачи [{id, text, owner, due}] →
// { id } при однозначном совпадении, иначе { id: null, reason }.
// Единственное место закрытия, где нужен llm (AD-5, FR-18). priority 'high' — путь
// Команды (NFR-2). Ошибки llm не глотает — их превращает в model.error вызывающий
// (src/commands.mjs, AD-9). id принимает только из входных задач (как updated в extractTasks).
export async function matchCloseTask(config, text, tasks) {
  const open = (tasks ?? []).filter((t) => t.closedAt === null || t.closedAt === undefined);
  const user = [
    'Задачи:',
    open.length ? JSON.stringify(open.map(({ id, text, owner, due }) => ({ id, text, owner, due }))) : 'пусто',
    `Описание: ${String(text ?? '').trim() || '(пусто)'}`,
  ].join('\n');

  const result = await chatJson(config, [
    { role: 'system', content: CLOSE_MATCH_PROMPT },
    { role: 'user', content: user },
  ], CLOSE_MATCH_SCHEMA, { priority: 'high' });

  const known = new Set(open.map((t) => t.id));
  const id = typeof result?.id === 'string' ? result.id.trim() : null;
  if (id && known.has(id)) return { id };
  const reason =
    typeof result?.reason === 'string' && result.reason.trim()
      ? result.reason.trim()
      : 'не удалось сопоставить с открытой задачей';
  return { id: null, reason };
}
