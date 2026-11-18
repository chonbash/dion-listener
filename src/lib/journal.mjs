// Журнал событий встречи (AD-2, AD-11): events.jsonl дописывается и никогда не правится.
// Запись и рассылку событий подписчикам делает только этот модуль, по одному событию за раз.
import { appendFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { makeEvent } from './events.mjs';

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
export function createJournal(dir) {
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
