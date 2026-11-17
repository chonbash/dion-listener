// Рендер (src/render.mjs): состояние встречи → transcript.md и protocol.md (AD-10).
// Единственный код, формирующий эти файлы; состояние берёт только из свёртки src/lib/state.mjs (AD-11).
// Перестраивает оба файла целиком по подписке на журнал; пишет атомарно: временный файл + rename.
import { renameSync, writeFileSync } from 'node:fs';
import { reduce } from './lib/state.mjs';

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
};

// epoch ms → «HH:MM» локального времени (для хронологии).
function fmtClock(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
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
    '',
    '## Цель встречи',
    '',
    goal,
    '',
    '## Задачи',
    '',
  ];
  if (state.tasks.size) {
    lines.push('| Суть | Ответственный | Срок | Тип |', '| --- | --- | --- | --- |');
    for (const task of state.tasks.values()) {
      const kind = task.origin === 'manual' ? 'ручная' : 'авто';
      lines.push(`| ${cell(task.text)} | ${cell(task.owner)} | ${cell(task.due)} | ${kind} |`);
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
  lines.push(
    '',
    '## Журнал команд',
    '',
  );
  if (state.commands.length) {
    // Строка команды: «HH:MM — действие — «текст»»; отклонённая — «отклонена: причина».
    for (const ev of state.commands) {
      const time = fmtClock(ev.phraseT ?? ev.t);
      const text = cell(ev.text ?? '');
      if (ev.type === 'command.recognized') {
        const action = COMMAND_ACTIONS[ev.action] ?? ev.action ?? '';
        lines.push(`- ${time} — ${action} — «${text}»`);
      } else {
        lines.push(`- ${time} — отклонена: ${ev.reason ?? ''} — «${text}»`);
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
    'goal.set',
    'topic.started',
    'highlight.added',
    'command.recognized',
    'command.rejected',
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

  return { renderNow };
}
