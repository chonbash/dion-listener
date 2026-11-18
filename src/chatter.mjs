// Чатчик (src/chatter.mjs): отвечает в чат встречи на Команды (Эпик 6, история 6.2).
// Подписан на command.recognized, command.rejected и task.added {origin:'manual'};
// текст ответа строит buildChatText из свёртки журнала, отправляет через chat из installChat.
// Знает только про src/lib (AD-3): chat и buildChatText передаёт listen.mjs.
// Отправки строго по одной — очередь промисов; после успешной отправки — chat.sent.
// silent (тихий режим): на команды не отвечает; summary() при silentSummary шлёт итог
// при выходе. Ошибки не роняют обработчик — только лог.
import { reduce } from './lib/state.mjs';

// Сколько секунд ждать итог в чат при выходе (summary): отправка + пауза на доставку.
const SUMMARY_TIMEOUT_MS = 12000;

// Пауза после успешной отправки итога, чтобы страница не закрылась раньше доставки.
const DELIVERY_DELAY_MS = 3000;

export function createChatter({ journal, log, chat, buildChatText, silent = false, silentSummary = false }) {
  let queue = Promise.resolve(); // очередь: ответы отправляются по одному
  const sent = new Set(); // id задач, о добавлении которых уже ответили (на случай двойных событий)

  // Один ответ: текст из текущего состояния (AD-11), отправка, после успеха — chat.sent.
  async function sendAnswer(kind, extra) {
    const state = reduce(journal.events());
    const text = buildChatText(state, kind, extra);
    if (!text) return;
    let ok = false;
    try {
      ok = await chat.send(text);
    } catch (err) {
      log(`chat.send: ${err.message}`);
    }
    if (!ok) {
      log(`ответ в чат не отправлен: ${kind}`);
      return;
    }
    journal.append('chat.sent', { text, kind });
    log(`ответ в чат: ${kind}`);
  }

  // Поставить ответ в очередь (в тихом режиме — молчим).
  function enqueue(kind, extra) {
    if (silent) return;
    queue = queue.then(() => sendAnswer(kind, extra)).catch((err) => {
      // Очередь не должна вставать из-за неожиданной ошибки.
      log(`ошибка ответа в чат: ${err.message}`);
    });
  }

  journal.subscribe('command.recognized', (ev) => {
    if (ev.action === 'show_tasks') enqueue('tasks');
    else if (ev.action === 'chronology') enqueue('chronology');
  });

  // FR: ручная задача добавлена — подтвердить в чат. extra.task — задача из события.
  journal.subscribe('task.added', (ev) => {
    if (ev.origin !== 'manual') return;
    if (sent.has(ev.id)) return;
    sent.add(ev.id);
    enqueue('task_added', { task: { id: ev.id, text: ev.text, owner: ev.owner, due: ev.due } });
  });

  // Отклонённая команда — её причина уходит в чат; «заменена следующей командой» —
  // внутренняя очередь Показа (ответ даст новая команда), «тихий режим» — молчание по определению.
  // FR-11: голосовой отказ в чат не идёт — отвечаем ТОЛЬКО на команду из чата
  // (source === 'chat' у события отказа; отказ чатовой команды пишет source).
  journal.subscribe('command.rejected', (ev) => {
    if (ev.reason === 'заменена следующей командой' || ev.reason === 'тихий режим') return;
    // Источник отказа — только у чатовых событий (source === 'chat'); у голосового
    // отказа поля нет. Source отказов, записанных без него, chatter не угадывает:
    // голосовой отказ остаётся только в журнале (FR-11).
    if (ev.source !== 'chat') return;
    enqueue('rejected', { reason: ev.reason });
  });

  return {
    // Выход: отправить в чат итоги встречи и дождаться отправки не дольше 12 с
    // (внутри общего дедлайна выхода). В тихом режиме — только с silentSummary;
    // без фраз в журнале итогов нет и говорить не о чем.
    async summary() {
      if (silent && !silentSummary) return;
      const hasPhrases = journal.events().some((e) => e.type === 'phrase.recognized');
      if (!hasPhrases) return;
      const task = queue.then(async () => {
        await sendAnswer('summary');
        // Дать DION доставить сообщение до закрытия страницы.
        await new Promise((resolve) => setTimeout(resolve, DELIVERY_DELAY_MS));
      }).catch((err) => {
        log(`ошибка итога в чат: ${err.message}`);
      });
      await Promise.race([
        task,
        new Promise((resolve) => setTimeout(resolve, SUMMARY_TIMEOUT_MS)),
      ]);
    },
  };
}
