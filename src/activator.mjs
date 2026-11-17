// Активатор (src/activator.mjs): подписан на phrase.recognized (история 3.1, AD-6).
// Активатор и действие в одной фразе — command.recognized {action, text, phraseT}.
// Фраза только с Активатором — ждёт действие в следующей фразе до 6 с от её конца;
// фраза принята как действие, если началась не позже дедлайна (её start ≤ pending.until).
// Просрочка — command.rejected по таймеру; действие не распознано — тоже
// command.rejected {text, reason, phraseT} (FR-11), на экран ничего.
import { findActivator, parseAction, parseAddTaskText, normalize } from './lib/command.mjs';

// Сколько ждать действие после фразы «только Активатор» (от конца её звука).
const ACTION_WAIT_MS = 6000;
// Запас таймера просрочки: сработает чуть позже дедлайна, чтобы успела прийти
// опоздавшая, но начавшаяся вовремя фраза.
const TIMER_GRACE_MS = 2500;

export function createActivator({ journal, log }) {
  // Ожидание действия после Активатора: { text, phraseT, until } (until — epoch ms дедлайна).
  let pending = null;
  // Таймер просрочки ожидания: отменяется, когда ожидание разрешилось.
  let pendingTimer = null;

  // Погасить ожидание: отменить таймер и очистить pending.
  function clearPending() {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    pending = null;
  }

  journal.subscribe('phrase.recognized', (ev) => {
    // Ожидание ещё висит, а дедлайн уже прошёл (таймер не успел сработать) —
    // Активатор без действия (FR-11).
    if (pending && Date.now() > pending.until) {
      journal.append('command.rejected', {
        text: pending.text,
        reason: 'после Активатора нет действия',
        phraseT: pending.phraseT,
      });
      log(`команда отклонена: после Активатора нет действия — «${pending.text}»`);
      clearPending();
    }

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
        if (result.action === 'chronology' || result.action === 'show_tasks') {
          journal.append('command.recognized', {
            action: result.action,
            text: ev.text,
            phraseT: ev.t,
          });
          log(`команда: ${result.action} — «${ev.text}»`);
        } else if (result.action === 'add_task') {
          const text = parseAddTaskText(ev.text);
          journal.append('command.recognized', { action: 'add_task', text, phraseT: ev.t });
          log(`команда: add_task — «${text}»`);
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
    const result = parseAction(found.rest);
    if (result.action === 'empty') {
      // Новое ожидание: прежнее (если было) считается погасшим.
      clearPending();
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
    const text = result.action === 'add_task' ? parseAddTaskText(ev.text) : ev.text;
    journal.append('command.recognized', { action: result.action, text, phraseT: ev.t });
    log(`команда: ${result.action} — «${ev.text}»`);
  });
}
