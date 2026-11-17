// Точка входа: только сборка модулей и жизненный цикл встречи (AD-3).
// Конфигурация → каталог встречи → журнал → вход гостем → ожидание → выход.
// Запуск только через Docker: путь /out задаётся OUT_ROOT (по умолчанию /out).
import { mkdirSync } from 'node:fs';
import { config, resolveMeetingDir } from './src/lib/config.mjs';
import { createJournal } from './src/lib/journal.mjs';
import { joinMeeting, leaveMeeting, startAudioCapture, startSpeakerWatch, startParticipantWatch, JoinFailed } from './src/browser.mjs';
import { createSegmenter } from './src/segmenter.mjs';
import { createTranscriber } from './src/transcriber.mjs';
import { createSpeaker } from './src/speaker.mjs';
import { createRender } from './src/render.mjs';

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

// Единственный выход из встречи: meeting.left пишется один раз и только после meeting.joined,
// уже после того, как распознаны последние фразы; финальные файлы перестраивает render
// по событию meeting.left (или renderNow при входе без встречи).
let left = false;
function finish(reason) {
  if (left) return;
  const joined = journal.events().some((e) => e.type === 'meeting.joined');
  if (joined) {
    journal.append('meeting.left', { reason });
    left = true;
  } else {
    render.renderNow();
  }
}

// Распознать оставшиеся фразы, но не дольше 15 с (выход не должен висеть).
async function drainTranscriber() {
  await Promise.race([
    transcriber.drain(),
    new Promise((resolve) => setTimeout(resolve, 15000)),
  ]);
}

// Долго ждать говорящего при выходе нельзя: фразы решаются по индикатору сразу,
// вывод по смыслу — не дольше 10 с.
async function drainSpeaker() {
  await Promise.race([
    speaker.drain(),
    new Promise((resolve) => setTimeout(resolve, 10000)),
  ]);
}

// Единственный порядок выхода: сначала отдать незаконченную фразу и распознать очереди,
// затем закрыть открытые интервалы говорящего и решить последние фразы,
// потом писать meeting.left и перестроить файлы. Повторный вызов ждёт тот же промис.
let handle = null;
let seg = null; // создаётся после входа; отдаёт незаконченную фразу при выходе
let flushSpeakers = null; // создаётся после входа; закрывает открытые интервалы green-frame
let shutdownPromise = null;
function shutdown(reason) {
  if (!shutdownPromise) {
    shutdownPromise = (async () => {
      seg?.flush();
      await drainTranscriber();
      flushSpeakers?.();
      await drainSpeaker();
      finish(reason);
      render.renderNow();
      if (handle) await leaveMeeting(handle);
    })();
  }
  return shutdownPromise;
}

// Останов по сигналу: фиксируем причину выхода и выходим с кодом 0.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    log(`получен ${signal}`);
    await shutdown('signal');
    process.exit(0);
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

// meeting.joined — только если в восстановленном журнале его ещё нет.
if (!journal.events().some((e) => e.type === 'meeting.joined')) {
  journal.append('meeting.joined', { room: config.room, guestName: config.GUEST_NAME });
}

// Сегментация звука в памяти: PCM не пишется ни в файл, ни в журнал (AD-7).
// Каждая фраза идёт в transcriber: asr → phrase.recognized (AD-9 — сбои в журнал).
seg = createSegmenter({
  log: segLog,
  onPhrase: (p) => transcriber.push(p),
});
await startAudioCapture(handle, (samples, tEnd) => {
  try {
    seg.push(samples, tEnd);
  } catch (err) {
    log(`ошибка сегментации: ${err.message}`);
  }
});

// Индикатор говорящего DION (рамка green-frame): интервалы речи → speaker.active.
// Опрос делает сама страница; Node только получает границы по exposeFunction.
({ flushSpeakers } = await startSpeakerWatch(handle, config.GUEST_NAME, (interval) => {
  try {
    journal.append('speaker.active', interval);
  } catch (err) {
    log(`ошибка speaker.active: ${err.message}`);
  }
}, log));
log(`СЛУШАЮ, секунд: ${config.LISTEN_SECONDS ? config.LISTEN_SECONDS : 'без лимита'}`);

// Автовыход (история 1.6, FR-3): опрос числа участников делает страница; когда остался
// только бот (n <= 1), через ALONE_SECONDS выходим сами. Промис ожидания резолвят
// только таймер одиночества и лимит LISTEN_SECONDS; сигнал завершает процесс своим
// обработчиком (shutdown('signal') и process.exit).
let aloneTimer = null;
const done = new Promise((resolve) => {
  let resolved = false;
  const finishOnce = () => {
    if (resolved) return;
    resolved = true;
    resolve();
  };

  // Число участников включает самого бота: n <= 1 — в комнате только бот.
  startParticipantWatch(handle, (n) => {
    if (n <= 1) {
      if (!aloneTimer) {
        log(`участников: ${n} — вышел последний, выхожу через ${config.ALONE_SECONDS} с`);
        aloneTimer = setTimeout(async () => {
          aloneTimer = null;
          await shutdown('alone');
          finishOnce();
        }, config.ALONE_SECONDS * 1000);
      }
    } else {
      if (aloneTimer) {
        log(`участников: ${n} — отменяю таймер одиночества`);
        clearTimeout(aloneTimer);
        aloneTimer = null;
      } else {
        log(`участников: ${n}`);
      }
    }
  }, log).catch((err) => log(`startParticipantWatch: ${err.message}`));

  // Лимит времени встречи: LISTEN_SECONDS > 0 — ждём и выходим по истечении; 0 — без лимита.
  if (config.LISTEN_SECONDS > 0) {
    setTimeout(async () => {
      await shutdown('timeout');
      finishOnce();
    }, config.LISTEN_SECONDS * 1000);
  }
});

await done;
log('готово: events.jsonl, transcript.md, protocol.md');
// Таймеры обработчиков (speaker) держат цикл событий — выходим явно.
process.exit(0);
