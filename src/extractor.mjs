// Экстрактор (src/extractor.mjs): фон извлекает задачи из окна реплик (история 2.2, AD-5).
// Подписан на phrase.recognized; новые задачи пишет task.extracted {origin:'auto'},
// уточнения — task.updated с тем же id, закрытия из речи — task.closed {source:'speech'}
// (история 7.6, FR-18) тем же фоновым вызовом извлечения, без отдельного запроса.
// Знает только про src/lib (AD-3).
// Запуски строго по одному; ошибка extractTasks — model.error {role:'llm'} без повтора (AD-9).
import { extractTasks, isDuplicate } from './lib/tasks.mjs';
import { reduce, nextTaskId } from './lib/state.mjs';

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

      // FR-18 / FR-6: закрытая Задача не обновляется и не переоткрывается — в окно
      // модели идут только открытые задачи: закрытых id модель не видит и не может
      // вернуть их в updated или closed.
      const tasks = [...state.tasks.values()]
        .filter((t) => t.closedAt === null)
        .map((t) => ({ id: t.id, text: t.text, owner: t.owner, due: t.due }));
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

      // Свежий журнал (AD-11): за 20 с ожидания llm список мог измениться (Команда 7.5
      // добавила или закрыла задачу, другое извлечение записало свои задачи). id новых
      // задач — по текущему журналу (nextTaskId), синхронно перед каждой записью.
      // Одна свежая свёртка на запись: по ней сверяем и закрытые задачи (не обновлять
      // и не закрывать повторно), и дубли added — иначе дубль проверялся по устаревшему
      // снимку и задача, добавленная Командой за время ожидания, получала второй
      // task.extracted. Дубли внутри одного ответа (added vs added) уже отсечены в
      // extractTasks; здесь added пополняем принятыми, чтобы не добавить дубль дважды.
      const fresh = () => reduce(journal.events()).tasks;
      let addedCount = 0;
      const accepted = [];
      for (const task of result.added) {
        const freshTasks = [...fresh().values()];
        if (isDuplicate(task, freshTasks, accepted)) continue;
        const id = nextTaskId(journal.events());
        journal.append('task.extracted', {
          id,
          text: task.text,
          owner: task.owner,
          due: task.due,
          origin: 'auto',
        });
        accepted.push({ ...task, id });
        addedCount += 1;
      }

      // Уточнения — только если значение отличается от текущего; пустые не пишем.
      let updatedCount = 0;
      for (const u of result.updated) {
        const current = fresh().get(u.id);
        if (!current) continue;
        // FR-6/FR-18: закрытую задачу не обновляем — повторное обсуждение закрытой
        // Задачи не должно менять её поля (снимок устарел за время ожидания llm).
        if (current.closedAt !== null) continue;
        const fields = {};
        if (u.owner && u.owner !== current.owner) fields.owner = u.owner;
        if (u.due && u.due !== current.due) fields.due = u.due;
        if (!Object.keys(fields).length) continue;
        updatedCount += 1;
        journal.append('task.updated', { id: u.id, ...fields });
      }

      // Автозакрытие из речи (история 7.6, FR-18): task.closed {source:'speech'} —
      // только под CLOSE_FROM_SPEECH=on; по умолчанию выключено до приёмки (SM-C4 с
      // полезной полнотой не пройден, см. eval/close-speech-2026-11-20.md). Закрытие
      // Командой (7.5) это не касается — оно в src/commands.mjs.
      // Защита от повторного закрытия: id берём из свежего журнала (id закрытых задач
      // уже не будет в списке открытых) — за 20 с ожидания llm задачу могли закрыть
      // Командой (7.5), и речевое закрытие не должно превратиться в дубль события.
      let closedCount = 0;
      if (config.CLOSE_FROM_SPEECH === 'on') {
        const stillOpen = new Set(
          [...reduce(journal.events()).tasks.values()]
            .filter((t) => t.closedAt === null)
            .map((t) => t.id),
        );
        for (const c of result.closed) {
          if (!stillOpen.has(c.id)) continue;
          journal.append('task.closed', { id: c.id, source: 'speech' });
          closedCount += 1;
        }
      }

      log(
        `окно ${window.length} фраз, +${addedCount} задач, ~${updatedCount} уточнений, ` +
          `x${closedCount} закрытий, ${Date.now() - startedAt} мс`,
      );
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
