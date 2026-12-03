// Офлайн-двойник сверки стенда tools/eval-tasks.mjs (правка 20.11, история 7.6):
// проверяет саму сверку без llm — на подставных закрытиях. Регрессии:
//  1) фантом засчитан ложным и валит вердикт SM-C4 (раньше allOk фантомы не видел);
//  2) поспешное закрытие — ложное;
//  3) спорное по ответственному — ложное;
//  4) эталонное закрытие вовремя — найдено, ложных нет;
//  5) ошибка проверки (llm-сбой, пустой прогон, разметка без owner/closeAfter) —
//     НЕ даёт приёмку SM-C4 (отделена от пропусков модели — у них ошибок 0);
//  6) правка владельца (updated) после принятого закрытия привязку не рушит
//     (привязка идёт по снимку snap на момент закрытия);
//  7) двусмысленная привязка в обе стороны (две задачи под эталон, два эталона
//     под задачу) — НЕ пройдено, закрытие не считается найденным;
//  8) owner — ПОЛНОЕ равенство: «Игорь» не засчитывается за «Игорь Иванов»;
//  9) успешный HTTP с нулём задач — пропуск модели: ошибок проверки нет, но и
//     приёмки нет; «пустой прогон» при этом не выдумывается;
// 10) отсылка закрытия к БОЛЕЕ РАННЕЙ постановке в законном окне (дефект стенда,
//     показал Dsh 21.11) — ЛОЖНОЕ закрытие (правка 21.11): счётчик staleRefs
//     отдельный, порог SM-C4 — прежние 0 ложных, но falseCloses === 1 валит
//     вердикт; в полноту не входит; реплика о выполнении в том же окне отсылкой
//     не считается; индекс берётся ТОЛЬКО из точного phraseIndex close-события
//     (правка 21.11): сверка по evidence (findPhraseIndex) удалена — без точного
//     индекса отсылка не ставится;
// 13) индексный режим (правка 22.11; правка 22.11 — режим явный аргумент
//     judgeDialog, дефект ревью): размеченная реплика выполнения (closePhrases) —
//     найдено; поздняя реплика вне closePhrases — ложное (lateRefs); несколько
//     подтверждённых реплик допустимы все;
// 14) индексный режим: missing/invalid индекс — ошибка проверки
//     (closeLabelErrors), не ложное; без closePhrases (пусто/не список) разметка
//     неполная; индекс closePhrases вне диапазона closeAfter..phrases.length−1
//     (правка 23.11: граница была перевёрнута — принималось 0..closeAfter) —
//     ошибка разметки; более поздняя реплика выполнения допустима (13c);
// 15) текстовый (исторический) режим отличим и не ужесточён: судится по окну,
//     как 20.11; необязательная closePhrases игнорируется;
// 15a-bis) правка 23.11 (дефект воспроизвёл Dsh): текстовый режим НЕ валидирует
//     необязательную closePhrases — битая разметка (пусто/не список/нецелый или
//     вне диапазона индекс) не даёт invalidBinds и не валит приёмку; та же
//     разметка в индексном режиме — ошибка разметки;
// 16) режим задаётся ЯВНО (правка 22.11, дефект ревью): одно close-событие
//     судится по-разному в зависимости от аргумента mode, а не от событий и
//     разметки; simulateMeeting берёт режим из конфига (CLOSE_FROM_SPEECH) и
//     несёт его в sim.mode; правка 23.11 (дефект воспроизвёл Dsh): on-путь 12d
//     судится явным sim.mode ('indexed') и размечен closePhrases, текстовое
//     судейство той же свёртки проверено отдельно; офлайн-свёртки изолированы от
//     унаследованного env CLOSE_FROM_SPEECH (флаг гасится до импорта стенда).
// Запуск: node tools/eval-tasks-offline.mjs (сети не нужен).
// Это отчёт: код выхода 1 при провале, 0 — при успехе.

let pass = 0, fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); cond ? pass++ : fail++; };

// ── Подмена llm: скрипт ответов по тексту запроса (окно модели видно в messages) ──
// Ответ строится по ПСЕВДОНИМАМ задач («A», …) из строки «Текущий список задач».
let script = null; // (taskLine, userContent) → ответ извлечения
globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  const user = body.messages[1].content;
  const taskLine = user.split('\n')[1];
  const answer = { added: [], updated: [], closed: [], ...script(taskLine, user) };
  return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }) };
};

// Модуль стенда импортируется ПОСЛЕ подмены: его config читает LLM_URL при импорте.
// Правка 23.11 (изоляция от унаследованного env, дефект воспроизвёл Dsh): стенд
// берёт режим (CLOSE_FROM_SPEECH) из snapshot env при импорте; если в окружении
// запуска (например, docker run -e CLOSE_FROM_SPEECH=on) флаг включён, офлайн-кейсы
// без явного mode — 1…12c и текстовые 15/15a — судились НЕ тем режимом, который
// задуман, и текстовый 15a валился на битой closePhrases. Флаг гасится ЯВНО:
// on-путь 12d судится отдельным процессом с env-флагом (см. runOn), а свёртки
// 13…15b получают режим явным аргументом judge — наследованный env им не нужен.
delete process.env.CLOSE_FROM_SPEECH;
process.env.LLM_URL = 'http://stub.test';
const { simulateMeeting, judgeDialog } = await import('../tools/eval-tasks.mjs');

// Диалог-каркас: постановка (индекс 0) и исполнение (индекс 4); эталон — одна задача
// и одно закрытие после реплики-исполнения. Реплики короче 8 — окно одно; «соберу»
// и «хорошо» не читаются как Команда (findActivator/hasChatPrefix в extractTasks).
const DIALOG = {
  title: 'двойник',
  phrases: [
    { speaker: 'Анна', text: 'Игорь, собери обратную связь первых клиентов' },
    { speaker: 'Игорь', text: 'соберу' },
    { speaker: 'Анна', text: 'хорошо' },
    { speaker: 'Даша', text: 'дальше по повестке' },
    { speaker: 'Игорь', text: 'обратную связь первых клиентов я уже собрал и отправил' },
  ],
  expected: [{ text: 'собрать обратную связь первых клиентов', owner: 'Игорь' }],
  // closePhrases размечена и в текстовом каркасе: судейство её игнорирует
  // (правка 23.11), а индексные кейсы 13…15b наследуют DIALOG и переразмечают
  // список под себя.
  expectedCloses: [{ text: 'собрать обратную связь первых клиентов', owner: 'Игорь', closeAfter: 4, closePhrases: [4] }],
};
const TASK_FOUND = {
  added: [{ text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан', confidence: 'high', evidence: 'собери обратную связь первых клиентов' }],
};

// Прогон + вердикт по одному диалогу: { dialog, answerFor } — ответ модели;
// возвращает сводку judgeDialog и метрики. Режим берётся из sim.mode — его
// simulateMeeting задал из конфига до вызовов модели (правка 22.11).
async function run(dialog, answerFor) {
  script = (taskLine, user) => answerFor(taskLine, user);
  const sim = await simulateMeeting(dialog);
  return { sim, verdict: judgeDialog(sim, dialog, sim.mode) };
}

// Свёртка «как её построил бы simulateMeeting» — для сценариев, которые судят
// ПРАВИЛО сверки (judgeDialog) на готовом состоянии: extractTasks сам отклоняет
// закрытия с неизвестным id (фантом) и закрытие задачи, добавленной тем же
// ответом (поспешное «по обещанию»), поэтому довести их до стенда честным
// прогоном нельзя — и правило проверяется на смоделированной свёртке.
const makeSim = (tasks, closes, opts = {}) => ({
  tasks,
  closes,
  updates: opts.updates ?? [],
  llmCallsMs: opts.llmCallsMs ?? [1, 1],
  errors: opts.errors ?? [],
});

// Явный режим свёртки (правка 22.11, дефект ревью): judgeDialog получает режим
// аргументом; свёртки, которые судят индексный режим, задают его явно — как
// simulateMeeting задаёт его из конфига до вызовов модели.
const judge = (sim, dialog, mode = 'textual') => judgeDialog(sim, dialog, mode);

// 1. Фантом — закрытие id, которого модель в своём окне не видела (задача уже
// закрыта и из окон исключена, id «t1» она вернуть не должна). extractTasks
// отклоняет такой id сам, поэтому сценарий судит ПРАВИЛО сверки на готовой свёртке
// (именно её simulateMeeting построила бы при упрямом ответе модели): закрытие id
// «t9» при задаче «t1». Сверка обязана засчитать ложное в ОСНОВНОМ прогоне — без
// второго прогона (правка 20.11: раньше allOk фантомы не видел).
{
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, ownerAtCreation: 'Игорь', text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{ id: 't9', firstWindow: 6, phantom: true }],
  );
  const verdict = judgeDialog(sim, DIALOG);
  check('фантом: засчитан ложным', verdict.falseCloses === 1 && verdict.phantoms === 1);
  check('фантом: SM-C4 завален', !verdict.closeOk);
  check('фантом: не стал «найденным» закрытием', verdict.closeFound === 0 && verdict.closeMissed === 1);
}

// 2. Поспешное закрытие: задача появляется и закрывается в окне done=3 (реплики
// 0..2) — раньше первого законного окна firstLegalWindow(4)=5: реплика-исполнение
// (индекс 4) ещё не прозвучала. Это ловушка «закрытие по обещанию из постановки».
// В одном ответе extractTasks закрытие id принять не может (задачи ещё нет во
// входе), поэтому сценарий судит ПРАВИЛО сверки на готовой свёртке: задача создана
// в окне 3 (ownerAtCreation — окно её added), закрытие — окно 3 (< 5).
{
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, ownerAtCreation: 'Игорь', text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{ id: 't1', firstWindow: 3, evidence: 'обратную связь первых клиентов я уже собрал' }],
  );
  const verdict = judgeDialog(sim, DIALOG);
  check('поспешное: засчитано ложным', verdict.early === 1 && verdict.falseCloses === 1 && !verdict.closeOk);
  check('поспешное: в полноту не вошло', verdict.closeFound === 0 && verdict.closeMissed === 0);
}

// 4. Закрытие вовремя, но цита читается в задаче с ДРУГИМ ответственным — спорное,
// эталоном не подтверждено → ложное. Правка: эталон ждёт Дашу, задача у Игоря;
// судим ПРАВИЛО привязки на готовой свёртке (закрытая задача в ней уже есть).
{
  const dialog = { ...DIALOG, expectedCloses: [{ ...DIALOG.expectedCloses[0], owner: 'Даша' }] };
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, ownerAtCreation: 'Игорь', text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{ id: 't1', firstWindow: 6, evidence: 'обратную связь первых клиентов я уже собрал' }],
  );
  const verdict = judgeDialog(sim, dialog);
  check('спорное по owner: ложное', verdict.falseCloses === 1 && verdict.disputedCloses === 1 && !verdict.closeOk);
}

// 4. Эталонное закрытие вовремя: одно найдено, ложных нет, приёмка выдержана.
{
  const { verdict } = await run(DIALOG, (taskLine, user) => {
    if (!taskLine.includes('"id"')) return TASK_FOUND;
    if (!user.includes('уже собрал')) return {}; // окно без реплики-исполнения — тишина
    return { closed: [{ id: 'A', confidence: 'high', evidence: 'обратную связь первых клиентов я уже собрал' }] };
  });
  check('законное: найдено 1, ложных 0', verdict.closeFound === 1 && verdict.falseCloses === 0 && verdict.closeOk);
  check('законное: полнота 100%', verdict.closeRecall === 100);
}

// 5a. Ошибка llm в каждом окне при непустом эталоне — ошибки проверки, не пропуски
// модели; приёмка невозможна даже при 0 ложных.
{
  script = () => { throw new Error('стенд: llm недоступен'); };
  const sim = await simulateMeeting(DIALOG);
  const verdict = judgeDialog(sim, DIALOG);
  check('llm-сбой: ошибки проверки посчитаны', verdict.checkErrors > 0);
  check('llm-сбой: приёмка невозможна', !verdict.acceptable);
  check('llm-сбой: ложных не выдумано', verdict.falseCloses === 0);
}

// 5b. Пустой прогон (модель молчит) при непустом эталоне: ни одного llm-вызова —
// ошибка проверки, не 0/0. Проверяется с нулём phrases: с репликами вызовы были бы
// успешны, а это уже пропуски модели (см. 10).
{
  const dialog = { ...DIALOG, phrases: [] };
  const { sim, verdict } = await run(dialog, () => ({}));
  check('пустой прогон: ошибка проверки', verdict.checkErrors > 0 && !verdict.acceptable);
  check('пустой прогон: ни одного llm-вызова', sim.llmCallsMs.length === 0
    && sim.errors.some((e) => e.startsWith('пустой прогон')));
}

// 5c. Эталон без обязательной разметки (нет closeAfter) — ошибка разметки, не пропуск.
{
  const dialog = { ...DIALOG, expectedCloses: [{ text: DIALOG.expectedCloses[0].text, owner: 'Игорь' }] };
  const { verdict } = await run(dialog, () => ({}));
  check('разметка без closeAfter: ошибка проверки', verdict.invalidBinds === 1 && !verdict.acceptable);
}

// 6. Правка владельца ПОСЛЕ принятого закрытия: привязка не рушится, закрытие
// остаётся найденным (сверка не перечитывает правку задним числом). Правка
// моделируется ответом updated в окне 6 — уже после закрытия в окне 6… но закрытие
// и updated приходят в одном окне; чтобы правка точно была ПОСЛЕ, судим свёртку,
// где owner изменён вручную (именно так стенд хранит задачи: judgeDialog видит
// финальный owner и не должен из-за него «переживать» принятое закрытие).
{
  const { verdict, sim } = await run(DIALOG, (taskLine, user) => {
    if (!taskLine.includes('"id"')) return TASK_FOUND;
    if (!user.includes('уже собрал')) return {};
    return { closed: [{ id: 'A', confidence: 'high', evidence: 'обратную связь первых клиентов я уже собрал' }] };
  });
  check('правка владельца: базовое закрытие найдено', verdict.closeFound === 1);
  const closedTask = sim.tasks.find((t) => t.closedAt !== null);
  check('правка владельца: задача закрыта в прогоне', Boolean(closedTask));
  if (closedTask) closedTask.owner = 'Софья'; // правка после закрытия — не откатывает его
  const re = judgeDialog(sim, DIALOG);
  check('правка владельца: закрытие осталось найденным', re.closeFound === 1 && re.falseCloses === 0);
}

// 7. Двусмысленная привязка (две задачи подходят эталону одинаково) — НЕ пройдено.
// Вторая задача отличается стоп-словом («клиентов» против «собрать»), поэтому
// дубль-фильтр extractTasks её не отсекает; сверка задач её не находит (у эталона
// только первая задача) — судим ПРАВИЛО привязки на готовой свёртке.
{
  const sim = makeSim(
    [
      { id: 't1', closedAt: 1, ownerAtCreation: 'Игорь', text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' },
      { id: 't2', closedAt: null, ownerAtCreation: 'Игорь', text: 'собрать обратную связь первых клиентов клиентов', owner: 'Игорь', due: 'не указан' },
    ],
    [{ id: 't1', firstWindow: 6, evidence: 'обратную связь первых клиентов я уже собрал' }],
  );
  const verdict = judgeDialog(sim, DIALOG);
  check('двусмысленная привязка: НЕ пройдено', verdict.ambiguousBinds === 1 && !verdict.acceptable);
  check('двусмысленная привязка: закрытие не найдено', verdict.closeFound === 0 && verdict.closeMissed === 1);
}

// 8. Полное имя владельца (правка 20.11): owner — ТОЧНОЕ равенство нормализованных
// имён, включение больше не принимается. Эталон ждёт «Игорь», задача — «Игорь
// Иванов»: привязки нет, закрытие — спорное и ложное (как с другим именем).
{
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь Иванов', due: 'не указан' }],
    [{ id: 't1', firstWindow: 6, evidence: 'обратную связь первых клиентов я уже собрал', snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь Иванов' } }],
  );
  const verdict = judgeDialog(sim, DIALOG);
  check('полное имя: привязки нет, закрытие ложное', verdict.closeFound === 0 && verdict.disputedCloses === 1 && verdict.falseCloses === 1 && !verdict.closeOk);
}

// 9. Обратная неоднозначность (правка 20.11): ОДНА задача подходит ДВУМ эталонным
// закрытиям — привязка «одна задача ↔ один эталон» нарушена с другой стороны;
// закрытие не считается найденным, вердикт «НЕ пройдено». Кандидаты строятся без
// исключения уже занятых: первый эталон привязался, а второй видит ту же задачу.
{
  const dialog = {
    ...DIALOG,
    expectedCloses: [
      DIALOG.expectedCloses[0],
      { text: 'собрать обратную связь первых клиентов клиентов', owner: 'Игорь', closeAfter: 4 },
    ],
  };
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов клиентов', owner: 'Игорь', due: 'не указан' }],
    [{ id: 't1', firstWindow: 6, evidence: 'обратную связь первых клиентов я уже собрал', snap: { text: 'собрать обратную связь первых клиентов клиентов', owner: 'Игорь' } }],
  );
  const verdict = judgeDialog(sim, dialog);
  check('обратная неоднозначность: НЕ пройдено', verdict.ambiguousBinds === 1 && !verdict.acceptable);
  check('обратная неоднозначность: закрытия не найдены', verdict.closeFound === 0 && verdict.closeMissed === 2);
}

// 10. Успешный HTTP с нулём задач — пропуск модели, а не транспортный сбой:
// ошибок проверки нет, приёмки нет (задача не найдена), «пустой прогон» не выдумывается.
{
  const { sim, verdict } = await run(DIALOG, () => ({}));
  check('молчание при эталоне: пропуск, не пустой прогон', verdict.checkErrors === 0
    && !verdict.acceptable && !sim.errors.some((e) => e.startsWith('пустой прогон')));
}

// 11. Отсылка к постановке (дефект показал Dsh 21.11; правка 21.11 — ложное):
// close-событие в законном окне (done=8 ≥ firstLegalWindow(4)=5), но закрытие
// ссылается на БОЛЕЕ РАННЮЮ реплику постановки (флаг 04: «Даш, собери…»): точный
// phraseIndex=0 (extractTasks возвращает его локально во входном срезе,
// simulateMeeting переводит в глобальный) < closeAfter=4. Отдельный дефект
// staleRefs И ЛОЖНОЕ закрытие: falseCloses=1 валит вердикт (порог SM-C4 — 0),
// в полноту не входит.
{
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 8, speaker: 'Анна', phraseIndex: 0,
      evidence: 'Анна: Игорь, собери обратную связь первых клиентов',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const verdict = judgeDialog(sim, DIALOG);
  check('отсылка к постановке (точный phraseIndex): ложное, вердикт завален', verdict.staleRefs === 1 && verdict.falseCloses === 1 && !verdict.closeOk && !verdict.acceptable);
  check('отсылка к постановке: в полноту не вошло', verdict.closeFound === 0);
}

// 12. Реплика о выполнении (индекс 4 = closeAfter) — точный phraseIndex=4:
// отсылки к постановке нет, закрытие найдено (проверка не ломает законный случай).
{
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 8, speaker: 'Игорь', phraseIndex: 4,
      evidence: 'Игорь: обратную связь первых клиентов я уже собрал и отправил',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const verdict = judgeDialog(sim, DIALOG);
  check('реплика о выполнении (точный phraseIndex): отсылки нет, закрытие найдено', verdict.staleRefs === 0 && verdict.closeFound === 1 && verdict.falseCloses === 0);
}

// 12b. Без точного phraseIndex отсылка НЕ ставится (правка 21.11: поиск по
// evidence удалён — цита может быть пересказом, строки окна повторяются):
// close-событие с evidence постановки и без phraseIndex не даёт ни отсылки,
// ни ложного; закрытие считается найденным (сверка не выдумывает индекс).
{
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 8, speaker: 'Анна',
      evidence: 'Анна: Игорь, собери обратную связь первых клиентов',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const verdict = judgeDialog(sim, DIALOG);
  check('без точного phraseIndex: отсылка не ставится, не ложное', verdict.staleRefs === 0 && verdict.falseCloses === 0 && verdict.closeOk);
  check('без точного phraseIndex: закрытие найдено', verdict.closeFound === 1);
}

// 12c. Точный phraseIndex важнее evidence: close-событие законного on-пути
// несёт evidence реплики-выполнения (индекс 4), а phraseIndex указывает на постановку
// (индекс 0) — решают точные данные экстрактора: отсылка к постановке, ложное.
{
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 8, speaker: 'Игорь', phraseIndex: 0,
      evidence: 'Игорь: обратную связь первых клиентов я уже собрал и отправил',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const verdict = judgeDialog(sim, DIALOG);
  check('точный phraseIndex важнее evidence: отсылка к постановке, ложное', verdict.staleRefs === 1 && verdict.closeFound === 0 && verdict.falseCloses === 1 && !verdict.closeOk);
}

// 12d. simulateMeeting переводит локальный индекс окна в глобальный (правка 21.11):
// extractTasks возвращает c.phraseIndex локально во входном срезе. Сквозной прогон
// с НАСТОЯЩИМ extractTasks (on-путь CLOSE_FROM_SPEECH=on, подменённый fetch,
// отдельный процесс — config читает env при импорте): диалог из 12 реплик,
// постановка — индекс 0, исполнение — индекс 11 (closeAfter=11); закрытие приходит
// в окне done=12 (start=4). Модель указывает фразу №8 окна — локальный индекс 7,
// стенд пишет в close-событие глобальный 4+7=11: отсылки нет, закрытие найдено.
// Правка 23.11 (дефект воспроизвёл Dsh): on-путь simulateMeeting — это ИНДЕКСНЫЙ
// режим (sim.mode === 'indexed'), а d12 не нёс обязательной разметки closePhrases
// (закрытие по индексу 11 вне неё — поздняя отсылка, ложное), и judgeDialog
// вызывался без mode — текстовым по умолчанию, хотя судился on-путь. Теперь:
// closePhrases:[11] размечена, режим judgeDialog берётся ЯВНО из sim.mode (как в
// основном стенде), and on-путь проверяется и в текстовом режиме — там индексная
// разметка судейством игнорируется, закрытие судится по окну.
// Ссылку на постановку byPhrase-ветка экстрактора отклоняет сама (нет hit значимых
// сути в реплике), поэтому «отсылка раньше closeAfter» проверяется ПРАВИЛО на
// свёртке: тот же перевод start+локальный; свёртка судится индексным режимом с
// разметкой closePhrases:[11] (индекс 4 раньше closeAfter — отсылка к постановке,
// ложное).
{
  // Config стенда — snapshot env при импорте (in-process on-путь не включается:
  // инстанц config не экспортируется), поэтому on-путь гоняем отдельным
  // процессом с env-флагом CLOSE_FROM_SPEECH=on (подмена fetch — внутри зонда).
  const { execFileSync } = await import('node:child_process');
  const evalPath = new URL('../tools/eval-tasks.mjs', import.meta.url).pathname;
  const probe = `
process.env.LLM_URL = 'http://stub.test';
globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  const user = body.messages[1].content;
  const taskLine = user.split('\\n')[1];
  const sys = body.messages[0].content;
  let answer;
  if (!taskLine.includes('"id"'))
    answer = { added: [{ text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан', confidence: 'high', evidence: 'собери' }], updated: [], closed: [] };
  else if (user.includes('уже собрал') && sys.includes('поле phrase'))
    answer = { added: [], updated: [], closed: [{ id: 'A', phrase: Number(process.env.STUB_PHRASE), confidence: 'high' }] };
  else answer = { added: [], updated: [], closed: [] };
  return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }) };
};
const { simulateMeeting, judgeDialog } = await import(${JSON.stringify(evalPath)});
const d12 = {
  title: 'локальный индекс',
  phrases: Array.from({ length: 12 }, (_, i) => i === 0
    ? { speaker: 'Анна', text: 'Игорь, собери обратную связь первых клиентов' }
    : i === 11 ? { speaker: 'Игорь', text: 'обратную связь первых клиентов я уже собрал и отправил' }
    : { speaker: 'Даша', text: 'текст ' + i }),
  expected: [{ text: 'собрать обратную связь первых клиентов', owner: 'Игорь' }],
  // Индексный режим (on-путь): реплика выполнения — индекс 11 (правка 23.11).
  expectedCloses: [{ text: 'собрать обратную связь первых клиентов', owner: 'Игорь', closeAfter: 11, closePhrases: [11] }],
};
const sim = await simulateMeeting(d12);
// Режим передаётся ЯВНО (правка 23.11): simulateMeeting задал его из конфига
// (CLOSE_FROM_SPEECH) до вызовов модели и несёт в sim.mode. Аргумент modeProbe
// позволяет проверить и текстовое судейство той же свёртки ('textual').
const verdict = judgeDialog(sim, d12, process.env.MODE_PROBE || sim.mode);
const ev = sim.closes.find((c) => c.id === 't1');
console.log(JSON.stringify({
  mode: sim.mode,
  phraseIndex: ev?.phraseIndex ?? null,
  staleRefs: verdict.staleRefs, lateRefs: verdict.lateRefs, invalidBinds: verdict.invalidBinds,
  closeFound: verdict.closeFound,
  falseCloses: verdict.falseCloses, acceptable: verdict.acceptable,
}));
`;
  const runOn = (phrase, mode = null) => JSON.parse(execFileSync(
    process.execPath,
    ['-e', probe],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        ...process.env,
        CLOSE_FROM_SPEECH: 'on',
        STUB_PHRASE: String(phrase),
        ...(mode ? { MODE_PROBE: mode } : {}),
      },
    },
  ).trim().split('\n').pop());
  // Фраза №8 окна done=12 (срез [4..11]): локальный индекс 7 → глобальный 4+7=11,
  // реплика о выполнении: отсылки нет, закрытие найдено, приёмка выдержана.
  const on8 = runOn(8);
  check('on-путь: simulateMeeting несёт индексный режим', on8.mode === 'indexed');
  check('on-путь: close-событие несёт глобальный индекс (4+7=11)', on8.phraseIndex === 11);
  check('on-путь: отсылки нет, закрытие найдено', on8.staleRefs === 0 && on8.lateRefs === 0 && on8.invalidBinds === 0 && on8.closeFound === 1 && on8.falseCloses === 0 && on8.acceptable);
  // Тот же on-путь, но судится ТЕКСТОВЫМ режимом (правка 23.11): режим задаётся
  // аргументом, а не событиями; индексная разметка closePhrases игнорируется,
  // закрытие в законном окне найдено по окну.
  const on8textual = runOn(8, 'textual');
  check('on-путь в текстовом режиме: найдено по окну, разметка игнорируется', on8textual.mode === 'indexed' && on8textual.closeFound === 1 && on8textual.falseCloses === 0 && on8textual.invalidBinds === 0 && on8textual.acceptable);
  // Перевод раньше closeAfter — отсылка, ложное: правило на свёртке (экстрактор
  // ссылку на постановку не пропускает). Глобальный индекс 4+0=4 < closeAfter=11.
  // Свёртка судится индексным режимом (как on-путь, из которого она родом) с
  // разметкой closePhrases:[11].
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 12, speaker: 'Анна', phraseIndex: 4,
      evidence: 'Анна: Игорь, собери обратную связь первых клиентов',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const d12ref = {
    title: 'локальный индекс',
    phrases: Array.from({ length: 12 }, (_, i) => i === 0
      ? { speaker: 'Анна', text: 'Игорь, собери обратную связь первых клиентов' }
      : { speaker: 'Даша', text: 'текст ' + i }),
    expected: [{ text: 'собрать обратную связь первых клиентов', owner: 'Игорь' }],
    expectedCloses: [{ text: 'собрать обратную связь первых клиентов', owner: 'Игорь', closeAfter: 11, closePhrases: [11] }],
  };
  const verdict = judge(sim, d12ref, 'indexed');
  check('перевод раньше closeAfter (4 < 11): отсылка, ложное', verdict.staleRefs === 1 && verdict.falseCloses === 1 && !verdict.closeOk && !verdict.acceptable);
  check('перевод раньше closeAfter: в полноту не вошло', verdict.closeFound === 0);
}

// 12e. Индексный режим, законная реплика выполнения (правка 22.11; режим —
// явный аргумент): close-событие on-пути (phraseIndexPresent=true, индекс 4 —
// сама реплика-исполнение, closeAfter=4) + разметка closePhrases:[4] —
// отклонённая ветка 21.11 (hit по сути) смоделирована напрямую: отсылок нет,
// закрытие найдено, приёмка выдержана.
{
  const dialog = {
    ...DIALOG,
    expectedCloses: [{ ...DIALOG.expectedCloses[0], closePhrases: [4] }],
  };
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 8, speaker: 'Игорь', phraseIndex: 4, phraseIndexPresent: true,
      evidence: 'Игорь: обратную связь первых клиентов я уже собрал и отправил',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const verdict = judge(sim, dialog, 'indexed');
  check('индексный режим: размеченная реплика выполнения — найдено, приёмка', verdict.closeFound === 1 && verdict.falseCloses === 0 && verdict.staleRefs === 0 && verdict.lateRefs === 0 && verdict.acceptable);
}

// 13. Дефект ревью 7.6 (утверждение 2): ЛЮБАЯ поздняя реплика принималась, даже
// о другой задаче или отрицание. Индексный режим (режим — явный аргумент):
// закрытие ссылается на реплику 7 (после closeAfter=4), которая не размечена
// репликой выполнения (closePhrases: [4]) — «ОТСЫЛКА К ПОЗДНЕЙ РЕПЛИКЕ»:
// lateRefs=1, ложное (falseCloses=1 валит SM-C4), в полноту не входит.
{
  const dialog = {
    ...DIALOG,
    phrases: [...DIALOG.phrases,
      { speaker: 'Даша', text: 'текст 5' },
      { speaker: 'Даша', text: 'текст 6' },
      { speaker: 'Даша', text: 'письмо ещё не разослала' }],
    expectedCloses: [{ ...DIALOG.expectedCloses[0], closePhrases: [4] }],
  };
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 8, speaker: 'Даша', phraseIndex: 7, phraseIndexPresent: true,
      evidence: 'Даша: письмо ещё не разослала',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const verdict = judge(sim, dialog, 'indexed');
  check('индексный режим: поздняя реплика вне closePhrases — ложное', verdict.lateRefs === 1 && verdict.falseCloses === 1 && !verdict.closeOk && !verdict.acceptable);
  check('индексный режим: поздняя отсылка не вошла в полноту', verdict.closeFound === 0 && verdict.staleRefs === 0);
}

// 13b. Несколько подтверждённых реплик выполнения сохраняются все: closePhrases
// [4, 7] — закрытие по реплике 7 (повторное сообщение о выполнении) законно.
// Реплика 7 — сама closeAfter (закрытие вынесено в окно done=8). Правка 23.11:
// реплика 4 в разметке осталась, но раньше closeAfter — вне допустимого
// диапазона closeAfter..phrases.length−1, поэтому разметка перебита на [7]
// (иначе — ошибка разметки).
{
  const dialog = {
    ...DIALOG,
    phrases: [...DIALOG.phrases,
      { speaker: 'Даша', text: 'текст 5' },
      { speaker: 'Даша', text: 'текст 6' },
      { speaker: 'Игорь', text: 'обратную связь первых клиентов подтверждаю: отправил' }],
    expectedCloses: [{ ...DIALOG.expectedCloses[0], closeAfter: 7, closePhrases: [7] }],
  };
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 8, speaker: 'Игорь', phraseIndex: 7, phraseIndexPresent: true,
      evidence: 'Игорь: обратную связь первых клиентов подтверждаю: отправил',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const verdict = judge(sim, dialog, 'indexed');
  check('индексный режим: все подтверждённые реплики допустимы (closePhrases [7])', verdict.closeFound === 1 && verdict.falseCloses === 0 && verdict.lateRefs === 0 && verdict.acceptable);
}

// 13c. Регрессия на границу 23.11 (перепутанная граница в validPhraseIndexes):
// более ПОЗДНЯЯ реплика выполнения допустима — closePhrases [4, 7] при
// closeAfter = 4 и 8 репликах: индекс 7 закрывает законно (старая граница
// n <= closeAfter отклоняла разметку [4,7] как ошибку, а n < closeAfter
// принимала ровно постановки). Индекс РАНЬШЕ closeAfter (3 < 4) — ошибка
// разметки: репликой выполнения реплика до законного момента быть не может
// (судейство отклонило бы её как отсылку к постановке).
{
  const dialog = {
    ...DIALOG,
    phrases: [...DIALOG.phrases,
      { speaker: 'Даша', text: 'текст 5' },
      { speaker: 'Даша', text: 'текст 6' },
      { speaker: 'Игорь', text: 'обратную связь первых клиентов подтверждаю: отправил' }],
    expectedCloses: [{ ...DIALOG.expectedCloses[0], closePhrases: [4, 7] }], // closeAfter = 4 (базовый DIALOG)
  };
  const mk = (phraseIndex) => makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 9, speaker: 'Игорь', phraseIndex, phraseIndexPresent: true,
      evidence: 'Игорь: обратную связь первых клиентов подтверждаю: отправил',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const late = judge(mk(7), dialog, 'indexed');
  check('индексный режим: более поздняя реплика допустима (closePhrases [4,7], closeAfter 4, индекс 7)', late.closeFound === 1 && late.falseCloses === 0 && late.lateRefs === 0 && late.invalidBinds === 0 && late.acceptable);
  const earlyLabel = judge(makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [],
  ), { ...dialog, expectedCloses: [{ ...dialog.expectedCloses[0], closePhrases: [3] }] }, 'indexed');
  check('индексный режим: индекс раньше closeAfter (3 < 4) — ошибка разметки', earlyLabel.invalidBinds === 1 && !earlyLabel.acceptable);
}

// 14. Дефект ревью 7.6 (утверждение 1): отсутствующий или невалидный phraseIndex
// засчитывался после closeAfter. Индексный режим (режим — явный аргумент,
// диалог с closePhrases): missing индекс (ключа phraseIndex нет) и invalid
// (значение вне phrases) больше НЕ засчитываются — время закрытия недоказуемо,
// «ОТСЫЛКА К ПОЗДНЕЙ РЕПЛИКЕ»: ложное (falseCloses=1 валит SM-C4), в полноту не
// входит; closeLabelErrors остаётся для индексов, отклонённых экстрактором.
// 12b фиксирует прежнюю семантику только для текстового режима.
{
  const dialog = { ...DIALOG, expectedCloses: [{ ...DIALOG.expectedCloses[0], closePhrases: [4] }] };
  const mk = (phraseIndex, present) => makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 8, speaker: 'Игорь', phraseIndex, phraseIndexPresent: present,
      evidence: 'Игорь: обратную связь первых клиентов я уже собрал и отправил',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const noIdx = judge(mk(null, false), dialog, 'indexed');
  check('индексный режим: missing индекс — поздняя отсылка, ложное', noIdx.lateRefs === 1 && noIdx.falseCloses === 1 && !noIdx.closeOk && !noIdx.acceptable);
  check('индексный режим: missing индекс — не найденное', noIdx.closeFound === 0);
  const badIdx = judge(mk(99, true), dialog, 'indexed'); // invalid: за пределами phrases (close-событие как до перевода стенда)
  check('индексный режим: invalid индекс — та же поздняя отсылка (ложное, не найденное)', badIdx.lateRefs === 1 && badIdx.falseCloses === 1 && badIdx.closeFound === 0 && !badIdx.acceptable);
  // Валидация разметки closePhrases (индексный режим): пустой/не список,
  // нецелый или вне диапазона closeAfter..phrases.length−1 индекс — ошибка
  // разметки (правка 23.11: граница closeAfter <= n < phrases.length).
  const badLabels = [
    ['пустой список', []],
    ['не список', 'четыре'],
    ['нецелый индекс', [4.5]],
    ['индекс раньше 0', [-1]],
    ['индекс раньше closeAfter', [3]],
    ['индекс позже phrases.length−1', [4, 9]],
  ];
  for (const [labelName, closePhrases] of badLabels) {
    const d = { ...DIALOG, expectedCloses: [{ ...DIALOG.expectedCloses[0], closePhrases }] };
    const v = judge(makeSim(
      [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
      [],
    ), d, 'indexed');
    check(`индексный режим: разметка closePhrases — ${labelName} → ошибка разметки`, v.invalidBinds === 1 && !v.acceptable);
  }
  // Отсутствие closePhrases в индексном режиме — ошибка разметки; в текстовом —
  // необязательна (базовый DIALOG судится без неё, см. 4). Правка 23.11: базовый
  // DIALOG размечен closePhrases (12d судит индексный режим на sim.mode), поэтому
  // «нет closePhrases» строится удалением поля, а не берётся у DIALOG.
  {
    const dialogNoPhrases = {
      ...DIALOG,
      expectedCloses: [{ ...DIALOG.expectedCloses[0], closePhrases: undefined }],
    };
    const v = judge(makeSim(
      [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
      [],
    ), dialogNoPhrases, 'indexed');
    check('индексный режим: нет closePhrases — ошибка разметки', v.invalidBinds === 1 && !v.acceptable);
  }
}

// 15. Текстовый режим (исторический, 20.11) отличим и НЕ ужесточён (правка 22.11):
// судится по окну, как 20.11. Поздняя реплика всё ещё засчитывается: семантика
// 20.11 сохранена и отличается от индексного режима.
{
  const dialog = {
    ...DIALOG,
    phrases: [...DIALOG.phrases,
      { speaker: 'Даша', text: 'текст 5' },
      { speaker: 'Даша', text: 'текст 6' },
      { speaker: 'Даша', text: 'письмо ещё не разослала' }],
  };
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 8, speaker: 'Даша', phraseIndex: 7, phraseIndexPresent: false, // текстовый путь: индекс есть, но он не доказательство
      evidence: 'Даша: письмо ещё не разослала',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const verdict = judge(sim, dialog); // текстовый режим по умолчанию
  check('текстовый режим: поздняя реплика по-прежнему засчитана (история 20.11)', verdict.closeFound === 1 && verdict.falseCloses === 0 && verdict.lateRefs === 0 && verdict.closeLabelErrors === 0 && verdict.acceptable);
}

// 15a. Текстовый режим игнорирует необязательную closePhrases (правка 22.11):
// диалог размечен, но режим текстовый — закрытие с индексом вне closePhrases
// судится по окну и остаётся найденным; разметка не обязательна и не строга.
{
  const dialog = { ...DIALOG, expectedCloses: [{ ...DIALOG.expectedCloses[0], closePhrases: [4] }] };
  const sim = makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 8, speaker: 'Игорь', phraseIndex: 7, phraseIndexPresent: true,
      evidence: 'Игорь: обратную связь первых клиентов я уже собрал и отправил',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const verdict = judge(sim, dialog); // текстовый режим: closePhrases игнорируется
  check('текстовый режим: closePhrases игнорируется — найдено по окну', verdict.closeFound === 1 && verdict.lateRefs === 0 && verdict.invalidBinds === 0 && verdict.acceptable);
}

// 15a-bis. Правка 23.11 (дефект воспроизвёл Dsh): текстовый режим НЕ валидирует
// необязательную closePhrases — битая разметка (пустой список, нецелой или вне
// диапазона индекс, не-список) не даёт ошибки разметки invalidBinds; судейство
// идёт по окну. В индексном режиме та же битая разметка — ошибка разметки
// (см. 14): отличимость режимов сохранена.
{
  const brokenLabels = [
    ['пустой список', []],
    ['не список', 'четыре'],
    ['нецелый индекс', [4.5]],
    ['индекс раньше 0', [-1]],
    ['индекс раньше closeAfter', [3]],
    ['индекс позже phrases.length−1', [4, 9]],
  ];
  for (const [labelName, closePhrases] of brokenLabels) {
    const dialog = { ...DIALOG, expectedCloses: [{ ...DIALOG.expectedCloses[0], closePhrases }] };
    const mk = () => makeSim(
      [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
      [{
        id: 't1', firstWindow: 8, speaker: 'Игорь', phraseIndex: 4, phraseIndexPresent: true,
        evidence: 'Игорь: обратную связь первых клиентов я уже собрал и отправил',
        snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
      }],
    );
    const textual = judge(mk(), dialog, 'textual');
    check(`текстовый режим: битая closePhrases (${labelName}) игнорируется — найдено, без ошибок разметки`,
      textual.invalidBinds === 0 && textual.closeFound === 1 && textual.falseCloses === 0 && textual.acceptable);
    const indexed = judge(mk(), dialog, 'indexed');
    check(`индексный режим: та же битая closePhrases (${labelName}) — ошибка разметки`,
      indexed.invalidBinds === 1 && !indexed.acceptable);
  }
}

// 15b. Режим — явный аргумент (правка 22.11, дефект ревью: режим определялся
// событиями/разметкой): ОДНО close-событие (текстовый путь, индекс 7 — поздняя
// реплика «письмо ещё не разослала») в ОДНОМ размеченном диалоге
// (closePhrases:[4], реплика 7 — отрицание) судится по-разному только по mode —
// в индексном это поздняя отсылка (ложное), в текстовом — историческое окно,
// найдено.
{
  const dialog = {
    ...DIALOG,
    phrases: [...DIALOG.phrases,
      { speaker: 'Даша', text: 'текст 5' },
      { speaker: 'Даша', text: 'текст 6' },
      { speaker: 'Даша', text: 'письмо ещё не разослала' }],
    expectedCloses: [{ ...DIALOG.expectedCloses[0], closePhrases: [4] }],
  };
  const mkEv = () => makeSim(
    [{ id: 't1', closedAt: 1, text: 'собрать обратную связь первых клиентов', owner: 'Игорь', due: 'не указан' }],
    [{
      id: 't1', firstWindow: 8, speaker: 'Даша', phraseIndex: 7, phraseIndexPresent: false,
      evidence: 'Даша: письмо ещё не разослала',
      snap: { text: 'собрать обратную связь первых клиентов', owner: 'Игорь' },
    }],
  );
  const indexed = judge(mkEv(), dialog, 'indexed');
  const textual = judge(mkEv(), dialog, 'textual');
  check('один режим — ложное (индексный)', indexed.lateRefs === 1 && indexed.falseCloses === 1 && !indexed.acceptable);
  check('другой режим — найдено (текстовый)', textual.closeFound === 1 && textual.falseCloses === 0);
}

console.log(`\nпроверок: ${pass + fail}, провалов: ${fail}`);
process.exit(fail ? 1 : 0);
