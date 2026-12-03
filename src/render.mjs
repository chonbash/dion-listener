// Рендер (src/render.mjs): состояние встречи → transcript.md и protocol.md (AD-10).
// Единственный код, формирующий эти файлы; состояние берёт только из свёртки src/lib/state.mjs (AD-11).
// Перестраивает оба файла целиком по подписке на журнал; пишет атомарно: временный файл + rename.
import { renameSync, writeFileSync } from 'node:fs';
import { reduce } from './lib/state.mjs';
import { formatFull, formatShort, resolveDue } from './lib/dates.mjs';

// Значение → ячейка markdown-таблицы: без труб и переносов.
function cell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

// epoch ms → «HH:MM:SS» локального времени (для расшифровки).
function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// epoch ms → «DD.MM.YYYY, HH:MM» (дата встречи в заголовках).
function fmtDate(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Длительность встречи в виде «1 ч 05 мин» или «42 мин».
function fmtDuration(ms) {
  const totalMin = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h ? `${h} ч ${String(m).padStart(2, '0')} мин` : `${m} мин`;
}

// transcript.md: заголовок, дата, по фразе на строку с временем от joinedAt.
function renderTranscript(state) {
  const lines = [
    `# Расшифровка встречи ${state.room ?? '—'}`,
    '',
    `Дата: ${fmtDate(state.joinedAt ?? state.phrases[0]?.start ?? Date.now())}`,
    '',
  ];
  // Время фразы — локальное время начала фразы. Между фразами пустая строка:
  // иначе Markdown склеивает соседние строки в один абзац.
  for (const p of state.phrases) {
    const time = state.joinedAt === null && state.phrases[0]?.start === undefined
      ? '--:--:--'
      : fmtTime(p.start);
    const inferred = p.speakerSource === 'inferred' ? ' (предп.)' : '';
    lines.push(`**[${time}] ${p.speaker ?? '—'}${inferred}:** ${p.text}`, '');
  }
  if (!state.phrases.length) {
    lines.push('Фраз пока нет.');
  }
  return lines.join('\n') + '\n';
}

// Источник цели — по-человечески в скобках (goal.set.source).
const GOAL_SOURCES = {
  start: 'прозвучала в начале встречи',
  title: 'название встречи в DION',
  inferred: 'выведена из разговора',
};

// Действие Команды по-русски для Журнала команд (command.recognized.action).
const COMMAND_ACTIONS = {
  show_tasks: 'показать задачи',
  add_task: 'добавить задачу',
  chronology: 'хронология',
  close_task: 'закрыть задачу',
};

// epoch ms → «HH:MM» локального времени (для хронологии).
function fmtClock(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Первая буква строки — заглавная (суть задачи в Показе и Протоколе).
function upperFirst(s) {
  const str = String(s ?? '');
  return str ? str[0].toUpperCase() + str.slice(1) : str;
}

// Показ (Эпик 4): состояние → содержимое кадра демонстрации. Чистая функция:
// только state и действие, без ввода-вывода. sections рисует canvas из src/browser.mjs.
// Здесь никакой обрезки и лимитов: текст целиком, раскладка в кадр — при отрисовке.

// Дата срока задачи или null (срок не сводится к дате). База — день встречи:
// joinedAt, а если встречи ещё нет в журнале — первая фраза.
function dueDate(state, task) {
  const base = state.joinedAt ?? state.phrases[0]?.start;
  return resolveDue(task.due, base ?? Date.now())?.date ?? null;
}

// Секция «Highlights» для прежних видов show_tasks и chronology (LIVE_BOARD=0):
// хайлайты в порядке появления, meta — время «HH:MM». Пусто — один item-заглушка.
function highlightSection(state) {
  return { title: 'Highlights', items: highlightItems(state) };
}

// Items хайлайтов в порядке появления, meta — время «HH:MM». Пусто — заглушка.
function highlightItems(state) {
  const items = state.highlights.map((h) => ({ text: `• ${h.text}`, meta: fmtClock(h.t) }));
  if (!items.length) items.push({ text: 'Пока нет', meta: '' });
  return items;
}

// Items Задач для секции «Задачи» обоих видов. Открытые по порядку, под ними
// закрытые с пометкой «выполнено» (FR-14/FR-18); нумерация закрытых продолжает
// открытые: тот же Список, нижняя часть (FR-16).
// Тип задачи (FR-8): из разговора или добавленная Командой.
// Срок — краткая календарная дата; если свести нельзя — исходная формулировка.
// Закрытые (замечание ревью 7.5): ответственный, срок и тип остаются в meta
// вместе с пометкой «выполнено · <время>» — закрытие не стирает карточку.
// Закрытость — явное поле closed (история 7.2): раскладка общего кадра выбирает
// им масштаб по одним открытым, не разбирая текст meta. В прежних видах поле
// остаётся служебным (сборка общего кадра не менялась).
function taskItems(state) {
  const all = [...state.tasks.values()];
  const open = all.filter((t) => t.closedAt === null);
  const closed = all.filter((t) => t.closedAt !== null);
  const taskItem = (task, i, done) => {
    const kind = task.origin === 'manual' ? 'ручная' : 'авто';
    const date = dueDate(state, task);
    const due = date ? formatShort(date) : task.due;
    const meta = `${task.owner} · ${due} · ${kind}`;
    return {
      text: `${i + 1}. ${upperFirst(task.text)}`,
      meta: done ? `${meta} · выполнено · ${fmtClock(task.closedAt)}` : meta,
      closed: done === true,
    };
  };
  const items = open.map((task, i) => taskItem(task, i, false));
  closed.forEach((task, i) => items.push(taskItem(task, open.length + i, true)));
  if (!items.length) items.push({ text: 'Задач пока нет', meta: '', closed: false });
  return items;
}

function taskSection(state) {
  return { title: 'Задачи', items: taskItems(state) };
}

// Items секции «Хронология» общего кадра (история 7.2): цель, темы, выполненные
// задачи (FR-14/FR-18 — закрытые попадают в Хронологию со временем закрытия,
// как в protocol.md). Пустая Хронология — явное сообщение (строка-заглушка).
function chronologyItems(state) {
  const items = [{ text: `Цель: ${state.goal || 'не определена'}`, meta: '' }];
  for (const topic of state.topics) items.push({ text: `Тема: ${topic.title}`, meta: fmtClock(topic.t) });
  const closed = [...state.tasks.values()].filter((t) => t.closedAt !== null).sort((a, b) => a.closedAt - b.closedAt);
  for (const task of closed) items.push({ text: `Выполнено: ${upperFirst(task.text)}`, meta: fmtClock(task.closedAt) });
  if (items.length === 1 && !state.goal) items.push({ text: 'Хронология пока пуста', meta: '' });
  return items;
}

// Общий кадр Живого экрана (история 7.2, FR-16): секции по порядку —
// «Задачи» (открытые, под ними закрытые с пометкой «выполнено»), «Хронология»
// (цель, темы, выполненные задачи), «Хайлайты». Пустая Хронология — явное
// сообщение, а не пустое место. Кадр строится и на Команду «Хронология»
// (отдельный вид при Живом экране не включается, 7.3); прежние виды
// show_tasks/chronology с таймером живут в режиме LIVE_BOARD=0.
// Флаг commonFrame отмечает общий кадр для отрисовки (src/browser.mjs): для него
// свой путь раскладки с приоритетом открытых задач; прежние виды флага не несут.
function buildLiveBoard(state) {
  return {
    commonFrame: true,
    sections: [
      taskSection(state),
      { title: 'Хронология', items: chronologyItems(state) },
      { title: 'Хайлайты', items: highlightItems(state) },
    ],
  };
}

export function buildShow(state, action) {
  // Живой экран (история 7.2): show_tasks и chronology — один общий кадр.
  if (action === 'live_board') return buildLiveBoard(state);

  if (action === 'show_tasks') {
    // Прежний вид с таймером (LIVE_BOARD=0, Эпик 4): открытые, под ними закрытые
    // (общая логика taskItems), справа — хайлайты.
    return { sections: [taskSection(state), highlightSection(state)] };
  }

  // chronology: цель, темы, хайлайты — все без ограничений, влезет решают при отрисовке.
  const topicItems = state.topics.map((topic) => ({
    text: topic.title,
    meta: fmtClock(topic.t),
  }));
  if (!topicItems.length) topicItems.push({ text: 'пока нет', meta: '' });
  return {
    sections: [
      { title: 'Цель', items: [{ text: state.goal || 'не определена', meta: '' }] },
      { title: 'Темы', items: topicItems },
      highlightSection(state),
    ],
  };
}

// Чат встречи (Эпик 6): состояние → обычный текст ответа в чат (без Markdown:
// в ленте DION он не рисуется). Чистая функция: kind — тип ответа, extra —
// дополнительные данные ({task} для task_added, {reason} для rejected).
export function buildChatText(state, kind, extra = {}) {
  // Строка задачи: «N. Суть — Ответственный — срок»; срок — краткая дата или исходная формулировка.
  const taskLine = (task, i) => {
    const date = dueDate(state, task);
    const due = date ? formatShort(date) : task.due;
    return `${i + 1}. ${upperFirst(task.text)} — ${task.owner} — ${due}`;
  };
  // Блок «Задачи:» — общий для tasks и summary; пустой список — «Задач пока нет.».
  // Закрытые (FR-18/FR-14) — с пометкой «выполнено», в общем списке после открытых.
  const taskBlock = () => {
    const all = [...state.tasks.values()];
    const open = all.filter((t) => t.closedAt === null);
    const closed = all.filter((t) => t.closedAt !== null);
    const lines = ['Задачи:'];
    if (!all.length) {
      lines.push('Задач пока нет.');
      return lines;
    }
    open.forEach((task, i) => {
      const mark = task.origin === 'manual' ? ' (ручная)' : '';
      lines.push(`${taskLine(task, i)}${mark}`);
    });
    closed.forEach((task, i) => {
      lines.push(`${taskLine(task, open.length + i)} — выполнено`);
    });
    return lines;
  };
  // Блок «Решения:» — хайлайты маркерами; пустой — блок не выводится вовсе.
  const decisionBlock = () => {
    if (!state.highlights.length) return [];
    return ['Решения:', ...state.highlights.map((h) => `• ${h.text}`)];
  };

  switch (kind) {
    case 'tasks':
      return [...taskBlock(), ...decisionBlock()].join('\n');
    case 'chronology': {
      const topicLine = state.topics.length
        ? `Темы: ${state.topics.map((t) => t.title).join('; ')}`
        : 'Темы: пока нет';
      return [
        `Цель: ${state.goal || 'не определена'}`,
        topicLine,
        ...decisionBlock(),
      ].join('\n');
    }
    case 'task_added': {
      // Задача из события task.added/task.extracted; нумерация — её позиция в списке.
      const task = extra.task ?? {};
      const tasks = [...state.tasks.values()];
      const index = Math.max(0, tasks.findIndex((t) => t.id === task.id));
      return `Добавил: ${taskLine({ ...task, text: upperFirst(task.text ?? ''), owner: task.owner ?? 'не указан', due: task.due ?? 'не указан' }, index)}`;
    }
    case 'task_closed': {
      // FR-18 (история 7.5): подтверждение закрытия — «Выполнил: <суть>».
      const task = extra.task ?? {};
      return `Выполнил: ${upperFirst(task.text ?? '')}`;
    }
    // FR-11 (история 7.4): ответ на любую отклонённую Команду — короткая причина.
    // Отказ «экран занят» (FR-13) имеет свою формулировку: с именем показывающего
    // («показывает <имя>») или безымянная («участник показывает свой экран»).
    case 'rejected': {
      const reason = String(extra.reason ?? '');
      const shows = /^показывает (.+)$/.exec(reason);
      if (shows) return `Не могу начать демонстрацию, так как ${shows[1]} показывает свой экран`;
      if (reason === 'участник показывает свой экран') return 'Не могу начать демонстрацию, так как участник показывает свой экран';
      return `Не выполнил команду: ${reason}`;
    }
    case 'summary':
      return [
        'Итоги встречи',
        `Цель: ${state.goal || 'не определена'}`,
        ...taskBlock(),
        ...decisionBlock(),
        'Протокол сохранён.',
      ].join('\n');
    default:
      return '';
  }
}

// protocol.md: цель, задачи, хронология, журнал команд, сбои моделей. Только Markdown (FR-15).
function renderProtocol(state) {
  const started = state.joinedAt ?? state.phrases[0]?.start ?? null;
  const date = started === null ? '—' : fmtDate(started);
  const duration = started !== null && state.leftAt !== null ? fmtDuration(state.leftAt - started) : '—';
  const goal = state.goal
    ? `${state.goal} (${GOAL_SOURCES[state.goalSource] ?? state.goalSource ?? 'источник не указан'})`
    : 'не определена';
  const lines = [
    `# Протокол встречи ${state.room ?? '—'}`,
    '',
    `Дата: ${date} · Длительность: ${duration}`,
    // Тихий режим (meeting.joined.silent): бот не показывал экран.
    ...(state.silent ? ['', 'Режим: тихий (только слушал)', ''] : []),
    '',
    '## Цель встречи',
    '',
    goal,
    '',
    '## Задачи',
    '',
  ];
  if (state.tasks.size) {
    lines.push('| Суть | Ответственный | Срок | Тип | Статус |', '| --- | --- | --- | --- | --- |');
    for (const task of state.tasks.values()) {
      const kind = task.origin === 'manual' ? 'ручная' : 'авто';
      // Срок — формулировка из разговора плюс точная дата в скобках, если она выводится.
      const date = dueDate(state, task);
      const due = date ? `${task.due} (${formatFull(date)})` : task.due;
      // FR-14/FR-18: закрытая Задача остаётся в Списке с пометкой «выполнено».
      const status = task.closedAt !== null ? `выполнено (${fmtClock(task.closedAt)})` : 'открыта';
      lines.push(`| ${cell(upperFirst(task.text))} | ${cell(task.owner)} | ${cell(due)} | ${kind} | ${status} |`);
    }
  } else {
    lines.push('Задач пока нет.');
  }
  lines.push(
    '',
    '## Хронология',
    '',
    '### Темы',
    '',
  );
  if (state.topics.length) {
    state.topics.forEach((topic, i) => {
      lines.push(`${i + 1}. ${fmtClock(topic.t)} — ${topic.title}`);
    });
  } else {
    lines.push('пока нет');
  }
  lines.push(
    '',
    '### Хайлайты',
    '',
  );
  if (state.highlights.length) {
    for (const h of state.highlights) {
      lines.push(`- ${fmtClock(h.t)} — ${h.text}`);
    }
  } else {
    lines.push('пока нет');
  }
  // FR-14/FR-18: закрытые Задачи попадают в Хронологию со временем закрытия.
  lines.push(
    '',
    '### Выполненные задачи',
    '',
  );
  const closedTasks = [...state.tasks.values()].filter((t) => t.closedAt !== null);
  if (closedTasks.length) {
    closedTasks
      .sort((a, b) => a.closedAt - b.closedAt)
      .forEach((task) => {
        lines.push(`- ${fmtClock(task.closedAt)} — ${upperFirst(task.text)} (${task.id})`);
      });
  } else {
    lines.push('пока нет');
  }
  lines.push(
    '',
    '## Журнал команд',
    '',
  );
  if (state.commands.length) {
    // Строка журнала: «HH:MM — …» — локальное время события (ev.t); события в порядке журнала.
    // Отклонённая команда — «отклонена: причина».
    for (const ev of state.commands) {
      const time = fmtClock(ev.t);
      if (ev.type === 'show.started') {
        // Задержка показа — десятые доли секунды, через запятую.
        const lat = Number.isFinite(ev.latencyMs) ? ` (задержка ${(ev.latencyMs / 1000).toFixed(1).replace('.', ',')} с)` : '';
        // Кадр Показа — relative-ссылка на PNG в каталоге встречи (протокол открывается офлайн).
        const link = ev.file ? ` — [кадр](${ev.file})` : '';
        lines.push(`- ${time} — показано на экране${lat}${link}`);
      } else if (ev.type === 'show.stopped') {
        lines.push(`- ${time} — Показ выключен`);
      } else if (ev.type === 'show.updated') {
        // Живой экран перерисован сам (история 7.1, FR-16): событие и задержка (NFR-7).
        const lat = Number.isFinite(ev.latencyMs) ? ` (задержка ${(ev.latencyMs / 1000).toFixed(1).replace('.', ',')} с)` : '';
        lines.push(`- ${time} — кадр обновлён: ${ev.event ?? ''}${lat}`);
      } else if (ev.type === 'show.deferred') {
        // Снятый тип (история 7.4): встречается только в старых журналах (Эпик 4),
        // строка сохранена, чтобы Протокол восстановленной встречи не отличался.
        lines.push(`- ${time} — экран занят другим участником, ответ ждёт`);
      } else if (ev.type === 'chat.sent') {
        // Ответ в чат (Эпик 6): текст не повторяем — он в событии журнала.
        lines.push(`- ${time} — ответ в чат (${ev.kind ?? ''})`);
      } else if (ev.type === 'chat.received') {
        // Сообщение из чата: выводим все chat.received (часть 2 решит, что из них команды).
        const text = String(ev.text ?? '').replace(/\r?\n/g, ' ');
        lines.push(`- ${time} — в чате от ${ev.author ?? '—'}: «${text}»`);
      } else {
        const text = cell(ev.text ?? '');
        if (ev.type === 'command.recognized') {
          const action = COMMAND_ACTIONS[ev.action] ?? ev.action ?? '';
          lines.push(`- ${time} — ${action} — «${text}»`);
        } else {
          lines.push(`- ${time} — отклонена: ${ev.reason ?? ''} — «${text}»`);
        }
      }
    }
  } else {
    lines.push('команд не было');
  }
  if (state.errors.length) {
    // Сбои моделей: количество по ролям (asr / llm).
    const byRole = {};
    for (const ev of state.errors) {
      const role = ev.role ?? '—';
      byRole[role] = (byRole[role] ?? 0) + 1;
    }
    lines.push('', '## Сбои моделей', '');
    for (const [role, count] of Object.entries(byRole)) {
      lines.push(`- ${role}: ${count}`);
    }
  }
  return lines.join('\n') + '\n';
}

export function createRender({ journal, dir, log }) {
  // Атомарная запись: во временный файл и переименованием на место.
  function writeAtomic(name, content) {
    const tmp = `${dir}/${name}.${process.pid}.tmp`;
    writeFileSync(tmp, content);
    renameSync(tmp, `${dir}/${name}`);
  }

  // Полная перестройка обоих файлов из свёртки журнала (AD-10, AD-11).
  // Сбрасывает отложенную перерисовку: всё, что накопилось, будет записано сейчас.
  function renderNow() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const state = reduce(journal.events());
    writeAtomic('transcript.md', renderTranscript(state));
    writeAtomic('protocol.md', renderProtocol(state));
  }

  // Троттлинг (NFR-5): перерисовка не чаще раза в секунду. Первое событие рисует сразу,
  // следующие в течение секунды откладываются одним таймером на 1000 мс.
  let timer = null;
  function scheduleRender() {
    if (timer !== null) return; // отложенная перерисовка уже запланирована
    timer = setTimeout(() => {
      timer = null;
      try {
        renderNow();
      } catch (err) {
        log(`ошибка записи файлов: ${err.message}`);
      }
    }, 1000);
  }

  // Перестраиваем на значимых событиях; на прочие (speaker.active, phrase от других) — не тратимся.
  const RENDER_TYPES = new Set([
    'phrase.recognized',
    'speaker.resolved',
    'task.extracted',
    'task.updated',
    'task.added',
    'task.closed',
    'goal.set',
    'topic.started',
    'highlight.added',
    'command.recognized',
    'command.rejected',
    'show.started',
    'show.stopped',
    'show.updated',
    'show.deferred',
    'chat.sent',
    'chat.received',
    'meeting.joined',
    'meeting.left',
    'model.error',
  ]);
  journal.subscribe('*', (event) => {
    if (!RENDER_TYPES.has(event.type)) return;
    try {
      scheduleRender();
    } catch (err) {
      log(`ошибка записи файлов: ${err.message}`);
    }
  });

  return { renderNow, scheduleRender };
}
