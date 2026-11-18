#!/usr/bin/env node
// Команда friend — управление слушателями DION из терминала (Эпик 5, часть 1).
// join / status / stop / list / open / logs / help. Ядро — bin/lib/core.mjs.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join as pathJoin, resolve, sep } from 'node:path';
import { active, join as coreJoin, meetings, OUT, stop, stopAll } from './lib/core.mjs';

// Выполнить команду без shell, дождаться завершения → {code, stdout, stderr}.
function run(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', () => resolve({ code: -1, stdout, stderr }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// Выполнить команду с наследованием терминала: вывод идёт сразу, Ctrl-C работает.
function runInherit(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'inherit' });
    child.on('error', () => resolve(-1));
    child.on('close', (code) => resolve(code));
  });
}

// Разбор аргументов команды: известные флаги собираем, неизвестные — ошибка.
// --name — со значением, булевы флаги из `flags` — без значения.
// Возвращает {args: позиционные, name, flags: {...}}.
function parseArgs(argv, flags) {
  const args = [];
  const values = {};
  for (const f of flags) values[f] = false;
  let name = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      args.push(a);
      continue;
    }
    if (a === '--name') {
      name = argv[i + 1] ?? null;
      if (!name || name.startsWith('--')) throw new Error('после --name нужно имя');
      values.name = name;
      i++;
      continue;
    }
    if (flags.includes(a)) {
      values[a.slice(2)] = true;
      continue;
    }
    throw new Error(`неизвестный флаг ${a}`);
  }
  return { args, name, ...values };
}

function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function help() {
  console.log(`friend — управление слушателями DION

Команды:
  friend join <ссылка> [--name "Имя"] [--silent]  подключить слушателя (--silent — только слушать)
  friend status                        активные слушатели и их встречи
  friend stop <комната>|all            остановить слушателя (или всех)
  friend list [N]                      последние N встреч (по умолчанию 10)
  friend open <комната|каталог>        открыть protocol.md последней встречи
  friend logs <комната>                логи контейнера (Ctrl-C — выйти)
  friend help                          эта справка`);
}

// Состояние контейнера: {status, exitCode}.
async function containerState(container) {
  const { code, stdout } = await run('docker', ['inspect', '-f', '{{.State.Status}} {{.State.ExitCode}}', container]);
  if (code !== 0) return null;
  const [status, exitCode] = stdout.trim().split(' ');
  return { status, exitCode: Number(exitCode) };
}

// Ждём в логах контейнера строку «СЛУШАЮ» (до 90 с) либо его завершения.
async function waitJoined(container) {
  const deadline = Date.now() + 90_000;
  let seen = 0; // сколько строк лога уже просмотрели
  while (Date.now() < deadline) {
    const { code, stdout, stderr } = await run('docker', ['logs', container]);
    // listen.mjs пишет в stdout; на всякий случай смотрим оба потока.
    const lines = `${stdout}\n${stderr}`.split('\n').filter(Boolean);
    if (lines.slice(seen).some((l) => l.includes('СЛУШАЮ'))) return { ok: true };
    seen = lines.length;
    const st = await containerState(container);
    if (st && st.status !== 'running' && st.status !== 'created') {
      return { ok: false, exitCode: st.exitCode };
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { ok: false, timeout: true };
}

async function cmdJoin(argv) {
  const { args, name, silent } = parseArgs(argv, ['--silent']);
  const [url] = args;
  if (!url) throw new Error('нужна ссылка вида https://dion.vc/event/<комната>');
  const { room, container } = await coreJoin(url, { name, silent });
  if (silent) console.log('тихий режим: только слушаю');
  console.log(`Подключаю к ${room}… контейнер ${container}`);
  const result = await waitJoined(container);
  if (result.ok) {
    console.log('В комнате.');
    return;
  }
  if (result.timeout) {
    console.log(`За 90 с не вошёл — следите за логами: friend logs ${room}`);
    process.exitCode = 1;
    return;
  }
  if (result.exitCode === 2) {
    const last = meetings().find((m) => m.room === room);
    console.log(`Не удалось войти — скриншоты в out/${last ? basename(last.dir) : '<каталог встречи>'}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Контейнер завершился с кодом ${result.exitCode} — friend logs ${room}`);
  process.exitCode = 1;
}

async function cmdStatus() {
  const rows = await active();
  if (!rows.length) {
    console.log('Друзей пока нет: friend join <ссылка>');
    return;
  }
  const meets = meetings();
  console.log(
    'Комната'.padEnd(20) + 'Состояние'.padEnd(14) + 'Режим'.padEnd(8) + 'На встрече'.padEnd(12) +
    'Фраз'.padEnd(6) + 'Задач'.padEnd(7) + 'Последняя активность',
  );
  for (const row of [...rows].sort((a, b) => String(a.room).localeCompare(String(b.room)))) {
    // Встреча из текущего контейнера: незавершённая или начатая не раньше запуска контейнера.
    const startedMs = row.startedAt ? Date.parse(row.startedAt) : null;
    const meet =
      meets.find((m) => m.room === row.room && m.endedAt === null && (startedMs === null || m.startedAt >= startedMs - 5 * 60000)) ??
      meets.find((m) => m.room === row.room && startedMs !== null && m.startedAt >= startedMs - 5 * 60000) ??
      meets.find((m) => m.room === row.room);
    let state = row.state === 'running' ? 'в комнате' : 'остановлен';
    if (row.state !== 'running' && row.exitCode === 2) state = 'не вошёл';
    const onMeeting =
      meet?.durationMin != null ? `${meet.durationMin} мин` : row.state === 'running' && meet?.inProgress ? 'идёт' : '—';
    console.log(
      String(row.room).padEnd(20) + state.padEnd(14) + (row.silent ? 'тихий' : 'обычный').padEnd(8) + onMeeting.padEnd(12) +
      (meet ? String(meet.phrases) : '—').padEnd(6) +
      (meet ? String(meet.tasks) : '—').padEnd(7) +
      (meet?.lastActivityAt ? fmtTime(meet.lastActivityAt) : '—'),
    );
  }
}

async function cmdStop(argv) {
  const { args: [target] } = parseArgs(argv, []);
  if (!target) throw new Error('укажите комнату или all: friend stop <комната>|all');
  if (target === 'all') {
    await stopAll();
    console.log('Остановлены все.');
  } else {
    await stop(target);
    console.log(`${target}: остановлен (протокол финализируется до 30 с).`);
  }
}

function cmdList(argv) {
  const { args: [nArg] } = parseArgs(argv, []);
  const n = Number(nArg) > 0 ? Number(nArg) : 10;
  const meets = meetings().slice(0, n);
  if (!meets.length) {
    console.log('Встреч нет в out/');
    return;
  }
  console.log('Дата и начало'.padEnd(18) + 'Комната'.padEnd(20) + 'Длит.'.padEnd(9) + 'Задач'.padEnd(7) + 'Цель');
  for (const m of meets) {
    const goal = m.goal ? (m.goal.length > 60 ? `${m.goal.slice(0, 57)}…` : m.goal) : '—';
    console.log(
      m.startedAtLabel.padEnd(18) +
      String(m.room).padEnd(20) +
      (m.durationMin != null ? `${m.durationMin} мин` : m.inProgress ? 'идёт' : '—').padEnd(9) +
      String(m.tasks).padEnd(7) +
      goal,
    );
  }
}

async function cmdOpen(argv) {
  const { args: [target] } = parseArgs(argv, []);
  if (!target) throw new Error('укажите комнату или каталог: friend open <комната|каталог>');
  const meets = meetings();
  // Сначала как каталог в out/, затем как комнату — протокол последней встречи.
  // Каталог не должен выходить за out/: «open ../../…» открывал бы чужие файлы.
  const asDir = resolve(OUT, target);
  const insideOut = asDir === OUT || asDir.startsWith(OUT + sep);
  let dir = insideOut && existsSync(pathJoin(asDir, 'protocol.md')) ? asDir : null;
  if (!dir) dir = meets.find((m) => m.room === target)?.dir ?? null;
  const file = dir ? pathJoin(dir, 'protocol.md') : null;
  if (!file || !existsSync(file)) {
    throw new Error(`нет протокола для «${target}» — friend list покажет встречи`);
  }
  const { code } = await run('open', [file]);
  if (code !== 0) throw new Error(`open ${file} не удалось`);
  console.log(`Открыт ${file}`);
}

async function cmdLogs(argv) {
  const { args: [room] } = parseArgs(argv, []);
  if (!room) throw new Error('укажите комнату: friend logs <комната>');
  const container = `friend-${room}`;
  console.log(`Логи ${container} (Ctrl-C — выйти):`);
  // stdio: inherit — вывод docker виден сразу, поток живёт до Ctrl-C.
  const code = await runInherit('docker', ['logs', '-f', container]);
  if (code !== 0) console.log(`docker logs ${container} не удалось — возможно, такой друг ещё не подключался`);
}

const [, , command, ...rest] = process.argv;
try {
  switch (command) {
    case 'join': await cmdJoin(rest); break;
    case 'status': await cmdStatus(); break;
    case 'stop': await cmdStop(rest); break;
    case 'list': cmdList(rest); break;
    case 'open': await cmdOpen(rest); break;
    case 'logs': await cmdLogs(rest); break;
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      help();
      break;
    default:
      console.log(`Не знаю команду «${command}».`);
      help();
      process.exitCode = 1;
  }
} catch (err) {
  console.log(`Ошибка: ${err.message}`);
  process.exitCode = 1;
}
