// Показатель (src/presenter.mjs): подписан на command.recognized с show_tasks и
// chronology (история 4.1, FR-12); в режиме LIVE_BOARD=0 подписан и на
// task.added {origin:'manual'} (история 3.2, FR-9 — только там он включает экран).
// Содержимое строит buildShow из свёртки журнала,
// рисует и включает демонстрацию через show из installShow.
// Живой экран (история 7.1, FR-16, решение Организатора §9): в эфир Ассистент
// выходит только по Команде «Покажи задачи» или «Хронология» — ручное добавление
// задачи экран не включает. Дальше Показ не гаснет: live=true (по умолчанию,
// LIVE_BOARD=1) таймера нет, Показ остаётся до конца Встречи; выход выключает его
// с причиной exit (show.stopped). Любое событие содержимого
// (task.*, highlight.added, topic.started, goal.set) перерисовывает кадр, если он
// уже в эфире, — новых Команд не нужно; задержка пишется в show.updated
// {event, latencyMs} (NFR-7, порог 3 с). Ручное добавление до первого выхода в
// эфир FR-9 не теряет: кадр к первому show.started строится из свёртки журнала,
// задача в нём есть; после запуска оно обновляет кадр один раз как событие
// содержимого (show.updated), без show.started и без замены текущего вида.
// Флаг LIVE_BOARD=0 (live=false) возвращает поведение Эпика 4: Показ держится
// showSeconds (30 с) и гаснет по таймеру; ручное добавление по-прежнему включает
// экран (FR-9), подписки автообновления нет — только прежние обновления.
// Общий кадр (история 7.2, FR-16): в Живом экране show_tasks и chronology — один
// и тот же кадр (buildShow 'live_board': Задачи, Хронология, Хайлайты). Команда
// «Хронология» отдельный вид не включает, только возвращает экран (7.3); кадр в
// журнале показывается под прежним действием команды, общий кадр выбирается по
// флагу live. В LIVE_BOARD=0 прежние виды show_tasks/chronology не изменились.
// Команда при занятом экране отклоняется немедленно, без ожидания (история 7.4,
// FR-13): ожидание до 60 с и событие show.deferred сняты решением Организатора
// от 19.11.2026. Причина отказа — «показывает <имя>», где имя даёт presenterName
// (имена DION не отдаёт — тогда безымянная формулировка); чат строит сообщение
// по причине (chatter, FR-11/FR-13).
// Знает только про src/lib (AD-3): show и buildShow передаёт listen.mjs.
// Команды и перерисовки обрабатываются по одной; очередь — промисы.
// Ошибки не роняют обработчик — только лог.
// silent (вторая защита после activator): в тихом режиме подписчики ничего не показывают.
import { reduce } from './lib/state.mjs';

const SHOW_SECONDS = 30; // сколько секунд держать Показ в режиме LIVE_BOARD=0 (Эпик 4)

// События, содержимое которых выводит кадр (FR-16): любое из них перерисовывает
// Живой экран и пишется в show.updated.
const CONTENT_EVENTS = [
  'task.extracted',
  'task.updated',
  'task.added',
  'task.closed',
  'highlight.added',
  'topic.started',
  'goal.set',
];

// Имя файла кадра Показа: NN — порядковый номер Показа во встрече (по числу
// show.started в журнале + 1), action — show_tasks или chronology.
function snapshotName(journal, action) {
  const n = journal.events().filter((e) => e.type === 'show.started').length + 1;
  return `show-${String(n).padStart(2, '0')}-${action}.png`;
}

export function createPresenter({
  journal,
  log,
  show,
  buildShow,
  presenterName = null,
  // true (по умолчанию, LIVE_BOARD=1): Живой экран без таймера и с автообновлением;
  // false (LIVE_BOARD=0): прежний режим Эпика 4 (история 4.1, FR-12) — Показ
  // держится showSeconds и гаснет, автообновления нет, FR-9 включает экран.
  live = true,
  showSeconds = SHOW_SECONDS,
  silent = false,
}) {
  let stopped = false; // выход начался: обработку не продолжаем, новые таймеры не заводим
  let queue = Promise.resolve(); // очередь: команды, перерисовки и остановки обрабатываются по одной
  let showTimer = null; // таймер 30 с текущего Показа (только режим LIVE_BOARD=0)
  let manualCommand = null; // последняя command.recognized с add_task (её phraseT для FR-9)
  let liveAction = null; // команда Показа в эфире (show_tasks | chronology), null — эфира нет
  let stopping = false; // показ гаснет СЕЙЧАС: show.stop() сделан или идёт, show.stopped ещё не записан
  let stopReason = null; // причина гаснущей остановки ('timeout' | 'exit'); null — остановки нет

  journal.subscribe('command.recognized', (ev) => {
    if (ev.action === 'add_task') {
      // FR-9: запоминаем команду ручной задачи — её phraseT и source нужны подписчику на task.added.
      manualCommand = { phraseT: ev.phraseT ?? null, source: ev.source };
      return;
    }
    if (ev.action !== 'show_tasks' && ev.action !== 'chronology') return;
    if (silent) return;
    // В разрыве остановки (stop() уже начался или stopShow awaits-ит show.stop(),
    // а show.stopped ещё не записан) команду в очередь не ставим: выход ждёт
    // хвост очереди до своего шага и ждал бы этот показ. Отказываем сразу; кто
    // пришёл раньше остановки — отклонит handleShow внутри очереди.
    if (stopped || stopping) {
      journal.append('command.rejected', {
        text: ev.text ?? '',
        reason: stopped ? 'встреча завершена' : 'экран только что погас — скажите команду ещё раз',
        phraseT: ev.phraseT ?? null,
        ...(ev.source === 'chat' ? { source: ev.source } : {}),
      });
      return;
    }
    queue = queue.then(() => handleShow(ev)).catch((err) => {
      // Очередь не должна вставать из-за неожиданной ошибки.
      log(`ошибка обработки команды Показа: ${err.message}`);
    });
  });

  // FR-9 (история 3.2): только LIVE_BOARD=0. Ручная задача добавлена — показать
  // Список задач: Показ идёт — перерисовать, иначе включить. phraseT — из последней
  // команды add_task, если она была; иначе null. В Живом экране (!live) подписки
  // нет: экран включает только Команда (FR-16, решение Организатора §9), а после
  // запуска ручное добавление обновляет кадр через CONTENT_EVENTS как событие.
  if (!live) {
    journal.subscribe('task.added', (ev) => {
      if (ev.origin !== 'manual') return;
      if (stopped || silent) return;
      const phraseT = manualCommand ? manualCommand.phraseT : null;
      queue = queue.then(() => handleShow({ action: 'show_tasks', phraseT, text: '' })).catch((err) => {
        log(`ошибка обработки Показа задач (FR-9): ${err.message}`);
      });
    });
  }

  // FR-16 (история 7.1): событие содержимого при идущем Показе перерисовывает кадр
  // сам, без новой Команды — в том числе task.added {origin:'manual'}: после запуска
  // ручное добавление обновляет кадр ровно один раз (show.updated), без show.started
  // и без замены вида (подписчика task.added выше в Живом экране нет).
  // Проверка «в эфире» (liveAction) — ВНУТРИ очереди, а не до постановки: событие,
  // пришедшее между последним draw и завершением await show.start() в handleShow,
  // становится перерисовкой (кадр из свежего состояния), а не теряется; события до
  // первого запуска в очереди не теряются — к запуску кадр строится из свёртки
  // журнала (handleShow). Очередь общая с командами: перерисовка не вклинится между
  // кликами команды. Только Живой экран (!live): в LIVE_BOARD=0 подписки нет —
  // прежние обновления делает обработчик task.added выше (FR-9), автообновления
  // Эпик 4 не знал.
  if (live) {
    journal.subscribe(CONTENT_EVENTS, (ev) => {
      if (stopped || silent) return;
      const kind = ev.type;
      const eventT = ev.t;
      queue = queue.then(() => {
        // liveAction читаем здесь, в очереди: к этому моменту все стоявшие раньше
        // обработчики (в том числе handleShow с его await show.start()) отработаны.
        if (liveAction === null) return;
        return handleRefresh(kind, eventT);
      }).catch((err) => {
        log(`ошибка перерисовки Живого экрана: ${err.message}`);
      });
    });
  }

  // Задержка от конца фразы с командой до Показа (NFR-2): фраза ищется в состоянии по
  // phraseT; нет фразы или конца — null.
  function latencyFrom(phraseT) {
    const state = reduce(journal.events());
    const phrase = state.phrases.find((p) => p.t === phraseT);
    return phrase && Number.isFinite(phrase.end) ? Date.now() - phrase.end : null;
  }

  // Таймер 30 с заводится только в режиме LIVE_BOARD=0 (!live): Показ гаснет по
  // таймеру, как в Эпике 4. В Живом экране Показ не гаснет вовсе. При гонке с
  // выходом (stop() уже начался) новый таймер не заводим: иначе висящий таймер
  // позже выключил бы уже новый Показ — stopShow при выходе снимает таймер, а
  // startShowTimer после начала выхода нового не ставит. Показ до конца Встречи
  // держит не таймер, а live.
  // Таймер гасит Показ сам, в обработчике setTimeout, а не через очередь: в
  // очереди он встал бы ПОСЛЕ команд, вклинившихся в разрыв await show.stop(),
  // и такие команды вернули бы в эфир уже выключенный экран.
  function startShowTimer() {
    if (showTimer !== null) clearTimeout(showTimer);
    showTimer = null;
    if (!live && !stopped) {
      showTimer = setTimeout(() => {
        showTimer = null;
        // В разрыве остановки (своей или выхода) не гасим: экран уже гаснет,
        // второй show.stop() и второй show.stopped были бы ложью.
        if (stopping) return;
        stopShow('timeout');
      }, showSeconds * 1000);
    }
    // Старт в разрыв остановки: обработчик команды включил показ (liveAction
    // уже выставлен), а очередь допишет show.stopped от гаснувшей остановки —
    // эфир не должен пережить её. Гасим сразу, не возвращая управления: если
    // гасит выход, запись сделает exit; если timeout, а наша запись ещё не
    // написана (остановка awaits-ит show.stop()) — дописываем её сами.
    if (stopping) {
      if (stopped) return stopShow('exit');
      if (stopReason === null) return stopShow('timeout');
    }
  }

  // Выключить Показ и записать причину (timeout — по таймеру 30 с, exit — при выходе).
  // Показ узнаём по liveAction/stopping, а не по show.isSharing(): в гонке с
  // таймером show.stop() уже завершён, а show.stopped ещё не записан — isSharing
  // дал бы false. Показ гасится ОДИН раз: кто застал liveAction — тот делает
  // show.stop() и пишет show.stopped; второй (выход в разрыве таймера или
  // наоборот) не трогает демонстрацию и не дублирует запись — её сделает тот,
  // кто застал эфир. Выход при этом не может уйти, не погасив эфир: если его
  // застал незаписанный timeout, exit ждёт его запись (показ уже выключен,
  // ждём только journal.append из микротаска) и завершает выход.
  async function stopShow(reason) {
    if (showTimer !== null) {
      clearTimeout(showTimer);
      showTimer = null;
    }
    if (stopping) {
      // Остановка другой стороны в процессе (её show.stop() сделан или идёт).
      // Свою попытку не начинаем. Для выхода ждём только незаписанную строку
      // timeout (append идёт синхронно после await, это микротаск), но не
      // чужой show.stop() — показ уже выключен, ждать клика DION незачем.
      if (reason === 'exit' && stopReason === 'timeout') {
        for (let i = 0; i < 200 && stopReason === 'timeout'; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        if (stopReason === 'timeout') log('остановка по таймеру не записалась — exit пишет сам');
        else log('Показ уже погас по таймеру — exit не дублирует');
      } else {
        log(`Показ уже гаснет (${stopReason ?? reason}) — ${reason} не дублирует`);
      }
      return;
    }
    if (liveAction === null) return; // эфира нет — гасить нечего
    liveAction = null;
    stopping = true;
    stopReason = reason;
    let ok = false;
    try {
      ok = await show.stop();
    } catch (err) {
      log(`show.stop: ${err.message}`);
    }
    if (ok) {
      journal.append('show.stopped', { reason });
      log(`Показ выключен (${reason})`);
    } else {
      log('Показ не выключился');
    }
    stopping = false;
    stopReason = null;
  }

  // Кадры Показа: сохранить текущий кадр canvas и вернуть поле file для show.started
  // (сохранение до append — имя файла попадает в событие). Ошибка — лог и без file.
  async function snapshotField(action) {
    const file = await show.saveSnapshot(snapshotName(journal, action));
    if (file) log(`кадр сохранён: ${file}`);
    return file ? { file } : {};
  }

  // Причина отказа «экран занят» (FR-13, история 7.4): «показывает <имя>», если DION
  // отдаёт имя показывающего (presenterName), иначе безымянная формулировка.
  // Ошибка имени не откладывает отказ: безымянная причина.
  async function busyReason() {
    let name = null;
    if (presenterName) {
      try {
        name = (await presenterName()) ?? null;
      } catch (err) {
        log(`presenterName: ${err.message}`);
      }
    }
    return name ? `показывает ${name}` : 'участник показывает свой экран';
  }

  // Кадр для команды: в Живом экране — общий (история 7.2), в LIVE_BOARD=0 —
  // прежний вид по команде (Эпик 4).
  function frameAction(commandAction) {
    return live ? 'live_board' : commandAction;
  }

  // Одна команда Показа: нарисовать содержимое и включить демонстрацию (или
  // перерисовать уже идущую).
  async function handleShow(ev) {
    // В разрыве остановки (команда встала в очередь до stop()/таймера и
    // обрабатывается, пока остановка уже идёт или ждёт своей очереди): показ не
    // включаем — он ожил бы после гашения, и show.stopped не соответствовал бы
    // эфиру. В журнале — отказ.
    if (stopped || stopping) {
      journal.append('command.rejected', {
        text: ev.text ?? '',
        reason: stopped ? 'встреча завершена' : 'экран только что погас — скажите команду ещё раз',
        phraseT: ev.phraseT ?? null,
        ...(ev.source === 'chat' ? { source: ev.source } : {}),
      });
      return;
    }
    const action = ev.action;
    const phraseT = ev.phraseT ?? null;
    const text = ev.text ?? '';
    // source команды (chat) — отказы ниже пишем её в command.rejected: chatter (FR-11)
    // отвечает в чат на отказ любой команды, а source различает её в журнале.
    const source = ev.source;

    // (a) содержимое из текущего состояния (AD-11); кадр — общий в Живом экране
    const frame = frameAction(action);
    const content = buildShow(reduce(journal.events()), frame);
    await show.draw(content);

    // (b) наш Показ уже идёт — только перерисовка, без перезапуска демонстрации (FR-12)
    if (await show.isSharing()) {
      liveAction = action;
      const snap = await snapshotField(action);
      journal.append('show.started', { action, phraseT, latencyMs: latencyFrom(phraseT), ...snap });
      startShowTimer(); // в LIVE_BOARD=0 перезапускаем таймер 30 с; в Живом экране таймера нет
      log(`Показ обновлён: ${action}`);
      return;
    }

    // (c) экран занят другим участником — отказ немедленно, без ожидания (FR-13).
    // Ожидание до 60 с и show.deferred сняты (история 7.4); попытку запуска не делаем.
    if (await show.isOtherSharing()) {
      if (stopped) return; // выход начался, пока рисовали кадр, — отклонять нечего
      const reason = await busyReason();
      journal.append('command.rejected', {
        text,
        reason,
        phraseT,
        ...(source === 'chat' ? { source } : {}),
      });
      log(`команда отклонена: ${reason} (${action})`);
      return;
    }

    // (d) включить демонстрацию; перед включением перерисовать — данные могли
    // обновиться, пока проверяли экран
    const fresh = buildShow(reduce(journal.events()), frame);
    await show.draw(fresh);
    // show.start возвращает только булево (Q-3); код этапа отказа приходит
    // отдельным вызовом onFailure. Двойник или старый show может вызвать
    // onFailure без кода — тогда stage не пишется.
    let stage = null;
    const started = await show.start((code) => { stage = code; });
    if (started) {
      liveAction = action;
      const snap = await snapshotField(action);
      journal.append('show.started', { action, phraseT, latencyMs: latencyFrom(phraseT), ...snap });
      startShowTimer();
      log(`Показ включён: ${action}`);
    } else {
      // Код этапа отказа от show.start (Q-3): стабильный short code в отдельном
      // поле stage (no_button | click_failed | no_confirm | error); текст reason
      // не меняется — чат и Протокол прежние. Отказ без кода (falsy stage)
      // пишет отказ без поля stage.
      journal.append('command.rejected', {
        text,
        reason: 'не удалось включить демонстрацию',
        ...(stage ? { stage } : {}),
        phraseT,
        ...(source === 'chat' ? { source } : {}),
      });
      log(`команда отклонена: не удалось включить демонстрацию (${action}${stage ? `, этап ${stage}` : ''})`);
    }
  }

  // Перерисовка Живого экрана по событию содержимого (FR-16, история 7.1): кадр
  // меняется сам, демонстрация не перезапускается. Задержка от t события до
  // перерисовки — в show.updated (NFR-7). Кадр не сохраняем: файл пишется на Показ
  // по Команде, перерисовок за встречу бывает много.
  async function handleRefresh(kind, eventT) {
    const frame = frameAction(liveAction); // общий кадр Живого экрана (история 7.2)
    if (await show.isOtherSharing()) return; // чужая демонстрация: кадр обновляем молча, кликов нет
    if (!(await show.isSharing())) return; // таймер LIVE_BOARD=0 погасил Показ между событиями
    const content = buildShow(reduce(journal.events()), frame);
    await show.draw(content);
    const latencyMs = Date.now() - eventT;
    journal.append('show.updated', { event: kind, latencyMs });
    if (latencyMs > 3000) log(`перерисовка Живого экрана дольше 3 с: ${kind} (${latencyMs} мс)`);
    else log(`Живой экран обновлён: ${kind} (${latencyMs} мс)`);
  }

  return {
    // Выход: отменить таймер; идущий Показ выключить с причиной exit
    // и дождаться остановки демонстрации (через общую очередь, после всех обработок).
    async stop() {
      stopped = true;
      if (showTimer !== null) {
        clearTimeout(showTimer);
        showTimer = null;
      }
      // Команду, пришедшую после выхода, отклоняет подписка (она не встанет в
      // очередь — выход ждал бы её хвост); вставленную до выхода отклоняет
      // handleShow по тому же флагу: показ после начала выхода не нужен.
      // Эфир узнаёт stopShow по liveAction/stopping: в гонке с таймером
      // show.stop() уже завершён, а show.stopped ещё не записан.
      queue = queue.then(() => stopShow('exit')).catch((err) => {
        log(`ошибка при остановке Показа: ${err.message}`);
      });
      await queue;
    },
  };
}
