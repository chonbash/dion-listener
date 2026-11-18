// Хроникёр (src/chronicler.mjs): цель встречи и хронология — темы и хайлайты (история 2.3, AD-5).
// Подписан на phrase.recognized; пишет goal.set {goal, source}, topic.started {title}
// и highlight.added {text}. Знает только про src/lib (AD-3).
// Цель (FR-10), пока в состоянии её нет: первые 3 мин от joinedAt — при каждой новой фразе
// (не чаще раза в 2 новые) ищем явно прозвучавшую цель только по фразам этих 3 мин
// (source 'start'); как только прошло ≥ 3 мин без цели —
// название встречи из meeting.joined (source 'title', без llm, один раз); иначе с 10 мин
// — вывод из последних 40 фраз (source 'inferred', одна попытка, при null повтор не раньше
// чем через 5 мин). Хронология: каждые 6 новых фраз или пауза 30 с после последней новой.
// Вызовы llm строго по одному (одна очередь/флаг running, как в extractor); любая ошибка
// chronicle.* — model.error {role:'llm'} без повтора (AD-9).
import { detectGoal, inferGoal, updateChronicle } from './lib/chronicle.mjs';
import { reduce } from './lib/state.mjs';

// Фаза 1 цели: пока с joinedAt прошло < 3 мин, ищем прозвучавшую цель по фразам этих 3 мин,
// когда с прошлого вызова detectGoal накопилось хотя бы столько новых фраз.
const GOAL_EVERY_PHASE1 = 2;
// Порог «первые 3 минуты» от joinedAt.
const GOAL_PHASE1_MS = 180000;
// Прошло ≥ 3 мин без цели — берём название встречи (без llm).
const TITLE_AFTER_MS = 180000;
// Иначе вывод цели из разговора начинаем с 10 мин от joinedAt.
const INFER_AFTER_MS = 600000;
// Сколько последних фраз даёт inferGoal.
const INFER_PHRASES = 40;
// Вывод цели дали null — следующая попытка не раньше чем через 5 мин.
const INFER_RETRY_MS = 300000;
// Хронология: запуск по 6 новым фразам…
const CHRONICLE_BATCH = 6;
// …или через 30 с паузы после последней новой фразы (таймер перезапускается на каждой фразе).
const CHRONICLE_QUIET_MS = 30000;
// Окно хронологии: последние 3 минуты реплик…
const WINDOW_MS = 180000;
// …но не меньше 10 последних фраз.
const MIN_PHRASES = 10;
// Проверка момента цели (3 мин / 10 мин / срок повтора) раз в минуту: моменты привязаны
// к joinedAt и могут пройти между фразами, когда новых фраз нет.
const GOAL_TICK_MS = 60000;

export function createChronicler({ config, journal, log }) {
  // Очередь как в extractor: один запуск; фразы, пришедшие во время него, — ещё один запуск.
  let seenCount = 0; // сколько phrase.recognized обработано с прошлого запуска
  let quietTimer = null; // таймер паузы 30 с для хронологии, перезапускается на каждой фразе
  let goalTick = null; // минутный проверщик моментов цели; гаснет, когда цель найдена
  let running = null; // промис текущего запуска (null — свободно)
  let pendingAgain = false; // во время запуска пришли новые фразы — нужен ещё один запуск
  let titleTried = false; // название встречи уже пробовали взять как цель (без llm, один раз)
  let detectTried = false; // detectGoal уже вызывали (ищет цель только в начале встречи)
  let newSinceDetect = 0; // новые фразы с прошлого вызова detectGoal (копится между запусками)
  let inferTried = false; // inferGoal уже вызывали (llm-вывод — одна попытка)
  let inferRetryAt = 0; // не раньше этого времени повторить inferGoal после null
  let goalWatch = false; // за целью следим (в состоянии ещё нет goal.set)

  // Восстановление после перезапуска (AD-2): обработчик подписывается после
  // восстановления журнала, события до подписки до него не доходят — состояние берём свёрткой.
  const restored = reduce(journal.events());
  goalWatch = !restored.goal;
  // Источники, уже испробованные до перезапуска, повторно не зовём (AD-9 — без повторов).
  // detectGoal от ошибок не отключаем: model.error пишут и другие модули, а поиск цели
  // по первым 3 минутам должен иметь шанс и после перезапуска.
  for (const ev of journal.events()) {
    if (ev.type === 'goal.set' && ev.source === 'title') titleTried = true;
    if (ev.type === 'goal.set' && ev.source === 'inferred') inferTried = true;
  }
  if (goalWatch) goalTick = setInterval(() => tick(), GOAL_TICK_MS);

  journal.subscribe('phrase.recognized', () => {
    seenCount += 1;
    newSinceDetect += 1;
    if (running) {
      // Запуск идёт — отметим «нужен ещё один запуск», выполним после текущего.
      pendingAgain = true;
      return;
    }
    if (seenCount >= CHRONICLE_BATCH) {
      // Порог накопления — запускаем сразу, таймер паузы больше не нужен.
      if (quietTimer) {
        clearTimeout(quietTimer);
        quietTimer = null;
      }
      startRun();
    } else {
      // Пауза: отсчёт 30 с от каждой новой фразы.
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        quietTimer = null;
        startRun();
      }, CHRONICLE_QUIET_MS);
    }
    // Моменты цели (3 мин с названием, 10 мин с выводом, срок повтора) могут пройти
    // между запусками хронологии — проверим их сразу же на новой фразе.
    if (goalWatch && !running) {
      const state = reduce(journal.events());
      if (state.joinedAt !== null && Date.now() - state.joinedAt >= TITLE_AFTER_MS) startRun();
    }
  });

  journal.subscribe('goal.set', () => {
    // Цель найдена (FR-10): за целью больше не следим, отменяем проверщик моментов.
    // Хронология ведём до конца встречи — её таймеры остаются.
    goalWatch = false;
    if (goalTick) {
      clearInterval(goalTick);
      goalTick = null;
    }
  });

  // Минутная проверка моментов цели (3 мин с названием, 10 мин с выводом, срок повтора):
  // моменты привязаны к joinedAt и могут пройти между фразами, когда новых фраз нет.
  // (На новой фразе момент проверяет обработчик phrase.recognized.)
  // Запусти свободный проход, если есть из чего выводить цель.
  function tick() {
    if (running || !goalWatch) return;
    const state = reduce(journal.events());
    if (!state.phrases.length) return;
    startRun();
  }

  // Начать запуск; при ошибке планирования — только лог, будущие запуски это не останавливает.
  function startRun(atExit = false) {
    if (running) return;
    try {
      running = run(atExit);
    } catch (err) {
      log(`ошибка запуска хроникёра: ${err.message}`);
    }
  }

  // Фразы первых 3 минут встречи (start ≤ joinedAt + 3 мин): только по ним ищут
  // прозвучавшую цель (detectGoal), а не по всей встрече.
  function firstPhasePhrases(state) {
    const cutoff = state.joinedAt + GOAL_PHASE1_MS;
    return state.phrases.filter((p) => p.start <= cutoff);
  }

  // Цель по порядку источников (FR-10): < 3 мин — ищем прозвучавшую цель, когда с прошлого
  // вызова detectGoal появилась хотя бы одна новая фраза; ≥ 3 мин — название встречи (без llm);
  // иначе ≥ 10 мин — вывод из разговора.
  // Возвращает true, если цель записана. Ошибки бросает наверх — run ловит их в model.error.
  async function tryGoalSources(state) {
    const elapsed = Date.now() - state.joinedAt;
    if (elapsed < GOAL_PHASE1_MS) {
      // detectGoal — не чаще чем раз в GOAL_EVERY_PHASE1 новых фраз, но счётчик копится
      // между запусками: при редкой речи цель ищется и по одной новой фразе.
      if (newSinceDetect < GOAL_EVERY_PHASE1) return false;
      newSinceDetect = 0;
      const goal = await detectGoal(config, firstPhasePhrases(state).map(toPhraseInput));
      if (goal) {
        journal.append('goal.set', { goal, source: 'start' });
        log(`цель из начала встречи: ${goal}`);
        return true;
      }
      return false;
    }
    // Прошло ≥ 3 мин без цели: название встречи — один раз, без llm.
    if (!titleTried && state.title) {
      titleTried = true;
      journal.append('goal.set', { goal: state.title, source: 'title' });
      log(`цель из названия встречи: ${state.title}`);
      return true;
    }
    // Иначе с 10 мин — вывод из последних 40 фраз; при null повтор не раньше чем через 5 мин.
    if (elapsed >= INFER_AFTER_MS && (!inferTried || Date.now() >= inferRetryAt)) {
      inferTried = true;
      const goal = await inferGoal(config, state.phrases.slice(-INFER_PHRASES).map(toPhraseInput));
      if (goal) {
        journal.append('goal.set', { goal, source: 'inferred' });
        log(`цель выведена из разговора: ${goal}`);
        return true;
      }
      inferRetryAt = Date.now() + INFER_RETRY_MS;
      log('вывод цели не дал результата — повтор не раньше чем через 5 мин');
    }
    return false;
  }

  // Хронология: окно последних 3 минут (но не меньше 10 фраз) и известные темы/хайлайты
  // → каждая новая тема topic.started, каждый хайлайт highlight.added.
  // Ошибка updateChronicle — model.error без повтора (AD-9).
  async function runChronicle(state) {
    const phrases = state.phrases;
    // Окно: последние 3 минуты по end…
    const lastEnd = phrases.length ? phrases[phrases.length - 1].end : 0;
    const cutoff = lastEnd - WINDOW_MS;
    let window = phrases.filter((p) => p.end >= cutoff);
    // …но не меньше 10 последних фраз.
    if (window.length < MIN_PHRASES) window = phrases.slice(-MIN_PHRASES);

    const knownTopics = state.topics.map((tp) => tp.title);
    const knownHighlights = state.highlights.map((h) => h.text);
    // Текущие задачи: модель должна относить их к задачам, а не к хайлайтам.
    const currentTasks = [...state.tasks.values()].map((t) => ({ text: t.text, owner: t.owner }));

    const result = await updateChronicle(config, {
      phrases: window.map(toPhraseInput),
      topics: knownTopics,
      highlights: knownHighlights,
      tasks: currentTasks,
    });

    for (const title of result.topics) journal.append('topic.started', { title });
    for (const text of result.highlights) journal.append('highlight.added', { text });
    if (result.topics.length || result.highlights.length) {
      log(`окно ${window.length} фраз, +${result.topics.length} тем, +${result.highlights.length} хайлайтов`);
    }
  }

  // Один запуск: сначала цель (она дешевле), затем хронология по новым фразам.
  // При atExit (flush) пороги времени цели не действуют: сначала хронология по
  // необработанным фразам, затем цель по первому доступному источнику.
  // Любая ошибка chronicle.* — model.error {role:'llm'} без повтора (AD-9);
  // try/finally освобождает running и добирает отложенный запуск при любом исходе.
  async function run(atExit = false) {
    const startedAt = Date.now();
    try {
      // Счётчик гасим до await: фразы, пришедшие во время запуска, не учтутся дважды.
      const newCount = seenCount;
      seenCount = 0;
      // Свёртка журнала (AD-11): фразы с говорящими, цель, темы и хайлайты.
      const state = reduce(journal.events());
      // Цель — до хронологии: она дешевле, и цель из начала встречи (detectGoal) не должна
      // выпрыгивать позже goal-only источника.
      if (goalWatch && state.joinedAt !== null && state.phrases.length) {
        try {
          if (atExit) await finishGoal();
          else await tryGoalSources(state);
        } catch (err) {
          journal.append('model.error', { role: 'llm', message: err.message });
        }
      }
      if (newCount) {
        try {
          await runChronicle(state);
        } catch (err) {
          journal.append('model.error', { role: 'llm', message: err.message });
        }
      }
      log(`запуск ${Date.now() - startedAt} мс`);
    } finally {
      running = null;
      // Фразы, пришедшие во время запуска: один отложенный запуск после текущего.
      if (pendingAgain) {
        pendingAgain = false;
        startRun();
      }
    }
  }

  return {
    // Выход: отменить таймеры; если есть необработанные фразы — один запуск хронологии;
    // если цели нет и фразы есть — по порядку: title (если есть), иначе inferGoal;
    // дождаться окончания (снаружи ограничено таймаутом).
    flush() {
      if (quietTimer) {
        clearTimeout(quietTimer);
        quietTimer = null;
      }
      if (goalTick) {
        clearInterval(goalTick);
        goalTick = null;
      }
      // Один запуск при выходе: хронология по необработанным фразам (если есть) и
      // финальная цель (если за ней ещё следим и фразы есть).
      const hasPhrases = reduce(journal.events()).phrases.length > 0;
      if (seenCount || (goalWatch && hasPhrases)) startRun(true);
      return new Promise((resolve) => {
        const check = () => {
          if (!running) resolve();
          else setTimeout(check, 100);
        };
        check();
      });
    },
  };

  // Финальная цель при выходе (порогов времени не действует): по порядку источников —
  // detectGoal (если ещё не вызывали), затем title (без llm), иначе inferGoal;
  // ошибка — model.error (AD-9).
  async function finishGoal() {
    try {
      const state = reduce(journal.events());
      if (!detectTried) {
        detectTried = true;
        const goal = await detectGoal(config, firstPhasePhrases(state).map(toPhraseInput));
        if (goal) {
          journal.append('goal.set', { goal, source: 'start' });
          log(`цель из начала встречи: ${goal}`);
          return;
        }
      }
      if (!titleTried && state.title) {
        titleTried = true;
        journal.append('goal.set', { goal: state.title, source: 'title' });
        log(`цель из названия встречи: ${state.title}`);
        return;
      }
      if (inferTried) return; // llm-вывод уже вызывали (одна попытка, AD-9 — без повторов)
      inferTried = true;
      const goal = await inferGoal(config, state.phrases.slice(-INFER_PHRASES).map(toPhraseInput));
      if (goal) {
        journal.append('goal.set', { goal, source: 'inferred' });
        log(`цель выведена из разговора: ${goal}`);
      }
    } catch (err) {
      // Ошибку ловит и вызывающий — here она уже превращена в model.error.
      journal.append('model.error', { role: 'llm', message: err.message });
    }
  }
}

// Фраза состояния → входной формат chronicle.mjs (неизвестный говорящий — «неизвестно»).
function toPhraseInput(p) {
  return { speaker: p.speaker ?? 'неизвестно', text: p.text };
}
