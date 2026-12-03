// Точка входа: только сборка модулей и жизненный цикл встречи (AD-3).
// Конфигурация → каталог встречи → журнал → вход гостем → ожидание → выход.
// Запуск только через Docker: путь /out задаётся OUT_ROOT (по умолчанию /out).
import { mkdirSync } from 'node:fs';
import { config, resolveMeetingDir } from './src/lib/config.mjs';
import { createJournal } from './src/lib/journal.mjs';
import { joinMeeting, leaveMeeting, startAudioCapture, startSpeakerWatch, startParticipantWatch, getMeetingTitle, getPresenterName, installShow, installChat, JoinFailed } from './src/browser.mjs';
import { createSegmenter } from './src/segmenter.mjs';
import { createTranscriber } from './src/transcriber.mjs';
import { createSpeaker } from './src/speaker.mjs';
import { createExtractor } from './src/extractor.mjs';
import { createChronicler } from './src/chronicler.mjs';
import { createActivator } from './src/activator.mjs';
import { createCommands } from './src/commands.mjs';
import { createRender, buildShow, buildChatText } from './src/render.mjs';
import { createPresenter } from './src/presenter.mjs';
import { createChatter } from './src/chatter.mjs';

const log = (msg) => console.log(`[listener] ${msg}`);
// Подробный лог сегментации — по флагу окружения (гудит только в отладке).
const segLog = process.env.SEGMENT_LOG === '1'
  ? (msg) => console.log(`[segmenter] ${msg}`)
  : null;

// Ссылка комнаты не парсится — выходить до запуска браузера.
if (config.roomUrlError) {
  log(`ВХОД НЕ УДАЛСЯ: неверная ссылка ${config.ROOM_URL} (${config.roomUrlError})`);
  process.exit(2);
}

// Тихий режим: только слушает, на команды экраном не отвечает.
if (config.SILENT) log('тихий режим: только слушаю, на команды экраном не отвечаю');

// Продолжение прерванной встречи (AD-2) или новый каталог.
const meetingDir = resolveMeetingDir(config);
const resumed = meetingDir !== config.meetingDir;
mkdirSync(meetingDir, { recursive: true });
log(`каталог встречи: ${meetingDir}`);
log(resumed ? 'продолжаю прерванную встречу' : 'новая встреча');
const journal = createJournal(meetingDir);
const transcriber = createTranscriber({
  config,
  journal,
  log: (msg) => console.log(`[transcriber] ${msg}`),
});
const render = createRender({
  journal,
  dir: meetingDir,
  log: (msg) => console.log(`[render] ${msg}`),
});
// Сопоставление фраз с говорящим: speaker.resolved по индикатору или выводу по смыслу (AD-8).
const speaker = createSpeaker({
  config,
  journal,
  log: (msg) => console.log(`[speaker] ${msg}`),
});
// Фоновое извлечение задач из окна реплик (история 2.2, AD-5): task.extracted / task.updated.
const extractor = createExtractor({
  config,
  journal,
  log: (msg) => console.log(`[extractor] ${msg}`),
});
// Цель встречи и хронология (история 2.3, AD-5): goal.set / topic.started / highlight.added.
const chronicler = createChronicler({
  config,
  journal,
  log: (msg) => console.log(`[chronicler] ${msg}`),
});
// Активатор и разбор Команды (история 3.1, AD-6): command.recognized / command.rejected.
// В тихом режиме команды Показа отклоняются: экран бот не показывает.
createActivator({
  journal,
  log: (msg) => console.log(`[activator] ${msg}`),
  silent: config.SILENT,
});
// Исполнитель команды «добавь задачу» (история 3.2): task.added {origin:'manual'}.
const commands = createCommands({
  config,
  journal,
  log: (msg) => console.log(`[commands] ${msg}`),
});

// Единственный выход из встречи: meeting.left пишется один раз и только после meeting.joined,
// уже после того, как распознаны последние фразы; сразу после него журнал запечатывается,
// чтобы поздние ответы моделей не попали в журнал. Финальные файлы перестраивает render
// по событию meeting.left (или renderNow при входе без встречи).
let left = false;
function finish(reason) {
  if (left) return;
  const joined = journal.events().some((e) => e.type === 'meeting.joined');
  if (joined) {
    journal.append('meeting.left', { reason });
    journal.seal();
    left = true;
  } else {
    journal.seal();
    render.renderNow();
  }
}

// Распознать оставшиеся фразы, но не дольше 6 с (выход не должен висеть).
async function drainTranscriber() {
  await Promise.race([
    transcriber.drain(),
    new Promise((resolve) => setTimeout(resolve, 6000)),
  ]);
}

// Долго ждать говорящего при выходе нельзя: фразы решаются по индикатору сразу,
// вывод по смыслу — не дольше 3 с.
async function drainSpeaker() {
  await Promise.race([
    speaker.drain(),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
}

// Разбор ручных команд при выходе: не дольше 3 с (выход не должен висеть).
async function drainCommands() {
  await Promise.race([
    commands.drain(),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
}

// Последнее извлечение задач при выходе: не дольше 4 с (выход не должен висеть).
async function flushExtractor() {
  await Promise.race([
    extractor.flush(),
    new Promise((resolve) => setTimeout(resolve, 4000)),
  ]);
}

// Последняя цель и хронология при выходе: не дольше 4 с (выход не должен висеть).
async function flushChronicler() {
  await Promise.race([
    chronicler.flush(),
    new Promise((resolve) => setTimeout(resolve, 4000)),
  ]);
}

// Единственный порядок выхода: сначала закрыться самим (stopping), затем отдать
// незаконченную фразу и распознать очереди, закрыть открытые интервалы говорящего
// и решить последние фразы, потом писать meeting.left и перестроить файлы.
// Весь выход — не дольше SHUTDOWN_DEADLINE_MS: по дедлайне meeting.left пишется сразу.
// Повторный вызов ждёт тот же промис.
const SHUTDOWN_DEADLINE_MS = 20000;
let handle = null;
let stopAudioCapture = null; // создаётся после входа; штатная очистка захвата при выходе (R-1)
let seg = null; // создаётся после входа; отдаёт незаконченную фразу при выходе
let flushSpeakers = null; // создаётся после входа; закрывает открытые интервалы green-frame
let presenter = null; // создаётся после входа; выключает Показ при выходе
let chatter = null; // создаётся после входа; шлёт ответы и итог в чат
let stopping = false; // выход начат: колбэки захвата больше ничего не пишут
let shutdownPromise = null;
function shutdown(reason) {
  if (!shutdownPromise) {
    stopping = true;
    // Финализация после дедлайна или по завершении drain/flush: meeting.left, seal,
    // перестройка файлов и выход из комнаты. finish идемпотентен — двойной вызов безопасен.
    const finalize = async () => {
      finish(reason);
      render.renderNow();
      if (handle) await leaveMeeting(handle);
    };
    const draining = (async () => {
      // Итог в чат — ПЕРВЫМ действием (сразу после stopping=true, до гашения Показа):
      // чат жив, пока не закрыт браузер, а поздние события в журнал после seal не
      // пишутся; колбэк чтения чата при stopping уже ничего не пишет — это нормально.
      if (chatter) {
        await chatter.summary().catch((err) => log(`chatter.summary: ${err.message}`));
      }
      // Показ гасим следующим и не дольше 6 с: он работает через браузер, который закроем в конце.
      if (presenter) {
        await Promise.race([
          presenter.stop(),
          new Promise((resolve) => setTimeout(resolve, 6000)),
        ]).catch((err) => log(`presenter.stop: ${err.message}`));
      }
      // Захват гасим до остального: интервал опросов снят, узлы отключены, контекст
      // закрыт (stop ждёт ctx.close); колбэки захвата после stopping всё равно молчат.
      if (stopAudioCapture) {
        await Promise.race([
          stopAudioCapture(),
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ]).then((ok) => { if (ok !== true) log('очистка захвата не подтверждена'); })
          .catch((err) => log(`stopAudioCapture: ${err.message}`));
      }
      seg?.flush();
      await drainTranscriber();
      flushSpeakers?.();
      await drainSpeaker();
      await drainCommands();
      await flushExtractor();
      await flushChronicler();
    })();
    const deadline = new Promise((resolve) =>
      setTimeout(() => {
        log(`выход превысил ${SHUTDOWN_DEADLINE_MS / 1000} с — финализирую по дедлайну`);
        resolve();
      }, SHUTDOWN_DEADLINE_MS),
    );
    shutdownPromise = Promise.race([
      draining.then(finalize, finalize),
      deadline.then(finalize),
    ]);
  }
  return shutdownPromise;
}

// Ошибки выхода не должны вешать процесс: дождаться shutdown, при ошибке — лог,
// затем всегда выйти с кодом code.
async function exitAfterShutdown(reason, code) {
  try {
    await shutdown(reason);
  } catch (err) {
    log(`ошибка при выходе (${reason}): ${err.message}`);
  } finally {
    process.exit(code);
  }
}

// Останов по сигналу: фиксируем причину выхода и выходим с кодом 0.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    log(`получен ${signal}`);
    exitAfterShutdown('signal', 0);
  });
}

try {
  handle = await joinMeeting(config, log);
} catch (err) {
  if (err instanceof JoinFailed) {
    log(`ВХОД НЕ УДАЛСЯ: ${err.message}`);
    process.exit(2);
  }
  throw err;
}

// Название встречи в DION (история 2.3, FR-10): видно ли его гостю; не удалось — null.
const title = await getMeetingTitle(handle, config.room);

// meeting.joined — только если в восстановленном журнале его ещё нет.
// При продолжении прерванной встречи joined уже есть — дописываем meeting.mode
// с текущим режимом: состояние (state.silent) строится по последнему meeting.mode.
if (!journal.events().some((e) => e.type === 'meeting.joined')) {
  journal.append('meeting.joined', {
    room: config.room,
    guestName: config.GUEST_NAME,
    ...(title ? { title } : {}),
    ...(config.SILENT ? { silent: true } : {}),
  });
} else {
  journal.append('meeting.mode', {
    ...(config.SILENT ? { silent: true } : {}),
  });
}
if (title) log(`название встречи: ${title}`);

// Сегментация звука в памяти: PCM не пишется ни в файл, ни в журнал (AD-7).
// Каждая фраза идёт в transcriber: asr → phrase.recognized (AD-9 — сбои в журнал).
seg = createSegmenter({
  log: segLog,
  onPhrase: (p) => transcriber.push(p),
});

// Запуск захвата после входа: не удалось — встреча не состоялась, выходим с кодом 1.
try {
  handle.onAudioEvent = (ev) => {
    // События восстановления захвата (R-1) — в журнал встречи (FR-14):
    // src_change/track_ended → capture.reconnected, stalled → capture.stalled.
    const type = ev.reason === 'stalled' ? 'capture.stalled' : 'capture.reconnected';
    log(`захват звука: ${type} (${new Date(ev.t).toISOString()})`);
    journal.append(type, { reason: ev.reason, t0: ev.t });
  };
  await startAudioCapture(handle, (samples, tEnd) => {
    if (stopping) return;
    try {
      seg.push(samples, tEnd);
    } catch (err) {
      log(`ошибка сегментации: ${err.message}`);
    }
  }).then((stop) => { stopAudioCapture = stop; });

  // Показ по Команде (Эпик 4, истории 4.1/4.2): canvas вместо экрана, демонстрация
  // содержимого по show_tasks / chronology. Не удалось установить — встреча продолжается без Показа.
  // В тихом режиме Показ не устанавливается вовсе: бот не включает демонстрацию и не трогает кнопки.
  if (!config.SILENT) {
    try {
      const show = await installShow(handle, (msg) => console.log(`[show] ${msg}`), meetingDir);
      presenter = createPresenter({
        journal,
        log: (msg) => console.log(`[presenter] ${msg}`),
        show,
        buildShow,
        // Имя показывающего для отказа FR-13 (история 7.4); DION его не отдаёт — null.
        presenterName: () => getPresenterName(handle, config.GUEST_NAME, (msg) => console.log(`[show] ${msg}`)),
        // Живой экран (история 7.1): live=true при LIVE_BOARD=1 (умолчание) — без
        // таймера и с автообновлением; live=false (LIVE_BOARD=0) — прежний режим
        // Эпика 4: Показ держится 30 с и гаснет, ручное добавление включает экран
        // (FR-9), автообновления нет.
        live: config.LIVE_BOARD,
        silent: config.SILENT,
      });
    } catch (err) {
      log(`не удалось установить показ: ${err.message}`);
    }
  }

  // Чат встречи (Эпик 6, история 6.2): сообщения участников → chat.received; ответы на
  // команды и итог при выходе — chatter. В тихом режиме чат тоже ставится: команды
  // «друг, добавь задачу» из чата работают, chatter при этом молчит.
  // Не удалось установить — встреча продолжается без чата.
  try {
    const chat = await installChat(handle, config.GUEST_NAME, (m) => {
      if (!stopping) journal.append('chat.received', m);
    }, (msg) => console.log(`[chat] ${msg}`));
    chatter = createChatter({
      journal,
      log: (msg) => console.log(`[chatter] ${msg}`),
      chat,
      buildChatText,
      silent: config.SILENT,
      silentSummary: config.SILENT_SUMMARY,
    });
  } catch (err) {
    log(`не удалось установить чат: ${err.message}`);
  }

  // Индикатор говорящего DION (рамка green-frame): интервалы речи → speaker.active.
  // Опрос делает сама страница; Node только получает границы по exposeFunction.
  ({ flushSpeakers } = await startSpeakerWatch(handle, config.GUEST_NAME, (interval) => {
    if (stopping) return;
    try {
      journal.append('speaker.active', interval);
    } catch (err) {
      log(`ошибка speaker.active: ${err.message}`);
    }
  }, log));

  // Автовыход (история 1.6, FR-3): опрос числа участников делает страница. Если в комнате
  // кто-то был и остался только бот (n <= 1) — через ALONE_SECONDS выходим сами. Если же
  // с момента входа никого, кроме бота, так и не было — отдельный таймер EMPTY_SECONDS,
  // по нему выходим с причиной 'empty'. Как только кто-то появился (n > 1), таймер EMPTY
  // отменяется навсегда. Выход делают таймеры и обработчики сигналов своим process.exit.
  let aloneTimer = null;
  let emptyTimer = null; // таймер пустой комнаты; null после отмены — больше не заводится
  let sawOthers = false; // хотя бы раз в комнате был кто-то, кроме бота

  // Число участников включает самого бота: n <= 1 — в комнате только бот.
  startParticipantWatch(handle, (n) => {
    if (stopping) return;
    if (n > 1) {
      if (!sawOthers) {
        sawOthers = true;
        if (emptyTimer) {
          log(`участников: ${n} — отменяю таймер пустой комнаты навсегда`);
          clearTimeout(emptyTimer);
          emptyTimer = null;
        }
      }
      if (aloneTimer) {
        log(`участников: ${n} — отменяю таймер одиночества`);
        clearTimeout(aloneTimer);
        aloneTimer = null;
      } else {
        log(`участников: ${n}`);
      }
    } else {
      if (sawOthers) {
        if (!aloneTimer) {
          log(`участников: ${n} — вышел последний, выхожу через ${config.ALONE_SECONDS} с`);
          aloneTimer = setTimeout(() => exitAfterShutdown('alone', 0), config.ALONE_SECONDS * 1000);
        }
      } else if (emptyTimer) {
        log(`участников: ${n}`);
      } else {
        log(`участников: ${n} — с входа никого не было, выхожу через ${config.EMPTY_SECONDS} с`);
        emptyTimer = setTimeout(() => exitAfterShutdown('empty', 0), config.EMPTY_SECONDS * 1000);
      }
    }
  }, log).catch((err) => log(`startParticipantWatch: ${err.message}`));

  // Лимит времени встречи: LISTEN_SECONDS > 0 — ждём и выходим по истечении; 0 — без лимита.
  if (config.LISTEN_SECONDS > 0) {
    setTimeout(() => exitAfterShutdown('timeout', 0), config.LISTEN_SECONDS * 1000);
  }
} catch (err) {
  log(`НЕ УДАЛОСЬ ЗАПУСТИТЬ ЗАХВАТ: ${err.message}`);
  await shutdown('capture-failed').catch((e) => log(`ошибка при выходе: ${e.message}`));
  process.exit(1);
}
log(`СЛУШАЮ, секунд: ${config.LISTEN_SECONDS ? config.LISTEN_SECONDS : 'без лимита'}`);

// Смерть браузера (закрытие страницы, падение, обрыв): выходим и обязательно завершаем процесс.
handle.onGone(() => {
  // Штатный выход: shutdown сам закрывает браузер (leaveMeeting), и закрытая страница
  // вызывает onGone — это не смерть браузера, выход уже идёт со своим кодом.
  if (stopping) return;
  shutdown('browser-gone').finally(() => process.exit(1));
});

// Выход делают обработчики (сигналы, таймеры, onGone) через exitAfterShutdown/onGone:
// процесс живёт, пока держат таймеры и браузер.
await new Promise(() => {});
