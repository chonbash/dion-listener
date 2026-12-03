// Сквозная проверка автозакрытия Задачи из речи (история 7.6, FR-18) на журнале-двойнике
// (без сети и браузера): Экстрактор в том же фоновом окне реплик закрывает выполненное —
// task.closed {source:'speech'}; повторное закрытие невозможно (ни речью, ни Командой,
// ни повторным окном); обсуждение закрытой Задачи не открывает её и не создаёт дубль;
// Команда без Активатора («смету отправил») автозакрытием не считается; закрытие из речи
// не отвечает в чат и перерисовывает Живой экран; replay не дублирует закрытия.
// llm извлечения подменён очередью JSON-ответов (как в eval-close-command).
// Запуск в контейнере: docker run --rm --entrypoint node dion-listener /app/tools/eval-close-speech.mjs
// Импорт только относительный (../src/...): файл переносим и в репозитории, и в /app.
// Это отчёт: код выхода 1 при провале, 0 — при успехе.
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createJournal, readEvents } from '../src/lib/journal.mjs';
import { createActivator } from '../src/activator.mjs';
import { createCommands } from '../src/commands.mjs';
import { createExtractor } from '../src/extractor.mjs';
import { createChatter } from '../src/chatter.mjs';
import { createPresenter } from '../src/presenter.mjs';
import { createRender, buildChatText } from '../src/render.mjs';
import { reduce } from '../src/lib/state.mjs';

let pass = 0, fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); cond ? pass++ : fail++; };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Подмена llm: очередь JSON-ответов извлечения; последний запрос помним ─────
// llm извлечения (createExtractor) и llm команд (createCommands) разведены по url:
// оба идут через chatJson на config.LLM_URL — стенд даёт им разные адреса и свои
// очереди ответов; ответ команд — { id, reason } (matchCloseTask).
// slotted — запрос получил единственный слот chatJson и вошёл в fetch: им стенд
// ждёт входа извлечения в llm (запрос уже держит слот — Команда встала в очередь)
// и освобождает его (gated-ответ отпущен). Ждать «после release» нельзя: chatJson
// освобождает слот только в finally своего fetch, то есть после ответа.
// Ответы извлечения стенд строит ПО ПСЕВДОНИМАМ (A, B, …), а не id журнала:
// extractTasks (история 7.6) метит открытые задачи буквенными alias и сама
// возвращает закрытия в id журнала; id «T1» модель бы не увидела. Стенд идёт под
// CLOSE_FROM_SPEECH:'on' (EXTRACT_CFG), где closed-ответ — это целое phrase (номер
// строки «№N:» в запросе), а не evidence: стенд пишет закрытие прежним evidence-
// полем, а applyClosePhrase переводит его в phrase при входе запроса в fetch по
// точному совпадению ТЕКСТА закрытия с фактической пронумерованной репликой
// «№N: …» в теле реального запроса (сверка по голому тексту, без говорящего) —
// иначе стенд закрыл бы задачу по номеру, который модель никогда не видела.
// Пустое или не найденное evidence получает невалидный индекс (-1), и tasks.mjs
// отклоняет закрытие (полноту даёт и то, что evidence в on-пути строит само
// приложение из окна, а не пересказ модели).
// Цитата закрытия обязана содержать ВСЕ значимые слова сути задачи (сверка
// tasks.mjs), поэтому реплика-выполнение повторяет суть целиком — иначе закрытие
// отклоняется верно.
// Очередь извлечения — ТУПИК (заполняется перед каждой группой фраз и вычищается
// дождём ниже): между прогонами в неё не должен попасть ответ отложенного запуска
// экстрактора (QUIET_MS) от фраз предыдущей группы.
const EXTRACT_URL = 'http://extract.test';
const COMMAND_URL = 'http://command.test';
const llmAnswers = []; // очередь JSON-ответов извлечения
const commandAnswers = []; // очередь JSON-ответов командного пути
let lastAnswer = null; // последний поставленный в очередь ответ извлечения (эталон для drainExtract)
let lastLlmBody = null; // последний запрос извлечения — по нему проверяем окно модели
let slotted = null; // запрос извлечения вошёл в fetch (слот занят) — сигнализатор 6b
let lastSeen = null; // последний ответ, отданный подменой (отличить пропуск от ответа группы)
// Двойник закрытия: ответ стенд пишет по-прежнему evidence-полем (прежний формат
// стенда), а applyClosePhrase переводит его НА МЕСТЕ в on-формат {id, confidence,
// phrase}: номер берётся по точному совпадению ТЕКСТА закрытия с фактической
// пронумерованной репликой «№N: …» в теле реального запроса. Тексты реплик в окне
// экстрактор берёт из phrase.recognized, поэтому сверка идёт по голому тексту —
// без говорящего (как и проверка id в tasks.mjs). Пустое или не найденное evidence
// (упрямая модель групп 3/5) — невалидный индекс (-1): задачи под ним нет, и
// tasks.mjs отклоняет закрытие. Так стенд держит и on-схему: ответ уходит с
// phrase-полем, которого evidence-формат не содержит.
const applyClosePhrase = (answer, body) => {
  if (!Array.isArray(answer.closed) || !answer.closed.length) return answer;
  const closeText = String(answer.closed[0]?.evidence ?? '');
  const userMsg = body.messages?.[1]?.content ?? '';
  const line = closeText
    ? userMsg
      .split('\n')
      .find((l) => /^№\d+: /.test(l) && l.endsWith(`: ${closeText}`))
    : undefined;
  const phrase = line ? Number(line.slice(1, line.indexOf(':'))) : -1;
  answer.closed = [{ id: answer.closed[0].id, phrase, confidence: answer.closed[0].confidence }];
  return answer;
};
globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  const isExtract = String(url).startsWith(EXTRACT_URL);
  if (isExtract) {
    lastLlmBody = body;
    // Ответ готов ДО реплик, которые вызовут этот запрос, и берётся СРАЗУ при входе
    // в fetch (queue.shift): в очереди не остаются устаревшие ответы прошлых групп,
    // а drainExtract ждёт именно того ответа, который ушёл с этим запросом.
    const answer = applyClosePhrase(llmAnswers.shift() ?? { added: [], updated: [], closed: [] }, body);
    lastSeen = answer;
    slotted?.();
    slotted = null;
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }) };
  }
  const answer = commandAnswers.shift() ?? { id: null, reason: 'стенд: нечего ответить' };
  return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }) };
};

// Ответ extraction-схемы: все поля обязательны (strict). Помечает себя как
// «последний поставленный» — по нему drainExtract узнаёт, что ответ группы ушёл.
// Закрытия пишутся evidence-полем (прежний формат стенда); applyClosePhrase
// переводит его в phrase при входе запроса в fetch (см. шапку). Закрытия без
// реплики (evidence «» — упрямая модель группы 5) получают невалидный индекс.
// Замечание 21.11 (этот стенд — единственный, где byPhrase видит HIT: реплики-
// выполнения повторяют суть задачи целиком): цита закрытия обязана читаться в
// тексте задачи (иначе штатная сверка byPhrase отклоняет закрытие, и «закрытая
// задача уходит из окна» — ложь); при двух открытых задачах цита обязана НЕ
// читаться в чужой — единственный hit обязателен (см. byPhrase-ветку tasks.mjs).
// Поэтому «сметуAnna отправила» группы 1 переписана без значимых слов T2
// («презентаци…»), а реплика-двойник 6b («…он готов») не читается в T1
// («отправи…») и в T8 не была открыта к моменту закрытия T9.
const extractAnswer = (answer) => {
  const merged = { added: [], updated: [], closed: [], ...answer };
  lastAnswer = merged;
  return merged;
};


// Псевдонимы открытых задач из последнего запроса извлечения: id в окне модели —
// буквенные alias (extractTasks), id журнала в запросе не читаются.
const openAliases = () => {
  const line = lastLlmBody?.messages?.[1]?.content.split('\n')[1] ?? '';
  return [...line.matchAll(/"id":"([A-Z]+)"/g)].map((m) => m[1]);
};

// Дождаться, пока ответ группы ушёл из очереди (fetch забирает его при входе
// запроса) и обработчик отработал: детерминированная замена произвольным
// задержкам. lastSeen — маркер, что ушёл НЕ пустой пропуск, а именно ответ группы.
const drainExtract = async (ms = 25000) => {
  const deadline = Date.now() + ms;
  while (llmAnswers.length && Date.now() < deadline) await delay(10);
  while (lastSeen !== lastAnswer && Date.now() < deadline) await delay(10);
  await delay(50);
};

// Свойства событий журнала лежат в payload (см. src/lib/journal.mjs).
const taskEvents = (evs, type) => evs.filter((e) => e.type === type).map((e) => e.payload ?? e);

// Двойник show: считается число перерисовок (Живой экран обязан отреагировать на
// task.closed {source:'speech'}).
function fakeShow() {
  const state = { busy: false, sharing: false, starts: 0, stops: 0, draws: 0 };
  return {
    state,
    async draw() { state.draws++; },
    async start() { state.starts++; state.sharing = true; return true; },
    async stop() { state.stops++; state.sharing = false; return true; },
    async isSharing() { return state.sharing; },
    async isOtherSharing() { return state.busy; },
    async saveSnapshot() { return null; },
  };
}

const waitFor = async (cond, ms = 2000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await delay(5);
  }
  return cond();
};

const dir = mkdtempSync(`${tmpdir()}/close-speech-`);
const journal = createJournal(dir);
const chatOut = [];
const chat = { send: async (t) => { chatOut.push(t); return true; } };
// CLOSE_FROM_SPEECH:'on' — стенд проверяет путь автозакрытия из речи (7.6);
// в штатном пути флаг по умолчанию 'off' (выключен до приёмки, см. config.mjs).
const EXTRACT_CFG = { LLM_URL: EXTRACT_URL, CLOSE_FROM_SPEECH: 'on' };
const COMMAND_CFG = { LLM_URL: COMMAND_URL };
createActivator({ journal, log: () => {}, silent: false });
const commands = createCommands({ config: COMMAND_CFG, journal, log: () => {} });
createExtractor({ config: EXTRACT_CFG, journal, log: () => {} });
createChatter({ journal, log: () => {}, chat, buildChatText, silent: false });
const show = fakeShow();
createPresenter({
  journal,
  log: () => {},
  show,
  buildShow: () => ({ sections: [] }),
  live: true,
});
const render = createRender({ journal, dir, log: () => {} });

// Реплика в журнал — прежним путём: только phrase.recognized (без speaker.resolved).
const say = (text, start, end) => {
  journal.append('phrase.recognized', { start, end, text });
};

journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
journal.append('task.extracted', { id: 'T1', text: 'отправить смету заказчику', owner: 'Анна', due: 'не указан', origin: 'auto' });
journal.append('task.extracted', { id: 'T2', text: 'обновить презентацию', owner: 'Пётр', due: 'к пятнице', origin: 'auto' });

// Команда показа, чтобы Живой экран был в эфире (автозакрытие его перерисует).
journal.append('command.recognized', { action: 'show_tasks', text: 'покажи задачи', phraseT: null });
await waitFor(() => journal.events().some((e) => e.type === 'show.started'));

// ── 1. Речь закрывает задачу: task.closed {source:'speech'}, без ответа в чат ──
// Порог накопления: 3 новые фразы (BATCH_SIZE в extractor).
const t0 = Date.now();
for (const [i, text] of ['смету заказчику уже отправить успел', 'сметуAnna отправила, всё готово', 'дальше по повестке'].entries()) {
  say(text, t0 + i * 5000, t0 + i * 5000 + 3000);
}
llmAnswers.push(extractAnswer({
  closed: [{ id: 'A', confidence: 'high', evidence: 'смету заказчику уже отправить успел' }],
}));
const closedSeen = await waitFor(() => journal.events().some((e) => e.type === 'task.closed'));
check('речь: task.closed записан', closedSeen);
const speechClose = journal.events().find((e) => e.type === 'task.closed');
check('речь: source=speech', speechClose?.source === 'speech');
let st = reduce(journal.events());
check('речь: T1 закрыта в свёртке', st.tasks.get('T1').closedAt !== null);
check('речь: T2 не тронута', st.tasks.get('T2').closedAt === null);
await delay(500); // очередь chatter: ответы асинхронны
check('речь: в чат не отвечает (не Команда)', !chatOut.some((t) => t.startsWith('Выполнил')));
check('речь: Живой экран перерисован', journal.events().some((e) => e.type === 'show.updated' && e.event === 'task.closed'));
// Закрытая T1 уходит из окна модели — дожидаемся этого (последний запрос извлечения).
await waitFor(() => lastLlmBody && !lastLlmBody.messages.some((m) => m.content.includes('"T1"')), 3000);

// ── 2. Порог уверенности: closed с confidence low — задача остаётся открытой ──
const closesBefore2 = journal.events().filter((e) => e.type === 'task.closed').length;
const t1 = Date.now();
for (const [i, text] of ['презентацию в работе держу', 'почти доделал её', 'но не закончил'].entries()) {
  say(text, t1 + i * 5000, t1 + i * 5000 + 3000);
}
llmAnswers.push(extractAnswer({
  closed: [{ id: 'A', confidence: 'low', evidence: 'почти доделал' }],
}));
await drainExtract(); // извлечение уже не идёт, но ответ llm ждёт слота
await delay(50);
check('low confidence: закрытий не прибавилось', journal.events().filter((e) => e.type === 'task.closed').length === closesBefore2);
st = reduce(journal.events());
check('low confidence: T2 открыта', st.tasks.get('T2').closedAt === null);

// ── 3. Речь без Активатора «задача выполнена …» Командой не считается ──────────
const t2 = Date.now();
for (const [i, text] of ['задача выполнена по презентации нет', 'ещё работаем', 'вернёмся к ней позже'].entries()) {
  say(text, t2 + i * 5000, t2 + i * 5000 + 3000);
}
llmAnswers.push(extractAnswer({})); // извлечение на эти фразы: пусто (проверяем только команды)
const recognizedBefore = journal.events().filter((e) => e.type === 'command.recognized').length;
await drainExtract();
check(
  'фраза без Активатора — не close_task',
  !journal.events().some((e) => e.type === 'command.recognized' && e.action === 'close_task'),
);
check('фраза без Активатора — новых команд нет', journal.events().filter((e) => e.type === 'command.recognized').length === recognizedBefore);

// ── 4. Команда закрывает T2; автозакрытие той же задачи — не дубль ─────────────
commandAnswers.push({ id: 'T2', reason: '' });
journal.append('chat.received', { author: 'Дмитрий', text: 'друг, задача выполнена: обновить презентацию' });
await commands.drain();
st = reduce(journal.events());
check('команда: T2 закрыта', st.tasks.get('T2').closedAt !== null);
check('команда: подтверждение в чате', chatOut.some((t) => t === 'Выполнил: Обновить презентацию'));
const closesAfterCommand = journal.events().filter((e) => e.type === 'task.closed').length;

// Упрямого повтора закрытых id ждать не от кого: закрытые задачи не попадают ни в
// окно модели, ни в stillOpen экстрактора. Свежие фразы — окно без закрытых id;
// ждём извлечение на них (ответ — пусто), затем проверяем окно.
const t3 = Date.now();
for (const [i, text] of ['смету кстати отправил повторно напоминаю', 'итого всё сделано', 'двигаемся дальше'].entries()) {
  say(text, t3 + i * 5000, t3 + i * 5000 + 3000);
}
// Псевдонимы открытых задач в запросе (id журнала в окне модели не читаются —
// extractTasks метит задачи буквенными alias). К этому моменту T1/T2 закрыты,
// открытая одна — «обновить презентацию» → «A»; «B» в окне значило бы, что
// закрытая задача вернулась в список.
const sawGroup4Window = await waitFor(() => lastSeen === lastAnswer && openAliases().length === 1, 5000);
check('повтор: закрытых id в окне модели нет', sawGroup4Window && openAliases().length === 1);
check('повтор: закрытий не прибавилось', journal.events().filter((e) => e.type === 'task.closed').length === closesAfterCommand);

// ── 5. Обсуждение закрытой задачи: не переоткрытие ─────────────────────────────
// Дубль-фильтр (тот же код, что в прод-пути) проверяем прямо: перефраз с общим
// значимым словом и «не указан» у одной из задач — дубль; с другим владельцем — нет.
// Закрытой задачи в окне модели нет — это и есть защита от переоткрытия: упрямый
// ответ с id закрытой T1 (updated/closed) не должен менять её состояние.
{
  const { isDuplicate } = await import('../src/lib/tasks.mjs');
  check(
    'дубль: перефраз с общим словом и «не указан» — дубль',
    isDuplicate(
      { text: 'отправить смету', owner: 'не указан', due: 'не указан' },
      [{ id: 'T1', text: 'прислать смету', owner: 'Анна', due: 'не указан' }],
    ),
  );
  check(
    'граница: перефраз с другим владельцем дублем не считается',
    !isDuplicate(
      { text: 'отправить смету', owner: 'Анна', due: 'не указан' },
      [{ id: 'T2', text: 'обновить презентацию', owner: 'Пётр', due: 'к пятнице' }],
    ),
  );
}
const t4 = Date.now();
for (const [i, text] of ['насчёт сметы — она уже у заказчика', 'да, смету отправили, обсуждать нечего', 'просто вспоминаем'].entries()) {
  say(text, t4 + i * 5000, t4 + i * 5000 + 3000);
}
const stubborn5 = extractAnswer({
  // Упрямая модель тянет закрытую T1 обратно — в updated и в closed. Замечание
  // ревью 7.6 (2): под on-флагом закрытие — phrase-номер, а закрытой задачи в окне
  // модели нет, поэтому номер стенд вычислить из тела запроса НЕ может (реплики
  // «смету отправили» в окне нет) — ответ уходит с evidence-полем, которого on-схема
  // не содержит; tasks.mjs отклоняет и его (id вне открытого входа, пустая цита не
  // строится), и любой чужой номер. Так проверка держит и on-путь: closed с
  // неизвестным полем не пробивается.
  updated: [{ id: 'A', owner: 'Анна', due: 'сегодня' }],
  closed: [{ id: 'A', confidence: 'high', evidence: '' }],
});
llmAnswers.push(stubborn5);
// Ждём начала извлечения на ЭТИХ фразах: ответ группы уходит из очереди (fetch
// забирает его при входе) и в запросе появляется текст последней фразы.
const sawNewWindow = await waitFor(
  () => lastSeen === stubborn5 && lastLlmBody.messages.some((m) => m.content.includes('вспоминаем')),
  5000,
);
check('обсуждение закрытой: извлечение на свежих фразах было', sawNewWindow);
await delay(100);
check('обсуждение закрытой: T1 не обновляется', !journal.events().some((e) => e.type === 'task.updated' && e.id === 'T1'));
st = reduce(journal.events());
check('обсуждение закрытой: T1 осталась закрыта', st.tasks.get('T1').closedAt !== null);

// ── 6. Свежий журнал перед записью (исправления 7.6) ──────────────────────────
// 6a — законный путь: речь закрывает открытую T8 (при открытых [T2, T8] её псевдоним
// — A: экстрактор подаёт открытые задачи по порядку, alias = позиция, а не id),
// added-дубль T2 отсекается дубль-фильтром. 6a обязана завершиться ДО фраз 6b:
// окно экстрактора — последние 8 фраз без порога давности, «хвост» реплик 6a иначе
// утаскивает старый closed-ответ в запрос 6b (он закрывает A=T8 и гасит slotted).
// Реплики 6a/6b не должны читаться в закрытиях ДРУГИХ открытых задач: цитата
// закрытия сверяется со ВСЕМИ открытыми задачами (tasks.mjs), и закрытие
// «подготовить договор» читается в реплике «договор уже подготовлен» — при
// открытых [T8, T9] это двусмысленно (hit у T9, id у T8) и отклоняется. Поэтому
// тихая пауза (10 заглушечных фраз + прогон с пустым ответом) перенесена ПЕРЕД
// репликами 6a: она вытесняет из окна реплики 5-й группы («смету отправили» ⊃
// «отправи…» — значимые слова T1), а к прогону 6b T8 уже закрыта и открытая одна.
// Реплики 5-й группы («смету отправили» ⊃ «отправи…», «у заказчика» ⊂ «заказчик…» —
// значимые слова T1) утаскивают упрямое закрытие A=T1 в окно 6a (8 фраз без
// порога давности) и закрывают уже закрытую T1 — их тоже вытесняет тихая пауза:
// она перенесена из 6b в 6a, до фраз 6a. 6b — гонка: ответ извлечения задержан в
// подменённом fetch, запрос держит единственный слот llm; за время ожидания Команда
// закрыла T9 и добавила свою задачу (стенд записывает task.closed и task.added прямо
// в журнал — они моделируют произошедшее за 20 с ожидания изменение; гнать живую
// Команду через commands.drain нельзя: extract держит единственный llmBusy, команда
// ждёт его, drain не завершается никогда — deadlock; штатная очередь команд уже
// проверена в 7.5/группе 4). Речевые закрытие, уточнение и дубль по устаревшему
// снимку записаны быть не должны.
// id задач стенда — T8/T9: nextTaskId в экстракторе берёт max+1 по журналу, и авто-
// задача ответа «заполнила» бы T3, столкнувшись с задачей Команды на одном id.
// Реплики групп 6a/6b не должны содержать значимых слов (первые 5 букв, как в
// isDuplicate) задач, которые ещё не закрыты: «двигаемся» ⊄ «презентаци…», но
// «двигаем…» ⊂ «презентацю…» — такая реплика сделала бы added-дубль законной новой
// задачей (сработал бы фильтр по слову, а не по свежему журналу).
{
  journal.append('task.extracted', { id: 'T8', text: 'отправить квартальный баланс', owner: 'Игорь', due: 'не указан', origin: 'manual' });

  // Тихая пауза из группы 5 (с запасом к QUIET_MS): прогон на заглушках (ответ —
  // пусто) вытесняет реплики 5-й группы из окна 6a — иначе упрямое закрытие A=T1
  // читается в окне 6a и закрывает уже закрытую T1 (см. шапку).
  // 10 фраз-заглушек = 3 новых (порог накопления) + ≥8 старых (окно MIN_PHRASES).
  // Реплики идут ПОСЛЕ ответа (правка T8): запрос уходит по порогу накопления на
  // третьей фразе, и окно этого прогона — заглушки без реплик 5-й группы; ответ
  // отложенного запуска (остаток окна ещё с репликами 5) — второй в очереди.
  // Прежний порядок (ответ ДО фраз) отдавал пустой ответ прогону, который видел
  // «смету отправили», а упрямый closed=T1 доставался чистому прогону 6a:
  // extractTasks отклонял его как двусмысленный (реплика читается в закрытой T1,
  // её нет в списке), и законное закрытие T8 не записывалось никогда.
  {
    llmAnswers.push(extractAnswer({}), extractAnswer({})); // по ответу на каждый из двух прогонов
    const tQuiet = Date.now();
    for (const [i, text] of [
      'тихая пауза первая', 'тихая пауза вторая', 'тихая пауза третья', 'тихая пауза четвёртая', 'тихая пауза пятая',
      'тихая пауза шестая', 'тихая пауза седьмая', 'тихая пауза восьмая', 'тихая пауза девятая', 'тихая пауза десятая',
    ].entries()) {
      say(text, tQuiet + i * 400, tQuiet + i * 400 + 200);
    }
    await drainExtract(); // запрос уйдёт по порогу накопления: окно 6a очищается от реплик 5
  }

  // 6a. Законный путь. Экстрактор стенда не возвращён наружу (создаётся вторым
  // экземпляром) — дожидаемся его паузы QUIET_MS (20 с) вместо отложенного запуска.
  {
    // Цитата закрытия обязана читаться по значимым словам РОВНО одной открытой
    // задачи (сверка цитаты в tasks.mjs): значимые слова текста задачи — «отпра»,
    // «кварт», «балан» — все должны встречаться в цитате; в тихом окне (одна
    // открытая T8, реплики 5-й группы вытеснены) цита уникальна и не читается
    // в закрытии 6b («договор…»). Цита — сообщение о выполнении, не постановка.
    const closeEvidence = 'Я уже успел отправить квартальный баланс заказчику';
    // Ответ готов ДО реплик (забирается при входе в fetch): псевдоним открытой T8
    // при единственной открытой задаче — A.
    llmAnswers.push(extractAnswer({
      updated: [{ id: 'A', owner: 'Вера', due: null }],
      // Дубль T2 в added — часть того же ответа: проверка «дубль по свежему
      // журналу отсечён» считает task.extracted со словом «презентацию» (T2 уже
      // даёт одно), поэтому дубль обязан прийти и быть отклонённым.
      closed: [{ id: 'A', confidence: 'high', evidence: closeEvidence }],
      added: [{ text: 'обновить презентацию', owner: 'Пётр', due: 'к пятнице', confidence: 'high', evidence: 'Пётр: обновлю презентацию' }],
    }));
    // Реплики 6a не должны содержать значимых слов (первые 5 букв) ещё открытой
    // задачи T2 («презентаци…») — иначе added-дубль стал бы законной новой задачей.
    const t5 = Date.now();
    for (const [i, text] of ['Я уже успел отправить квартальный баланс заказчику', 'отчёт у заказчика, вопрос закрыт', 'двигаясь дальше по повестке'].entries()) {
      say(text, t5 + i * 5000, t5 + i * 5000 + 3000);
    }
    await drainExtract(25000);
    // Проверка 6a читает журнал, когда обработчик прогона 6a уже дописал его
    // (ответ отдан и running отпущен), но ДО отложенного запуска QUIET_MS:
    // 250 мс > времени на разбор ответа и запись, 20 с паузы ещё не прошли.
    await delay(250);
    // Проверки 6a — по состоянию ДО 6b: ставим их здесь, чтобы закрытие T8 не
    // посчиталось «задублированным» речевым закрытием T9 в 6b. Речевое закрытие
    // T8 — ровно одно: до 6b оно не успевает появиться дважды (сверка по id
    // журнала в событии, окно модели — псевдонимы).
    check(
      'без гонки: речь закрывает открытую задачу',
      journal.events().filter((e) => e.type === 'task.closed' && e.source === 'speech' && e.id === 'T8').length === 1,
    );
    check('без гонки: уточнение открытой задачи пишется', journal.events().some((e) => e.type === 'task.updated' && e.id === 'T8' && e.owner === 'Вера'));
    check(
      'без гонки: дубль по свежему журналу отсечён',
      journal.events().filter((e) => e.type === 'task.extracted' && /обновить презентацию/i.test(e.text ?? '')).length === 1,
    );
  }

  // 6b. Гонка: T9 открыта, ответ застревает в fetch; за время ожидания журнал
  // изменился: Команда закрыла T9 и добавила свою задачу.
  {
    journal.append('task.extracted', { id: 'T9', text: 'подготовить договор', owner: 'Ольга', due: 'не указан', origin: 'manual' });
    let release = null;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (!String(url).startsWith(EXTRACT_URL)) return realFetch(url, opts);
      // Body и сигнал входа — ДО ожидания release: иначе entered (ниже) читает тело
      // предыдущего запроса — realFetch с ответом вызывается только после release.
      // Ответ при этом НЕ забирается (в отличие от обычной подмены): гонка — с тем
      // же ответом, который ушёл бы по сценарию; его слот освобождает release.
      lastLlmBody = JSON.parse(opts.body);
      const answer = applyClosePhrase(llmAnswers[0] ?? {}, lastLlmBody);
      slotted?.();
      slotted = null;
      await new Promise((r) => { release = r; });
      return realFetch(url, opts);
    };
    // Ответ готов ДО фраз (забирается при входе в fetch). К этому моменту открытая
    // задача одна — T9 («подготовить договор»), псевдоним A. (T8 закрыта в 6a,
    // T2/T1 закрыты раньше.)
    // Замечание ревью 7.6 (3): exact-индекс, не совпадающий с задачей, отклоняется —
    // закрытие идёт номером РЕПЛИКИ ВЫПОЛНЕНИЯ («Я успела подготовить договор, он
    // готов», та же реплика в dupe и в ответе двойника), а не репликой «договор уже
    // подготовлен…»: под этим номером в окне лежит реплика, значимые слова задачи в
    // ней не читаются (невалидный hit), и tasks.mjs отклоняет закрытие, не доходя до
    // совпадения id. Обещание («подготовлю договор») в тест не вводится — on-сверка
    // по тексту реплики на нём не проверяется.
    const dupe = 'Я успела подготовить договор, он готов';
    llmAnswers.push(extractAnswer({
      updated: [{ id: 'A', owner: 'Вера', due: null }],
      closed: [{ id: 'A', confidence: 'high', evidence: dupe }],
      added: [{ text: 'подготовить договор', owner: 'Ольга', due: 'не указан', confidence: 'high', evidence: dupe }],
    }));
    const t6 = Date.now();
    const racePhrases = [dupe, 'гонка: вторая реплика', 'гонка: третья реплика'];
    for (const [i, text] of racePhrases.entries()) {
      say(text, t6 + i * 5000, t6 + i * 5000 + 3000);
    }
    // Ждём запроса, который видит фразы гонки И открытую T9 в списке (псевдоним A):
    // раньше мог идти отложенный запуск от старых фраз с пустым списком. slotted
    // горит, пока запрос держит слот: отложенный запуск с пустым окном его не гасит.
    const entered = await waitFor(
      () => release !== null && lastLlmBody.messages.some((m) => m.content.includes('третья реплика') && m.content.includes('"A"')),
      25000,
    );
    check('гонка: извлечение вошло в llm и ждёт', entered);
    // Изменение журнала за время ожидания llm (Команда 7.5 закрыла T9 и добавила
    // свою задачу) — записываем прямо: commands.drain до release deadlock'ит
    // (см. шапку группы), а штатная очередь команд проверена группой 4.
    // До записи — пауза: отложенный запуск экстрактора (pendingAgain) обязан
    // встать в llm-очередь ЗАКомандным ответом до release, иначе он заберёт
    // слот и погасит slotted раньше времени.
    await delay(200);
    journal.append('task.closed', { id: 'T9', source: 'command' });
    journal.append('task.added', { id: 'T10', text: 'свести финальный отчёт', owner: 'Пётр', due: 'не указан', origin: 'manual' });
    release();
    // Дожидаемся, пока экстрактор допишет ответ по свежему журналу (running
    // освобождён в finally): без ожидания проверки читали бы недописанный журнал.
    const quiet = await waitFor(() => llmAnswers.length === 0, 5000);
    await delay(100);
    globalThis.fetch = realFetch;
    check('гонка: экстрактор отработал после release', quiet);
    check('гонка: речевое закрытие T9 не задублировано', journal.events().filter((e) => e.type === 'task.closed' && e.id === 'T9').length === 1);
    check('гонка: закрытую T9 не обновляем', !journal.events().some((e) => e.type === 'task.updated' && e.id === 'T9'));
    check('гонка: дубль закрытой задачи не добавлен', !journal.events().some((e) => e.type === 'task.extracted' && e.origin === 'auto' && /договор/i.test(e.text ?? '')));
    check('гонка: задача Команды не добавлена повторно', !journal.events().some((e) => e.type === 'task.extracted' && /финальный отчёт/i.test(e.text ?? '')));
    // Реплики 5-й группы («смету отправили» ⊃ «отправи…») не должны читаться в
    // закрытии T9 — иначе за время 20-секундной паузы QUIET_MS экстрактор успевает
    // сделать вне сценария ещё один прогон и закрыть T8 (дубль речевого закрытия).
    // Проверка — по состоянию ДО 6b, как и остальные проверки 6a.
    check(
      'гонка: речевое закрытие T8 не задублировано',
      journal.events().filter((e) => e.type === 'task.closed' && e.source === 'speech' && e.id === 'T8').length === 1,
    );
  }
}

// ── 7. Replay: закрытия из файла, дублей нет, чат не удваивается ───────────────
await new Promise((r) => setTimeout(r, 1100)); // ждём троттлинг render
const replayed = reduce(readEvents(dir));
check('replay: T1 закрыта из файла', replayed.tasks.get('T1').closedAt !== null);
check('replay: T2 закрыта из файла', replayed.tasks.get('T2').closedAt !== null);
const fileEvents = readEvents(dir);
// Закрытий — ровно по одному на задачу: T1 (речь), T2 (команда), T8 (речь, 6a),
// T9 (команда, 6b); повторных закрытий стенд не пишет нигде.
check('replay: закрытий ровно 4 (по одному на задачу)', fileEvents.filter((e) => e.type === 'task.closed').length === 4);
const chatSents = fileEvents.filter((e) => e.type === 'chat.sent' && e.kind === 'task_closed');
// Подтверждений в чате — по одному на закрытие Командой (T2, T9); речь молчит.
check('чат: подтверждения закрытия — только от Команды', chatSents.length === 2);

// Протокол: закрытые видны с пометкой.
render.renderNow();
const protocol = readFileSync(`${dir}/protocol.md`, 'utf8');
check('протокол: выполнено у T1', /Отправить смету заказчику.*выполнено/.test(protocol));
check('протокол: выполненные в хронологии', protocol.includes('### Выполненные задачи') && protocol.includes('(T1)'));

rmSync(dir, { recursive: true, force: true });
console.log(`\nпроверок: ${pass + fail}, провалов: ${fail}`);
process.exit(fail ? 1 : 0);
