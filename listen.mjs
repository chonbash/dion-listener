// Точка входа: только сборка модулей и жизненный цикл встречи (AD-3).
// Конфигурация → каталог встречи → журнал → вход гостем → ожидание → выход.
// Запуск только через Docker: путь /out задаётся OUT_ROOT (по умолчанию /out).
import { mkdirSync } from 'node:fs';
import { config, resolveMeetingDir } from './src/lib/config.mjs';
import { createJournal } from './src/lib/journal.mjs';
import { joinMeeting, leaveMeeting, JoinFailed } from './src/browser.mjs';

const log = (msg) => console.log(`[listener] ${msg}`);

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
function finish(reason) {
  if (left) return;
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
log(`СЛУШАЮ, секунд: ${config.LISTEN_SECONDS}`);

await handle.page.waitForTimeout(config.LISTEN_SECONDS * 1000);

finish('timeout');
await leaveMeeting(handle);
log('готово: events.jsonl');
