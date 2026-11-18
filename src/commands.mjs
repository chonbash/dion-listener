// Исполнитель команд (src/commands.mjs): подписан на command.recognized с add_task
// (история 3.2). Текст команды разбирает llm на {text, owner, due} и пишет
// task.added {origin:'manual'} без фильтра уверенности и без проверки дублей (FR-9).
// Ошибка llm — model.error {role:'llm'} и command.rejected без повтора (AD-9).
// Знает только про src/lib (AD-3). Запуски по одному: очередь промисов.
import { parseManualTask } from './lib/tasks.mjs';
import { nextTaskId } from './lib/state.mjs';

export function createCommands({ config, journal, log }) {
  // Очередь по одному: каждый следующий разбор ждёт окончания текущего.
  let queue = Promise.resolve();

  journal.subscribe('command.recognized', (ev) => {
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
