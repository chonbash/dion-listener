// Единственная свёртка журнала (AD-11): состояние встречи строится только из событий (AD-2).
// Чистая функция: без ввода-вывода и без импорта других модулей.

// Следующий id задачи: 'T' + (максимальный номер среди id вида T<число> в событиях
// task.extracted/task.added) + 1. Вызывать синхронно непосредственно перед journal.append,
// чтобы id не зависел от старого снимка состояния (AD-11: id не повторяются).
export function nextTaskId(events) {
  let max = 0;
  for (const ev of events) {
    if (ev.type !== 'task.extracted' && ev.type !== 'task.added') continue;
    const m = /^T(\d+)$/.exec(String(ev.id ?? ''));
    if (m) {
      const n = Number(m[1]);
      if (n > max) max = n;
    }
  }
  return `T${max + 1}`;
}

export function reduce(events) {
  const state = {
    room: null,
    guestName: null,
    joinedAt: null,
    leftAt: null,
    // Фразы: {t, start, end, text, speaker, speakerSource}; speaker дозаполняется speaker.resolved.
    phrases: [],
    // id → задача {id, text, owner, due, origin, closedAt}; неизвестные поля — строка «не указан».
    // closedAt: null — открыта, epoch ms — закрыта как выполненная (FR-18, task.closed).
    tasks: new Map(),
    // Внутренний индекс: t фразы → фраза, чтобы speaker.resolved не искал линейно (NFR-5).
    // В возвращаемое состояние не входит (см. конец функции).
    phraseIndex: new Map(),
    goal: null,
    // Источник цели: start | title | inferred (из goal.set).
    goalSource: null,
    // Название встречи в DION (из meeting.joined).
    title: null,
    // Тихий режим встречи (из последнего meeting.mode, иначе из meeting.joined): бот не показывает экран.
    silent: false,
    // Темы обсуждения: {t, title}.
    topics: [],
    // Хайлайты: {t, text}.
    highlights: [],
    commands: [],
    errors: [],
  };

  for (const ev of events) {
    switch (ev.type) {
      case 'meeting.joined':
        state.room = ev.room;
        state.guestName = ev.guestName;
        state.title = ev.title ?? null;
        state.silent = ev.silent === true;
        state.joinedAt = ev.t;
        break;

      case 'meeting.mode':
        // Режим может смениться при продолжении встречи — перекрывает meeting.joined.
        state.silent = ev.silent === true;
        break;

      case 'meeting.left':
        state.leftAt = ev.t;
        break;

      case 'phrase.recognized': {
        const phrase = {
          t: ev.t,
          start: ev.start,
          end: ev.end,
          text: ev.text,
          speaker: null,
          speakerSource: null,
        };
        state.phrases.push(phrase);
        state.phraseIndex.set(ev.t, phrase);
        break;
      }

      case 'speaker.resolved': {
        // Имя говорящего привязывается к фразе по t события phrase.recognized (AD-8).
        const phrase = state.phraseIndex.get(ev.phraseT);
        if (phrase) {
          phrase.speaker = ev.name;
          phrase.speakerSource = ev.source;
        }
        break;
      }

      case 'task.extracted':
      case 'task.added':
        state.tasks.set(ev.id, {
          id: ev.id,
          text: ev.text ?? 'не указан',
          owner: ev.owner ?? 'не указан',
          due: ev.due ?? 'не указан',
          origin: ev.origin ?? (ev.type === 'task.added' ? 'manual' : 'auto'),
          closedAt: null,
        });
        break;

      case 'task.updated': {
        // Изменение задачи — по id, отсутствующую задачу не создаём.
        const task = state.tasks.get(ev.id);
        if (task) {
          for (const key of ['text', 'owner', 'due', 'origin']) {
            if (ev[key] !== undefined) task[key] = ev[key];
          }
        }
        break;
      }

      case 'task.closed': {
        // FR-18: закрытие по id; отсутствующую задачу не создаём. Закрытие
        // необратимо: повторное task.closed для уже закрытой игнорируется —
        // так replay журнала (перезапуск, AD-2) не даёт дублей и вторых ответов.
        const task = state.tasks.get(ev.id);
        if (task && task.closedAt === null) task.closedAt = ev.t;
        break;
      }

      case 'goal.set':
        state.goal = ev.goal ?? null;
        state.goalSource = ev.source ?? null;
        break;

      case 'topic.started':
        state.topics.push({ t: ev.t, title: ev.title });
        break;

      case 'highlight.added':
        state.highlights.push({ t: ev.t, text: ev.text });
        break;

      case 'command.recognized':
      case 'command.rejected':
      case 'show.started':
      case 'show.stopped':
      // show.updated (история 7.1) — перерисовка Живого экрана: в журнал команд
      // Протокола не входит, кадры обновляются часто и это не команды.
      // show.deferred пишется только старыми журналами (Эпик 4): тип снят историей
      // 7.4, но свёртка читает его, чтобы Протокол восстановленной встречи не молчал.
      case 'show.deferred':
      // Чат встречи (Эпик 6): ответы бота и сообщения участников — тоже журнал команд.
      case 'chat.sent':
      case 'chat.received':
        state.commands.push(ev);
        break;

      case 'model.error':
        state.errors.push(ev);
        break;

      // speaker.active и прочие события на состояние пока не влияют.
      default:
        break;
    }
  }

  // Индекс — служебный: в возвращаемое состояние не попадает (NFR-5).
  const { phraseIndex, ...result } = state;
  return result;
}
