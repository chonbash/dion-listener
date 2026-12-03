// Говорящий (src/speaker.mjs): фразы сопоставляются с индикатором говорящего DION (история 1.5).
// Подписан на phrase.recognized и speaker.active; пишет speaker.resolved {phraseT, name, source}
// (AD-8): source 'indicator' при однозначном совпадении по пересечению интервалов,
// иначе по истечении ожидания — вывод по смыслу через llm, source 'inferred'.
// Имя говорящего здесь НИКОГДА не используется как Ответственный задачи (AD-8).
// Знает только про src/lib (AD-3). Сбой llm — model.error {role:'llm'} без повтора (AD-9);
// вызовы llm строго по одному (очередь).
import { chatJson } from './lib/models.mjs';
import { reduce } from './lib/state.mjs';

// Фраза ждёт индикатор до end + 8000 мс: рамка green-frame гаснет с задержкой ~1,5–2 с.
const INDICATOR_WAIT_MS = 8000;
// Решение по индикатору: пересечение best ≥ 50% длительности фразы и второго имени < 50% от best.
const MIN_OVERLAP_RATIO = 0.5;
const SECOND_NAME_RATIO = 0.5;
// Сколько предыдущих реплик показывать llm в выводе по смыслу.
const CONTEXT_PHRASES = 6;
// Вывод по смыслу начинаем, только если в очереди меньше 3 фраз (NFR-5): иначе не копить отставание.
const MAX_LLM_QUEUE = 3;
// Ждущие фразы старше end + этого срока больше никому не интересны — удалять из pending.
const PENDING_MAX_AGE_MS = 60000;

// Схема ответа llm: имя из списка известных или null.
const SPEAKER_SCHEMA = {
  type: 'object',
  properties: { name: { type: ['string', 'null'] } },
  required: ['name'],
  additionalProperties: false,
};

// Суммарное пересечение [start,end] фразы с интервалами одного имени.
function overlapTotal(intervals, start, end) {
  let total = 0;
  for (const iv of intervals) {
    const lo = Math.max(start, iv.start);
    const hi = Math.min(end, iv.end);
    if (hi > lo) total += hi - lo;
  }
  return total;
}

export function createSpeaker({ config, journal, log }) {
  const intervals = new Map(); // имя → [{start, end}] закрытые интервалы speaker.active
  const knownNames = new Set(); // все имена, когда-либо светившиеся в индикаторе
  const pending = []; // нерешённые фразы {t, start, end, text, deadline, inflight}
  const llmQueue = []; // очереди вывода по смыслу: по одному вызову llm за раз
  let llmRunning = false;

  // Единый снимок журнала (AD-2): обработчик подписывается после восстановления, и события
  // прошлой встречи до подписки до него не доходят, — интервалы, имена и восстановление
  // говорящего (R-2) берём из одного снимка.
  const snapshot = journal.events();
  for (const ev of snapshot) {
    if (ev.type !== 'speaker.active') continue;
    const { name, start, end } = ev;
    if (!name || typeof start !== 'number' || typeof end !== 'number') continue;
    knownNames.add(name);
    if (!intervals.has(name)) intervals.set(name, []);
    intervals.get(name).push({ start, end });
  }

  // Восстановление говорящего после перезапуска (R-2): старые phrase.recognized без
  // speaker.resolved решаем по сохранённым интервалам индикатора. Только однозначные
  // (без llm); неоднозначные остаются как есть. Дедуп по phraseT — по снимку до
  // подписки, поэтому добавленные события обратно в pending не попадают; сами старые
  // фразы в pending не кладём — они не дождутся своей дедлайновой очереди и висели бы вечно.
  {
    const resolvedT = new Set();
    for (const ev of snapshot) if (ev.type === 'speaker.resolved') resolvedT.add(ev.phraseT);
    let restored = 0;
    for (const ev of snapshot) {
      if (ev.type !== 'phrase.recognized') continue;
      if (resolvedT.has(ev.t)) continue;
      resolvedT.add(ev.t); // дубль phraseT решаем один раз
      if (typeof ev.start !== 'number' || typeof ev.end !== 'number') continue;
      const outcome = resolveByIndicator(ev);
      if (!outcome) continue;
      journal.append('speaker.resolved', { phraseT: ev.t, name: outcome.name, source: 'indicator' });
      restored++;
    }
    if (restored) log(`восстановлено по индикатору: ${restored}`);
  }

  journal.subscribe('*', (ev) => {
    if (ev.type === 'speaker.active') {
      const { name, start, end } = ev;
      if (!name || typeof start !== 'number' || typeof end !== 'number') return;
      knownNames.add(name);
      if (!intervals.has(name)) intervals.set(name, []);
      intervals.get(name).push({ start, end });
      trySchedule(); // рамка пришла с задержкой — проверим ждущие фразы сразу
      return;
    }
    if (ev.type === 'phrase.recognized') {
      pending.push({
        t: ev.t,
        start: ev.start,
        end: ev.end,
        text: ev.text,
        deadline: ev.end + INDICATOR_WAIT_MS,
        inflight: false, // вывод по смыслу уже начат (ждём его в drain)
      });
    }
  });

  // Попытка решить все ожидающие фразы: по индикатору — сразу; по истечении срока — вывод по смыслу.
  function tryResolveAll() {
    const now = Date.now();
    for (const phrase of pending) {
      if (phrase.inflight) continue;
      const outcome = resolveByIndicator(phrase);
      if (outcome) {
        phrase.done = true; // решена по индикатору — уходит из pending
        journal.append('speaker.resolved', { phraseT: phrase.t, name: outcome.name, source: 'indicator' });
        log(`индикатор: ${outcome.name} (${phrase.text.slice(0, 60)})`);
      } else if (now >= phrase.deadline) {
        if (llmQueue.length >= MAX_LLM_QUEUE) {
          // Очередь llm занята — фраза закрывается без события (NFR-5).
          phrase.done = true;
          log(`пропуск вывода: очередь llm занята (${phrase.text.slice(0, 60)})`);
        } else {
          phrase.inflight = true; // вывод по смыслу берёт фразу на себя
          enqueueInference(phrase);
        }
      }
    }
    // Убрать закрытые (решённые по индикатору или завершившие вывод по смыслу)
    // и устаревшие: просроченные end + PENDING_MAX_AGE_MS фраз больше не решаем.
    for (let i = pending.length - 1; i >= 0; i--) {
      const phrase = pending[i];
      if (phrase.done || now - phrase.end > PENDING_MAX_AGE_MS) pending.splice(i, 1);
    }
  }

  // Решение по индикатору: имя с максимальным пересечением, если оно одно убедительное.
  // Возвращает {name} или null (ответ неоднозначный / индикатор молчит).
  function resolveByIndicator(phrase) {
    const durations = [];
    for (const [name, list] of intervals) {
      const ov = overlapTotal(list, phrase.start, phrase.end);
      if (ov > 0) durations.push({ name, ov });
    }
    if (!durations.length) return null;
    durations.sort((a, b) => b.ov - a.ov);
    const best = durations[0];
    const phraseMs = Math.max(1, phrase.end - phrase.start);
    if (best.ov < MIN_OVERLAP_RATIO * phraseMs) return null;
    const second = durations[1];
    if (second && second.ov >= SECOND_NAME_RATIO * best.ov) return null;
    return { name: best.name };
  }

  // Очередь вывода по смыслу: вызовы llm строго по одному (AD-9 — без повторов).
  function enqueueInference(phrase) {
    llmQueue.push(phrase);
    if (!llmRunning) runLlmQueue();
  }

  async function runLlmQueue() {
    llmRunning = true;
    try {
      while (llmQueue.length) {
        const phrase = llmQueue.shift();
        try {
          await inferSpeaker(phrase);
        } catch (err) {
          // Ошибка одной фразы не останавливает очередь (AD-9 — без повторов).
          log(`ошибка вывода по смыслу: ${err.message}`);
          phrase.done = true;
        }
      }
    } finally {
      llmRunning = false; // очередь завершена по любой причине
    }
  }

  // Вывод по смыслу через llm: известные имена + соседние реплики → speaker.resolved source 'inferred'.
  async function inferSpeaker(phrase) {
    try {
      await inferSpeakerInner(phrase);
    } finally {
      phrase.done = true; // фраза закрыта: вывод по смыслу завершён (исход не важен)
    }
  }

  async function inferSpeakerInner(phrase) {
    const names = [...knownNames];
    // Известных имён нет — спрашивать не о ком, llm не вызываем.
    if (!names.length) return;

    // Свёртка журнала (AD-11): предыдущие реплики с говорящими, до CONTEXT_PHRASES штук.
    const state = reduce(journal.events());
    const context = state.phrases
      .filter((p) => p.t !== phrase.t && p.start < phrase.start)
      .slice(-CONTEXT_PHRASES);

    const contextLines = context.map((p) => `${p.speaker ?? 'неизвестно'}: ${p.text}`);
    const messages = [
      {
        role: 'system',
        content: 'Определи, кто из участников сказал реплику, по смыслу соседних реплик. Отвечай только именем из списка или null',
      },
      {
        role: 'user',
        content: [
          `Известные имена: ${names.join(', ')}`,
          'Предыдущие реплики:',
          ...(contextLines.length ? contextLines : ['нет']),
          `Реплика: ${phrase.text}`,
        ].join('\n'),
      },
    ];

    let answer;
    try {
      answer = await chatJson(config, messages, SPEAKER_SCHEMA);
    } catch (err) {
      // Сбой llm не роняет встречу и не повторяется (AD-9).
      journal.append('model.error', { role: 'llm', message: err.message });
      return;
    }
    const name = answer?.name;
    // Принимаем только имя из известных; null или выдуманное имя — без события.
    if (typeof name === 'string' && knownNames.has(name)) {
      journal.append('speaker.resolved', { phraseT: phrase.t, name, source: 'inferred' });
      log(`вывод по смыслу: ${name} (${phrase.text.slice(0, 60)})`);
    }
  }

  // Раз в 1 с проверять сроки ждущих фраз (рамка может прийти поздно, а новая фраза — не прийти).
  // Не unref: в этом окружении unref-интервалы почти не срабатывают, пока процесс держат
  // другие таймеры. Выход отсюда не виснет: shutdown завершается по своим гонкам таймеров,
  // а process.exit() в обработчиках сигналов и в конце listen.mjs не ждёт интервалов.
  const timer = setInterval(() => {
    trySchedule();
  }, 1000);

  // Планирование решений с защитой: ошибка сопоставления не роняет рассылку журнала
  // (обработчик события вызывается прямо из journal.append).
  function trySchedule() {
    try {
      tryResolveAll();
    } catch (err) {
      log(`ошибка сопоставления: ${err.message}`);
    }
  }

  return {
    // Дождаться, пока все поставленные фразы решены или истёк их срок и закрыт вывод
    // по смыслу (для выхода; снаружи ограничено 10 с).
    drain() {
      return new Promise((resolve) => {
        const check = () => {
          if (!pending.length && !llmRunning && !llmQueue.length) resolve();
          else setTimeout(check, 100);
        };
        check();
      });
    },
  };
}
