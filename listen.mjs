// Точка входа: только сборка модулей и жизненный цикл встречи (AD-3).
// Конфигурация → каталог встречи → журнал → вход гостем → ожидание → выход.
// Запуск только через Docker: путь /out задаётся OUT_ROOT (по умолчанию /out).
import { mkdirSync } from 'node:fs';
import { config, resolveMeetingDir } from './src/lib/config.mjs';
import { createJournal } from './src/lib/journal.mjs';
import { joinMeeting, leaveMeeting, startAudioCapture, JoinFailed } from './src/browser.mjs';
import { createSegmenter } from './src/segmenter.mjs';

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

// Единственный выход из встречи: meeting.left пишется один раз и только после meeting.joined.
let left = false;
let segmenter = null; // создаётся после входа; отдаёт незаконченную фразу при выходе
function finish(reason) {
  if (left) return;
  if (segmenter) segmenter.flush();
  const joined = journal.events().some((e) => e.type === 'meeting.joined');
  if (joined) {
    journal.append('meeting.left', { reason });
    left = true;
  }
}

// Останов по сигналу: фиксируем причину выхода и выходим с кодом 0.
let handle = null;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    log(`получен ${signal}`);
    finish('signal');
    if (handle) await leaveMeeting(handle);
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
// Распознавание фраз — в истории 1.4; пока только лог.
const seg = createSegmenter({
  log: segLog,
  onPhrase: (p) => log(`фраза ${p.start}–${p.end}, ${Math.round(p.pcm.length / 16)} мс`),
});
segmenter = seg;
await startAudioCapture(handle, (samples, tEnd) => {
  try {
    seg.push(samples, tEnd);
  } catch (err) {
    log(`ошибка сегментации: ${err.message}`);
  }
});
log(`СЛУШАЮ, секунд: ${config.LISTEN_SECONDS}`);

await handle.page.waitForTimeout(config.LISTEN_SECONDS * 1000);

seg.flush();
finish('timeout');
await leaveMeeting(handle);
log('готово: events.jsonl');
