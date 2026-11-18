// Извлечение задач из окна реплик (src/lib/tasks.mjs): чистый вызов chatJson, ошибок не глотает.
// Вызывающий (обработчик встречи) превращает ошибку llm в событие model.error (AD-9).
import { chatJson } from './models.mjs';

// Реплики с Активатором в извлечение задач не идут (там команда, а не договорённость).
export const ACTIVATOR_RE = /эй,?\s*ты,?\s*любезн/i;

const SYSTEM_PROMPT =
  'Ты ведёшь список задач встречи. Задача — только то, что кто-то явно взял на себя или кому явно поручили и он не возразил: есть исполнитель и действие. ' +
  'НЕ задачи: обсуждения, гипотезы («может быть», «можно было бы», «было бы неплохо»), вопросы, решения без исполнителя («релиз в понедельник»), ' +
  'действия, отложенные на «потом решим», отклонённые предложения. ' +
  'Ответственный — тот, кто будет делать, по смыслу фразы, а не тот, кто говорит. ' +
  'Срок — как прозвучал («к пятнице», «завтра утром»), иначе «не указан». ' +
  'Если задача уже есть в текущем списке — не добавляй её снова; если в разговоре уточнили её срок или ответственного — верни это в updated с её id. ' +
  'Для каждой новой задачи укажи confidence: high — прозвучало явное намерение или поручение с согласием; low — сомневаешься. ' +
  'evidence — точная цитата реплики. ' +
  'Одна и та же задача, сказанная другими словами («сделать оффер» и «отправить оффер», «подготовить черновик» и «сделать черновик»), — это та же задача, не добавляй её второй раз.';

// Жёсткая схема ответа: все поля обязательны, additionalProperties: false везде.
const TASKS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['added', 'updated'],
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
export function isDuplicate(task, list) {
  const owner = String(task?.owner ?? '').trim().toLowerCase();
  const words = significantWords(task?.text);
  if (!words.length) return false;
  return (list ?? []).some((t) => {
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

// Окно реплик [{speaker, text}] и текущий список задач [{id, text, owner, due}] →
// { added: [{text, owner, due, evidence}], updated: [{id, owner, due}] }.
// В окно не попадают реплики с Активатором; в added — только confidence 'high';
// пустые owner/due заменяются на «не указан»; в updated — только id из входных tasks.
export async function extractTasks(config, { phrases, tasks }) {
  const window = (phrases ?? []).filter((p) => !ACTIVATOR_RE.test(p.text ?? ''));
  const current = tasks ?? [];

  const userLines = [
    'Текущий список задач:',
    current.length ? JSON.stringify(current) : 'пусто',
    'Реплики:',
    ...window.map((p) => `${p.speaker}: ${p.text}`),
  ];

  const result = await chatJson(config, [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userLines.join('\n') },
  ], TASKS_SCHEMA);

  const knownIds = new Set(current.map((t) => t.id));
  const norm = (v) => (typeof v === 'string' && v.trim() ? v.trim() : 'не указан');

  const updated = (Array.isArray(result?.updated) ? result.updated : [])
    .filter((u) => knownIds.has(u?.id))
    .map((u) => ({
      id: u.id,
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

  return { added, updated };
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
