// Единственная свёртка журнала (AD-11): состояние встречи строится только из событий (AD-2).
// Чистая функция: без ввода-вывода и без импорта других модулей.
export function reduce(events) {
  const state = {
    room: null,
    guestName: null,
    joinedAt: null,
    leftAt: null,
    // Фразы: {t, start, end, text, speaker, speakerSource}; speaker дозаполняется speaker.resolved.
    phrases: [],
    // id → задача {id, text, owner, due, origin}; неизвестные поля — строка «не указан».
    tasks: new Map(),
    // Внутренний индекс: t фразы → фраза, чтобы speaker.resolved не искал линейно (NFR-5).
    // В возвращаемое состояние не входит (см. конец функции).
    phraseIndex: new Map(),
    goal: null,
    // Источник цели: start | title | inferred (из goal.set).
    goalSource: null,
    // Название встречи в DION (из meeting.joined).
    title: null,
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
        state.joinedAt = ev.t;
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
      case 'show.deferred':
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
