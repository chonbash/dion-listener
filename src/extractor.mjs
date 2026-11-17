// Экстрактор (src/extractor.mjs): фон извлекает задачи из окна реплик (история 2.2, AD-5).
// Подписан на phrase.recognized; новые задачи пишет task.extracted {origin:'auto'},
// уточнения — task.updated с тем же id. Знает только про src/lib (AD-3).
// Запуски строго по одному; ошибка extractTasks — model.error {role:'llm'} без повтора (AD-9).
import { extractTasks } from './lib/tasks.mjs';
import { reduce } from './lib/state.mjs';

// Запуск по паузе: через 20 с после последней новой фразы (таймер перезапускается на каждой фразе).
const QUIET_MS = 20000;
// Порог немедленного запуска: накопилось 3 новые фразы.
const BATCH_SIZE = 3;
// Окно: последние 3 минуты реплик…
const WINDOW_MS = 180000;
// …но не меньше 8 последних фраз.
const MIN_PHRASES = 8;

export function createExtractor({ config, journal, log }) {
  let seenCount = 0; // сколько phrase.recognized уже обработано (счётчик новых фраз)
  let quietTimer = null; // таймер паузы 20 с, перезапускается на каждой фразе
  let running = null; // промис текущего извлечения (null — свободен)
  let pendingAgain = false; // во время извлечения пришли новые фразы — нужен ещё один запуск

  journal.subscribe('phrase.recognized', () => {
    seenCount += 1;
    if (running) {
      // Извлечение идёт — отметим «нужен ещё один запуск», выполним после текущего.
      pendingAgain = true;
      return;
    }
    if (seenCount >= BATCH_SIZE) {
      // Порог накопления — запускаем сразу, таймер паузы больше не нужен.
      if (quietTimer) {
        clearTimeout(quietTimer);
        quietTimer = null;
      }
      startRun();
    } else {
      // Пауза: отсчёт 20 с от каждой новой фразы.
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        quietTimer = null;
        startRun();
      }, QUIET_MS);
    }
  });

  // Начать извлечение, если есть новые фразы; при ошибке планирования — только лог,
  // будущие запуски это не останавливает.
  function startRun() {
    if (running || !seenCount) return;
    try {
      running = run();
    } catch (err) {
      log(`ошибка запуска извлечения: ${err.message}`);
    }
  }

  // Один запуск: окно → extractTasks → события журнала. Ошибки — model.error без повтора (AD-9);
  // try/finally освобождает running и добирает отложенный запуск при любом исходе.
  async function run() {
    const newCount = seenCount;
    seenCount = 0;
    const startedAt = Date.now();
    try {
      // Свёртка журнала (AD-11): фразы с говорящими и текущий Список задач.
      const state = reduce(journal.events());
      const phrases = state.phrases;
      // Окно: последние 3 минуты по end…
      const lastEnd = phrases.length ? phrases[phrases.length - 1].end : 0;
      const cutoff = lastEnd - WINDOW_MS;
      let window = phrases.filter((p) => p.end >= cutoff);
      // …но не меньше 8 последних фраз.
      if (window.length < MIN_PHRASES) window = phrases.slice(-MIN_PHRASES);

      const tasks = [...state.tasks.values()].map((t) => ({
        id: t.id,
        text: t.text,
        owner: t.owner,
        due: t.due,
      }));
      const input = window.map((p) => ({
        speaker: p.speaker ?? 'неизвестно',
        text: p.text,
      }));

      let result;
      try {
        result = await extractTasks(config, { phrases: input, tasks });
      } catch (err) {
        // Сбой llm не роняет встречу и не повторяется (AD-9).
        journal.append('model.error', { role: 'llm', message: err.message });
        return;
      }

      // id новых задач: 'T' + (число задач в состоянии + порядковый номер в ответе),
      // с проверкой уникальности против журнала (AD-11: id не повторяются).
      const usedIds = new Set(state.tasks.keys());
      let addedCount = 0;
      for (const task of result.added) {
        let n = usedIds.size + addedCount + 1;
        while (usedIds.has(`T${n}`)) n += 1;
        const id = `T${n}`;
        usedIds.add(id);
        addedCount += 1;
        journal.append('task.extracted', {
          id,
          text: task.text,
          owner: task.owner,
          due: task.due,
          origin: 'auto',
        });
      }

      // Уточнения — только если значение отличается от текущего; пустые не пишем.
      const tasksById = state.tasks;
      let updatedCount = 0;
      for (const u of result.updated) {
        const current = tasksById.get(u.id);
        if (!current) continue;
        const fields = {};
        if (u.owner && u.owner !== current.owner) fields.owner = u.owner;
        if (u.due && u.due !== current.due) fields.due = u.due;
        if (!Object.keys(fields).length) continue;
        updatedCount += 1;
        journal.append('task.updated', { id: u.id, ...fields });
      }

      log(`окно ${window.length} фраз, +${addedCount} задач, ~${updatedCount} уточнений, ${Date.now() - startedAt} мс`);
    } finally {
      running = null;
      // Фразы, пришедшие во время извлечения: один отложенный запуск после текущего.
      if (pendingAgain) {
        pendingAgain = false;
        startRun();
      }
    }
  }

  return {
    // Выход: отменить таймер; если есть новые фразы — выполнить один запуск;
    // дождаться окончания текущего (снаружи ограничено таймаутом).
    flush() {
      if (quietTimer) {
        clearTimeout(quietTimer);
        quietTimer = null;
      }
      startRun();
      return new Promise((resolve) => {
        const check = () => {
          if (!running) resolve();
          else setTimeout(check, 100);
        };
        check();
      });
    },
  };
}
