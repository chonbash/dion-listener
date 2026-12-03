// Активатор (src/activator.mjs): подписан на phrase.recognized (история 3.1, AD-6).
// Активатор и действие в одной фразе — command.recognized {action, text, phraseT}.
// Фраза только с Активатором — ждёт действие в следующей фразе до 6 с от её конца;
// фраза принята как действие, если началась не позже дедлайна (её start ≤ pending.until).
// Просрочка — command.rejected по таймеру; действие не распознано — тоже
// command.rejected {text, reason, phraseT} (FR-11), на экран ничего.
// silent (тихий режим): команды Показа (show_tasks, chronology) отклоняются сразу —
// экран бот не показывает; «добавь задачу» работает как обычно.
// Команды из чата (Эпик 6, история 6.2): тот же silent; парсит parseChatCommand.
import { findActivator, parseAction, parseAddTaskText, parseCloseTaskText, normalize, parseChatCommand } from './lib/command.mjs';

// Сколько ждать действие после фразы «только Активатор» (от конца её звука).
const ACTION_WAIT_MS = 6000;
// Запас таймера просрочки: сработает чуть позже дедлайна, чтобы успела прийти
// опоздавшая, но начавшаяся вовремя фраза.
const TIMER_GRACE_MS = 2500;

export function createActivator({ journal, log, silent = false }) {
  // Ожидание действия после Активатора: { text, phraseT, until } (until — epoch ms дедлайна).
  let pending = null;
  // Таймер просрочки ожидания: отменяется, когда ожидание разрешилось.
  let pendingTimer = null;

  // Признать действие: show_tasks/chronology — команда Показа (в тихом режиме — отказ),
  // add_task — ручная задача (экрана не требует, работает всегда).
  function acceptAction(action, text, phraseT) {
    if (action === 'chronology' || action === 'show_tasks') {
      if (silent) {
        journal.append('command.rejected', { text, reason: 'тихий режим', phraseT });
        log(`команда отклонена: тихий режим — «${text}»`);
      } else {
        journal.append('command.recognized', { action, text, phraseT });
        log(`команда: ${action} — «${text}»`);
      }
    } else if (action === 'add_task') {
      journal.append('command.recognized', { action: 'add_task', text, phraseT });
      log(`команда: add_task — «${text}»`);
    } else if (action === 'close_task') {
      // close_task экрана не требует (FR-18: закрытие не зависит от режима),
      // тихий режим его не отклоняет — идёт как есть.
      journal.append('command.recognized', { action: 'close_task', text, phraseT });
      log(`команда: close_task — «${text}»`);
    }
  }

  // Погасить ожидание: отменить таймер и очистить pending.
  function clearPending() {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    pending = null;
  }

  journal.subscribe('phrase.recognized', (ev) => {
    // Истечение ожидания проверяет только таймер: ASR отдаёт фразу через 1–3 с
    // после её конца, и проверка по настенным часам отбрасывала бы действие,
    // начавшееся вовремя. Фраза принята как действие, если её start ≤ pending.until.
    const found = findActivator(ev.text);

    // Активатора нет: если ждём действие и эта фраза началась не позже дедлайна,
    // она и есть действие (история 3.1).
    if (!found) {
      if (pending) {
        if (ev.start > pending.until) {
          // Фраза началась после дедлайна — ожидание погасло, это не действие.
          journal.append('command.rejected', {
            text: pending.text,
            reason: 'после Активатора нет действия',
            phraseT: pending.phraseT,
          });
          log(`команда отклонена: после Активатора нет действия — «${pending.text}»`);
          clearPending();
          return;
        }
        const result = parseAction(normalize(ev.text));
        if (result.action === 'chronology' || result.action === 'show_tasks' || result.action === 'add_task' || result.action === 'close_task') {
          const text =
            result.action === 'add_task'
              ? parseAddTaskText(ev.text)
              : result.action === 'close_task'
                ? parseCloseTaskText(ev.text)
                : ev.text;
          acceptAction(result.action, text, ev.t);
        } else {
          // Слово «задач…» без действия — Активатор так и остался без действия.
          journal.append('command.rejected', {
            text: pending.text,
            reason: 'после Активатора нет действия',
            phraseT: pending.phraseT,
          });
          log(`команда отклонена: после Активатора нет действия — «${pending.text}»`);
        }
        clearPending();
      }
      return;
    }

    // Активатор есть: действие в этой же фразе.
    // Новая команда с Активатором отменяет прежнее ожидание (без записи отказа).
    clearPending();
    const result = parseAction(found.rest);
    if (result.action === 'empty') {
      // Новое ожидание.
      pending = { text: ev.text, phraseT: ev.t, until: (ev.end ?? ev.t) + ACTION_WAIT_MS };
      log(`активатор без действия, жду до ${new Date(pending.until).toISOString()}`);
      // Таймер просрочки: чуть позже дедлайна; если к срабатыванию ожидание всё
      // ещё висит — Активатор остался без действия (FR-11).
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        if (!pending) return;
        journal.append('command.rejected', {
          text: pending.text,
          reason: 'после Активатора нет действия',
          phraseT: pending.phraseT,
        });
        log(`команда отклонена: после Активатора нет действия — «${pending.text}»`);
        pending = null;
      }, Math.max(0, pending.until - Date.now() + TIMER_GRACE_MS));
      return;
    }
    if (result.action === null) {
      journal.append('command.rejected', {
        text: ev.text,
        reason: 'действие не распознано',
        phraseT: ev.t,
      });
      log(`команда отклонена: действие не распознано — «${ev.text}»`);
      return;
    }
    const text =
      result.action === 'add_task'
        ? parseAddTaskText(ev.text)
        : result.action === 'close_task'
          ? parseCloseTaskText(ev.text)
          : ev.text;
    acceptAction(result.action, text, ev.t);
  });

  // Команды из чата (история 6.2): сообщение с префиксом «друг» — та же Команда,
  // что после Активатора в голосе, но без ожидания действия следующей фразой.
  // Чат — не источник задач: сообщение без префикса не отклоняется и не разбирается.
  journal.subscribe('chat.received', (ev) => {
    const parsed = parseChatCommand(ev.text);
    if (!parsed) return; // не команда — обычное сообщение чата, в журнал команд не идёт
    if (parsed.action === null) {
      journal.append('command.rejected', {
        text: ev.text,
        reason: 'действие не распознано',
        source: 'chat',
      });
      log(`команда из чата отклонена: действие не распознано — «${ev.text}»`);
      return;
    }
    // close_task экрана не требует (FR-18: закрытие не зависит от режима), тихий
    // режим его не отклоняет; следующая проверка касается только команд Показа.
    if ((parsed.action === 'show_tasks' || parsed.action === 'chronology') && silent) {
      journal.append('command.rejected', {
        text: ev.text,
        reason: 'тихий режим',
        source: 'chat',
      });
      log(`команда из чата отклонена: тихий режим — «${ev.text}»`);
      return;
    }
    journal.append('command.recognized', {
      action: parsed.action,
      // Текст команды — исходное сообщение целиком (parsed.text — только остаток
      // после префикса «друг», в журнале и экране он был бы обрезан).
      text: ev.text,
      source: 'chat',
    });
    log(`команда из чата: ${parsed.action} — «${ev.text}»`);
  });
}
