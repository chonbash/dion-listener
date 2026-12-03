// Сквозная проверка «Отказ вместо ожидания» (история 7.4, FR-13/FR-11) на
// журнале-двойнике (без сети и браузера): немедленный отказ на занятый экран,
// формулировки в чате, отказ без попытки запуска, старые журналы с show.deferred.
// Presenter здесь с live:false — стенд 7.4 written до Живого экрана (7.1) и
// проверяет отказ, а не таймер; живой экран и его таймеры — tools/eval-live-board.mjs.
// Запуск в контейнере: docker run --rm --entrypoint node dion-listener /app/tools/eval-show-reject.mjs
// Импорт только относительный (../src/...): файл переносим и в репозитории, и в /app.
// Это отчёт: код выхода 1 при провале, 0 — при успехе.
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createJournal } from '../src/lib/journal.mjs';
import { createActivator } from '../src/activator.mjs';
import { createChatter } from '../src/chatter.mjs';
import { createPresenter } from '../src/presenter.mjs';
import { createRender, buildChatText } from '../src/render.mjs';

let pass = 0, fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); cond ? pass++ : fail++; };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Двойник show из installShow: состояние экрана задаётся вручную (busy — «другой
// показывает»), старт/стоп считаются — на них проверяется «без попытки запуска».
// Контракт start как у настоящего installShow (Q-3): возвращает ТОЛЬКО булево,
// код этапа отказа передаёт отдельным вызовом onFailure. startResult — что
// делает start при свободном экране: true (удача), код этапа ('no_button' |
// 'click_failed' | 'no_confirm' | 'error' — false плюс onFailure с кодом), либо
// 'false' — отказ без кода (старый двойник: false, onFailure не вызывается).
function fakeShow(initial, startResult = true) {
  const state = { busy: initial, sharing: false, starts: 0, stops: 0, draws: 0 };
  return {
    state,
    async draw() { state.draws++; },
    // Под счётчиком — реальная проверка занятости: старт на занятом экране не
    // удаётся и демонстрация не начинается (как disabled-кнопка в DION).
    // Занятость — отказ без кода этапа: как у настоящего show, который на
    // занятом экране до кликов не доходит (presenter и не проверяет занятость здесь).
    async start(onFailure) {
      state.starts++;
      if (state.busy) return false;
      if (startResult === true) {
        state.sharing = true;
        return true;
      }
      if (typeof onFailure === 'function' && startResult !== 'false') onFailure(startResult);
      return false;
    },
    async stop() { state.stops++; state.sharing = false; return true; },
    async isSharing() { return state.sharing; },
    async isOtherSharing() { return state.busy; },
    async saveSnapshot() { return null; },
  };
}

// Очередь chatter пуста, когда очередь промисов прогнана и чат не занят.
const settle = async (chatter, chatOut, n) => {
  for (let i = 0; i < 200 && chatOut.length < n; i++) {
    await chatter.queueIdle();
    await delay(5);
  }
  await chatter.queueIdle();
};

// Каждый блок — свой каталог: журнал-двойник не наследует события предыдущего блока.
const newDir = () => mkdtempSync(`${tmpdir()}/show-reject-`);

// ── Часть 1: занятый экран — немедленный отказ (имя неизвестно) ──────────────
{
  const dir = newDir();
  const journal = createJournal(dir);
  const chatOut = [];
  const chat = { send: async (t) => { chatOut.push(t); return true; } };
  const show = fakeShow(true);
  createActivator({ journal, log: () => {}, silent: false });
  const chatter = createChatter({ journal, log: () => {}, chat, buildChatText, silent: false });
  const presenter = createPresenter({ journal, log: () => {}, show, buildShow: () => ({ sections: [] }), live: false });
  createRender({ journal, dir, log: () => {} });
  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
  const t0 = Date.now();
  journal.append('phrase.recognized', { start: t0, end: t0, text: 'эй ты любезный друг, покажи задачи' });
  await settle(chatter, chatOut, 1);
  const latency = Date.now() - t0;

  const evs = journal.events();
  const rejected = evs.filter((e) => e.type === 'command.rejected');
  check('занятый экран: отказ записан', rejected.length === 1);
  check('занятый экран: безымянная причина FR-13', rejected[0]?.reason === 'участник показывает свой экран');
  check('занятый экран: немедленный отказ (< 1 с)', latency < 1000);
  check('занятый экран: show.deferred не пишется', !evs.some((e) => e.type === 'show.deferred'));
  check('занятый экран: show.started нет', !evs.some((e) => e.type === 'show.started'));
  check('занятый экран: попытки запуска демонстрации не было', show.state.starts === 0);
  check('занятый экран: чат с формулировкой FR-13', chatOut.some((t) => t === 'Не могу начать демонстрацию, так как участник показывает свой экран'));
  check('занятый экран: в журнале один отказ на команду', evs.filter((e) => e.type === 'command.recognized').length === 1 && rejected.length === 1);

  // Гость освободил экран — следующая команда проходит сразу.
  show.state.busy = false;
  journal.append('phrase.recognized', { start: Date.now(), end: Date.now(), text: 'эй ты любезный друг, покажи задачи' });
  // Ждём именно show.started: presenter ставит демонстрацию асинхронно.
  for (let i = 0; i < 200 && !journal.events().some((e) => e.type === 'show.started'); i++) await delay(5);
  await settle(chatter, chatOut, 2);
  check('свободный экран: Показ включён', journal.events().some((e) => e.type === 'show.started' && e.action === 'show_tasks'));
  check('свободный экран: в чате список задач', chatOut.some((t) => t.startsWith('Задачи:')));
  await presenter.stop();
}

// ── Часть 2: имя показывающего — причина и чат с именем ──────────────────────
{
  const dir = newDir();
  const journal = createJournal(dir);
  const chatOut = [];
  const chat = { send: async (t) => { chatOut.push(t); return true; } };
  const show = fakeShow(true);
  createActivator({ journal, log: () => {}, silent: false });
  const chatter = createChatter({ journal, log: () => {}, chat, buildChatText, silent: false });
  createPresenter({
    journal,
    log: () => {},
    show,
    buildShow: () => ({ sections: [] }),
    live: false,
    presenterName: async () => 'Пётр',
  });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
  journal.append('phrase.recognized', { start: Date.now(), end: Date.now(), text: 'эй ты любезный друг, хронология' });
  await settle(chatter, chatOut, 1);
  const rejected = journal.events().filter((e) => e.type === 'command.rejected');
  check('с именем: причина «показывает Пётр»', rejected[0]?.reason === 'показывает Пётр');
  check('с именем: чат называет показывающего', chatOut.some((t) => t === 'Не могу начать демонстрацию, так как Пётр показывает свой экран'));
}

// ── Часть 3: отказ чатовой команды и «действие не распознано» (FR-11) ────────
{
  const dir = newDir();
  const journal = createJournal(dir);
  const chatOut = [];
  const chat = { send: async (t) => { chatOut.push(t); return true; } };
  const show = fakeShow(true);
  createActivator({ journal, log: () => {}, silent: false });
  const chatter = createChatter({ journal, log: () => {}, chat, buildChatText, silent: false });
  createPresenter({ journal, log: () => {}, show, buildShow: () => ({ sections: [] }), live: false });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
  journal.append('chat.received', { author: 'Анна', text: 'друг, покажи задачи' });
  await settle(chatter, chatOut, 1);
  const rejected = journal.events().filter((e) => e.type === 'command.rejected');
  check('чат-команда: отказ с source=chat', rejected[0]?.source === 'chat');
  check('чат-команда: отказ немедленный, без show.deferred', !journal.events().some((e) => e.type === 'show.deferred'));
  check('чат-команда: чат с причиной занятости', chatOut.some((t) => t === 'Не могу начать демонстрацию, так как участник показывает свой экран'));

  // FR-11: «действие не распознано» — раньше уходило только в журнал, теперь ответ в чат.
  journal.append('chat.received', { author: 'Анна', text: 'друг, спой песню' });
  await settle(chatter, chatOut, 2);
  check('FR-11: не распознано — отказ в журнале', journal.events().some((e) => e.type === 'command.rejected' && e.reason === 'действие не распознано'));
  check('FR-11: не распознано — ответ в чат', chatOut.some((t) => t === 'Не выполнил команду: действие не распознано'));
}

// ── Часть 4: тихий режим и комната без чата ──────────────────────────────────
{
  const dir = newDir();
  const journal = createJournal(dir);
  const chatOut = [];
  const chat = { send: async (t) => { chatOut.push(t); return true; } };
  createActivator({ journal, log: () => {}, silent: true });
  const chatter = createChatter({ journal, log: () => {}, chat, buildChatText, silent: true });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг', silent: true });
  journal.append('phrase.recognized', { start: Date.now(), end: Date.now(), text: 'эй ты любезный друг, покажи задачи' });
  await settle(chatter, chatOut, 1);
  check('тихий режим: отказ в журнале', journal.events().some((e) => e.type === 'command.rejected' && e.reason === 'тихий режим'));
  check('тихий режим: чат молчит', chatOut.length === 0);
}
{
  const dir = newDir();
  const journal = createJournal(dir);
  // Комната без чата: send всегда false (как installChat с недоступным чатом).
  const chat = { send: async () => false };
  const show = fakeShow(true);
  createActivator({ journal, log: () => {}, silent: false });
  const chatter = createChatter({ journal, log: () => {}, chat, buildChatText, silent: false });
  createPresenter({ journal, log: () => {}, show, buildShow: () => ({ sections: [] }), live: false });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
  journal.append('phrase.recognized', { start: Date.now(), end: Date.now(), text: 'эй ты любезный друг, покажи задачи' });
  await settle(chatter, [], 0);
  check('без чата: отказ в журнале', journal.events().some((e) => e.type === 'command.rejected' && e.reason === 'участник показывает свой экран'));
  check('без чата: chat.sent не пишется', !journal.events().some((e) => e.type === 'chat.sent'));
}

// ── Часть 5: отказ запуска на СВОБОДНОМ экране — код этапа в журнале (Q-3) ────
// Экран не занят, команда дошла до запуска, show.start вернул false и сообщил
// код этапа через onFailure: в журнале — прежняя причина плюс стабильный код
// этапа в поле stage; в чате — прежний текст «Не выполнил команду: …»;
// show.started нет. Для настоящего installShow коды: no_button, click_failed,
// no_confirm, error; двойник без кода (false, onFailure не вызван) пишет отказ
// без stage.
for (const [stage, startResult] of [
  ['no_button', 'no_button'],
  ['click_failed', 'click_failed'],
  ['no_confirm', 'no_confirm'],
  ['error', 'error'],
  [null, 'false'], // старый двойник: false без callback — stage не пишется
]) {
  const dir = newDir();
  const journal = createJournal(dir);
  const chatOut = [];
  const chat = { send: async (t) => { chatOut.push(t); return true; } };
  const show = fakeShow(false, startResult);
  createActivator({ journal, log: () => {}, silent: false });
  const chatter = createChatter({ journal, log: () => {}, chat, buildChatText, silent: false });
  createPresenter({ journal, log: () => {}, show, buildShow: () => ({ sections: [] }), live: false });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
  journal.append('phrase.recognized', { start: Date.now(), end: Date.now(), text: 'эй ты любезный друг, покажи задачи' });
  // presenter ставит демонстрацию асинхронно: ждём именно отказа (он рождает
  // ответ чата), а не числа сообщений.
  const tag = stage ?? 'false';
  for (let i = 0; i < 200 && !journal.events().some((e) => e.type === 'command.rejected'); i++) await delay(5);
  await settle(chatter, chatOut, 0);
  const evs = journal.events();
  const rejected = evs.find((e) => e.type === 'command.rejected');
  check(`сбой запуска (${tag}): попытка запуска была (экран свободен)`, show.state.starts === 1);
  check(`сбой запуска (${tag}): отказ записан`, !!rejected && rejected.reason === 'не удалось включить демонстрацию');
  check(`сбой запуска (${tag}): show.started нет`, !evs.some((e) => e.type === 'show.started'));
  // Двойник без кода (false без callback): stage не пишется — rejected.stage === undefined.
  check(`сбой запуска (${tag}): stage=${stage ?? 'отсутствует'}`, !!rejected && rejected.stage === (stage ?? undefined));
  check(`сбой запуска (${tag}): чат с прежним текстом отказа`, chatOut.some((t) => t === 'Не выполнил команду: не удалось включить демонстрацию'));
}

// ── Часть 6: старый журнал с show.deferred читается и попадает в Протокол ────
{
  const oldDir = mkdtempSync(`${tmpdir()}/show-reject-old-`);
  const events = [
    { t: 1, type: 'meeting.joined', room: 'old', guestName: 'друг' },
    { t: 2, type: 'phrase.recognized', start: 2, end: 3, text: 'эй ты любезный друг, покажи задачи' },
    { t: 3, type: 'command.recognized', action: 'show_tasks', text: 'покажи задачи', phraseT: 2 },
    { t: 4, type: 'show.deferred', action: 'show_tasks', phraseT: 2 },
    { t: 5, type: 'command.rejected', text: 'покажи задачи', reason: 'экран занят другим участником', phraseT: 2 },
  ];
  writeFileSync(`${oldDir}/events.jsonl`, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  let ok = true;
  let journal;
  try {
    journal = createJournal(oldDir); // replay старых событий на новом каталоге-двойнике
  } catch (err) {
    ok = false;
  }
  check('старый журнал: replay не падает', ok);
  if (ok) {
    const render = createRender({ journal, dir: oldDir, log: () => {} });
    render.renderNow();
    const protocol = readFileSync(`${oldDir}/protocol.md`, 'utf8');
    check('старый журнал: отложенный ответ в Протоколе', protocol.includes('экран занят другим участником, ответ ждёт'));
    check('старый журнал: отказ в Протоколе', protocol.includes('отклонена: экран занят другим участником'));
  }
  rmSync(oldDir, { recursive: true, force: true });
}

console.log(`\n${pass} ок, ${fail} провалено`);
process.exit(fail ? 1 : 0);
