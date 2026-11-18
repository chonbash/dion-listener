// Ядро управления (Эпик 5): общее для команды friend и страницы управления.
// Работает на хосте (Node 22+, ES-модули, без npm-зависимостей): docker, каталоги out/,
// чтение журнала встреч через src/lib. Все вызовы docker — execFile без shell.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join as pathJoin, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readEvents } from '../../src/lib/journal.mjs';
import { reduce } from '../../src/lib/state.mjs';

const execFileAsync = promisify(execFile);

// Корень репозитория — от расположения этого модуля (bin/lib/core.mjs).
export const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
// Каталог результатов встреч: OUT_ROOT (как у слушателя), по умолчанию — out/ репозитория.
// Путь разворачивается в абсолютный: относительный OUT ломал бы -v при запуске не из корня.
export const OUT = process.env.OUT_ROOT ? resolve(process.env.OUT_ROOT) : pathJoin(ROOT, 'out');

const IMAGE = 'dion-listener';

// Выполнить docker-команду без shell; при ошибке — понятным текстом.
async function docker(...args) {
  try {
    const { stdout } = await execFileAsync('docker', args);
    return stdout;
  } catch (err) {
    // execFile бросает ошибку с stderr/stdout команды — отдаём её суть наружу.
    const detail = String(err.stderr || err.stdout || err.message).trim();
    throw new Error(`docker ${args[0]} не удалось: ${detail}`);
  }
}

// Имя комнаты: латиница/цифры, не начинается с дефиса, до 64 символов
// (совпадает с ограничениями имён docker и с реальными адресами dion.vc).
const ROOM_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;

// Комната из ссылки: только https://dion.vc/…, берём последний сегмент пути.
export function roomFromUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new Error('нужна ссылка вида https://dion.vc/event/<комната>');
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'dion.vc') {
    throw new Error('нужна ссылка вида https://dion.vc/event/<комната>');
  }
  const parts = parsed.pathname.split('/').filter(Boolean);
  const room = parts[parts.length - 1];
  if (!room) throw new Error('нужна ссылка вида https://dion.vc/event/<комната>');
  // Комната идёт в имя контейнера и в docker-фильтры (regex) — не пропускаем постороннее.
  if (!ROOM_RE.test(room)) {
    throw new Error(`некорректное имя комнаты: ${room}`);
  }
  return room;
}

// Часовой пояс хоста (например Europe/Moscow): контейнер живёт по UTC,
// и без TZ время в протоколе и в именах каталогов отстаёт от времени Организатора.
export function hostTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// Собрать образ dion-listener, если его ещё нет.
// build=false — не собирать (нужно для HTTP-запроса): вместо долгой сборки — ошибка.
export async function ensureImage({ build = true } = {}) {
  try {
    await execFileAsync('docker', ['image', 'inspect', IMAGE]);
  } catch {
    if (!build) {
      throw new Error(`образ ${IMAGE} не найден — соберите образ: docker build -t ${IMAGE} .`);
    }
    console.log(`Образ ${IMAGE} не найден — собираю…`);
    // Вывод сборки — в консоль (stdout/stderr перехватываем и печатаем как есть).
    try {
      const { stdout, stderr } = await execFileAsync('docker', ['build', '-t', IMAGE, ROOT], {
        maxBuffer: 64 * 1024 * 1024,
      });
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
    } catch (err) {
      const detail = String(err.stderr || err.stdout || err.message).trim();
      throw new Error(`docker build не удался: ${detail}`);
    }
  }
}

// Подключить друга в комнату: имя контейнера friend-<room>.
// silent — тихий режим (SILENT=1 в контейнере): только слушает, ничего не говорит.
// build=false — не собирать образ внутри вызова (HTTP-панель): если образа нет — ошибка.
export async function join(url, { name, silent, build = true } = {}) {
  const room = roomFromUrl(url);
  const container = `friend-${room}`;
  const state = await docker('ps', '-q', '--filter', `name=^/${container}$`, '--filter', 'status=running');
  if (state.trim()) throw new Error(`${container} уже на встрече ${room}`);
  // Остановленный контейнер с таким именем мешает запуску — удаляем.
  const any = await docker('ps', '-aq', '--filter', `name=^/${container}$`);
  if (any.trim()) await docker('rm', container);
  await ensureImage({ build });
  const args = [
    'run', '-d',
    '--name', container,
    '--label', 'dion-friend=1',
    '--label', `dion-room=${room}`,
    '--shm-size=1g',
    '--stop-timeout', '30',
    '-e', `ROOM_URL=${url}`,
    '-e', `TZ=${hostTimeZone()}`,
  ];
  if (name) args.push('-e', `GUEST_NAME=${name}`);
  if (silent) {
    args.push('-e', 'SILENT=1');
    args.push('--label', 'dion-silent=1');
  }
  args.push('-v', `${OUT}:/out`, IMAGE);
  await docker(...args);
  return { room, container };
}

// Остановить друга в одной комнате (grace 30 с — финализация протокола).
export async function stop(room) {
  await docker('stop', '-t', '30', `friend-${room}`);
}

// Остановить всех друзей (контейнеры с меткой dion-friend=1).
export async function stopAll() {
  const ids = await docker('ps', '-q', '--filter', 'label=dion-friend=1');
  if (!ids.trim()) return;
  await docker('stop', '-t', '30', ...ids.trim().split('\n'));
}

// Комната из метки docker: только валидное имя, иначе null.
// Метки читаются строкой через запятую, и значение с запятой ломает разбор.
function labelRoom(labels) {
  const room = labels['dion-room'];
  return room && ROOM_RE.test(room) ? room : null;
}

// «2026-11-18 10:49:06 +0300 MSK» → epoch ms; null, если строка не распознана.
// Docker на этой машине отдаёт CreatedAt именно так (не RFC3339), Date.parse — NaN.
function parseDockerTime(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})/.exec(String(s ?? ''));
  if (!m) return null;
  const sign = m[7] === '-' ? -1 : 1;
  const offsetMs = sign * (Number(m[8]) * 60 + Number(m[9])) * 60_000;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) - offsetMs;
}

// epoch ms → ISO-строка (наружу отдаём только её), null — если время не распознано.
function toIso(ms) {
  return ms == null ? null : new Date(ms).toISOString();
}

// Время создания контейнера из docker ps → epoch ms (или null).
function containerStartedMs(row) {
  const direct = Date.parse(String(row.CreatedAt ?? ''));
  if (!Number.isNaN(direct)) return direct;
  return parseDockerTime(row.CreatedAt ?? row.RunningFor);
}

// Контейнеры друзей (запущенные и остановленные) → [{room, container, state, exitCode, startedAt, silent}].
export async function active() {
  const out = await docker('ps', '-a', '--filter', 'label=dion-friend=1', '--format', '{{json .}}');
  const rows = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const labels = {};
    for (const pair of String(row.Labels ?? '').split(',')) {
      const eq = pair.indexOf('=');
      if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    // «Exited (2) …» — код выхода из статуса; у запущенного — null.
    const m = /Exited \((\d+)\)/.exec(String(row.Status ?? ''));
    rows.push({
      room: labelRoom(labels),
      container: row.Names,
      state: row.State === 'running' ? 'running' : 'exited',
      exitCode: m ? Number(m[1]) : null,
      // ISO-время создания контейнера; null — если docker отдал непонятный формат.
      startedAt: toIso(containerStartedMs(row)),
      silent: labels['dion-silent'] === '1',
    });
  }
  return rows;
}

// Каталоги встреч: YYYYMMDD-HHMM-<комната>, при повторе в ту же минуту — суффикс -N.
// Каталоги говоруна (talker-*) и диагностики (diag-*) не встречаются — не проходят по шаблону.
const MEETING_DIR = /^(\d{8}-\d{4})-(.+?)(?:-\d+)?$/;

// Кэш встреч по mtime журнала каждого каталога: /api/status опрашивается каждые 5 с,
// и перечитывать все events.jsonl на каждый поллинг не нужно.
const meetingCache = new Map();

// Встречи из out/ по убыванию: сведения из журнала (readEvents + reduce).
export function meetings() {
  let names = [];
  try {
    names = readdirSync(OUT, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = [];
  for (const entry of names) {
    if (!entry.isDirectory()) continue;
    const m = MEETING_DIR.exec(entry.name);
    if (!m) continue;
    dirs.push({ name: entry.name, stamp: m[1], room: m[2] });
  }
  // Имена YYYYMMDD-HHMM-… лексикографически совпадают с хронологическими.
  dirs.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  const result = [];
  const seen = new Set();
  for (const { name, stamp, room: roomFromDir } of dirs) {
    const dir = pathJoin(OUT, name);
    seen.add(name);
    // Момент входа: meeting.joined, иначе время метки каталога (встреча без журнала пуста, но видна).
    const stampMs = Date.parse(
      `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:00`,
    );
    const journalPath = pathJoin(dir, 'events.jsonl');
    let mtimeMs = null;
    try {
      mtimeMs = statSync(journalPath).mtimeMs;
    } catch {
      // журнала нет: mtimeMs === null — при появлении журнала кэш должен промахнуться
    }
    const cached = meetingCache.get(name);
    if (cached && cached.mtimeMs === mtimeMs) {
      result.push(cached.meeting);
      continue;
    }
    const events = readEvents(dir);
    const state = reduce(events);
    // Комната: из события meeting.joined, иначе — из имени каталога. Живой журнал
    // (есть события, входа нет — встреча ещё не вошла) отвечает meeting.joined,
    // иначе имя режется суффиксом повтора: «dvzhdanov-1» → «dvzhdanov».
    const joined = events.find((ev) => ev.type === 'meeting.joined' && typeof ev.room === 'string' && ev.room);
    const room = joined ? joined.room : events.length ? name.slice(stamp.length + 1) : roomFromDir;
    let lastEventT = null;
    for (const ev of events) if (typeof ev.t === 'number') lastEventT = ev.t;
    const startedAt = state.joinedAt ?? stampMs;
    const endedAt = state.leftAt ?? null;
    // Встреча считается идущей, только если в журнале есть вход и он не закрыт:
    // каталог неудачного входа (без meeting.joined) — «не вошёл», а не «идёт».
    const inProgress = state.joinedAt != null && endedAt === null;
    let files = [];
    try {
      files = readdirSync(dir).filter((f) => f.startsWith('show-') && f.endsWith('.png')).sort();
    } catch {
      // каталог исчез между сканированием и чтением — кадры не критичны
    }
    const durationMin =
      startedAt != null && endedAt != null ? Math.max(0, Math.round((endedAt - startedAt) / 60000)) : null;
    const meeting = {
      dir,
      room,
      startedAt,
      // Метка каталога YYYYMMDD-HHMM → «18.11.2026 07:03».
      startedAtLabel: `${stamp.slice(6, 8)}.${stamp.slice(4, 6)}.${stamp.slice(0, 4)} ${stamp.slice(9, 11)}:${stamp.slice(11, 13)}`,
      endedAt,
      inProgress,
      durationMin,
      phrases: state.phrases.length,
      tasks: state.tasks.size,
      highlights: state.highlights.length,
      goal: state.goal,
      lastActivityAt: lastEventT,
      files,
    };
    result.push(meeting);
    meetingCache.set(name, { mtimeMs, meeting });
  }
  for (const name of [...meetingCache.keys()]) if (!seen.has(name)) meetingCache.delete(name);
  return result;
}
