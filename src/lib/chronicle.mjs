// Хронология встречи (src/lib/chronicle.mjs): цель, темы, хайлайты — чистые вызовы chatJson, ошибок не глотают.
// Вызывающий (обработчик встречи) превращает ошибку llm в событие model.error (AD-9).
import { ACTIVATOR_RE } from './tasks.mjs';
import { chatJson } from './models.mjs';

// Реплики без Активатора: там команда, а не обсуждение (тот же фильтр, что в задачах).
function cleanPhrases(phrases) {
  return (phrases ?? []).filter((p) => !ACTIVATOR_RE.test(p.text ?? ''));
}

const GOAL_DETECT_PROMPT =
  'Найди в начале встречи прямо прозвучавшую цель встречи («сегодня обсуждаем…», «цель встречи — …», «собрались, чтобы…»). ' +
  'Если прозвучала — сформулируй её одной короткой фразой, иначе null. Не выдумывай.';

// Жёсткая схема: одно поле goal — строка или null.
const GOAL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['goal'],
  properties: {
    goal: { type: ['string', 'null'] },
  },
};

// Начало встречи (первые реплики) → строка-цель или null (цель прозвучала явно).
export async function detectGoal(config, phrases) {
  const window = cleanPhrases(phrases);
  const result = await chatJson(config, [
    { role: 'system', content: GOAL_DETECT_PROMPT },
    { role: 'user', content: window.map((p) => `${p.speaker}: ${p.text}`).join('\n') },
  ], GOAL_SCHEMA);

  const goal = typeof result?.goal === 'string' ? result.goal.trim() : '';
  return goal || null;
}

const GOAL_INFER_PROMPT =
  'По репликам встречи сформулируй одной короткой фразой, зачем собрались. Если понять нельзя — null.';

// Все реплики встречи → строка-цель или null (цель выведена из разговора).
export async function inferGoal(config, phrases) {
  const window = cleanPhrases(phrases);
  const result = await chatJson(config, [
    { role: 'system', content: GOAL_INFER_PROMPT },
    { role: 'user', content: window.map((p) => `${p.speaker}: ${p.text}`).join('\n') },
  ], GOAL_SCHEMA);

  const goal = typeof result?.goal === 'string' ? result.goal.trim() : '';
  return goal || null;
}

const CHRONICLE_PROMPT =
  'Ты ведёшь хронологию встречи. Тема — крупный предмет обсуждения (2–5 слов), например „релиз версии 2.0“, „найм аналитика“. ' +
  'Уточнения, подвопросы и отдельные пункты внутри темы — не новые темы. ' +
  'Новую тему добавляй, только если разговор явно перешёл к другому крупному предмету; не больше одной новой темы за раз. ' +
  'Хайлайт — решение или договорённость всей группы: „решили…“, „договорились…“, „переносим…“, „выпускаем в понедельник“, „берём Ксению“. ' +
  'НЕ хайлайты: поручения и обещания конкретных людей что-то сделать (это задачи, они перечислены отдельно), вопросы, гипотезы, мнения, оценки. ' +
  'Не повторяй известные темы и хайлайты.';

// Жёсткая схема: два массива строк — новые темы и новые хайлайты.
const CHRONICLE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['topics', 'highlights'],
  properties: {
    topics: { type: 'array', items: { type: 'string' } },
    highlights: { type: 'array', items: { type: 'string' } },
  },
};

// Известные темы/хайлайты, текущие задачи и реплики → { topics: [строки], highlights: [строки] } — только НОВЫЕ.
// Известные значения передаются модели как контекст; фильтрация дублей — и на её стороне, и здесь.
// Новых тем — не больше одной (тема — крупный предмет, модель склонна дробить).
export async function updateChronicle(config, { phrases, topics, highlights, tasks }) {
  const window = cleanPhrases(phrases);
  const knownTopics = topics ?? [];
  const knownHighlights = highlights ?? [];
  const currentTasks = tasks ?? [];

  const userLines = [
    'Известные темы:',
    knownTopics.length ? knownTopics.join('; ') : 'нет',
    'Известные хайлайты:',
    knownHighlights.length ? knownHighlights.join('; ') : 'нет',
    'Задачи (это НЕ хайлайты):',
    currentTasks.length ? currentTasks.map((t) => `${t.text}${t.owner ? ` (${t.owner})` : ''}`).join('; ') : 'нет',
    'Реплики:',
    ...window.map((p) => `${p.speaker}: ${p.text}`),
  ];

  const result = await chatJson(config, [
    { role: 'system', content: CHRONICLE_PROMPT },
    { role: 'user', content: userLines.join('\n') },
  ], CHRONICLE_SCHEMA);

  // Оставляем только непустые строки, не совпадающие (без регистра) с известными.
  const norm = (v) => String(v ?? '').trim();
  const fresh = (list, known) => {
    const seen = new Set(known.map((s) => norm(s).toLowerCase()));
    const out = [];
    for (const item of (Array.isArray(list) ? list : [])) {
      const value = norm(item);
      if (!value) continue;
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
    return out;
  };

  return {
    // Не больше одной новой темы за раз (крупный предмет, а не подвопросы).
    topics: fresh(result?.topics, knownTopics).slice(0, 1),
    highlights: fresh(result?.highlights, knownHighlights),
  };
}
