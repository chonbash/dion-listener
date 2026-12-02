// Журнал событий встречи (AD-2, AD-11): events.jsonl дописывается и никогда не правится.
// Запись и рассылку событий подписчикам делает только этот модуль, по одному событию за раз.
// Формат events.jsonl — источник правды, не меняется (issue #4).
import { appendFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { makeEvent } from './events.mjs';

// Число → локальное время «ГГГГ-ММ-ДД ЧЧ:ММ:СС.ммм» (для debug.log, как в консоли).
function localTime(ms) {
  const d = new Date(ms);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

// Отладочный лог встречи (issue #4, выбран формат «текстовый debug.log»): человекочитаемые
// строки в стиле консоли модулей — «<время> [<модуль>] <текст>». Дописывается, никогда не
// правится. Ошибки записи не должны ронять встречу: append возвращает false и молчит.
// На продолжении прерванной встречи файл дописывается к прежним строкам — как events.jsonl.
export function createDebugLog(dir) {
  mkdirSync(dir, { recursive: true });
  const file = `${dir}/debug.log`;
  let enabled = true;
  return {
    // Строка лога: append('journal', 'текст') → «2026-12-02 15:00:00.001 [journal] текст».
    // Время берётся из event.t, когда он есть (иначе — текущее время): порядок строк
    // совпадает с порядком строк events.jsonl, включая события, записанные в прошлом запуске.
    append(module, text, at = null) {
      if (!enabled) return false;
      const stamp = Number.isFinite(at) ? at : Date.now();
      try {
        appendFileSync(file, `${localTime(stamp)} [${module}] ${text}\n`);
        return true;
      } catch {
        // Отладочный вывод не важнее встречи: не пишем больше и не падаем.
        enabled = false;
        console.log('[debug-log] не удалось дописать debug.log — отладочный вывод отключён');
        return false;
      }
    },
  };
}

// Событие журнала → одна строка для debug.log: «<тип> <поля через пробел>».
// Поля идут в порядке объявления объекта; t и type в полях не дублируются.
function formatEvent(event) {
  const parts = [];
  for (const [key, value] of Object.entries(event)) {
    if (key === 't' || key === 'type') continue;
    parts.push(`${key}=${value}`);
  }
  return parts.length ? `${event.type} ${parts.join(' ')}` : event.type;
}

// Прочитать журнал events.jsonl из каталога dir → массив событий (AD-11: единственный
// способ читать журнал). Файла нет — пустой массив; повреждённые строки пропускаются.
export function readEvents(dir) {
  const file = `${dir}/events.jsonl`;
  if (!existsSync(file)) return [];
  const all = [];
  const raw = readFileSync(file, 'utf8');
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      all.push(JSON.parse(line));
    } catch {
      console.log('[journal] пропущена повреждённая строка журнала');
    }
  }
  return all;
}

// Фабрика журнала: открывает (или создаёт) каталог dir и восстанавливает события из events.jsonl.
// debug (необязательно) — отладочный лог из createDebugLog: каждое записанное событие
// дублируется в debug.log человекочитаемой строкой (issue #4). Формат events.jsonl не меняется.
export function createJournal(dir, { debug = null } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = `${dir}/events.jsonl`;

  // Восстановление после перезапуска (AD-2): читаем существующий журнал в память.
  const all = readEvents(dir);
  // Повреждённый хвост (не кончается '\n') не склеиваем со следующим событием.
  if (existsSync(file)) {
    const raw = readFileSync(file, 'utf8');
    if (raw.length && !raw.endsWith('\n')) {
      appendFileSync(file, '\n');
      console.log('[journal] добавлен перевод строки в конец повреждённого журнала');
    }
  }
  if (all.length) console.log(`[journal] восстановлено событий: ${all.length}`);

  // Подписчики: types — массив типов, all — подписка на всё ('*').
  const subs = [];
  // Очередь рассылки: события, появившиеся из обработчиков, становятся после текущего.
  const queue = [];
  let delivering = false;
  // Журнал запечатан (seal): после meeting.left поздние ответы моделей не пишутся.
  let sealed = false;

  // Рассылка по одному событию за раз: на каждом шаге берём ближайшее из очереди и
  // вызываем подписчиков, записанных на момент шага, — добавленные во время рассылки
  // получают только следующие события. События, появившиеся из обработчиков, встают в
  // очередь и рассылаются после текущего — по одному, в том же порядке, что и в all[].
  function deliverOne(event) {
    const listeners = subs.filter(
      (s) => s.all || s.types.includes(event.type),
    );
    for (const sub of listeners) {
      try {
        sub.handler(event, api);
      } catch (err) {
        // Ошибка обработчика не роняет рассылку.
        console.log(`[journal] ошибка обработчика ${event.type}: ${err.message}`);
      }
    }
  }

  function deliverLoop() {
    delivering = true;
    while (queue.length) deliverOne(queue.shift());
    delivering = false;
  }

  const api = {
    // Дописать событие в журнал: синхронно в events.jsonl, затем рассылка по очереди.
    // После seal() принимает только meeting.left; прочие события отбрасываются,
    // чтобы протокол совпадал с журналом. Отброшенное событие — null.
    append(type, fields = {}) {
      if (sealed && type !== 'meeting.left') {
        console.log(`[journal] событие после завершения встречи отброшено: ${type}`);
        return null;
      }
      const event = makeEvent(type, fields);
      appendFileSync(file, JSON.stringify(event) + '\n');
      if (debug) debug.append('journal', formatEvent(event), event.t);
      all.push(event);
      queue.push(event);
      if (!delivering) deliverLoop();
      return event;
    },

    // Подписка на типы событий: массив имён, строка с одним типом или '*' на все;
    // handler(event, journal).
    subscribe(types, handler) {
      if (types === '*') subs.push({ types: [], all: true, handler });
      else subs.push({ types: Array.isArray(types) ? [...types] : [types], all: false, handler });
    },

    // Копия массива всех событий журнала.
    events() {
      return [...all];
    },

    // Запечатать журнал: append для всех типов, кроме meeting.left, больше не пишет.
    seal() {
      sealed = true;
    },
  };

  return api;
}
