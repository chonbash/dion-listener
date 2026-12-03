// Сквозная проверка «Показ без таймера» (история 7.1, FR-16/NFR-7) на журнале-двойнике
// (без сети и браузера): в эфир Показ выходит только по Команде «Покажи задачи»/
// «Хронология» (решение Организатора §9); дальше висит без таймера до конца встречи и
// перерисовывается сам по событиям содержимого; show.updated с задержкой; выход
// гасит Показ с причиной exit. Регрессии различий режимов: в живом экране ручное
// добавление до первого показа экран НЕ включает, после запуска обновляет кадр один
// раз как событие (show.updated, без show.started и без замены вида); при
// LIVE_BOARD=0 (live=false) ручное добавление включает экран по-прежнему (FR-9) и
// автообновления нет; гонка выхода с таймером LIVE_BOARD=0: stop() не затирает
// новый таймер, Показ погасает ровно один раз.
// Запуск в контейнере: docker run --rm --entrypoint node dion-listener-epic71 /app/tools/eval-live-board.mjs
// Импорт только относительный (../src/...): файл переносим и в репозитории, и в /app.
// Это отчёт: код выхода 1 при провале, 0 — при успехе.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createJournal } from '../src/lib/journal.mjs';
import { createPresenter } from '../src/presenter.mjs';
import { createRender, buildShow } from '../src/render.mjs';

let pass = 0, fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); cond ? pass++ : fail++; };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Двойник show из installShow: старт/стоп/перерисовки считаются; вытеснение
// (busy) включается вручную. Счётчики — предмет проверок «без перезапуска».
// blocked — старт в DION завис (кнопка не отвечает): start ждёт blocked в ОЧЕРЕДИ
// presenter, после того как кадр уже нарисован (draw отработан), но до того, как
// await show.start() завершится и liveAction станет видимым подписчику
// автообновления. Так стенд ловит гонку, когда событие содержимое приходит между
// последним draw и включением эфира.
function fakeShow(initial = {}) {
  const state = { busy: false, sharing: false, starts: 0, stops: 0, draws: 0, ...initial };
  return {
    state,
    // Последний нарисованный кадр — чтобы проверять, что событие содержимое попало
    // в свёртку до показа (задача видна в кадре первого запуска).
    last: null,
    blocked: false,
    async draw(content) { state.draws++; this.last = content; },
    async start() {
      state.starts++;
      // Короткие проверки не ждут: двойник «свободен» (как в DION после stop).
      state.busy = false;
      if (this.blocked) await waitFor(() => !this.blocked, 5000);
      if (state.busy) return false;
      state.sharing = true;
      return true;
    },
    // stop медленный (как клик в DION): пока он awaits, очередь presenter стоит —
    // на этом строится проверка гонки выхода с таймером (часть 7).
    async stop() {
      await delay(50);
      state.stops++;
      state.sharing = false;
      return true;
    },
    async isSharing() { return state.sharing; },
    async isOtherSharing() { return state.busy; },
    async saveSnapshot() { return null; },
  };
}

// Очередь presenter пуста, когда последнее событие отработало (ждём нужное событие
// журнала или счётчик двойника с таймаутом).
async function waitFor(cond, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await delay(5);
  }
  return cond();
}

const newDir = () => mkdtempSync(`${tmpdir()}/live-board-`);
const command = (journal, text = 'покажи задачи') =>
  journal.append('command.recognized', { action: 'show_tasks', text, phraseT: null });

// ── Часть 1: Живой экран (умолчание) — без таймера, сам перерисовывается ──────
{
  const dir = newDir();
  const journal = createJournal(dir);
  const show = fakeShow();
  const presenter = createPresenter({
    journal,
    log: () => {},
    show,
    buildShow: () => ({ sections: [] }),
    live: true, // Живой экран (умолчание config.LIVE_BOARD): без таймера
  });
  createRender({ journal, dir, log: () => {} });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
  command(journal);
  const started = await waitFor(() => journal.events().some((e) => e.type === 'show.started'));
  check('живой экран: Показ включён по команде', started);
  check('живой экран: один запуск демонстрации', show.state.starts === 1);

  // Событие содержимого перерисовывает кадр само, без новой команды и без
  // перезапуска демонстрации (FR-16).
  const drawsBefore = show.state.draws;
  journal.append('task.added', { id: 'T1', text: 'задача', owner: '—', due: '—', origin: 'auto' });
  const updated = await waitFor(() => journal.events().some((e) => e.type === 'show.updated'));
  check('живой экран: задача перерисовала кадр сама', updated);
  check('живой экран: перерисовка без перезапуска демонстрации', show.state.starts === 1 && show.state.stops === 0);
  check('живой экран: кадр действительно перерисован', show.state.draws > drawsBefore);

  const upd = journal.events().find((e) => e.type === 'show.updated');  check('show.updated: поле event — тип события', upd?.event === 'task.added');
  check('show.updated: задержка конечна и не больше 3 с (NFR-7)', Number.isFinite(upd?.latencyMs) && upd.latencyMs <= 3000);

  // Остальные типы содержимого тоже перерисовывают (FR-16).
  for (const [type, fields] of [
    ['task.updated', { id: 'T1', text: 'новая суть' }],
    ['highlight.added', { text: 'решили' }],
    ['topic.started', { title: 'тема' }],
    ['goal.set', { goal: 'цель', source: 'start' }],
    ['task.closed', { id: 'T1', source: 'command' }],
  ]) {
    const n = journal.events().filter((e) => e.type === 'show.updated').length;
    journal.append(type, fields);
    const ok = await waitFor(() => journal.events().filter((e) => e.type === 'show.updated').length > n);
    check(`живой экран: ${type} перерисовывает кадр`, ok);
  }

  // События не-содержимого (phrase, speaker) на контент не влияют — подписки на них нет.
  const updatesBefore = journal.events().filter((e) => e.type === 'show.updated').length;
  journal.append('phrase.recognized', { start: Date.now(), end: Date.now(), text: 'просто фраза' });
  journal.append('speaker.active', { name: 'Анна', start: Date.now(), end: Date.now() });
  await delay(100);
  check(
    'живой экран: phrase и speaker не перерисовывают',
    journal.events().filter((e) => e.type === 'show.updated').length === updatesBefore,
  );

  // Через «5 минут» (здесь — просто время без таймера) Показ всё ещё в эфире:
  // таймера нет, show.stopped не появлялся.
  await delay(1200); // дольше любого разумного остатка таймера 30 с в стенде не ждём: таймера просто нет
  check('живой экран: show.stopped нет — демонстрация не гаснет', !journal.events().some((e) => e.type === 'show.stopped'));
  check('живой экран: демонстрация всё ещё идёт', show.state.sharing);

  // Выход: Показ выключается с причиной exit (show.stopped {reason:'exit'}).
  await presenter.stop();
  const stoppedEv = journal.events().filter((e) => e.type === 'show.stopped');
  check('выход: show.stopped с причиной exit', stoppedEv.length === 1 && stoppedEv[0].reason === 'exit');
  check('выход: демонстрация выключена', !show.state.sharing);

  // После выхода новые события ничего не показывают.
  const drawsAfter = show.state.draws;
  journal.append('task.added', { id: 'T2', text: 'поздняя', owner: '—', due: '—', origin: 'auto' });
  await delay(50);
  check('после выхода: перерисовок нет', show.state.draws === drawsAfter);
}

// ── Часть 2: LIVE_BOARD=0 — прежний режим Эпика 4 (таймер и Показ гаснет) ─────
{
  const dir = newDir();
  const journal = createJournal(dir);
  const show = fakeShow();
  const presenter = createPresenter({
    journal,
    log: () => {},
    show,
    buildShow: () => ({ sections: [] }),
    live: false, // LIVE_BOARD=0: прежний режим Эпика 4 (таймер 30 с и Показ гаснет)
    showSeconds: 1, // 30 с в стенде не ждём: проверка того же кода на укороченном таймере
  });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
  command(journal);
  await waitFor(() => journal.events().some((e) => e.type === 'show.started'));
  check('LIVE_BOARD=0: Показ включён', show.state.sharing);

  // Таймер гасит Показ с причиной timeout.
  const timedOut = await waitFor(() => journal.events().some((e) => e.type === 'show.stopped'));
  check('LIVE_BOARD=0: Показ погас по таймеру', timedOut);
  const stoppedEv = journal.events().filter((e) => e.type === 'show.stopped');
  check('LIVE_BOARD=0: причина timeout', stoppedEv[0]?.reason === 'timeout');
  check('LIVE_BOARD=0: гаснет без новой команды', show.state.stops === 1 && show.state.starts === 1);

  // Показ погас — событие содержимого его не возвращает и не перерисовывает.
  const drawsAfter = show.state.draws;
  journal.append('highlight.added', { text: 'решили' });
  await delay(50);
  check('LIVE_BOARD=0: после таймера кадр не обновляется', show.state.draws === drawsAfter && !show.state.sharing);

  await presenter.stop();
  check('LIVE_BOARD=0: выход не гасит уже погасший Показ', !journal.events().some((e) => e.type === 'show.stopped' && e.reason === 'exit'));
}

// ── Часть 3: команда при живом Показе — перерисовка, не перезапуск ────────────
{
  const dir = newDir();
  const journal = createJournal(dir);
  const show = fakeShow();
  const presenter = createPresenter({ journal, log: () => {}, show, buildShow: () => ({ sections: [] }), live: true });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
  command(journal);
  await waitFor(() => journal.events().some((e) => e.type === 'show.started'));
  journal.append('command.recognized', { action: 'chronology', text: 'хронология', phraseT: null });
  await waitFor(() => journal.events().filter((e) => e.type === 'show.started').length >= 2);
  check('живой экран: новая команда — без перезапуска демонстрации', show.state.starts === 1 && show.state.stops === 0);
  check('живой экран: вторая команда записана как show.started', journal.events().filter((e) => e.type === 'show.started').length === 2);

  // Выход при живом Показе — exit (проверка, что liveAction пережил смену вида).
  await presenter.stop();
  check('выход после смены вида: show.stopped exit', journal.events().some((e) => e.type === 'show.stopped' && e.reason === 'exit'));
}

// ── Часть 4: живой экран — ручное добавление экран НЕ включает (решение §9) ───
{
  const dir = newDir();
  const journal = createJournal(dir);
  const show = fakeShow();
  const presenter = createPresenter({
    journal,
    log: () => {},
    show,
    buildShow: (state, action) => ({ sections: [], action, tasks: [...state.tasks.values()] }),
    live: true, // Живой экран (умолчание config.LIVE_BOARD): без таймера
  });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });

  // Команда «добавь задачу» сама по себе (без task.added) экран не включает.
  journal.append('command.recognized', { action: 'add_task', text: 'Пётр обновит презентацию', phraseT: null });
  await delay(80);
  check('живой экран: команда add_task экран не включает', !show.state.sharing && show.state.starts === 0);

  // task.added {origin:'manual'} без команды показа — экран не включает (FR-16/§9).
  journal.append('task.added', { id: 'T1', text: 'задача', owner: '—', due: '—', origin: 'manual' });
  await delay(80);
  check('живой экран: ручное добавление до первого показа экран не включает', !show.state.sharing && show.state.starts === 0);
  check('живой экран: ручное добавление до показа не пишет show.started', !journal.events().some((e) => e.type === 'show.started'));

  // Первая Команда «Покажи задачи» — показывает кадр с уже добавленной задачей
  // (FR-9 не потерян: событие не потерялось, кадр строится из свёртки).
  command(journal);
  await waitFor(() => journal.events().some((e) => e.type === 'show.started'));
  const firstStart = journal.events().find((e) => e.type === 'show.started');
  check('живой экран: первый показ — show_tasks', firstStart?.action === 'show_tasks');
  check(
    'живой экран: задача из ручного добавления видна в кадре первого запуска',
    Array.isArray(show.last?.tasks) && show.last.tasks.some((t) => t.id === 'T1'),
  );

  // После запуска ручное добавление обновляет кадр ОДИН раз как событие
  // (show.updated), без show.started и без замены вида.
  const startedBefore = journal.events().filter((e) => e.type === 'show.started').length;
  const updBefore = journal.events().filter((e) => e.type === 'show.updated').length;
  journal.append('command.recognized', { action: 'add_task', text: 'вторая', phraseT: null });
  journal.append('task.added', { id: 'T2', text: 'вторая', owner: '—', due: '—', origin: 'manual' });
  const oneUpdate = await waitFor(() => journal.events().filter((e) => e.type === 'show.updated').length > updBefore);
  check('живой экран: ручное добавление после запуска обновило кадр', oneUpdate);
  await delay(80); // даём chance второму обновлению появиться, если бы оно было
  const ups = journal.events().filter((e) => e.type === 'show.updated');
  check(
    'живой экран: ручное добавление обновило кадр ровно один раз',
    ups.length === updBefore + 1 && ups[ups.length - 1].event === 'task.added',
  );
  check(
    'живой экран: без show.started от ручного добавления',
    journal.events().filter((e) => e.type === 'show.started').length === startedBefore,
  );
  check(
    'живой экран: вид не заменён (остаётся show_tasks)',
    journal.events().filter((e) => e.type === 'show.started').at(-1)?.action === 'show_tasks',
  );
  check('живой экран: без перезапуска демонстрации', show.state.starts === 1 && show.state.stops === 0);

  await presenter.stop();
}

// ── Часть 5: живой экран — «Хронология» включает показ (различие с частью 4) ──
{
  const dir = newDir();
  const journal = createJournal(dir);
  const show = fakeShow();
  const presenter = createPresenter({ journal, log: () => {}, show, buildShow: () => ({ sections: [] }), live: true });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
  journal.append('command.recognized', { action: 'chronology', text: 'хронология', phraseT: null });
  await waitFor(() => journal.events().some((e) => e.type === 'show.started'));
  check('живой экран: «Хронология» включает демонстрацию', show.state.sharing && show.state.starts === 1);
  check('живой экран: «Хронология» записана как show.started chronology', journal.events().at(-1)?.type === 'show.started' && journal.events().at(-1)?.action === 'chronology');

  await presenter.stop();
}

// ── Часть 6: LIVE_BOARD=0 — FR-9 сохранён: ручное добавление включает экран ───
{
  const dir = newDir();
  const journal = createJournal(dir);
  const show = fakeShow();
  const presenter = createPresenter({
    journal,
    log: () => {},
    show,
    buildShow: () => ({ sections: [] }),
    live: false, // LIVE_BOARD=0: прежний режим Эпика 4
    showSeconds: 60, // таймер не должен сработать за время части — проверяем FR-9, не таймер
  });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });

  // FR-9 (Эпик 4): команда add_task + task.added {origin:'manual'} — Показ включён
  // без команды «Покажи задачи».
  journal.append('command.recognized', { action: 'add_task', text: 'Пётр обновит презентацию', phraseT: null });
  journal.append('task.added', { id: 'T1', text: 'задача', owner: '—', due: '—', origin: 'manual' });
  const manualStarted = await waitFor(() => journal.events().some((e) => e.type === 'show.started'));
  check('LIVE_BOARD=0: ручное добавление включает экран (FR-9)', manualStarted && show.state.sharing && show.state.starts === 1);

  // Прежние обновления: второе ручное добавление при идущем Показе — show.started
  // (обновление содержимого через handleShow, как в Эпике 4).
  journal.append('command.recognized', { action: 'add_task', text: 'вторая', phraseT: null });
  journal.append('task.added', { id: 'T2', text: 'вторая', owner: '—', due: '—', origin: 'manual' });
  await waitFor(() => journal.events().filter((e) => e.type === 'show.started').length >= 2);
  check('LIVE_BOARD=0: второе ручное добавление — прежние обновления (show.started)', journal.events().filter((e) => e.type === 'show.started').length === 2);
  check('LIVE_BOARD=0: без перезапуска демонстрации', show.state.starts === 1 && show.state.stops === 0);

  // Подписка автообновления не подписана: авто-события кадр не перерисовывают и
  // show.updated не пишут.
  const drawsBefore = show.state.draws;
  journal.append('highlight.added', { text: 'решили' });
  journal.append('task.extracted', { id: 'T3', text: 'авто', owner: '—', due: '—', origin: 'auto' });
  await delay(80);
  check('LIVE_BOARD=0: автообновления нет — событие кадр не перерисовывает', show.state.draws === drawsBefore);
  check('LIVE_BOARD=0: show.updated не пишется', !journal.events().some((e) => e.type === 'show.updated'));

  await presenter.stop();
  check('LIVE_BOARD=0: выход гасит Показ с причиной exit', journal.events().some((e) => e.type === 'show.stopped' && e.reason === 'exit'));
}

// ── Часть 7: гонка выхода с таймером LIVE_BOARD=0 — stop не затирает новый ────
{
  const dir = newDir();
  const journal = createJournal(dir);
  const show = fakeShow();
  const presenter = createPresenter({
    journal,
    log: () => {},
    show,
    buildShow: () => ({ sections: [] }),
    live: false, // LIVE_BOARD=0
    showSeconds: 1,
  });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
  command(journal);
  await waitFor(() => journal.events().some((e) => e.type === 'show.started'));

  // Таймер истекает, stopShow('timeout') уже вызвал show.stop() и ждёт его
  // (await) — show.stopped ещё не записан. В этот разрыв начинается выход.
  await waitFor(() => show.state.stops === 1, 3000);
  const stopPromise = presenter.stop();
  // Пока выход в очереди, приходит новая команда. Без guards в handleShow она
  // успела бы включиться в разрыв между await show.stop() и stopShow('exit') в
  // stop(): показ ожил бы, а exit нашёл бы экран уже выключенным (show.stopped не
  // записался бы) и остался бы висящий таймер.
  command(journal);
  await stopPromise;

  // Одна запись о погасании — от того, кто застал эфир (в этом interleaving
  // timeout застал его первым и записал себя; exit не дублирует). Причина —
  // timeout или exit: обе честные, важнее «ровно одна».
  const stopped1 = journal.events().filter((e) => e.type === 'show.stopped');
  check('гонка: Показ выключен один раз', stopped1.length === 1);
  check('гонка: команда после stop не показала Показ', !show.state.sharing);
  check(
    'гонка: команда после stop отклонена, не показана',
    journal.events().some(
      (e) =>
        e.type === 'command.rejected' &&
        (e.reason === 'встреча завершена' || e.reason === 'экран только что погас — скажите команду ещё раз'),
    ),
  );
  check('гонка: без show.started от команды после stop', journal.events().filter((e) => e.type === 'show.started').length === 1);
  // Через «таймер» (1 с) нового показа висячего таймера быть не должно:
  // ни второго show.stopped, ни лишних выключений.
  await delay(1300);
  const stops = journal.events().filter((e) => e.type === 'show.stopped');
  check('гонка: show.stopped ровно один (нет лишнего timeout)', stops.length === 1);
  check('гонка: демонстрация не выключалась повторно', show.state.stops === 1);
}

// ── Часть 8: регрессия — событие между последним draw и концом await show.start
// (гоночная проверка liveAction внутри очереди, а не до постановки в очередь) ──
{
  const dir = newDir();
  const journal = createJournal(dir);
  const show = fakeShow();
  const presenter = createPresenter({
    journal,
    log: () => {},
    show,
    buildShow: (state, action) => ({ sections: [], action, tasks: [...state.tasks.values()] }),
    live: true, // Живой экран (умолчание config.LIVE_BOARD)
  });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });

  // Старт демонстрации виснет в DION: show.start() не завершает await, пока кадр
  // уже нарисован (draw отработан), а liveAction ещё не виден подписчику.
  show.blocked = true;
  command(journal);
  const drawn = await waitFor(() => show.state.draws >= 1);
  check('блокированный старт: кадр нарисован, демонстрация ещё не включена', drawn && !show.state.sharing);

  // Событие содержимого приходит ровно в этот разрыв: между последним draw и
  // завершением await show.start. Старый код (liveAction === null до постановки в
  // очередь) событие терял — перерисовки не было вовсе.
  journal.append('task.added', { id: 'T1', text: 'задача в разрыве', owner: '—', due: '—', origin: 'auto' });
  await delay(30); // подписчик успевает поставить перерисовку в очередь (за start)
  show.blocked = false; // DION ответил на клик: старт завершается

  const updated = await waitFor(() => journal.events().some((e) => e.type === 'show.updated'));
  check('событие в разрыве старта перерисовано (show.updated)', updated);
  const upd = journal.events().find((e) => e.type === 'show.updated');
  check('show.updated: событие из разрыва — task.added', upd?.event === 'task.added');
  check(
    'задача из разрыва видна в кадре (перерисовка из свежего состояния)',
    Array.isArray(show.last?.tasks) && show.last.tasks.some((t) => t.id === 'T1'),
  );
  check('без перезапуска демонстрации', show.state.starts === 1 && show.state.stops === 0);
  check('один show.updated на событие из разрыва', journal.events().filter((e) => e.type === 'show.updated').length === 1);

  await presenter.stop();
  check('выход: show.stopped exit', journal.events().some((e) => e.type === 'show.stopped' && e.reason === 'exit'));
}

// ── Часть 9: общий кадр Живого экрана (история 7.2, FR-16) ───────────────────
// Кадры строит настоящий buildShow (без двойника): show_tasks и chronology в
// Живом экране — один общий кадр «Задачи → Хронология → Хайлайты»; пустая
// Хронология — с явным сообщением; «Хронология» отдельный вид не включает.
// Регрессия: LIVE_BOARD=0 — прежние кадры show_tasks и chronology.
{
  const dir = newDir();
  const journal = createJournal(dir);
  const show = fakeShow();
  const presenter = createPresenter({ journal, log: () => {}, show, buildShow, live: true });

  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });

  // Общий кадр пустой встречи: три секции по порядку, пустая Хронология — с
  // явным сообщением (не пустое место).
  const empty = buildShow({ tasks: new Map(), topics: [], highlights: [], goal: '', joinedAt: null, phrases: [] }, 'live_board');
  check('общий кадр: секции по порядку — Задачи, Хронология, Хайлайты',
    empty.sections.map((s) => s.title).join('|') === 'Задачи|Хронология|Хайлайты');
  check('общий кадр: пустая Хронология — явное сообщение',
    empty.sections[1].items.some((i) => /Хронология пока пуста/.test(i.text)));

  // Наполнение: 9 задач, из них 3 закрытые, тема, цель, 2 хайлайта.
  for (const [id, text] of [
    ['T1', 'смета'], ['T2', 'презентация'], ['T3', 'договор'], ['T4', 'отчёт'], ['T5', 'звонок'],
    ['T6', 'смета 2'], ['T7', 'правк'],
  ]) {
    journal.append('task.extracted', { id, text, owner: 'Пётр', due: 'не указан', origin: 'auto' });
  }
  // task.closed закрывает задачи в свёртке по t события (state.mjs); в одну миллисекунду
  // закрытия сливаются с первым — закрываем с шагом 2 мс (закрытые идут в конце списка).
  for (const id of ['T2', 'T3', 'T4']) {
    journal.append('task.closed', { id, source: 'command' });
    await delay(2);
  }
  journal.append('goal.set', { goal: 'договориться о сроках', source: 'start' });
  journal.append('topic.started', { title: 'бюджет' });
  journal.append('highlight.added', { text: 'смету утвердили' });
  journal.append('highlight.added', { text: 'встреча в пятницу' });
  await delay(30);

  // Команда «Покажи задачи» — кадр из общего вида.
  command(journal);
  await waitFor(() => journal.events().some((e) => e.type === 'show.started'));
  const frame = show.last;
  const titles = (frame?.sections ?? []).map((s) => s.title);
  check('общий кадр: show_tasks строит Задачи/Хронология/Хайлайты', titles.join('|') === 'Задачи|Хронология|Хайлайты');
  const taskSec = (frame?.sections ?? []).find((s) => s.title === 'Задачи');
  const items = taskSec?.items ?? [];
  check('общий кадр: все 7 задач в секции (4 + 3)', items.length === 7);
  const openItems = items.filter((i) => !i.meta.includes('выполнено'));
  const closedItems = items.filter((i) => i.meta.includes('выполнено'));
  check('общий кадр: открытые выше закрытых',
    items.indexOf(openItems[0]) < items.indexOf(closedItems[0])
      && items.slice(0, 4).every((i) => !i.meta.includes('выполнено')));
  check('общий кадр: закрытые с прежними полями (ответственный, срок, тип)',
    closedItems.length === 3 && closedItems.every((i) => /Пётр/.test(i.meta) && /не указан/.test(i.meta) && /авто/.test(i.meta)));
  check('общий кадр: нумерация закрытых продолжает открытые', closedItems[0]?.text.startsWith('5.'));
  const chrono = (frame?.sections ?? []).find((s) => s.title === 'Хронология');
  check('общий кадр: Хронология непустая — цель, тема, выполненные',
    chrono.items.some((i) => /Цель: договориться/.test(i.text))
      && chrono.items.some((i) => /Тема: бюджет/.test(i.text))
      && chrono.items.filter((i) => /^Выполнено:/.test(i.text)).length === 3
      && !chrono.items.some((i) => /Хронология пока пуста/.test(i.text)));
  const hl = (frame?.sections ?? []).find((s) => s.title === 'Хайлайты');
  check('общий кадр: Хайлайты — 2 шт.', hl.items.filter((i) => i.text.startsWith('•')).length === 2);

  // Команда «Хронология» при Живом экране: кадр остаётся общим (тот же
  // buildShow), демонстрация не перезапускается.
  const drawsBefore = show.state.draws;
  journal.append('command.recognized', { action: 'chronology', text: 'хронология', phraseT: null });
  await waitFor(() => journal.events().filter((e) => e.type === 'show.started').length >= 2);
  check('общий кадр: «Хронология» — тот же общий кадр',
    (show.last?.sections ?? []).map((s) => s.title).join('|') === 'Задачи|Хронология|Хайлайты');
  check('общий кадр: «Хронология» без перезапуска демонстрации', show.state.starts === 1 && show.state.stops === 0);
  check('общий кадр: «Хронология» перерисовала кадр', show.state.draws > drawsBefore);

  // Событие содержимого перерисовывает общий кадр (не прежний show_tasks).
  journal.append('highlight.added', { text: 'назначили ответственного' });
  await waitFor(() => journal.events().some((e) => e.type === 'show.updated'));
  check('общий кадр: событие содержимого перерисовало общий кадр',
    (show.last?.sections ?? []).map((s) => s.title).join('|') === 'Задачи|Хронология|Хайлайты');

  await presenter.stop();

  // Регрессия LIVE_BOARD=0: прежние кадры не изменились (Эпик 4).
  const legacyTasks = buildShow({
    tasks: new Map([
      ['T1', { id: 'T1', text: 'смета', owner: 'Пётр', due: 'не указан', origin: 'auto', closedAt: null }],
      ['T2', { id: 'T2', text: 'отчёт', owner: 'Анна', due: 'не указан', origin: 'manual', closedAt: Date.now() }],
    ]),
    topics: [],
    highlights: [{ t: Date.now(), text: 'решили' }],
    goal: 'цель',
    joinedAt: null,
    phrases: [],
  }, 'show_tasks');
  check('LIVE_BOARD=0: show_tasks — прежние две секции (Задачи, Highlights)',
    legacyTasks.sections.map((s) => s.title).join('|') === 'Задачи|Highlights');
  const legacyChrono = buildShow({ tasks: new Map(), topics: [{ t: Date.now(), title: 'тема' }], highlights: [], goal: 'цель', joinedAt: null, phrases: [] }, 'chronology');
  check('LIVE_BOARD=0: chronology — прежние три секции (Цель, Темы, Highlights)',
    legacyChrono.sections.map((s) => s.title).join('|') === 'Цель|Темы|Highlights');
}

console.log(`\n${pass} ок, ${fail} провалено`);
process.exit(fail ? 1 : 0);
