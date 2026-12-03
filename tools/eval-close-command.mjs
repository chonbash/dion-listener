// Сквозная проверка закрытия Задачи Командой на журнале-двойнике (без сети и браузера):
// голос и чат, однозначность и неоднозначность, replay, дубли, Протокол, кадр.
// Запуск в контейнере: docker run --rm --entrypoint node dion-listener /app/tools/eval-close-command.mjs
// Импорт только относительный (../src/...): файл переносим и в репозитории, и в /app.
// Это отчёт: код выхода 1 при провале, 0 — при успехе.
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createJournal, readEvents } from '../src/lib/journal.mjs';
import { createActivator } from '../src/activator.mjs';
import { createCommands } from '../src/commands.mjs';
import { createChatter } from '../src/chatter.mjs';
import { createRender, buildShow, buildChatText } from '../src/render.mjs';
import { reduce } from '../src/lib/state.mjs';
import { parseCloseTaskText, parseAction } from '../src/lib/command.mjs';

let pass = 0, fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); cond ? pass++ : fail++; };

// Подменяем только сетевой слой llm (matchCloseTask вызывает chatJson из models.mjs):
// перехватываем fetch и отвечаем из очереди; последний запрос помним — по нему
// проверяем, какие задачи вообще видел llm.
const llmAnswers = []; // очередь JSON-ответов llm
let lastLlmBody = null;
globalThis.fetch = async (url, opts) => {
  lastLlmBody = JSON.parse(opts.body);
  const answer = llmAnswers.shift() ?? { id: null, reason: 'стенд: нечего ответить' };
  return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }) };
};

const dir = mkdtempSync(`${tmpdir()}/close-e2e-`);
const journal = createJournal(dir);
const chatOut = [];
const chat = { send: async (t) => { chatOut.push(t); return true; } };
createActivator({ journal, log: () => {}, silent: false });
const commands = createCommands({ config: {}, journal, log: () => {} });
createChatter({ journal, log: () => {}, chat, buildChatText, silent: false });
const render = createRender({ journal, dir, log: () => {} });

journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
journal.append('task.extracted', { id: 'T1', text: 'обновить презентацию', owner: 'Пётр', due: 'к пятнице', origin: 'auto' });
journal.append('task.added', { id: 'T2', text: 'прислать смету', owner: 'Анна', due: 'не указан', origin: 'manual' });

// 1. Голос: однозначное закрытие
journal.append('phrase.recognized', { start: Date.now(), end: Date.now(), text: 'Эй ты любезный друг задача выполнена обновить презентацию' });
llmAnswers.push({ id: 'T1', reason: '' });
await commands.drain();
let st = reduce(journal.events());
check('голос: T1 закрыта', st.tasks.get('T1').closedAt !== null);
check('голос: T2 открыта', st.tasks.get('T2').closedAt === null);
check('голос: task.closed source=command', journal.events().some((e) => e.type === 'task.closed' && e.id === 'T1' && e.source === 'command'));
check('чат: Выполнил: Обновить презентацию', chatOut.some((t) => t === 'Выполнил: Обновить презентацию'));

// 2. Неоднозначность: llm вернул null — отказа ждут, задача не тронута, в чате причина
const beforeClosed = journal.events().filter((e) => e.type === 'task.closed').length;
journal.append('phrase.recognized', { start: Date.now(), end: Date.now(), text: 'эй ты любезный друг, задача выполнена' });
llmAnswers.push({ id: null, reason: 'подходят две задачи' });
await commands.drain();
st = reduce(journal.events());
check('неоднозначно: задач не закрыто', journal.events().filter((e) => e.type === 'task.closed').length === beforeClosed);
check('неоднозначно: command.rejected', journal.events().some((e) => e.type === 'command.rejected' && e.reason === 'подходят две задачи'));
check('неоднозначно: причина в чате (голосовой отказ, FR-11)', chatOut.some((t) => t === 'Не выполнил команду: подходят две задачи'));

// 3. Чат-команда закрытия
journal.append('chat.received', { author: 'Дмитрий', text: 'друг, задача выполнена: прислать смету' });
llmAnswers.push({ id: 'T2', reason: '' });
await commands.drain();
st = reduce(journal.events());
check('чат: T2 закрыта', st.tasks.get('T2').closedAt !== null);
check('чат: подтверждение Выполнил', chatOut.some((t) => t === 'Выполнил: Прислать смету'));
const closedEvents = journal.events().filter((e) => e.type === 'task.closed');
check('журнал: два task.closed', closedEvents.length === 2);

// 4. Повторное закрытие той же задачи: закрытая не попадает в candidate-список,
// llm обязан вернуть null — third close не происходит
llmAnswers.push({ id: null, reason: 'задача уже выполнена' });
journal.append('chat.received', { author: 'Дмитрий', text: 'друг, задача выполнена: обновить презентацию' });
await commands.drain();
check('повтор: llm не увидел закрытую T1', !JSON.stringify(lastLlmBody.messages).includes('"T1"'));
check('повтор: третья задача не закрыта', journal.events().filter((e) => e.type === 'task.closed').length === 2);

// 4b. Разбор close_task (тот же parseAction, что в Активаторе): голос и чат,
// текст после глагола закрытия; «задача выполнена» без Активатора — не Команда.
check('разбор: голос close_task', parseAction('задача выполнена обновить презентацию').action === 'close_task');
check('разбор: текст закрытия', parseCloseTaskText('задача выполнена обновить презентацию') === 'обновить презентацию');
check('разбор: чат close_task', parseAction('задача выполнена прислать смету').action === 'close_task');

// 4c. Регрессии dsh (7.5): команды показа с упоминанием выполненных задач и фразы
// о работе в процессе — НЕ close_task; если бы стали, исполнитель ниже закрыл бы задачу.
check('регрессия: покажи задачи выполненные', parseAction('покажи задачи выполненные').action === 'show_tasks');
check('регрессия: покажи выполненные задачи', parseAction('покажи выполненные задачи').action === 'show_tasks');
check('регрессия: покажи задачи которые выполнены', parseAction('покажи задачи которые выполнены').action === 'show_tasks');
check('регрессия: покажи задачу которая выполнена', parseAction('покажи задачу которая выполнена').action === 'show_tasks');
check('регрессия: покажи выполненную задачу', parseAction('покажи выполненную задачу').action === 'show_tasks');
check('регрессия: задача в процессе выполнения', parseAction('задача в процессе выполнения').action !== 'close_task');
check('регрессия: задача почти выполнена', parseAction('задача почти выполнена').action !== 'close_task');
check('регрессия: задача выполнена будет завтра', parseAction('задача выполнена будет завтра').action !== 'close_task');
check('регрессия: задача будет выполнена завтра', parseAction('задача будет выполнена завтра').action !== 'close_task');
check('регрессия: задача должна быть выполнена', parseAction('задача должна быть выполнена').action !== 'close_task');
check('регрессия: задача выполнена наполовину', parseAction('задача выполнена наполовину').action !== 'close_task');
check('регрессия: задача выполнена частично', parseAction('задача выполнена частично').action !== 'close_task');
check('регрессия: задачу выполнил сергей', parseAction('задачу выполнил сергей').action !== 'close_task');
check('регрессия: задачу закрыл сергей', parseAction('задачу закрыл сергей').action !== 'close_task');
check('регрессия: добавь задачу с ли-придаточным', parseAction('добавь задачу проверить выполнена ли рассылка').action === 'add_task');
check('регрессия: добавь задачу с закрыта ли', parseAction('добавь задачу выяснить закрыта ли заявка').action === 'add_task');
check('регрессия: текст не извлекается', parseCloseTaskText('покажи задачи которые выполнены') === '');
check('регрессия: текст не из прошлого', parseCloseTaskText('задачу выполнил сергей') === '');
check('регрессия: текст не из будущего', parseCloseTaskText('задача будет выполнена завтра') === '');
// Сквозь исполнителя: чат-команда «покажи задачи выполненные» идёт в show_tasks,
// close_task не вызывается, задач не закрывается.
const closesBefore = journal.events().filter((e) => e.type === 'task.closed').length;
journal.append('chat.received', { author: 'Дмитрий', text: 'друг, покажи задачи выполненные' });
journal.append('chat.received', { author: 'Дмитрий', text: 'друг, задача в процессе выполнения' });
journal.append('chat.received', { author: 'Дмитрий', text: 'друг, покажи задачу, которая выполнена' });
journal.append('chat.received', { author: 'Дмитрий', text: 'друг, задачу выполнил Сергей' });
journal.append('chat.received', { author: 'Дмитрий', text: 'друг, задача будет выполнена завтра' });
await commands.drain();
check('регрессия: показ с выполненными не закрыл задач', journal.events().filter((e) => e.type === 'task.closed').length === closesBefore);
// Команда показа с придаточным дошла до исполнителя показа как show_tasks (тот же
// command.recognized, что в eval-show-reject), а не close_task.
check('регрессия: чат «покажи задачу, которая выполнена» — show_tasks', journal.events().some((e) => e.type === 'command.recognized' && e.action === 'show_tasks' && String(e.text).includes('которая выполнена')));
// Фраза о процессе — не Команда вовсе: ни закрытия, ни отказа close_task.
// «действие не распознано» от chatter (FR-11) — не command.rejected, не путать.
check('регрессия: фраза о процессе не породила отказ close_task', !journal.events().some((e) => e.type === 'command.rejected' && (e.action === 'close_task' || String(e.reason ?? '').includes('сопостав'))));

// 5. Replay: состояние из файла журнала совпадает, дублей нет
await new Promise((r) => setTimeout(r, 1100)); // ждём троттлинг render
const replayed = reduce(readEvents(dir));
check('replay: T1 закрыта из файла', replayed.tasks.get('T1').closedAt !== null);
check('replay: T2 закрыта из файла', replayed.tasks.get('T2').closedAt !== null);
check('replay: закрытий не изменилось', journal.events().filter((e) => e.type === 'task.closed').length === 2);
const chatSents = readEvents(dir).filter((e) => e.type === 'chat.sent' && e.kind === 'task_closed');
check('дубли: ровно 2 подтверждения закрытия', chatSents.length === 2);

// 6. Протокол и кадр
render.renderNow();
const protocol = readFileSync(`${dir}/protocol.md`, 'utf8');
check('протокол: колонка Статус', protocol.includes('| Статус |'));
check('протокол: выполнено у T1', /Обновить презентацию.*выполнено/.test(protocol));
check('протокол: выполненные в хронологии', protocol.includes('### Выполненные задачи') && protocol.includes('(T1)'));
check('протокол: журнал команд с закрыть задачу', protocol.includes('закрыть задачу'));
const show = buildShow(replayed, 'show_tasks');
const flat = show.sections[0].items;
check('кадр: 2 задачи, обе с пометкой', flat.length === 2 && flat.every((i) => i.meta.includes('выполнено')));
// «К пятнице» свёртывается в краткую дату вида «20.11 (пт)» — срок ищем по ней
// (\w без флага u кириллицу не ловит, поэтому класс букв явный).
const DUE_RE = /\d{2}\.\d{2} \([а-яёА-ЯЁ]+\)|не указан/;
check('кадр: закрытая хранит ответственного', flat.every((i) => /Пётр|Анна/.test(i.meta)));
check('кадр: закрытая хранит тип', flat.every((i) => /авто|ручная/.test(i.meta)));
check('кадр: закрытая хранит срок', flat.every((i) => DUE_RE.test(i.meta)));
const chatTasks = buildChatText(replayed, 'tasks');
check('чат tasks: пометка выполнено', chatTasks.includes('выполнено'));
const summary = buildChatText(replayed, 'summary');
check('итог: закрытые видны', summary.includes('выполнено'));

rmSync(dir, { recursive: true, force: true });
console.log(`\nпроверок: ${pass + fail}, провалов: ${fail}`);
process.exit(fail ? 1 : 0);
