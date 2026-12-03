// Исполнитель команд (src/commands.mjs): подписан на command.recognized с add_task
// (история 3.2) и close_task (история 7.5, FR-18). Текст add_task разбирает llm на
// {text, owner, due} и пишет task.added {origin:'manual'} без фильтра уверенности и
// без проверки дублей (FR-9). Текст close_task сопоставляет с ОТКРЫТЫМИ задачами
// через llm (matchCloseTask, AD-5): однозначно — task.closed {id, source:'command'}
// (время закрытия — t события), не однозначно — command.rejected, Задача не трогается.
// Ошибка llm — model.error {role:'llm'} и command.rejected без повтора (AD-9).
// Знает только про src/lib (AD-3). Запуски по одному: очередь промисов.
import { parseManualTask, matchCloseTask } from './lib/tasks.mjs';
import { nextTaskId, reduce } from './lib/state.mjs';

export function createCommands({ config, journal, log }) {
  // Очередь по одному: каждый следующий разбор ждёт окончания текущего.
  let queue = Promise.resolve();

  journal.subscribe('command.recognized', (ev) => {
    if (ev.action === 'close_task') {
      queue = queue.then(() => handleCloseTask(ev)).catch((err) => {
        log(`ошибка обработки команды закрытия: ${err.message}`);
      });
      return;
    }
    if (ev.action !== 'add_task') return; // show_tasks и chronology — не сюда
    queue = queue.then(() => handleAddTask(ev)).catch((err) => {
      // Очередь не должна вставать из-за неожиданной ошибки.
      log(`ошибка обработки команды: ${err.message}`);
    });
  });

  // Одна ручная задача: разобрать текст и добавить в Список (FR-9: всегда,
  // без фильтра уверенности и без проверки дублей).
  async function handleAddTask(ev) {
    const text = String(ev.text ?? '').trim();
    if (!text) {
      journal.append('command.rejected', {
        text: '',
        reason: 'нет текста задачи',
        phraseT: ev.phraseT,
      });
      log('команда отклонена: нет текста задачи');
      return;
    }

    let parsed;
    try {
      parsed = await parseManualTask(config, text);
    } catch (err) {
      // Сбой llm не роняет встречу и не повторяется (AD-9).
      journal.append('model.error', { role: 'llm', message: err.message });
      journal.append('command.rejected', {
        text,
        reason: 'не удалось разобрать задачу',
        phraseT: ev.phraseT,
      });
      log(`команда отклонена: не удалось разобрать задачу — «${text}» (${err.message})`);
      return;
    }

    // id новой задачи — по текущему журналу (nextTaskId), синхронно перед записью:
    // за время ожидания llm журнал мог пополниться (AD-11: id не повторяются).
    const id = nextTaskId(journal.events());

    journal.append('task.added', {
      id,
      text: parsed.text,
      owner: parsed.owner,
      due: parsed.due,
      origin: 'manual',
    });
    log(`ручная задача ${id}: «${parsed.text}» (${parsed.owner}, ${parsed.due})`);
  }

  // FR-18 (история 7.5): «Задача выполнена: …» — сопоставить текст с открытыми
  // задачами через llm. Однозначно — task.closed; иначе — command.rejected, задача
  // не трогается (наугад закрытая задача хуже незакрытой). Закрыть повторно нельзя:
  // уже закрытая id в candidate-список не попадает, повторный отказ с той же причиной.
  async function handleCloseTask(ev) {
    // Текст закрытия — из команды; для команды из чата ev.text — сообщение целиком
    // с префиксом «друг», сопоставлению это не мешает (текст всё равно через llm).
    const text = String(ev.text ?? '').trim();
    const source = ev.source === 'chat' ? 'chat' : undefined;

    const state = reduce(journal.events());
    const openTasks = [...state.tasks.values()].filter((t) => t.closedAt === null);
    if (!openTasks.length) {
      journal.append('command.rejected', {
        text,
        reason: 'открытых задач нет',
        phraseT: ev.phraseT,
        ...(source ? { source } : {}),
      });
      log(`команда отклонена: открытых задач нет — «${text}»`);
      return;
    }

    let match;
    try {
      match = await matchCloseTask(config, text, openTasks);
    } catch (err) {
      // Сбой llm не роняет встречу и не повторяется (AD-9); задача не тронута.
      journal.append('model.error', { role: 'llm', message: err.message });
      journal.append('command.rejected', {
        text,
        reason: 'не удалось сопоставить задачу',
        phraseT: ev.phraseT,
        ...(source ? { source } : {}),
      });
      log(`команда отклонена: не удалось сопоставить задачу — «${text}» (${err.message})`);
      return;
    }

    if (!match.id) {
      journal.append('command.rejected', {
        text,
        reason: match.reason,
        phraseT: ev.phraseT,
        ...(source ? { source } : {}),
      });
      log(`команда отклонена: ${match.reason} — «${text}»`);
      return;
    }

    journal.append('task.closed', {
      id: match.id,
      source: 'command',
      ...(ev.phraseT !== undefined ? { phraseT: ev.phraseT } : {}),
    });
    const closed = openTasks.find((t) => t.id === match.id);
    log(`задача ${match.id} закрыта командой: «${closed?.text ?? ''}»`);
  }

  return {
    // Выход: дождаться обработки всех принятых команд (снаружи ограничено таймаутом).
    // Замыкаем цепочку на noop, чтобы drain() не отдавал ошибку, даже если очередь
    // встала на отказе журнала (подписчики идут после нас).
    drain() {
      return queue.then(
        () => {},
        () => {},
      );
    },
  };
}
