// Показатель (src/presenter.mjs): подписан на command.recognized с show_tasks и
// chronology (история 4.1, FR-12) и на task.added {origin:'manual'} (история 3.2, FR-9).
// Содержимое строит buildShow из свёртки журнала,
// рисует и включает демонстрацию через show из installShow; держит Показ 30 с.
// Новая Команда при чужой демонстрации меняет содержимое без перезапуска (FR-12);
// при занятом экране ответ ждёт до 60 с (show.deferred), затем command.rejected (FR-13).
// Знает только про src/lib (AD-3): show и buildShow передаёт listen.mjs.
// Команды обрабатываются по одной; новая команда, пришедшая во время ожидания чужой
// демонстрации, заменяет ожидающую. Остановка по таймеру 30 с идёт через ту же очередь.
// Ошибки не роняют обработчик — только лог.
// silent (вторая защита после activator): в тихом режиме подписчики ничего не показывают.
import { reduce } from './lib/state.mjs';

const SHOW_SECONDS = 30; // сколько секунд держать Показ (FR-12)
const DEFER_SECONDS = 60; // сколько секунд ждать освобождения экрана (FR-13)
const DEFER_POLL_MS = 1000; // как часто проверять экран при ожидании

// Имя файла кадра Показа: NN — порядковый номер Показа во встрече (по числу
// show.started в журнале + 1), action — show_tasks или chronology.
function snapshotName(journal, action) {
  const n = journal.events().filter((e) => e.type === 'show.started').length + 1;
  return `show-${String(n).padStart(2, '0')}-${action}.png`;
}

export function createPresenter({ journal, log, show, buildShow, silent = false }) {
  let stopped = false; // выход: обработку и таймеры больше не заводим
  let queue = Promise.resolve(); // очередь: команды и остановки обрабатываются по одной
  let pending = null; // команда, ждущая освобождения чужого экрана
  let showTimer = null; // таймер 30 с текущего Показа
  let manualCommand = null; // последняя command.recognized с add_task (её phraseT для FR-9)

  journal.subscribe('command.recognized', (ev) => {
    if (ev.action === 'add_task') {
      // FR-9: запоминаем команду ручной задачи — её phraseT и source нужны подписке на task.added.
      manualCommand = { phraseT: ev.phraseT ?? null, source: ev.source };
      return;
    }
    if (ev.action !== 'show_tasks' && ev.action !== 'chronology') return;
    if (stopped || silent) return;
    // Ожидание чужой демонстрации: новая команда заменяет ожидающую (старая не обрабатывается).
    if (pending) {
      log(`команда «${ev.action}» заменяет ожидающую «${pending.action}»`);
      // Вытесненная команда отклоняется с её исходным текстом из command.recognized
      // (source — если команда пришла из чата).
      journal.append('command.rejected', {
        text: pending.text,
        reason: 'заменена следующей командой',
        phraseT: pending.phraseT,
        ...(pending.source === 'chat' ? { source: 'chat' } : {}),
      });
      pending.replaced = true; // ожидание поймёт, что его вытеснили, и не будет отклонять команду второй раз
      pending.finish('replaced'); // завершение как при опросе: очищает интервал, снимает pending, резолвит один раз
    }
    queue = queue.then(() => handleShow(ev)).catch((err) => {
      // Очередь не должна вставать из-за неожиданной ошибки.
      log(`ошибка обработки команды Показа: ${err.message}`);
    });
  });

  // FR-9: ручная задача добавлена — показать Список задач: Показ идёт — перерисовать,
  // иначе включить. phraseT — из последней команды add_task, если она была; иначе null.
  journal.subscribe('task.added', (ev) => {
    if (ev.origin !== 'manual') return;
    if (stopped || silent) return;
    const phraseT = manualCommand ? manualCommand.phraseT : null;
    queue = queue.then(() => handleShow({ action: 'show_tasks', phraseT, text: '' })).catch((err) => {
      log(`ошибка обработки Показа задач (FR-9): ${err.message}`);
    });
  });

  // Задержка от конца фразы с командой до Показа (NFR-2): фраза ищется в состоянии по
  // phraseT; нет фразы или конца — null.
  function latencyFrom(phraseT) {
    const state = reduce(journal.events());
    const phrase = state.phrases.find((p) => p.t === phraseT);
    return phrase && Number.isFinite(phrase.end) ? Date.now() - phrase.end : null;
  }

  function startShowTimer() {
    if (showTimer !== null) clearTimeout(showTimer);
    showTimer = setTimeout(() => {
      showTimer = null;
      // Остановка — через ту же очередь, что и команды: новая команда не вклинится
      // между кликом остановки и его завершением.
      queue = queue.then(() => stopShow('timeout')).catch((err) => {
        log(`ошибка остановки Показа по таймеру: ${err.message}`);
      });
    }, SHOW_SECONDS * 1000);
  }

  // Выключить Показ и записать причину (timeout — по таймеру 30 с, exit — при выходе).
  // show.stopped пишется только когда демонстрация действительно выключена.
  async function stopShow(reason) {
    if (showTimer !== null) {
      clearTimeout(showTimer);
      showTimer = null;
    }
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
  }

  // Кадры Показа: сохранить текущий кадр canvas и вернуть поле file для show.started
  // (сохранение до append — имя файла попадает в событие). Ошибка — лог и без file.
  async function snapshotField(action) {
    const file = await show.saveSnapshot(snapshotName(journal, action));
    if (file) log(`кадр сохранён: ${file}`);
    return file ? { file } : {};
  }

  // Одна команда Показа: нарисовать содержимое и включить демонстрацию (или
  // перерисовать уже идущую).
  async function handleShow(ev) {
    const action = ev.action;
    const phraseT = ev.phraseT ?? null;
    const text = ev.text ?? '';
    // source команды (chat) — отказы ниже пишем её в command.rejected: chatter (FR-11)
    // отвечает в чат только на отказы чатовых команд.
    const source = ev.source;

    // (a) содержимое из текущего состояния (AD-11)
    const content = buildShow(reduce(journal.events()), action);
    await show.draw(content);

    // (b) наш Показ уже идёт — только перерисовка, без перезапуска демонстрации (FR-12)
    if (await show.isSharing()) {
      const snap = await snapshotField(action);
      journal.append('show.started', { action, phraseT, latencyMs: latencyFrom(phraseT), ...snap });
      startShowTimer(); // перезапускаем таймер 30 с
      log(`Показ обновлён: ${action}`);
      return;
    }

    // (c) экран занят другим участником — ответ ждёт до 60 с (FR-13).
    // Проверяем занятость и записываем show.deferred в один момент: если экран
    // освободится между проверками, ждущая команда всё равно успеет его занять.
    let busy = await show.isOtherSharing();
    if (busy) {
      journal.append('show.deferred', { action, phraseT });
      log(`Показ отложен: ${action} — экран занят другим участником, жду до ${DEFER_SECONDS} с`);
      const freed = await new Promise((resolve) => {
        // entry.action — действие ожидающей команды: по нему замена узнаёт, что ожидание живо;
        // entry.text и entry.phraseT — исходные текст и фраза для отклонения при вытеснении;
        // entry.replaced — выставлен заменой: отклонение уже записано, второе не нужно.
        const entry = { resolve, action, text, phraseT, source, done: false, replaced: false };
        // entry.finish — то же завершение, что и внутри опроса: очищает интервал и снимает pending.
        const deadline = Date.now() + DEFER_SECONDS * 1000;
        let timer = null;
        // Завершение ожидания: снять с pending только своё ожидание (чужое не трогать).
        const finish = (value) => {
          if (entry.done) return; // не резолвить дважды (замена + опрос в один момент)
          entry.done = true;
          clearInterval(timer);
          if (pending === entry) pending = null;
          resolve(value);
        };
        entry.finish = finish; // подписчику при вытеснении: finish очищает интервал, а не только резолвит
        pending = entry;
        timer = setInterval(() => {
          if (stopped || pending !== entry) {
            finish(false); // команда заменена или выход — обработка завершится без действий
            return;
          }
          if (Date.now() >= deadline) {
            finish(false);
            return;
          }
          show.isOtherSharing()
            .then((still) => {
              if (pending !== entry || entry.done) return; // команда заменена во время проверки
              if (!still || stopped) {
                finish(true);
                return;
              }
              busy = still;
            })
            .catch(() => {}); // ошибка проверки — дождёмся следующего опроса
        }, DEFER_POLL_MS);
      });
      if (freed === 'replaced') return; // команда вытеснена новой — отказ «заменена следующей командой» уже записан
      if (!freed) {
        // Экран занят и 60 с не освобождался — отклоняем (FR-13). Если ожидание снял
        // stop() (выход) — отклонять нечего; вытеснение ожидающей команды отклоняет
        // старую команду здесь, а новая обрабатывается отдельно.
        if (!stopped) {
          journal.append('command.rejected', {
            text,
            reason: 'экран занят другим участником',
            phraseT,
            ...(source === 'chat' ? { source } : {}),
          });
          log(`команда отклонена: экран занят другим участником (${action})`);
        }
        return;
      }
    }

    // (d) включить демонстрацию; перед включением перерисовать — данные могли
    // обновиться за время ожидания
    const fresh = buildShow(reduce(journal.events()), action);
    await show.draw(fresh);
    if (await show.start()) {
      const snap = await snapshotField(action);
      journal.append('show.started', { action, phraseT, latencyMs: latencyFrom(phraseT), ...snap });
      startShowTimer();
      log(`Показ включён: ${action}`);
    } else {
      journal.append('command.rejected', {
        text: '',
        reason: 'не удалось включить демонстрацию',
        phraseT,
        ...(source === 'chat' ? { source } : {}),
      });
      log(`команда отклонена: не удалось включить демонстрацию (${action})`);
    }
  }

  return {
    // Выход: отменить таймеры и ожидание; идущий Показ выключить с причиной exit
    // и дождаться остановки демонстрации (через общую очередь, после всех обработок).
    async stop() {
      stopped = true;
      if (pending) {
        pending.resolve(); // ждущая обработка завершится, не доходя до действий
        pending = null;
      }
      if (showTimer !== null) {
        clearTimeout(showTimer);
        showTimer = null;
      }
      queue = queue
        .then(async () => {
          try {
            if (await show.isSharing()) await stopShow('exit');
          } catch (err) {
            log(`ошибка при остановке Показа: ${err.message}`);
          }
        })
        .catch(() => {});
      await queue;
    },
  };
}
