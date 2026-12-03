// Браузер (src/browser.mjs): вход гостем в DION, скриншоты шагов, выход.
// Звук встречи на диск не пишется (AD-7, FR-15): ни webm, ни levels.json.
// Подмена userAgent обязательна: DION отклоняет HeadlessChrome как неподдерживаемый браузер.
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

// Ошибка неудачного входа (нет входящего аудио) — listen.mjs даёт код выхода 2.
export class JoinFailed extends Error {}

// Тишина 1 с, 48 кГц моно — «виртуальный микрофон» (не звук встречи, пишется в /tmp).
function silenceWav(path) {
  const sr = 48000, n = sr;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  writeFileSync(path, buf);
}

// Вход гостем: возвращает {browser, context, page, shot, onGone} или кидает JoinFailed.
// log — функция (msg) => void для логов модуля.
// opts.fakeAudioPath — WAV для «виртуального микрофона» вместо тишины (говорун, история 1.3).
export async function joinMeeting(config, log, opts = {}) {
  const fakeAudioPath = opts.fakeAudioPath || '/tmp/silence.wav';
  if (!opts.fakeAudioPath) silenceWav('/tmp/silence.wav');

  // Скриншоты шагов — в каталог встречи, шаблон NN-имя.png.
  let step = 0;
  async function shot(page, name) {
    const file = `${config.meetingDir}/${String(++step).padStart(2, '0')}-${name}.png`;
    await page.screenshot({ path: file }).catch(() => {});
    log(`скриншот ${file}`);
  }

  // Одна попытка входа с нуля: новый браузер, goto, цикл попыток входа.
  // Кидает JoinFailed (не вошли) или любую другую ошибку (упала страница/браузер).
  // last — ссылка на {browser, page} текущей попытки: наружу они не возвращаются,
  // но по ним закрывается браузер и снимается скриншот после падения.
  const LAUNCH_TIMEOUT_MS = 60000; // таймауты запуска браузера, контекста и перехода
  let last;
  async function attemptJoin() {
    const browser = await chromium.launch({
      headless: true,
      timeout: LAUNCH_TIMEOUT_MS,
      // по умолчанию Playwright сам закрывает браузер по SIGTERM — тогда shutdown
      // не успевает отправить итог в чат, выключить Показ и выйти из комнаты;
      // браузер закрывает только наш shutdown (leaveMeeting)
      handleSIGTERM: false,
      handleSIGINT: false,
      handleSIGHUP: false,
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        `--use-file-for-fake-audio-capture=${fakeAudioPath}`,
        '--autoplay-policy=no-user-gesture-required',
      ],
    });
    last = { browser, page: null };
    const context = await browser.newContext({
      locale: 'ru-RU',
      // dion отказывает «HeadlessChrome» как неподдерживаемому браузеру — не удалять!
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      viewport: { width: 1440, height: 900 },
      permissions: ['microphone', 'camera'],
    }, { timeout: LAUNCH_TIMEOUT_MS });
    const page = await context.newPage();
    last.page = page;
    page.on('console', (m) => { if (/error/i.test(m.type())) log(`[page] ${m.text().slice(0, 200)}`); });

    // Ошибка перехода (в т.ч. таймаут) — повод для второй попытки, как падение страницы,
    // поэтому ошибка уходит наружу как есть; браузер закрывает вызывающий.
    await page.goto(config.ROOM_URL, { waitUntil: 'domcontentloaded', timeout: LAUNCH_TIMEOUT_MS });
    await shot(page, 'opened');

    // Гостевой вход: заполняем видимые текстовые поля именем и жмём кнопку входа.
    for (let attempt = 0; attempt < 6; attempt++) {
      // Контекст страницы мог смениться при переходе DION — evaluate тогда кидает;
      // считаем «не вошли» и продолжаем попытки.
      let joined = false;
      try {
        joined = await page.evaluate(() =>
          [...document.querySelectorAll('audio')].some((a) => a.srcObject && a.srcObject.getAudioTracks().length));
      } catch {
        joined = false;
      }
      if (joined) break;
      const inputs = page.locator('input[type="text"]:visible, input:not([type]):visible');
      for (let i = 0; i < await inputs.count(); i++) {
        const el = inputs.nth(i);
        if (!(await el.inputValue())) await el.fill(config.GUEST_NAME).catch(() => {});
      }
      const btn = page.getByRole('button', { name: /войти|присоединиться|продолжить|как гость|гост/i }).first();
      if (await btn.count()) {
        log(`нажимаю: ${(await btn.innerText().catch(() => '?')).trim()}`);
        await btn.click().catch((e) => log(`клик не удался ${e.message}`));
      } else {
        log('кнопка входа не найдена');
      }
      await page.waitForTimeout(5000);
      await shot(page, `join-${attempt}`);
    }

    // Успех входа — появился <audio> с аудиодорожками в srcObject.
    const started = await page.evaluate(() =>
      [...document.querySelectorAll('audio')].some((a) => a.srcObject && a.srcObject.getAudioTracks().length));
    if (!started) {
      await shot(page, 'failed');
      // close мог упасть (браузер уже мёртв) — это не отменяет JoinFailed.
      await browser.close().catch(() => {});
      throw new JoinFailed('нет входящего аудио');
    }

    await shot(page, 'listening');
    return { browser, context, page };
  }

  let result;
  try {
    result = await attemptJoin();
  } catch (err) {
    if (err instanceof JoinFailed) throw err;
    // Страница/браузер упали или переход не удался (например «Target crashed»
    // в locator.count/page.evaluate, ошибка page.goto):
    // закрываем браузер первой попытки (с .catch: он мог упасть или зависнуть) и пробуем с нуля.
    log(`[browser] страница упала при входе: ${err.message}, повторяю с новым браузером`);
    await last?.browser.close().catch(() => {});
    try {
      result = await attemptJoin();
    } catch (err2) {
      if (err2 instanceof JoinFailed) throw err2; // скриншот failed attemptJoin уже сделал
      // Вторая неудача любого рода: скриншот failed, если страница ещё жива
      // (screenshot с .catch), браузер закрываем, и JoinFailed — код выхода 2.
      if (last?.page) await shot(last.page, 'failed');
      await last?.browser.close().catch(() => {});
      throw new JoinFailed(err2.message);
    }
  }
  const { browser, context, page } = result;

  // Смерть браузера: закрытие страницы, падение страницы или обрыв связи с браузером.
  // onGone(cb) — подписка; cb вызывается ровно один раз на первое событие.
  function onGone(cb) {
    let fired = false;
    const fire = () => {
      if (fired) return;
      fired = true;
      cb();
    };
    page.on('close', fire);
    page.on('crash', fire);
    browser.on('disconnected', fire);
  }

  return { browser, context, page, shot, onGone };
}

// Наблюдение за индикатором говорящего DION (история 1.5).
// Пока участник говорит, в его плитке есть элемент с data-testid="green-frame";
// имя участника — последняя непустая строка innerText этого элемента. Рамка гаснет
// через ~1,5–2 с после конца речи. Опрос делает сама страница setInterval 250 мс —
// Node не вызывает page.evaluate в цикле (частый evaluate роняет Chromium).
// guestName (имя самого бота) игнорируется.
// onInterval({name, start, end}) — интервал, когда рамка погасла (end = время страницы).
// Длинный монолог (дольше 4000 мс) режется в Node на куски: по следующему 'start'/'stop'
// или раз в секунду, чтобы speaker получал интервалы, не дожидаясь конца речи.
// Возвращает { flushSpeakers } — flushSpeakers() закрывает открытые интервалы при выходе.
export async function startSpeakerWatch(handle, guestName, onInterval, log = () => {}) {
  // Открытые интервалы в Node: имя → время появления рамки (epoch ms, часы страницы).
  const active = new Map();
  // Начало текущего (возможно уже отрезанного) куска: имя → epoch ms.
  const chunkStart = new Map();
  let sliceTimer = null;

  // Закрыть кусок имени [chunkStart, now] и начать следующий с start = now.
  function cutChunk(name, now) {
    const start = chunkStart.get(name);
    if (start === undefined || now <= start) return;
    onInterval({ name, start, end: now });
    chunkStart.set(name, now);
  }

  // Раз в секунду резать монологи дольше 4000 мс (NFR-5: speaker не ждёт конца речи).
  function ensureSliceTimer() {
    if (sliceTimer !== null) return;
    // Не unref: в этом окружении unref-интервалы почти не срабатывают (см. src/speaker.mjs).
    sliceTimer = setInterval(() => {
      const now = Date.now();
      for (const [name, start] of chunkStart) {
        if (now - start > 4000) cutChunk(name, now);
      }
    }, 1000);
  }

  // Часы страницы и Node — одни системные часы (один контейнер); время звука
  // (startAudioCapture) тоже берётся из страницы без пересчёта — перевод не нужен.
  await handle.page.exposeFunction('__dionSpeaker', (name, kind, pageNow) => {
    const now = typeof pageNow === 'number' ? pageNow : Date.now();
    if (kind === 'start') {
      if (active.has(name)) return; // дубль start без stop — игнорируем
      active.set(name, now);
      chunkStart.set(name, now);
      ensureSliceTimer();
    } else if (kind === 'stop') {
      const start = active.get(name);
      if (start === undefined) return; // stop без start — интервал неизвестен
      active.delete(name);
      // Монолог мог быть уже порезан: закрываем накопленный кусок от начала куска,
      // иначе остаток накроет уже отданные куски (двойной счёт).
      onInterval({ name, start: chunkStart.get(name) ?? start, end: now });
      chunkStart.delete(name);
    }
  });

  const started = await handle.page.evaluate(async ({ guest }) => {
    if (window.__dionSpeakerWatch) return false; // уже запущен
    window.__dionSpeakerWatch = true;
    // Имя участника — последняя непустая строка innerText рамки (например «Г\n\nГоворун» → «Говорун»).
    const nameOf = (el) => {
      const lines = (el.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
      return lines.length ? lines[lines.length - 1] : '';
    };
    let prev = new Set();
    setInterval(() => {
      let names;
      try {
        names = new Set(
          [...document.querySelectorAll('[data-testid="green-frame"]')]
            .map(nameOf)
            .filter((n) => n && n !== guest), // пустое имя или имя самого бота — не участник
        );
      } catch {
        return; // DOM перестроился — дождёмся следующего опроса
      }
      for (const name of names) if (!prev.has(name)) window.__dionSpeaker(name, 'start', Date.now());
      for (const name of prev) if (!names.has(name)) window.__dionSpeaker(name, 'stop', Date.now());
      prev = names;
    }, 250);
    return true;
  }, { guest: guestName }).catch((err) => {
    log(`startSpeakerWatch: не удалось запустить опрос: ${err.message}`);
    return false;
  });
  if (!started) {
    // Watch уже запущен или страница закрыта — интервалы не прийдут, выход не ломаем.
    log('startSpeakerWatch: опрос не запущен');
    return { flushSpeakers() {} };
  }

  return {
    // Закрыть все открытые интервалы текущим временем и остановить нарезку монологов (для выхода).
    flushSpeakers() {
      if (sliceTimer !== null) {
        clearInterval(sliceTimer);
        sliceTimer = null;
      }
      const now = Date.now();
      for (const [name, start] of active) onInterval({ name, start, end: now });
      active.clear();
      chunkStart.clear();
    },
  };
}

// Наблюдение за числом участников DION (история 1.6, FR-3).
// Число участников — бейдж рядом с кнопкой aria-label="Список участников": в DOM это
// листовой элемент среди потомков до 3 предков кнопки, чей innerText целиком — число,
// например «2». Число включает самого бота. Опрос делает сама страница setInterval
// 2000 мс — Node не вызывает page.evaluate в цикле (частый evaluate роняет Chromium).
// onCount(n) — каждое изменение числа; 0 — страница закрылась или DION выкинул бота
// (на странице больше нет <audio> с аудиодорожками).
export async function startParticipantWatch(handle, onCount, log = () => {}) {
  await handle.page.exposeFunction('__dionCount', (n) => onCount(n));

  const started = await handle.page.evaluate(() => {
    if (window.__dionCountWatch) return false; // уже запущен
    window.__dionCountWatch = true;
    let prev = null;
    // Число участников — текст элемента-бейджа: среди потомков до 3 предков кнопки
    // ищем листовой элемент (без дочерних), чей innerText целиком — число; берём первое.
    const countOf = () => {
      const btn = document.querySelector('button[aria-label="Список участников"]');
      if (!btn) return null;
      let node = btn.parentElement;
      for (let depth = 0; node && depth < 3; depth++) {
        const badge = [...node.querySelectorAll('*')].find(
          (el) => !el.children.length && /^\d+$/.test((el.innerText || '').trim()),
        );
        if (badge) return parseInt(badge.innerText.trim(), 10);
        node = node.parentElement;
      }
      return null; // бейдж не найден — как раньше: null, число не сообщаем
    };
    setInterval(() => {
      let n = null;
      try {
        // Страница жива, но DION выкинул бота: входящего аудио больше нет — считаем 0.
        const inMeeting = [...document.querySelectorAll('audio')]
          .some((a) => a.srcObject && a.srcObject.getAudioTracks().length);
        n = inMeeting ? countOf() : 0;
      } catch {
        return; // DOM перестроился — дождёмся следующего опроса
      }
      if (n === null || n === prev) return; // число не найдено или не изменилось
      prev = n;
      window.__dionCount(n);
    }, 2000);
    return true;
  }).catch((err) => {
    log(`startParticipantWatch: не удалось запустить опрос: ${err.message}`);
    return false;
  });
  if (!started) {
    // Watch уже запущен или страница закрыта — числа не прийдут, выход не ломаем.
    log('startParticipantWatch: опрос не запущен');
  }
}

// Имя участника, показывающего экран (история 7.4, FR-13). Когда демонстрацию
// показывает другой, кнопка бота — #btn-screensharing-disabled; DION нигде в панели
// не подписывает показывающего, и проверка 7.0 (владение демонстрацией) это не
// подтверждала. Имя ищем в подписи самого отключённого состояния: поднимаемся от
// кнопки до 4 предков и берём короткий текст без чисел (подпись вида «Показывает Пётр»)
// с «показыва…», не «пока…/не показывает» (отказ боту) и не имя самого бота.
// Ничего не нашли — null: отказ остаётся с безымянной формулировкой FR-13.
export async function getPresenterName(handle, guestName, log = () => {}) {
  try {
    const name = await handle.page.evaluate((guest) => {
      const btn = document.querySelector('#btn-screensharing-disabled');
      if (!btn) return null;
      let node = btn.parentElement;
      for (let depth = 0; node && depth < 4; depth++) {
        const texts = [...node.querySelectorAll('*')]
          .map((el) => (el.innerText || '').trim().replace(/\s+/g, ' '))
          .filter((t) => t && t.length <= 60 && !/\d/.test(t));
        for (const text of texts) {
          const lower = text.toLowerCase();
          if (!lower.includes('показыва') || lower.includes('покажет') || lower.includes('не показывает')) continue;
          if (guest && lower.includes(guest.toLowerCase())) continue;
          const name = text
            .replace(/^(экран|демонстрация)?\s*(сейчас\s*)?(показывает|показывает\s+экран|демонстрирует)\s+/i, '')
            .replace(/^(показывает|демонстрирует)\s+/i, '')
            .replace(/[.!?…,:;]+$/g, '')
            .trim();
          if (name && name.length <= 40) return name;
        }
        node = node.parentElement;
      }
      return null;
    }, guestName);
    if (name) log(`имя показывающего: ${name}`);
    return name;
  } catch (err) {
    log(`getPresenterName: ${err.message}`);
    return null;
  }
}

// Название встречи в DION: только текст рядом с логотипом в шапке — элемент
// data-testid="action-copy-link" или его соседи (родитель/соседние элементы).
// Тексты берёт по одному с отдельных элементов: innerText родителя целиком — это каша
// из заголовка, кода комнаты и подсказок, и в неё легко попасть.
// document.title не берём: DION отдаёт там общее «Conference», и оно ложно становится
// целью встречи. Пустой результат, равный коду комнаты (это просто код комнаты),
// содержащий «скопир»/«ссылк» (подсказки копирования ссылки) или общее слово
// («Conference», «DION», «Видеоконференция», «Встреча») — null; любая ошибка — null.
export async function getMeetingTitle(handle, room) {
  try {
    const title = await handle.page.evaluate((roomCode) => {
      const norm = (s) => (s || '').trim().replace(/\s+/g, ' ');
      const generic = /^(conference|dion|видеоконференция|встреча)$/i;
      const link = document.querySelector('[data-testid="action-copy-link"]');
      if (link) {
        // Название — текст самого элемента или одного из соседей/родителя; целиком
        // innerText родителя не берём — в него попадают чужие тексты.
        const parts = [];
        const parent = link.parentElement;
        if (parent) {
          for (const el of parent.children) parts.push(norm(el.innerText));
          parts.push(norm(parent.innerText));
        }
        parts.push(norm(link.innerText));
        for (const text of parts) {
          if (!text) continue;
          const lower = text.toLowerCase();
          if (lower === String(roomCode || '').toLowerCase()) continue;
          if (lower.includes('скопир') || lower.includes('ссылк')) continue;
          if (generic.test(lower)) continue;
          return text;
        }
      }
      return null;
    }, room);
    return typeof title === 'string' && title.trim() ? title.trim() : null;
  } catch {
    return null;
  }
}

// Замок действий страницы (UI mutex): чат и Показ работают в одной странице параллельно
// (бот печатает в чат, в это время включается/выключается демонстрация) и клики
// мешают друг другу. Очередь промисов хранится в WeakMap по page: действия
// (uiLock(page, fn)) выполняются строго по одному, по порядку вызова.
const uiQueues = new WeakMap();
export function uiLock(page, fn) {
  const prev = uiQueues.get(page) ?? Promise.resolve();
  const run = prev.then(fn, fn); // предыдущее действие могло упасть — следующее всё равно выполняется
  // Цепочка не рвётся: ошибка действия уходит вызывающему, очередь живёт дальше.
  uiQueues.set(page, run.then(() => {}, () => {}));
  return run;
}

// Выход из встречи: закрыть браузер.
export async function leaveMeeting(handle) {
  await handle.browser.close().catch(() => {});
}

// Включить микрофон в панели DION. У кнопок панели нет aria-label, зато есть
// стабильные id: выключенный микрофон — #btn-microphone-off (включённый — #btn-microphone-on).
// Клик по #btn-microphone-off, ждём до 5 с, пока он не исчезнет.
// Возвращает true, если микрофон включён (кнопка выключена исчезла), иначе false.
export async function unmuteMicrophone(handle, log) {
  const offBtn = handle.page.locator('#btn-microphone-off');
  if (!(await offBtn.isVisible().catch(() => false))) {
    log('микрофон уже включён');
    return true;
  }
  log('микрофон выключен — нажимаю #btn-microphone-off');
  await offBtn.click().catch((e) => log(`клик по микрофону не удался: ${e.message}`));
  await offBtn.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
  await handle.shot(handle.page, 'mic');
  const ok = !(await offBtn.isVisible().catch(() => false));
  log(ok ? 'микрофон включён' : 'кнопка #btn-microphone-off не исчезла');
  return ok;
}

// Показ (Эпик 4): демонстрация экрана гостем без реального экрана.
// В странице создаётся canvas 2560×1440 и подменяется navigator.mediaDevices.getDisplayMedia
// так, чтобы она возвращала canvas.captureStream(10); нажатие #btn-screensharing-off
// включает демонстрацию этого canvas.
// Во время нашей демонстрации id кнопки меняется на btn-screensharing-on (нажатие останавливает);
// когда экран показывает другой участник — btn-screensharing-disabled, начинать показ нельзя.
// Все клики кнопок — с timeout 3000 мс: зависший элемент не держит очередь Показа.
// Возвращает { draw(content), start(), stop(), isSharing(), isOtherSharing() };
// content — {sections: [{title, items: [{text, meta}]}]} из buildShow (src/render.mjs).
// dir — каталог встречи: в него saveSnapshot пишет кадры Показа (PNG).
// Ошибки Playwright — лог и false.
// Этапы отказа start (Q-3): no_button — кнопка запуска не видна; click_failed —
// ни один клик не удался; no_confirm — хотя бы один клик прошёл, но
// #btn-screensharing-on не появилась за 5 с; error — прочее исключение Playwright.
// presenter перекладывает код этапа в command.rejected {stage}; сам start ничего
// в журнал не пишет.
export async function installShow(handle, log = () => {}, dir = null) {
  const { page } = handle;
  const CLICK_TIMEOUT = 3000; // мс, таймаут кликов по кнопкам демонстрации

  await page.evaluate(() => {
    if (window.__showCanvas) return; // уже установлено
    const canvas = document.createElement('canvas');
    canvas.width = 2560;
    canvas.height = 1440;
    canvas.style.display = 'none';
    document.body.appendChild(canvas);
    window.__showCanvas = canvas;
    const ctx = canvas.getContext('2d');
    let last = null; // последнее содержимое для перерисовки по таймеру

    // Ниже — чистые константы и функции раскладки: без обращения к page и
    // внешним переменным (wrapText и itemHeight используют ctx). Стенд
    // tools/eval-canvas-layout.mjs их не вырезает: ставит настоящий installShow
    // на локальной странице и меряет фактические строки, отрисованные
    // __showDraw (перехват fillText).
    // Базовые размеры кадра (px): масштабируются вместе при нехватке высоты.
    const PAD = 120; // поля кадра со всех сторон
    const BASE_TITLE = 88; // заголовок секции (жирный)
    const BASE_TEXT = 72; // текст item
    const BASE_META = 52; // meta item
    const LINE_H = 1.25; // межстрочный интервал (доля от размера шрифта)
    const GAP_ITEM = 0.5; // отступ между items (в строках текста)
    // Отступ между секциями — ровно 1 строка текущего масштаба: хвост каждой
    // секции в макете пустой, а промежуток между секциями добавляет pack.
    const GAP_SECTION = 1;
    const TAIL_H = 24; // отступ линии под заголовком до первого item (не масштабируется)
    // Общий кадр (история 7.2): компактные параметры — меньшие отступы и шрифт
    // основного текста 36px (scale .5) фиксирован, масштаб не уменьшается.
    const COMMON_TEXT = 36;
    // в compact (commonLayout) отступ между items равен 0: образец 12 задач +
    // 3 хайлайта + хронология влезает в 1200px только при межстрочном 45px
    const COMMON_GAP_ITEM = 0;
    const COMMON_GAP_SECTION = 12; // отступ между секциями (px, не масштабируется)
    const BG = '#111314';
    const FG = '#f9fafb';
    const META_ALPHA = 0.6; // прозрачность meta
    const RULE_ALPHA = 0.2; // прозрачность линии под заголовком секции

    // Перенос по словам: шрифт к моменту вызова уже выставлен; ничего не обрезается.
    const wrapText = (s, maxWidth) => {
      const words = String(s ?? '').split(/\s+/).filter(Boolean);
      if (!words.length) return [''];
      const out = [];
      let line = '';
      for (const word of words) {
        const cand = line ? `${line} ${word}` : word;
        if (line && ctx.measureText(cand).width > maxWidth) {
          out.push(line);
          line = word;
        } else {
          line = cand;
        }
      }
      out.push(line);
      return out;
    };

    // Высота одного item при масштабе scale: перенесённый текст плюс meta (если есть)
    // плюс отступ после item. Шрифт для measureText выставляет сама.
    // Параметры компактной строки (gapItem/textSize/metaSize) задаёт общий кадр
    // (commonLayout); прежние вызовы без них — прежнее поведение с GAP_ITEM.
    const itemHeight = (item, scale, colsWidth, opts = {}) => {
      const textSize = opts.textSize ?? BASE_TEXT * scale;
      const lineH = textSize * LINE_H;
      ctx.font = `${textSize}px sans-serif`;
      let h = wrapText(item.text, colsWidth).length * lineH;
      if (item.meta) {
        const metaSize = opts.metaSize ?? BASE_META * scale;
        ctx.font = `${metaSize}px sans-serif`;
        h += wrapText(item.meta, colsWidth).length * metaSize * LINE_H;
      }
      return h + (opts.gapItem ?? GAP_ITEM) * lineH;
    };

    // Форма слова «задача» для числа K: 1 задача, 2–4 задачи, 5+ задач
    // (с учётом 11–14, 21, 101 и т.п.).
    const pluralTasks = (n) => {
      const a = n % 10;
      const b = n % 100;
      if (a === 1 && b !== 11) return 'задача';
      if (a >= 2 && a <= 4 && !(b >= 12 && b <= 14)) return 'задачи';
      return 'задач';
    };

    // Форма строки-свёртки для секции: «Задачи» показывает первые items
    // («…и ещё K» с падежом по K), «Highlights», «Хайлайты» и «Темы» — последние
    // («…ещё K раньше»).
    const foldText = (section, dropped) =>
      section.title === 'Задачи'
        ? `…и ещё ${dropped} ${pluralTasks(dropped)}`
        : `…ещё ${dropped} раньше`;

    // ── Раскладка ОБЩЕГО кадра Живого экрана (история 7.2, FR-16) ────────────
    // Кадры с флагом commonFrame (buildLiveBoard в src/render.mjs) раскладываются
    // отдельным путём (commonLayout), описанным ниже; прежние виды с таймером
    // (show_tasks/chronology, LIVE_BOARD=0) раскладываются прежними
    // layoutColumn/clipSection/clipColumn и этим кодом не задеваются.
    // Общий кадр приходит одной колонкой (секций всегда три, двухколоночный
    // show_tasks — прежний вид), поэтому общий путь не знает про две колонки.


    // Раскладка общего кадра (история 7.2, FR-16): компактные строки — text и
    // непустая meta в одной строке через « · » (перенос по словам как прежде);
    // шрифт основного текста COMMON_TEXT (36px, scale 0.5) фиксирован, масштаб
    // не уменьшается; отступы между items и секциями меньше прежних. Простой
    // учёт: layoutColumn-эквивалент заголовков и открытого префикса, затем
    // необязательные строки по одной с проверкой суммарной высоты. Закрытость
    // строки — явное поле closed из buildShow (не разбор текста meta); скрытое
    // показывается с конца, свёртки — прежняя форма foldText.
    // Возвращает {cols, height} в тех же терминах, что и layoutColumn.
    const commonLayout = (sections, colsWidth, innerHeight) => {
      // Простая раскладка общего кадра: фиксированный scale 0.5 (Common_Text
      // 36px), без фильтра-перерасчёта масштабов. Все строки: text и непустой
      // meta сведены в одну строку через «·» (meta очищен), wrapText сохраняется.
      const scale = 0.5;
      const textSize = COMMON_TEXT;
      const lineH = textSize * LINE_H;
      const headH = BASE_TITLE * scale * LINE_H + TAIL_H + 0.25 * BASE_TITLE * scale;
      const itemsOf = (section) => (section.items ?? []).map((it) => {
        const text = String(it?.text ?? '');
        const meta = String(it?.meta ?? '');
        return {
          text: meta ? `${text ? `${text} · ` : ''}${meta}` : text,
          meta: '',
          closed: it?.closed === true,
        };
      });
      // Строка «Выполнено: …» из «Хронологии» — та же закрытая задача, что уже
      // показана (или скрыта свёрткой) в «Задачах»: помечаем её closed, и
      // второстепенный приём («…if (total() > innerHeight) откат») не набивает
      // ей кадр в ущерб открытым; обязательный префикс ниже принимает её всё же
      // — но остаток места, а не весь бюджет (FR-16).
      const isDoneRow = (item) => /^Выполнено:/i.test(item.text);
      const compact = { textSize, metaSize: BASE_META * scale, titleSize: BASE_TITLE * scale, lineH, gapItem: COMMON_GAP_ITEM };
      // meta сведена в текст строки (см. itemsOf), а не отдельной строкой:
      // для замера высоты слитой строки metaSize задаём равным textSize.
      const opts = { textSize, metaSize: textSize, gapItem: COMMON_GAP_ITEM };
      // Стартовые диапазоны: у «Задач» диапазон пуст (открытые принимает
      // согласованный диапазон ниже); у второстепенных секций диапазон пуст,
      // но last стоит в конце списка — свёртка считает скрытых от last
      // («…ещё K раньше»), а строки принимает first, сдвигая его к last:
      // «Хронология» принимает с НАЧАЛА (first растёт), «Хайлайты» — с КОНЦА
      // (first убывает от items.length). Пустой диапазон first = last рисует
      // одну свёртку.
      const startsEmpty = (s) => s.title === 'Задачи' || s.title === 'Хронология';
      const parts = sections.map((section) => {
        const items = itemsOf(section).map((item) =>
          section.title === 'Хронология' && isDoneRow(item) ? { ...item, closed: true } : item);
        const heights = items.map((item) => itemHeight(item, scale, colsWidth, opts));
        return {
          section,
          items,
          heights,
          headH,
          tasks: section.title === 'Задачи',
          col: { title: String(section.title ?? ''), items, ...compact },
          first: startsEmpty(section) ? 0 : items.length,
          // Пустой диапазон: у секций с начала (Задачи, Хронология) last=0 —
          // строки принимает согласованный диапазон и второстепенный приём;
          // у секций с конца (Хайлайты) last=items.length неподвижен, first
          // двигается от конца к началу: скрытые — начало списка (свёртка
          // «…ещё K раньше» считает hidden = first).
          last: items.length,
        };
      });
      // Показывать с конца или с начала — свойство секции: «Хайлайты» и
      // «Темы» — последние items (свёртка «…ещё K раньше» вверху),
      // «Хронология» — с НАЧАЛА: её строки — нарратив (Цель, темы,
      // выполненные), хвост без начала бессмысленен.
      const fromStart = (p) => p.tasks || p.section.title === 'Хронология';
      // Строка-свёртка скрытого для диапазона [first, last): у секций с
      // начала скрыт хвост после last, у секций с конца — начало до first
      // (last неподвижен и равен числу items). Свёртка нужна при двух и более
      // скрытых (при одной скрытой item показан целиком).
      const foldRow = (p, first, last) => {
        const hidden = fromStart(p) ? p.items.length - (last - first) : first;
        return hidden > 1 ? { text: foldText(p.section, hidden), meta: '' } : null;
      };
      const foldRows = (p, first, last) => {
        const fold = foldRow(p, first, last);
        return fold ? [fold] : [];
      };
      // Высота секции с границами [first, last): заголовок, items диапазона,
      // строки-свёртки скрытого. Отступ между секциями здесь не входит — его
      // считает total и buildCols по числу непустых секций в кадре.
      const heightOf = (p, first, last) => {
        const folds = foldRows(p, first, last);
        return p.headH + p.heights.slice(first, last).reduce((a, b) => a + b, 0)
          + folds.reduce((a, row) => a + itemHeight(row, scale, colsWidth, opts), 0);
      };
      // Суммарная высота кадра: высоты непустых секций и отступы между ними
      // (COMMON_GAP_SECTION); пустая секция (ни items, ни свёртки) не считается
      // и отступ не тратит — как в buildCols.
      const total = () => {
        let sum = 0, count = 0;
        for (const p of parts) {
          if (p.last === p.first && (p.drop || foldRows(p, p.first, p.last).length === 0)) continue;
          sum += heightOf(p, p.first, p.last) + (count++ ? COMMON_GAP_SECTION : 0);
        }
        return sum;
      };

      // Колонки: items диапазона плюс строки-свёртки скрытого (у секций с
      // начала — после items, у секций с конца — перед items). Пустая секция
      // (ни items, ни свёртки) в кадр не входит.
      function buildCols() {
        const built = [];
        for (const p of parts) {
          const folds = p.drop ? [] : foldRows(p, p.first, p.last);
          const shown = p.items.slice(p.first, p.last);
          if ((!shown.length && !folds.length) || p.drop) continue;
          built.push({
            col: { ...p.col, items: fromStart(p) ? [...shown, ...folds] : [...folds, ...shown] },
            height: heightOf(p, p.first, p.last) + (built.length ? COMMON_GAP_SECTION : 0),
          });
        }
        return { cols: packCols(built), height: built.reduce((a, p) => a + p.height, 0) };
      }

      // Открытые задачи — обязательные: первые n, влезшие вместе с заголовками
      // всех секций и свёртками скрытого (без второстепенных строк).
      // openFit — это то, что приняли ВСЕ открытые, а не то, что урезанный
      // префикс влез.
      // Открытые идут первыми (buildShow), но закрытые вперемешку возможны —
      // индекс последнего ОБЯЗАТЕЛЬНОГО item'а: для «Задач» — последней
      // открытой, для «Хронологии» — последней строки нарратива (Цель, темы);
      // строки «Выполнено: …» второстепенны наравне с закрытыми (FR-16).
      const requiredIdx = (p) => p.items.reduce((a, it, k) => (it.closed ? a : k), -1);
      const tp = parts.find((p) => p.tasks) ?? null;
      // Индекс последней открытой задачи (обязательного item'а «Задач»).
      const lastOpen = tp ? requiredIdx(tp) : -1;
      let openFit = false;
      if (tp) {
        // Высота прочих секций с одними свёртками (все их items скрыты) плюс
        // отступы между всеми секциями кадра.
        const othersH = () =>
          parts.reduce((a, q) => (q === tp ? a : a + heightOf(q, q.items.length, q.items.length)), 0)
          + (parts.length - 1) * COMMON_GAP_SECTION;
        // Диапазон [0, n) с обязательными первыми n items. Одна отброшенная
        // открытая не получает свёртки («…и ещё 1 задача») — свёртка только при
        // скрытых > 1 (см. foldRow).
        const fitHeight = (n) => {
          const rows = tp.heights.slice(0, n).reduce((a, b) => a + b, 0);
          const hidden = tp.items.length - n;
          const fold = hidden > 1
            ? itemHeight({ text: foldText(tp.section, hidden), meta: '' }, scale, colsWidth, opts)
            : 0;
          return tp.headH + rows + fold;
        };
        // Открытых принимаем столько, сколько влезает вместе с заголовками и
        // свёртками прочих секций: первые n открытых, влезшие в кадр.
        // Нижняя граница отпускания — openFloor = lastOpen (все, кроме
        // последней открытой): одна скрытая открытая свёрткой «…и ещё 1» не
        // показывается (см. foldRow), а при закрытых ниже lastOpen свёртка
        // «…и ещё K задач» прячет её вместе с закрытыми и молчит о потере
        // (дефект ревью: 8 из 9). Отпустить последнюю открытую второстепенным
        // нельзя — ниже openFloor только полный отказ от них (fallback).
        const openFloor = Math.max(lastOpen, 0);
        let n = Math.max(lastOpen + 1, 0);
        while (n > openFloor && fitHeight(n) + othersH() > innerHeight) n--;
        // Никогда не отпускаем открытые ради заголовков и свёрток пустых
        // второстепенных секций: если открытый префикс не влезает целиком
        // вместе с ними (n дошёл до openFloor — последняя открытая осталась
        // за кадром), прочие секции уходят с кадра совсем и открытые
        // принимаются на весь бюджет (обязательное важнее необязательного,
        // FR-16). Тот же fallback и когда не влезает даже одно открытое.
        if (n <= openFloor && lastOpen >= 0) {
          const headsOnly = parts.reduce((a, q) => (q === tp ? a : a + q.headH), 0)
            + (parts.length - 1) * COMMON_GAP_SECTION;
          n = Math.max(lastOpen + 1, 0);
          while (n > 0 && fitHeight(n) + headsOnly > innerHeight) n--;
          if (n === 0) {
            n = tp.items.length;
            while (n > 1 && fitHeight(n) > innerHeight) n--;
            // Прочие секции пустуют (ни строк, ни свёрток) — убираем их из
            // кадра совсем: openFit ниже окажется true, а второстепенный приём
            // без запрета набрал бы их обратно поверх открытых (FR-16).
            for (const q of parts) if (q !== tp) { q.first = 0; q.last = 0; q.drop = true; }
          }
        }
        openFit = n >= lastOpen + 1;
        tp.first = 0;
        tp.last = n;
      }

      // Второстепенное: строки «Хронологии»/«Хайлайтов» — кандидатами по
      // порядку документов. При переполнении они уходят с кадра раньше
      // закрытых (FR-16). Закрытые задачи принимаются только когда влезают
      // ВСЕ открытые: половина закрытых важнее целой Хронологии, но и отказ
      // от них лучше переполнения. Если открытые не поместились, принимаеться
      // нечего — урезанный префикс открытых остаётся один.
      if (openFit && tp) {
        // Кандидаты по порядку документов (секции раньше, строки внутри
        // секции раньше). Показывать с конца или с начала — свойство секции:
        // «Хайлайты» и «Темы» — последние items (свёртка «…ещё K раньше»
        // вверху), «Хронология» — с НАЧАЛА: её строки — нарратив (Цель, темы,
        // выполненные), хвост без начала бессмысленен.
        // Граница приёма — фактическая нижняя строка отрисовки (y строки
        // ≤ PAD + innerH — ниже drawSection не рисует): height-суммы секций
        // на доли строки расходятся с отрисовкой, и «вписанный по высоте»
        // кадр лез за край поля, перекрывая следующие секции.
        const baselineH = (p) => {
          const shown = p.items.slice(p.first, p.last);
          const folds = p.drop ? [] : foldRows(p, p.first, p.last);
          if (!shown.length && !folds.length) return headH + TAIL_H;
          const rowsH = p.heights.slice(p.first, p.last).reduce((a, b) => a + b, 0)
            + folds.reduce((a, row) => a + itemHeight(row, scale, colsWidth, opts), 0);
          return headH + TAIL_H + rowsH - lineH * 0.15; // базовая линия последней строки
        };
        // Явный диапазон tasksOverride — то же, но «Задачи» смотрятся на
        // [0, n): приём закрытых с поправкой на силу (inFrameWithRoom)
        // проверяет кадр при гипотетическом tp.last = n.
        const inFrame = (tasksOverride) => {
          let y = 0, last = 0;
          for (const q of parts) {
            if (q.drop) continue;
            const first = q === tp && tasksOverride !== undefined ? 0 : q.first;
            const l = q === tp && tasksOverride !== undefined ? tasksOverride : q.last;
            const shown = q.items.slice(first, l);
            const folds = q.drop ? [] : foldRows(q, first, l);
            if (!shown.length && !folds.length) continue;
            last = Math.max(last, y + baselineH(q));
            y += heightOf(q, first, l) + COMMON_GAP_SECTION;
          }
          return last <= innerHeight + 1e-6;
        };
        // Обязательный префикс «Хронологии» (Цель, темы) обязателен при любом
        // переполнении: принимается силой, лишнее снизу отсекает бюджет
        // отрисовки.
        for (const p of parts) {
          if (p.tasks || p.drop || !fromStart(p)) continue;
          const stop = requiredIdx(p);
          if (stop >= p.last) p.last = stop + 1;
        }
        // Хвост закрытых задач — по одной строке: все закрытые, влезшие до
        // нижней границы кадра; скрытый остаток показывает свёртка «…и ещё K
        // задач» (FR-16: закрытые уступают открытым, но показываются целиком
        // или частично — а не все или никакие). Откат по одной строке, приём
        // без остановки на первом отказе: принятие строки меняет свёртки, и
        // сумма может временно вырасти.
        const takeClosedTail = (freeRoom = () => {}) => {
          // Откат хвоста — только когда не хватает ОБЯЗАТЕЛЬНЫХ открытых
          // (все принятые строки после lastOpen+1 уже открыты — иначе и
          // откатывать нечего). Иначе закрытые уступают место хайлайтам и
          // хронологии, уже занявшим кадр (FR-16: закрытые уходят с кадра
          // раньше, а не вытесняют принятый необязательный контент).
          // Поправка на силу: префикс Хронологии, принятый за границу кадра
          // (обрежется бюджетом отрисовки), не держит место закрытых.
          const room = () => inFrame() || inFrameWithRoom(tp.last);
          while (tp.last > lastOpen + 1 && tp.last > nOpenNeeded() && !room()) tp.last--;
          // Приём по одной строке с ПОВТОРНЫМ ПРОСМОТРОМ до покоя: добавление
          // строки меняет свёртки (свёртка появляется/исчезает при скрытых > 1),
          // сумма не монотонна — строка, отказавшая на первом витке, может
          // влезть после соседей. За виток принимается хоть одна строка, иначе
          // стоп (дальше повторять бессмысленно).
          for (;;) {
            let gained = false;
            for (let k = tp.last; k < tp.items.length; k++) {
              const prev = tp.last;
              tp.last = k + 1;
              // Бюджет с поправкой на силу: префикс Хронологии, принятый за
              // границу кадра, обрежется бюджетом отрисовки — закрытые строки
              // в его место inFrame не пустит (сумма за innerHeight), а по
              // факту кадр их вместит.
              if (!inFrame() && !inFrameWithRoom(k + 1)) {
                // Строка не влезла: второстепенные дубли «Хронологии»
                // уступают ей место (строки «Задач» первостепеннее), затем
                // проба повторяется.
                freeRoom();
                if (!inFrame() && !inFrameWithRoom(k + 1)) tp.last = prev;
              }
              if (tp.last > prev) gained = true;
            }
            if (!gained) break;
          }
        };
        // Сколько первых открытых задач влезает при текущих прочих секциях
        // (для отката хвоста: открытые важнее закрытых и необязательного).
        const nOpenNeeded = () => {
          let n = tp.items.length;
          while (n > lastOpen + 1 && !inFrame(n)) n--;
          return n;
        };
        // Приём закрытой строки, когда переполнение кадра создаёт только
        // принятый силой префикс Хронологии (он не дорисуется): считаем
        // нижнюю линию без его лишней высоты.
        const inFrameWithRoom = (n) => {
          // Недорисованные строки обязательного префикса Хронологии: его
          // последний принятый item стоит за нижней границей — считаем,
          // сколько его строк (по 1 строке items) не дорисуется, и снимаем их
          // высоты с суммы кадра.
          let forced = 0;
          for (const q of parts) {
            if (q.tasks || q.drop || !fromStart(q)) continue;
            const req = Math.min(q.last, requiredIdx(q) + 1);
            if (req > q.first && baselineH(q) > innerHeight + 1e-6) {
              // нижняя строка префикса за кадром — сколько строк префикса
              // оказались за границей (префикс идёт первым, строки по lineH)
              const over = baselineH(q) - innerHeight;
              forced = Math.min(req - q.first, Math.ceil(over / lineH) - 1);
              forced = Math.max(0, forced) * lineH;
            }
          }
          let y = 0, last = 0;
          for (const q of parts) {
            if (q.drop) continue;
            const first = q === tp ? 0 : q.first;
            const l = q === tp ? n : q.last;
            const shown = q.items.slice(first, l);
            const folds = foldRows(q, first, l);
            if (!shown.length && !folds.length) continue;
            last = Math.max(last, y + baselineH(q));
            y += heightOf(q, first, l) + COMMON_GAP_SECTION;
          }
          return last - forced <= innerHeight + 1e-6;
        };
        // Обязательный префикс «Хронологии» (Цель, темы): принимается силой,
        // даже когда не влезает; его высота вычитается из бюджета закрытых —
        // строки, которые не дорисуются, не должны держать место хвоста.
        const forcedPrefixH = () => {
          let h = 0;
          for (const q of parts) {
            if (q.tasks || q.drop || !fromStart(q)) continue;
            const req = Math.min(q.last, requiredIdx(q) + 1);
            h += q.heights.slice(q.first, req).reduce((x, b) => x + b, 0);
          }
          return h;
        };
        // Порядок приёмов (FR-16): хвост закрытых задач — до второстепенного
        // (строки «Задач» раньше в документе); освобождённое открытыми место
        // занимают закрытые, а не дубли «Выполнено: …» и хайлайты. Приём
        // второстепенного — с ПОВТОРНЫМ ПРОСМОТРОМ после каждого отказа:
        // добавление строки меняет свёртки (скрытые перестают считаться,
        // свёртка исчезает), и следующий кандидат может влезть.
        // Хайлайты (и «Темы») — последние события встречи: их хвост на кадре
        // бронирован и не вытесняется строками-дублями «Выполнено: …» из
        // середины документа (FR-16, проверка «закрытые не идут в ущерб
        // хайлайтам»). Броня — все строки секции (ее items коротки и их немного);
        // если броня целиком не влезает вместе с открытыми, открытые важнее и
        // броня снимается (ни одного хайлайта на кадре).
        const HL_RESERVE = 3;
        const fromStartParts = parts.filter((p) => !p.tasks && !p.drop && fromStart(p));
        const fromEndParts = parts.filter((p) => !p.tasks && !p.drop && !fromStart(p));
        const takeHl = () => {
          for (const p of fromEndParts) {
            const floor = Math.max(0, p.items.length - HL_RESERVE);
            // Целый хвост или ничего: приём по одной строке оставляет «дырявый»
            // набор (2 строки из 3 — потерянная молчит, свёртка о ней не
            // говорит), а тестовый контракт простого кадра требует весь хвост.
            const whole = floor === 0 && p.first > 0;
            if (whole) {
              p.first = 0;
              if (!inFrame()) p.first = p.items.length;
              continue;
            }
            for (let k = p.first; k > floor; k--) {
              const prev = p.first;
              p.first = k - 1;
              // без break: см. takeChron — отказ не блокирует следующие
              if (!inFrame()) p.first = prev;
            }
          }
        };
        // Закрытые задачи не показываются в Хронологии раньше, чем показаны в
        // «Задачах» (FR-16): дубли «Выполнено: …» принимают только закрытые с
        // начала списка — те же, что видны в хвосте «Задач».
        const takeChron = () => {
          for (const p of fromStartParts) {
            // Последние строки «Выполнено: …» — дубли закрытых задач: их хвост
            // уступает хвосту закрытых в «Задачах» (capChron не даёт дублям
            // показать закрытую больше, чем видно в «Задачах»), поэтому дубли
            // принимают не дальше cap.
            const limit = p.section.title === 'Хронология'
              ? Math.min(p.items.length, requiredIdx(p) + 1 + Math.max(0, tp.last - (lastOpen + 1)))
              : p.items.length;
            for (let k = p.last; k < limit; k++) {
              const prev = p.last;
              p.last = k + 1;
              // без break: отказ не блокирует следующие строки — добавление
              // строки меняет свёртки, сумма может вырасти временно
              if (!inFrame()) p.last = prev;
            }
          }
        };
        // Хайлайты принимают ПЕРВЫМ проходом — до обязательного префикса
        // Хронологии и дублей «Выполнено: …»: закрытые задачи и строки
        // Хронологии уступают хайлайтам место на кадре (FR-16, «закрытые не
        // идут в ущерб хайлайтам»). Цель и темы — тоже обязательное
        // второстепенное, но после хайлайтов. Дубли добирает takeChron —
        // вторым проходом, после закрытых (см. монтаж приёмов ниже).
        // Хайлайты (броня) — обязательное второстепенное: принимает их всегда
        // (если влезли — стоят, откат ради закрытых их не снимает).
        const takeHlOnly = () => { takeHl(); };
        const takeSecondary = () => {
          takeHl();
          for (const p of fromStartParts) {
            const stop = requiredIdx(p);
            if (stop >= p.last) p.last = stop + 1;
          }
        };
        // Cap: дубли «Выполнено: …» не показывают закрытую больше, чем
        // показано в «Задачах» (число принятых закрытых хвоста).
        const capChron = () => {
          const shownClosed = Math.max(0, tp.last - (lastOpen + 1));
          for (const p of parts) {
            if (p.tasks || p.drop || p.section.title !== 'Хронология') continue;
            const cap = requiredIdx(p) + 1 + shownClosed;
            if (p.last > cap) p.last = cap;
          }
        };
        // Резерв освобождает место под закрытые, которые не влезли: из
        // «Хронологии» снимаются строки-дубли «Выполнено: …» (закрытая уже
        // видна или скрыта свёрткой в «Задачах» — дубль не теряется), по
        // одной с проверкой, что освобождённого хватает на принятую
        // закрытую. Хайлайты и обязательный префикс (Цель, темы) не
        // задеваются.
        const freeRoomForClosed = () => {
          for (const q of parts) {
            if (q.tasks || q.drop || q.section.title !== 'Хронология') continue;
            const budget = q.last - requiredIdx(q); // защита от зацикливания
            for (let g = 0; g < budget && q.last - 1 > requiredIdx(q); g++) {
              const prev = q.last;
              q.last = prev - 1;
              // Освобождённое место занято закрытым хвостом — проверка с
              // гипотетическим полным хвостом «Задач» (иначе inFrame всегда
              // «в кадре» и дубли снимались бы, даже когда закрытым не helped).
              const need = tp.last < tp.items.length - 1 ? tp.items.length : undefined;
              if (!inFrame(need) && !inFrameWithRoom(need ?? tp.last)) q.last = prev;
            }
          }
        };
        // Порядок приёмов (FR-16). Обязательные открытые уже приняты; далее:
        // 1) хвост закрытых задач — строки «Задач» раньше в документе, место
        //    открытого кадра занимают закрытые, а не дубли и хайлайты;
        // 2) второстепенное — хайлайты (броня: целый хвост или ничего) и
        //    обязательный префикс Хронологии, БЕЗ дублей «Выполнено: …» —
        //    иначе дубли съедят забронированное хайлайтам место;
        // 3) хвост ПОВТОРНО: обязательный префикс Хронологии принимается силой
        //    за границу кадра (бюджет отрисовки его обрежет) и при пустой
        //    секции вытесняет закрытые — освобождённое ими место занимают
        //    снова закрытые (строки «Задач» первостепеннее необязательного);
        //    при принятых хайлайтах откат не срабатывает (см. нить отката),
        //    броня не нарушается;
        // 4) cap — дубли не показывают закрытую больше, чем видно в «Задачах»;
        // 5) дубли добирают освободившееся место (лучше пустого места), но не
        //    дальше cap; финальный cap — страховка (после него хвост не
        //    принимают: повторный приём вернул бы дубли и зациклил
        //    перетягивание).
        takeSecondary();
        // При приёме закрытых дубли «Хронологии» уступают им место: строки
        // «Задач» в документе первостепеннее необязательных дублей (FR-16).
        takeClosedTail(freeRoomForClosed);
        // Место, освобождённое приёмом хайлайтов (броня FR-16), занимают
        // хайлайты, а не закрытые: закрытые добирают остаток только при полном
        // хвосте хайлайтов — иначе они снова вытеснят бронь («дыра» вернётся).
        takeHlOnly();
        if (parts.every((p) => p.tasks || p.drop || fromStart(p) || p.first === 0)) takeClosedTail();
        // Финальный cap — ПЕРЕД дублями: дубли добирают место в уже
        // урезанных границах (иначе они наберут сверх cap и финальная
        // обрезка оставит дыру после «Задач»).
        capChron();
        takeChron(); // дубли «Выполнено: …» добирают остаток, в границах cap
        // Страховка от переполнения (FR-16): нижняя базовая линия отрисовки не
        // выходит за поле. Приём закрытых выше монотонен по inFrame, но свёртки
        // могут временно раздвинуть кадр — откатываем лишнее с конца кадра.
        const bottomLine = () => {
          let y = 0, last = 0;
          for (const q of parts) {
            if (q.drop) continue;
            const shown = q.items.slice(q.first, q.last);
            const folds = foldRows(q, q.first, q.last);
            if (!shown.length && !folds.length) continue;
            last = Math.max(last, y + baselineH(q));
            y += heightOf(q, q.first, q.last) + COMMON_GAP_SECTION;
          }
          return last;
        };
        const shrinkTo = (p, floor) => {
          while (p.last > floor && bottomLine() > innerHeight + 1e-6) p.last--;
        };
        if (bottomLine() > innerHeight + 1e-6) {
          for (const p of [...parts].reverse()) {
            if (p === tp || p.drop) continue;
            const floor = fromStart(p) ? Math.min(p.last, requiredIdx(p) + 1) : p.first;
            shrinkTo(p, floor);
            if (bottomLine() <= innerHeight + 1e-6) break;
          }
          if (bottomLine() > innerHeight + 1e-6) shrinkTo(tp, lastOpen + 1);
        }
      }

      return buildCols();
    };

    // Разметка секции при масштабе scale в колонке шириной colsWidth: целиком
    // ВСЕ items, ничего не обрезается; только замеры, рисование не делает.
    // Хвост tailH — отступ до следующей секции, ровно 1 строка текущего
    // масштаба; в height он включён. Возвращает {col, height}.
    const layoutSection = (section, scale, colsWidth) => {
      const titleSize = BASE_TITLE * scale;
      const lineH = BASE_TEXT * scale * LINE_H;
      const headH = titleSize * LINE_H + TAIL_H; // заголовок + линия под ним + отступ
      const items = (section.items ?? []).map((it) => ({
        text: String(it?.text ?? ''),
        meta: String(it?.meta ?? ''),
      }));
      const heights = items.map((item) => itemHeight(item, scale, colsWidth));
      return {
        col: {
          title: String(section.title ?? ''),
          items,
          titleSize,
          textSize: BASE_TEXT * scale,
          metaSize: BASE_META * scale,
          lineH,
        },
        height: headH + heights.reduce((a, b) => a + b, 0) + GAP_SECTION * lineH,
      };
    };

    // Макет колонки (chronology или половина show_tasks) при масштабе scale:
    // полностью раскладывает ВСЕ items всех секций и возвращает высоту колонки;
    // ничего не обрезает. Возвращает {cols, height}: cols — секции сверху вниз с y
    // (сумма высот предыдущих). Хвост (1 строка) — отступ ДО следующей секции:
    // у последней секции хвост в высоту не входит (нижний край кадра не считаем).
    const layoutColumn = (sections, scale, colsWidth) => {
      const parts = sections.map((section) => layoutSection(section, scale, colsWidth));
      if (parts.length) parts[parts.length - 1].height -= GAP_SECTION * BASE_TEXT * scale * LINE_H;
      return { cols: packCols(parts), height: parts.reduce((a, p) => a + p.height, 0) };
    };

    // Обрезка секции (только когда и при scale 0.50 целиком не влезает): в
    // бюджете budgetH (без хвоста) оставляются items, влезущие вместе со
    // строкой-свёрткой: «Задачи» — первые, «Highlights»/«Темы» — последние.
    // «Цель» не режется. Строка-свёртка: у «Задач» последней, у остальных
    // первой. Возвращает {col, height}; height включает хвост (1 строка) — это
    // отступ до следующей секции, у последней в колонке layoutColumn его снимает.
    const clipSection = (section, scale, colsWidth, budgetH) => {
      const titleSize = BASE_TITLE * scale;
      const lineH = BASE_TEXT * scale * LINE_H;
      const headH = titleSize * LINE_H + TAIL_H;
      const tailH = GAP_SECTION * lineH;
      const fromEnd = section.title !== 'Задачи'; // последние items, иначе первые
      const items = (section.items ?? []).map((it) => ({
        text: String(it?.text ?? ''),
        meta: String(it?.meta ?? ''),
      }));
      const heights = items.map((item) => itemHeight(item, scale, colsWidth));
      const build = (list, dropped) => ({
        title: String(section.title ?? ''),
        items: dropped
          ? fromEnd
            ? [{ text: foldText(section, dropped), meta: '' }, ...list]
            : [...list, { text: foldText(section, dropped), meta: '' }]
          : list,
        titleSize,
        textSize: BASE_TEXT * scale,
        metaSize: BASE_META * scale,
        lineH,
      });
      const fullH = headH + heights.reduce((a, b) => a + b, 0) + tailH;
      if (section.title === 'Цель' || fullH <= budgetH + tailH)
        return { col: build(items, 0), height: fullH };
      // Высота строки-свёртки при K скрытых items (K = 0 — свёртки нет).
      const rowH = (k) => (k ? itemHeight({ text: foldText(section, k), meta: '' }, scale, colsWidth) : 0);
      // Полная высота блока с K скрытых (0..items.length) — пересчёт полный, без
      // предположений о монотонности (текст свёртки меняется вместе с K).
      const blockH = (k) => {
        const shown = items.length - k;
        const taken = fromEnd
          ? heights.slice(items.length - shown).reduce((a, b) => a + b, 0)
          : heights.slice(0, shown).reduce((a, b) => a + b, 0);
        return headH + taken + rowH(k) + tailH;
      };
      // Минимум K (максимум принятых items), при котором блок со строкой-свёрткой
      // влезает в бюджет (с учётом хвоста). При K = items.length остаётся одна
      // свёртка: headH + rowH + tailH <= minBlock <= budgetH + tailH — влезает.
      let dropped = items.length;
      for (let k = 0; k < items.length; k++) {
        if (blockH(k) <= budgetH + tailH) {
          dropped = k;
          break;
        }
      }
      const shown = items.length - dropped;
      const from = fromEnd ? dropped : 0;
      return {
        col: build(items.slice(from, from + shown), dropped),
        height: blockH(dropped),
      };
    };

    // Итоговая раскладка колонки при минимальном масштабе, когда целиком не
    // влезает: обрезает режущие секции, в одной колонке сначала «Темы», затем
    // «Highlights»; «Цель» целиком. Режущие секции делят остаток после
    // фиксированных поровну: кто влезает целиком — освобождает долю остальным;
    // если целиком в долю не влезает никто, у каждой остаётся минимум —
    // заголовок плюс одна строка-свёртка (иначе одна секция съедает долю и у
    // остальных не остаётся ни одного item). Возвращает {cols, height} в тех
    // же терминах, что и layoutColumn.
    const clipColumn = (sections, scale, colsWidth, maxHeight) => {
      const lineH = BASE_TEXT * scale * LINE_H;
      const gapH = GAP_SECTION * lineH;
      // Порядок обрезки: «Темы» и «Задачи» (0) раньше «Highlights» (1); «Цель» не режется.
      const cut = (s) => (s.title === 'Цель' ? -1 : s.title === 'Highlights' ? 1 : 0);
      const order = sections.map((s, i) => (cut(s) === -1 ? -1 : i)).filter((i) => i !== -1)
        .sort((a, b) => cut(sections[a]) - cut(sections[b]));
      const full = sections.map((section) => layoutSection(section, scale, colsWidth));
      // Хвост последней секции — отступ за последним item, не высота колонки
      // (как в layoutColumn): иначе бюджет завышается на строку и кадр
      // переполняется.
      const lastTail = full.length ? GAP_SECTION * BASE_TEXT * scale * LINE_H : 0;
      if (full.length) full[full.length - 1].height -= lastTail;
      const foldable = sections.map((s) => cut(s) !== -1);
      const totalOf = (list) => list.reduce((a, p) => a + p.height, 0);
      const fixedTotal = sections.reduce((a, s, i) => a + (foldable[i] ? 0 : full[i].height), 0);
      // Минимум режущей секции: заголовок + одна строка-свёртка + хвост.
      const minBlock = (i) => {
        const rowH = itemHeight({ text: foldText(sections[i], (sections[i].items ?? []).length), meta: '' }, scale, colsWidth);
        // Хвост нужен только не последней секции (у последней layoutColumn его снимает).
        const tail = i === sections.length - 1 ? 0 : gapH;
        return BASE_TITLE * scale * LINE_H + TAIL_H + rowH + tail;
      };
      const minTotal = fixedTotal + order.reduce((a, i) => a + minBlock(i), 0);
      // Минимальные свёртки вместе с фиксированными секциями не влезают:
      // фиксированные важнее, оставляем всё целиком (масштаба 50% дальше некуда).
      if (minTotal > maxHeight) return { cols: packCols(full), height: totalOf(full) };
      // Полная высота (с хвостом) каждой режущей секции: равная доля остатка
      // после фиксированных и уже зафиксированных высот; освобождённые доли
      // уходят остальным. Доля не меньше минимума секции, а сумма долей равна
      // остатку — колонка укладывается в maxHeight точно.
      const heights = sections.map(() => null); // null = секция целиком (ещё не решена)
      let active = [...order];
      let guard = order.length + 1;
      while (active.length && guard-- > 0) {
        const rest = maxHeight - fixedTotal - active.reduce((a, i) => a + (heights[i] ?? 0), 0);
        const share = Math.max(0, rest) / active.length;
        const done = active.filter((i) => full[i].height <= share + 1e-9);
        if (!done.length) {
          // Целиком в долю не влезает никто: каждой активной — её минимум.
          for (const i of active) heights[i] = Math.max(minBlock(i), share);
          active = [];
          break;
        }
        for (const i of done) heights[i] = full[i].height;
        active = active.filter((i) => !done.includes(i));
      }
      // Фактическая высота секции может быть меньше выделенной доли (свёртка
      // короче скрытых items) — переполнение исключено; доли, у которых высота
      // вышла больше доли (длинная свёртка), урезаем до фактического остатка.
      // Бюджет без хвоста: у последней секции хвост в высоту не входит.
      const budgetOf = (i) => heights[i] - (i === sections.length - 1 ? 0 : gapH);
      const parts = sections.map((section, i) =>
        heights[i] === null ? full[i] : clipSection(section, scale, colsWidth, budgetOf(i)));
      for (let k = 0; k < order.length * 3 && totalOf(parts) > maxHeight + 1e-9; k++) {
        const i = order[order.length - 1 - (k % order.length)];
        if (heights[i] === null) continue;
        const others = parts.reduce((a, p, j) => a + (j === i ? 0 : parts[j].height), 0);
        const h = Math.max(minBlock(i), Math.min(heights[i], maxHeight - others));
        if (h >= heights[i] - 1e-9) continue;
        heights[i] = h;
        parts[i] = clipSection(sections[i], scale, colsWidth, budgetOf(i));
      }
      return { cols: packCols(parts), height: totalOf(parts) };
    };

    // Сборка секций в колонку: y каждой — сумма высот предыдущих. Хвост каждой
    // секции — её отступ до следующей (1 строка) или нижний край кадра у
    // последней; высота колонки сравнивается с бюджетом как сумма высот,
    // поэтому переполнение исключено.
    const packCols = (parts) => {
      let y = 0;
      return parts.map((p) => {
        const at = y;
        y += p.height;
        return { col: p.col, y: at };
      });
    };

    // Отрисовка секции: заголовок жирным с линией под ним, items с переносом,
    // meta — отдельной строкой меньшим шрифтом и прозрачностью.
    // budgetH — низ поля (y + innerHeight): строка, базовая линия которой
    // выходит за него, не рисуется. Нужен при перегрузе обязательного: открытая
    // задача, не влезшая целиком, остаётся в диапазоне (обязательное важнее),
    // но за кадр не лезет. Без бюджета (Infinity) — прежнее поведение.
    const drawSection = (col, x, y, width, budgetH = Infinity) => {
      const gapItem = col.gapItem ?? GAP_ITEM; // общий кадр задаёт свой отступ между items
      const bottom = y + budgetH;
      const line = (s, yy, font, alpha) => {
        if (yy > bottom) return;
        ctx.font = font;
        ctx.globalAlpha = alpha;
        ctx.fillText(s, x, yy);
      };
      ctx.globalAlpha = 1;
      ctx.fillStyle = FG;
      line(col.title, y + col.titleSize * LINE_H, `bold ${col.titleSize}px sans-serif`, 1); // базовая линия заголовка (высота строки = titleSize * LINE_H)
      y += col.titleSize * LINE_H + 0.25 * col.titleSize;
      if (y <= bottom) {
        ctx.globalAlpha = RULE_ALPHA;
        ctx.fillRect(x, y, width, Math.max(2, Math.round(col.titleSize * 0.03)));
      }
      ctx.globalAlpha = 1;
      y += TAIL_H;
      for (const item of col.items) {
        if (item.text) {
          for (const ln of wrapText(item.text, width)) {
            y += col.lineH;
            line(ln, y, `${col.textSize}px sans-serif`, 1);
          }
        }
        if (item.meta) {
          for (const ln of wrapText(item.meta, width)) {
            y += col.metaSize * LINE_H;
            line(ln, y, `${col.metaSize}px sans-serif`, META_ALPHA);
          }
        }
        y += gapItem * col.lineH;
      }
    };

    // Кадр: тёмный фон, секции с подобранным масштабом. Две секции (show_tasks) —
    // колонками 60/40 с вертикальной линией между ними; иначе — одной колонкой.
    window.__showDraw = (content) => {
      last = content ?? last;
      ctx.globalAlpha = 1;
      ctx.fillStyle = BG;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      if (!last) return;
      const sections = Array.isArray(last.sections) ? last.sections : [];
      if (!sections.length) {
        if (last.empty) {
          ctx.fillStyle = FG;
          ctx.font = `${BASE_TEXT}px sans-serif`;
          ctx.fillText(String(last.empty), PAD, PAD + BASE_TEXT);
        }
        return;
      }
      // Две секции (прежний show_tasks) — колонками 60/40; иначе одной колонкой.
      const twoColumns = sections.length === 2;
      const innerW = canvas.width - 2 * PAD;
      const innerH = canvas.height - 2 * PAD;
      // Общий кадр Живого экрана (флаг commonFrame из buildLiveBoard): отдельная
      // раскладка с приоритетом открытых задач; прежние виды — прежний путь.
      if (last.commonFrame === true && !twoColumns) {
        const { cols } = commonLayout(sections, innerW, innerH);
        ctx.fillStyle = FG;
        for (const { col, y } of cols) drawSection(col, PAD, PAD + y, innerW, innerH - y);
        return;
      }
      const gap = 80; // зазор между колонками (в него встаёт вертикальная линия)
      const leftX = PAD;
      const leftW = twoColumns ? Math.round(innerW * 0.6) - gap / 2 : innerW;
      const rightX = PAD + Math.round(innerW * 0.6) + gap / 2;
      const rightW = innerW - Math.round(innerW * 0.6) - gap / 2;
      const ruleX = PAD + Math.round(innerW * 0.6); // ось вертикальной линии между колонками
      // Масштаб: от базового вниз шагом 5% до 50%; каждый кадр раскладывается
      // ЦЕЛИКОМ (все items), берётся первый масштаб, где каждая колонка влезает
      // в innerH без обрезки. Если и на 50% не влезает — рисуем с обрезкой.
      let scale = 1;
      let fits = false;
      for (;;) {
        const h = twoColumns
          ? Math.max(
              layoutColumn([sections[0]], scale, leftW).height,
              layoutColumn([sections[1]], scale, rightW).height,
            )
          : layoutColumn(sections, scale, innerW).height;
        if (h <= innerH) {
          fits = true;
          break;
        }
        if (scale <= 0.5 + 1e-9) break;
        scale = Math.round((scale - 0.05) * 100) / 100;
        if (scale < 0.5) scale = 0.5;
      }
      ctx.fillStyle = FG;
      // Колонки: целиком при найденном масштабе; при 0.50 без вместимости —
      // с обрезкой режущих секций (clipColumn), кадр не переполняется.
      const layout = (secs, width) =>
        fits ? layoutColumn(secs, scale, width) : clipColumn(secs, scale, width, innerH);
      if (twoColumns) {
        const left = layout([sections[0]], leftW);
        const right = layout([sections[1]], rightW);
        drawSection(left.cols[0].col, leftX, PAD + left.cols[0].y, leftW);
        drawSection(right.cols[0].col, rightX, PAD + right.cols[0].y, rightW);
        // Вертикальная линия между колонками.
        ctx.globalAlpha = RULE_ALPHA;
        ctx.fillStyle = FG;
        const ruleW = Math.max(2, Math.round(left.cols[0].col.titleSize * 0.03));
        ctx.fillRect(ruleX - Math.round(ruleW / 2), PAD, ruleW, innerH);
        ctx.globalAlpha = 1;
      } else {
        // Секции одной колонкой идут сверху вниз, y каждой — из макета.
        const { cols } = layout(sections, innerW);
        for (const { col, y } of cols) drawSection(col, PAD, PAD + y, innerW);
      }
    };
    window.__showDraw(null);
    // Держим поток живым: перерисовка последнего содержимого раз в 500 мс,
    // чтобы демонстрация не замирала (кадр в поток попадает при отрисовке).
    setInterval(() => window.__showDraw(null), 500);
    // Подмена демонстрации экрана: вместо реального экрана — наш canvas.
    navigator.mediaDevices.getDisplayMedia = async () => canvas.captureStream(10);
  }).catch((err) => log(`installShow: не удалось установить показ: ${err.message}`));

  // Кнопка демонстрации по id; видимость — есть ли кнопка с этим id в DOM.
  const visible = (id) => page.locator(`#${id}`).first().isVisible().catch(() => false);

  return {
    // Нарисовать содержимое кадра {sections} из buildShow.
    async draw(content) {
      try {
        await page.evaluate((c) => window.__showDraw(c), content);
      } catch (err) {
        log(`show.draw: ${err.message}`);
      }
    },

    // Включить демонстрацию: клик #btn-screensharing-off, ждать #btn-screensharing-on.
    // Уже идёт — true без клика; кнопка не появилась за 5 с — одна повторная попытка
    // клика (под тем же замком), и всё ещё нет — отказ.
    // Всё под uiLock: не переплетается с набором текста в чате.
    // Возвращает ТОЛЬКО булево: true при эфире, false при отказе (Q-3). Каждый
    // отказ доложен и передаёт вызывающему код этапа через onFailure (Q-3):
    // 'no_button' (кнопка запуска не видна), 'click_failed' (ни один клик не
    // удался), 'no_confirm' (хотя бы один клик прошёл, но #btn-screensharing-on
    // не появилась за 5 с), 'error' (прочее исключение). onFailure необязателен:
    // без него отказ — просто false, как раньше.
    async start(onFailure) {
      const reject = (code) => {
        if (typeof onFailure === 'function') onFailure(code);
        return false;
      };
      return uiLock(page, async () => {
        try {
          if (await visible('btn-screensharing-on')) return true;
          if (!(await visible('btn-screensharing-off'))) {
            log('Показ не включился: #btn-screensharing-off не видна');
            return reject('no_button');
          }
          // Успешные клики (Q-3): ноль после обеих попыток — click_failed,
          // хотя бы один при отсутствии подтверждения — no_confirm.
          let clickOk = 0;
          await page.locator('#btn-screensharing-off').first().click({ timeout: CLICK_TIMEOUT }).then(
            () => { clickOk++; },
            (e) => log(`show.start: клик не удался: ${e.message}`),
          );
          let ok = false;
          try {
            await page.locator('#btn-screensharing-on').first().waitFor({ state: 'visible', timeout: 5000 });
            ok = true;
          } catch {
            // За 5 с кнопка не появилась: одна повторная попытка клика под тем же замком.
            log('Показ: повторная попытка');
            await page.locator('#btn-screensharing-off').first().click({ timeout: CLICK_TIMEOUT }).then(
              () => { clickOk++; },
              (e) => log(`show.start: клик не удался: ${e.message}`),
            );
            await page.locator('#btn-screensharing-on').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
            ok = await visible('btn-screensharing-on');
          }
          if (ok) {
            log('Показ включён');
            return true;
          }
          // Этап отказа (Q-3): ни один клик не удался — click_failed; хоть один
          // прошёл, но подтверждения нет — no_confirm.
          const stage = clickOk === 0 ? 'click_failed' : 'no_confirm';
          log(`Показ не включился (${stage}): #btn-screensharing-on не появилась`);
          return reject(stage);
        } catch (err) {
          log(`show.start: ${err.message}`);
          return reject('error');
        }
      });
    },

    // Выключить демонстрацию: клик #btn-screensharing-on, ждать #btn-screensharing-off до 5 с.
    // Под uiLock — не переплетается с чатом.
    async stop() {
      return uiLock(page, async () => {
        try {
          if (!(await visible('btn-screensharing-on'))) return false;
          await page.locator('#btn-screensharing-on').first().click({ timeout: CLICK_TIMEOUT }).catch((e) => log(`show.stop: клик не удался: ${e.message}`));
          await page.locator('#btn-screensharing-off').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
          const ok = !(await visible('btn-screensharing-on'));
          log(ok ? 'Показ выключен' : 'Показ не выключился: #btn-screensharing-on не исчезла');
          return ok;
        } catch (err) {
          log(`show.stop: ${err.message}`);
          return false;
        }
      });
    },

    // Идёт ли наша демонстрация (в панели видна кнопка остановки).
    async isSharing() {
      try {
        return await visible('btn-screensharing-on');
      } catch (err) {
        log(`show.isSharing: ${err.message}`);
        return false;
      }
    },

    // Экран занят другим участником (кнопка демонстрации неактивна).
    async isOtherSharing() {
      try {
        return await visible('btn-screensharing-disabled');
      } catch (err) {
        log(`show.isOtherSharing: ${err.message}`);
        return false;
      }
    },

    // Текущий кадр canvas как Buffer PNG (то, что видят участники) или null.
    // В странице canvas.toDataURL('image/png'), base64 декодируется в Node.
    async snapshot() {
      try {
        const dataUrl = await page.evaluate(() => window.__showCanvas.toDataURL('image/png'));
        const b64 = typeof dataUrl === 'string' ? dataUrl.replace(/^data:image\/png;base64,/, '') : null;
        if (!b64) {
          log('show.snapshot: пустой кадр');
          return null;
        }
        return Buffer.from(b64, 'base64');
      } catch (err) {
        log(`show.snapshot: ${err.message}`);
        return null;
      }
    },

    // Сохранить кадр Показа в каталог встречи как `${dir}/${name}`;
    // возвращает имя файла или null (нет каталога, кадра или ошибка записи).
    async saveSnapshot(name) {
      if (!dir) {
        log('show.saveSnapshot: каталог встречи не задан');
        return null;
      }
      const png = await this.snapshot();
      if (!png) return null;
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/${name}`, png);
        return name;
      } catch (err) {
        log(`show.saveSnapshot: ${err.message}`);
        return null;
      }
    },
  };
}

// Чат встречи (Эпик 6): чтение сообщений участников и отправка ответов гостем.
// Проверено в DION: чат открывается кнопкой button[aria-label="Чат"]; поле ввода —
// [data-testid="chats_input_text"] (DIV contenteditable); отправка —
// [data-testid="chats_send_message"]; сообщение — [data-testid="chats_message_item"],
// внутри chats_message_author / chats_message_text / chats_message_time.
// Опрос ленты делает сама страница setInterval 1000 мс — Node не вызывает page.evaluate
// в цикле (частый evaluate роняет Chromium). Сообщения, существовавшие до установки,
// помечаются без вызова onMessage (старую переписку не обрабатываем).
// Дедупликация не по DOM: DION перерисовывает ленту, узлы создаются заново, и по
// dataset одно и то же сообщение читалось бы новым. Ключ сообщения — автор + время
// (chats_message_time) + текст + порядковый номер одинаковых в ленте; множество
// виденных ключей живёт в странице (window) и заполняется уже существующими
// сообщениями при установке.
// У подряд идущих сообщений одного автора DION показывает автора только у первого
// (у остальных chats_message_author нет) — автор такого сообщения берётся от
// ближайшего предыдущего сообщения с автором; с пустым итоговым автором сообщение
// наружу не передаётся.
// onMessage({author, text}) — новое сообщение; свои сообщения (author === guestName)
// в onMessage не передаются.
// Возвращает { send(text) }; ошибки Playwright — лог и false.
export async function installChat(handle, guestName, onMessage, log = () => {}) {
  const { page } = handle;
  const CHAT_MAX_CHARS = 1500; // длиннее — режем по строкам на несколько сообщений
  // Чат недоступен в комнате (кнопка «Чат» отключена или клики по ней не удались):
  // лог один раз, периодическая проверка ensureOpen — раз в 120 с, send() — сразу false.
  let chatUnavailable = false;
  let failedClicks = 0; // клики по кнопке «Чат», после которых поле ввода не появилось

  await page.exposeFunction('__dionChat', ({ author, text }) => {
    // Свое сообщение пришло бы и в ленту — на всякий случай не передаём наружу.
    if (author === guestName) return;
    onMessage({ author, text });
  });

  // Пометить чат недоступным: лог ровно один раз; дальше ensureOpen — false без кликов.
  // Вызывается из первой ensureOpen ещё до создания keepOpen — там slowDownKeepOpen no-op.
  function markChatUnavailable() {
    if (chatUnavailable) return;
    chatUnavailable = true;
    log('чат недоступен в этой комнате (возможно, отключён организатором)');
    slowDownKeepOpen();
  }

  // Чат открыт, если видно поле ввода; иначе клик по кнопке «Чат» и ждать поле до 5 с.
  // Кнопка отключена (disabled/aria-disabled) или два клика подряд не привели полю
  // ввода в видимость — чат недоступен в комнате: лог один раз, дальше send() сразу false.
  async function ensureOpen() {
    if (chatUnavailable) return false;
    const input = page.locator('[data-testid="chats_input_text"]').first();
    if (await input.isVisible().catch(() => false)) {
      failedClicks = 0; // чат открывается — счётчик неудачных кликов обнуляем
      return true;
    }
    const chatBtn = page.locator('button[aria-label="Чат"]').first();
    // Гость без прав на чат: кнопка есть, но отключена (DION ставит disabled/aria-disabled).
    const disabled = await chatBtn
      .evaluate((el) => el.disabled || el.getAttribute('aria-disabled') === 'true')
      .catch(() => false);
    if (disabled) {
      markChatUnavailable();
      return false;
    }
    await chatBtn.click({ timeout: 3000 })
      .catch((e) => log(`chat: клик по кнопке «Чат» не удался: ${e.message}`));
    await input.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    const ok = await input.isVisible().catch(() => false);
    if (!ok) {
      failedClicks += 1;
      if (failedClicks >= 2) markChatUnavailable();
      else log('chat: поле ввода чата не появилось');
    }
    return ok;
  }

  // Лента чата есть в DOM только при открытой панели — открыть до первого опроса,
  // чтобы он пометил как старую именно переписку, видимую на момент установки.
  if (!(await ensureOpen())) {
    log('installChat: чат не открылся, команды из чата недоступны');
  }

  const started = await page.evaluate(async ({ guest }) => {
    if (window.__dionChatWatch) return false; // уже запущен
    window.__dionChatWatch = true;
    // Виденные ключи сообщений живут в странице: переживают перерисовки ленты.
    const seen = new Set();
    const textOf = (root, testid) =>
      (root?.querySelector(`[data-testid="${testid}"]`)?.innerText || '').trim();
    // Ключ сообщения: автор + время (chats_message_time) + текст + порядковый номер
    // одинаковых таких сообщений в ленте. По DOM-узлу судить нельзя: DION
    // перерисовывает ленту, и новые узлы без отметок читались бы как новые сообщения.
    const keyOf = (el, counts) => {
      const author = textOf(el, 'chats_message_author');
      const time = textOf(el, 'chats_message_time');
      const text = textOf(el, 'chats_message_text');
      const base = `${author}\u0000${time}\u0000${text}`;
      const n = (counts.get(base) || 0) + 1;
      counts.set(base, n);
      return `${base}\u0000${n}`;
    };
    // Первый проход: всё, что уже в ленте, помечаем без вызова onMessage.
    let first = true;
    setInterval(() => {
      let items;
      try {
        items = [...document.querySelectorAll('[data-testid="chats_message_item"]')];
      } catch {
        return; // DOM перестроился — дождёмся следующего опроса
      }
      // Номера одинаковых ключей считаются по всей ленте за один проход.
      const counts = new Map();
      // Автор ближайшего предыдущего сообщения с chats_message_author: у подряд
      // идущих сообщений одного автора DION показывает автора только у первого.
      let lastAuthor = '';
      for (const el of items) {
        const key = keyOf(el, counts);
        const author = textOf(el, 'chats_message_author') || lastAuthor;
        if (textOf(el, 'chats_message_author')) lastAuthor = author;
        if (seen.has(key)) continue; // уже обработано (в т.ч. старая переписка)
        seen.add(key);
        if (first) continue; // старая переписка — только помечаем
        const text = textOf(el, 'chats_message_text');
        if (!text) continue;
        // Пустой итоговый автор (в ленте ещё не было ни одного сообщения с автором) —
        // не передаём: иначе бот читает свои ответы («в чате от : …»).
        if (!author) continue;
        if (author === guest) continue; // своё сообщение наружу не передаём
        window.__dionChat({ author, text });
      }
      first = false;
    }, 1000);
    return true;
  }, { guest: guestName }).catch((err) => {
    log(`installChat: не удалось запустить опрос чата: ${err.message}`);
    return false;
  });
  if (!started) log('installChat: опрос чата не запущен');

  // Раз в 15 с Node сам открывает чат: лента существует в DOM только при открытой
  // панели, а участник мог закрыть её после установки. Чат недоступен — раз в 120 с
  // (дешёвая проверка без кликов: вдруг организатор включил чат в середине встречи).
  // Под uiLock: во время отправки и Показа не трогать панель.
  let keepOpen = setInterval(() => {
    uiLock(page, () => ensureOpen()).catch(() => {});
  }, 15000);

  // Перейти на редкий опрос после того, как чат признан недоступным (из ensureOpen).
  function slowDownKeepOpen() {
    if (!keepOpen) return; // чат оказался недоступен до создания интервала — переходит первый
    clearInterval(keepOpen);
    keepOpen = setInterval(() => {
      chatUnavailable = false; // одна проверка: disabled/клики ещё раз
      uiLock(page, () => ensureOpen()).catch(() => {});
    }, 120000);
  }

  // Набрать один текст в поле и отправить: клик по полю, строки через insertText,
  // между строками Shift+Enter, клик по кнопке отправки (timeout 3000).
  async function sendOne(text) {
    const input = page.locator('[data-testid="chats_input_text"]').first();
    await input.click({ timeout: 3000 });
    const lines = String(text).split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) await page.keyboard.press('Shift+Enter'); // перенос строки без отправки
      if (lines[i]) await page.keyboard.insertText(lines[i]);
    }
    await page.locator('[data-testid="chats_send_message"]').first().click({ timeout: 3000 });
  }

  // Подтверждение доставки: до 3000 мс ждать в ленте chats_message_item, чей
  // chats_message_text содержит первую строку отправленного текста. Страница при
  // выходе закрывается за миллисекунды, и без ожидания последнее сообщение могло
  // не уйти. true — сообщение появилось в ленте; false — нет.
  async function waitDelivered(text) {
    const firstLine = String(text).split('\n')[0].trim();
    if (!firstLine) return true; // без текста подтверждать нечем
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const found = await page.evaluate((needle) =>
        [...document.querySelectorAll('[data-testid="chats_message_item"]')].some(
          (el) => (el.querySelector('[data-testid="chats_message_text"]')?.innerText || '')
            .includes(needle),
        ), firstLine).catch(() => false);
      if (found) return true;
      await page.waitForTimeout(200);
    }
    return false;
  }

  // Отправка под замком (вызывается только через uiLock в send ниже): разбить текст на
  // части и отправить каждую, дождавшись доставки.
  async function sendLocked(text) {
    try {
      if (chatUnavailable) {
        log('chat.send: чат недоступен в этой комнате');
        return false;
      }
      const parts = [];
      let current = '';
      for (const line of String(text ?? '').split('\n')) {
        if (current && current.length + 1 + line.length > CHAT_MAX_CHARS) {
          parts.push(current);
          current = line;
        } else {
          current = current ? `${current}\n${line}` : line;
        }
      }
      if (current) parts.push(current);
      if (!parts.length || !parts.some((p) => p.trim())) {
        log('chat.send: пустой текст');
        return false;
      }
      for (const part of parts) {
        if (!(await ensureOpen())) {
          log('chat.send: не открылось поле ввода чата');
          return false;
        }
        await sendOne(part);
        if (!(await waitDelivered(part))) {
          log('chat.send: доставка не подтверждена');
          return false;
        }
      }
      return true;
    } catch (err) {
      log(`chat.send: ошибка отправки: ${err.message}`);
      return false;
    }
  }

  return {
    // Остановить присмотр за панелью чата (очистить интервал).
    stop() {
      clearInterval(keepOpen);
    },
    // Отправить текст в чат. Длинный (> 1500 символов) делим по строкам на несколько
    // сообщений; строка, которая одна длиннее лимита, уходит как есть (дальше режет DION).
    // Поле ввода проверяется перед каждой частью: чат могли закрыть между частями —
    // ensureOpen снова откроет его кнопкой «Чат».
    // true — все части отправлены; ошибка — лог с её текстом и false.
    // send() целиком (включая ожидание доставки) под uiLock: набор текста в чат
    // не переплетается с кликами Показа.
    send: (text) => uiLock(page, () => sendLocked(text)),
  };
}

// Код AudioWorklet-процессора: копит моно Float32 и каждые 1600 отсчётов (~100 мс при 16 кГц)
// отправляет чанк в основной поток. Звук никуда не воспроизводится — выходной сигнал нулевой.
// Любые присутствующие ch накапливаются, включая цифровые нули: DION на паузах
// отдаёт трек цифровыми нулями при живом входе, а сегментатор сам завершает фразу
// по тишине — чанки тишины должны доходить до Node (стенд 23.11: при очистке на
// нулевых окнах сегментатор не видел ни одного нулевого чанка и не завершал фразу).
// Хвост сбрасываем только при пропадании входа (вход умер между переподключениями):
// иначе хвост умершего трека приклеится к первому чанку нового звука.
// kind=reset (ставит основной поток при переподключении) — сбросить буфер:
// MediaStreamSource нового трека стартует с его буфера и первые чанки несут
// «предысторию» (старый звук или новый тон раньше времени); переходный интервал
// стенд R-1 отбирает по НЕЗАВИСИМОМУ времени замены, меток в чанке нет.
// Чанк уходит и в цифровой тишине — тишину НЕ распознать по окнам process():
// при живом тишашем входе Chromium отдаёт 128-сэмпловые окна цифровых нулей,
// но тон 240/1000 Гц после ресемплинга 48→16 кГц даёт ровно такие же нулевые
// окна в фазовых узлах (проба 23.11: первые 12 чанков живого тона 240 Гц —
// сплошные нули), а сегментатору чанки тишины нужны для конца фразы.
// kind=state (запрашивает stop ДО отключения) — процесс отвечает, вызывался ли
// process после последнего сброса (wasActive): факт для журнала. Успех stop от
// него НЕ зависит: тихий вход — всё равно успешная остановка. После отключения
// к порту не обращаемся вовсе — что процесс молчит, доказывает стенд: после
// stop чанков не приходит.
const WORKLET_CODE = `
class PcmChunker extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunks = [];
    this.total = 0;
    this.activeSinceReset = false; // вызывался ли process с входом после сброса
    this.pendingState = false; // stop просит состояние (только до отключения)
    this.port.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.kind === 'reset') {
        this.chunks = [];
        this.total = 0;
        this.activeSinceReset = false;
      } else if (msg.kind === 'state') {
        this.pendingState = true;
      }
    };
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      this.activeSinceReset = true;
      this.chunks.push(ch.slice());
      this.total += ch.length;
    } else {
      // входа нет (источник отсоединён до следующего переподключения):
      // хвост умершего трека выбрасываем, дублей и склейки не будет
      this.chunks = [];
      this.total = 0;
    }
    while (this.total >= 1600) {
      const out = new Float32Array(1600);
      let done = 0;
      while (done < 1600) {
        const head = this.chunks[0];
        const take = Math.min(head.length, 1600 - done);
        out.set(head.subarray(0, take), done);
        done += take;
        if (take === head.length) this.chunks.shift();
        else this.chunks[0] = head.subarray(take);
      }
      this.total -= 1600;
      this.port.postMessage(out);
    }
    if (this.pendingState) {
      this.pendingState = false;
      this.port.postMessage({ kind: 'state', wasActive: this.activeSinceReset });
    }
    return true;
  }
}
registerProcessor('pcm-chunker', PcmChunker);
`;

// Захват звука встречи: первый <audio> с аудиодорожками в srcObject → чанки Int16 16 кГц в Node.
// Звук не пишется ни в файл, ни в журнал (AD-7): чанки только в памяти, через callback.
// onPcm(samples: Int16Array, tEnd: number) — tEnd = время конца чанка по часам страницы
// (те же часы, что у индикатора говорящего), а не Date.now() в Node.
// Восстановление (R-1, отложено из `e56649e`): DION при переподключении пересоздаёт
// аудиотрек — новым MediaStream в srcObject или заменой трека внутри того же
// MediaStream. Смена srcObject не даёт в Chromium событий вообще (ни removetrack,
// ни ended на старом потоке — проверено офлайн-стендом
// tools/eval-audio-capture-reconnect.mjs), поэтому вход опирается на опрос: каждые
// POLL_MS захват выбирает живой аудиотрек под <audio>; трек тот же и жив — ничего
// не делаем; identity трека изменилась — отсоединяем старый source и подключаем
// новый (MediaStream([track])) поверх ЕДИНОГО AudioContext и ЕДИНСТВЕННОГО
// AudioWorklet на весь захват; контекст создаётся один раз при старте и живёт до
// stop(). Трека нет — отсоединяем старое подключение и ждём следующего опроса
// (одно событие stalled на эпизод, повторы не чаще STALLED_RETRY_MS). Треки и
// потоки DION захват только слушает — не останавливает и не пересобирает (один
// микшированный аудиотрек остаётся как есть). Тишина при живом треке — пауза
// встречи, переподключение её не трогает.
// Часы чанков — tEnd = base + ctx.currentTime (часы страницы, та же база, что у
// индикатора говорящего); на паузах и переподключениях часы не пересобираются.
// События восстановления (src_change / track_ended / stalled) — в журнал встречи
// (FR-14) через handle.onAudioEvent. Возвращает async stop() — штатная очистка:
// синхронно снять слушатели и интервал, отключить узлы, вызвать ctx.close один
// раз и дождаться его; повторный вызов ждёт тот же промис и тот же результат.
// Успех stop НЕ зависит от того, шел ли звук: тихий вход — всё равно успешная
// остановка. listen.mjs вызывает её в shutdown, до закрытия браузера.
export async function startAudioCapture(handle, onPcm = () => {}) {
  // Приём чанков из страницы: base64 от Int16 → Int16Array; время конца чанка берём из страницы.
  // Копируем в свой Int16Array: буфер маленького base64 лежит в общем пуле Node, .buffer — чужая память.
  await handle.page.exposeFunction('__dionPcm', (b64, tEnd) => {
    const buf = Buffer.from(b64, 'base64');
    const samples = new Int16Array(buf.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(i * 2);
    onPcm(samples, typeof tEnd === 'number' ? tEnd : Date.now());
  });
  // События восстановления (src_change / track_ended / stalled) — в журнал встречи.
  await handle.page.exposeFunction('__dionAudioEvent', (ev) => {
    (handle.onAudioEvent || (() => {}))(ev);
  });

  const started = await handle.page.evaluate(async ({ workletCode }) => {
    // Живой аудиотрек под первым <audio>, в потоке которого он ещё числится;
    // нет такого — null. Перебираем ВСЕ <audio>: трек DION может пережить смену
    // srcObject у элемента (в стенде — новый поток в том же <audio>, трек
    // старого потока жив), тогда вход — streams[0] найденного трека. Поток
    // возвращаем вместе с треком: слушатели вешаем на актуальный объект потока
    // — MediaStreamTrack.streams в Chromium недоступен (у трека вне DOM-потоков
    // stream null — слушателей не вешаем, опрос и «ended» работают).
    const liveInput = () => {
      for (const el of document.querySelectorAll('audio')) {
        const stream = el.srcObject;
        if (!stream) continue;
        const track = stream.getAudioTracks().find((t) => t.readyState === 'live');
        if (track) return { track, stream };
      }
      return null;
    };
    if (!liveInput()) return false;

    const POLL_MS = 250;           // опрос входа: смена srcObject без событий JS
    const STALLED_RETRY_MS = 1500; // событие stalled — не чаще этого за эпизод «нет трека»

    // Единый AudioContext и единственный AudioWorklet на весь захват: создаются
    // один раз при старте и живут до stop(). Переподключение — только смена
    // MediaStreamSource у того же worklet.
    const ctx = new AudioContext({ sampleRate: 16000 });
    const url = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const worklet = new AudioWorkletNode(ctx, 'pcm-chunker');
    // Chrome не вызывает process() у узла, не связанного с выходом: подключаем через
    // нулевое усиление — звук не слышен (AD-7).
    const mute = ctx.createGain();
    mute.gain.value = 0;
    worklet.connect(mute).connect(ctx.destination);

    // Часы чанков — часы страницы: base = wall-clock страницы в момент старта контекста.
    // После сна хоста или скачка часов часы AudioContext расходятся с системными навсегда,
    // поэтому base перепривязывается при расхождении больше 2 с (см. onmessage).
    let base = Date.now() - ctx.currentTime * 1000;
    const CLOCK_DRIFT_MS = 2000;
    let driftLogged = false;
    // Служебное сообщение процесса (state — его запрашивает только очистка)
    // гасится здесь; ответ state stop() читает через addEventListener('message')
    // ниже (только ДО отключения). Счётчиков и массивов диагностик нет.
    worklet.port.onmessage = (ev) => {
      const msg = ev.data || {};
      if (!(msg instanceof Float32Array)) return; // служебные ответы — не чанки
      const f32 = msg;
      const i16 = new Int16Array(f32.length);
      for (let i = 0; i < f32.length; i++) {
        const v = Math.max(-1, Math.min(1, f32[i]));
        i16[i] = v < 0 ? v * 32768 : v * 32767;
      }
      // Часы чанка — base + ctx.currentTime (часы AudioContext, привязанные к
      // wall-clock страницы на старте). На догоне нового подключения часы
      // источника отстают от wall-clock (источник стартует с буфера трека);
      // tEnd таких чанков отстаёт — переходный интервал стенд R-1 отбирает по
      // НЕЗАВИСИМОМУ времени замены, а не по tEnd. Перепривязка base — на
      // расхождение больше 2 с (сон хоста, скачок системных часов), как в
      // версии до R-1.
      const tEnd = base + ctx.currentTime * 1000;
      const drift = tEnd - Date.now();
      if (Math.abs(drift) > CLOCK_DRIFT_MS) {
        base = Date.now() - ctx.currentTime * 1000;
        if (!driftLogged) {
          console.log(`[audio] часы звука перепривязаны, расхождение ${Math.round(drift)} мс`);
          driftLogged = true;
        }
      } else {
        driftLogged = false; // расхождение ушло — следующая перепривязка снова сообщается
      }
      window.__dionPcm(
        btoa(String.fromCharCode(...new Uint8Array(i16.buffer))),
        Math.round(tEnd),
      );
    };
    await ctx.resume();

    const st = {
      source: null,     // MediaStreamSource текущего входа (единственный у worklet)
      track: null,      // живой трек текущего входа
      stream: null,     // MediaStream текущего входа — тот же объект, что под <audio>
                        // (слушатели навешаны именно на него, DION их и дёргает)
      busy: false,      // переподключение идёт — одно за раз
      stopping: false,  // штатная очистка начата (stop-промис создан)
      stopPromise: null, // общий промис очистки: повторный вызов ждёт его же
      stalled: false,   // эпизод «нет трека»: stalled уже сообщено
      lastStalledAt: 0, // когда сообщено последнее stalled (тормозит повторы)
      poll: null,       // интервал опроса входа
    };

    // События восстановления — в Node (журнал встречи); имя __dionAudioEvent
    // — контракт exposeFunction в startAudioCapture.
    const emit = (reason) => {
      if (window.__dionAudioEvent) window.__dionAudioEvent({ reason, t: Date.now() }).catch(() => {});
    };

    // Быстрый путь смерти трека: «ended» — переподключение сразу, без ожидания опроса.
    const onTrackEnded = () => void reconnect('track_ended');
    // Слушатели потока-источника: выписали наш трек / вписали другой — повод
    // проверить вход немедленно, не дожидаясь опроса.
    const onStreamChanged = () => void reconnect('src_change');

    // Отсоединить текущий вход: снять слушателей, разорвать цепь источника,
    // сбросить буфер процесса. Единый контекст и worklet при этом живы.
    const detach = () => {
      const { source, track, stream } = st;
      st.source = st.track = st.stream = null;
      try { if (track) track.removeEventListener('ended', onTrackEnded); } catch {}
      try {
        if (stream) {
          stream.removeEventListener('removetrack', onStreamChanged);
          stream.removeEventListener('addtrack', onStreamChanged);
        }
      } catch {}
      try { if (source) source.disconnect(); } catch {}
      worklet.port.postMessage({ kind: 'reset' });
    };

    // Подключить живой трек: новый MediaStreamSource поверх ЕДИНСТВЕННОГО worklet.
    // Источник — трек, а не поток: MediaStreamSource поверх MediaStream при смене
    // трека внутри потока продолжает отдавать «предысторию» старого трека
    // (проверено офлайн-стендом); поверх отдельного трека буфера нет.
    const attach = ({ track, stream }) => {
      const source = ctx.createMediaStreamSource(new MediaStream([track]));
      source.connect(worklet);
      track.addEventListener('ended', onTrackEnded);
      st.source = source;
      st.track = track;
      st.stream = stream;
      if (st.stream) {
        st.stream.addEventListener('removetrack', onStreamChanged);
        st.stream.addEventListener('addtrack', onStreamChanged);
      }
      return true;
    };

    // Переподключение: одно за раз. Старый вход гасится до подключения нового
    // (дублей чанков нет). Трека нет — остаёмся отсоединёнными и ждём следующего
    // опроса; обрыв звука сообщаем одним событием stalled на эпизод, повторные
    // сообщения не чаще STALLED_RETRY_MS.
    const reconnect = async (reason) => {
      if (st.stopping || st.busy) return;
      st.busy = true;
      try {
        const input = liveInput();
        if (!input || !input.track) {
          detach();
          const now = Date.now();
          if (!st.stalled || now - st.lastStalledAt >= STALLED_RETRY_MS) {
            st.stalled = true;
            st.lastStalledAt = now;
            emit('stalled');
          }
          return;
        }
        detach();
        attach(input);
        st.stalled = false;
        emit(reason);
      } catch {
        // attach упал (например гонка с остановкой трека): остаёмся отсоединёнными,
        // следующий опрос попробует снова
        detach();
      } finally {
        st.busy = false;
      }
    };

    // Опрос входа (делает страница, Node не вызывает evaluate в цикле): смена
    // srcObject в Chromium не даёт событий вовсе — это главный путь восстановления.
    // Каждый тик выбирает живой трек; identity не изменилась и трек жив — ничего
    // не делаем (тишина при живом треке — пауза встречи, не переподключение).
    st.poll = setInterval(() => {
      if (st.stopping || st.busy) return;
      const input = liveInput();
      if (input && input.track === st.track && input.track !== null) return;
      void reconnect('src_change');
    }, POLL_MS);

    attach(liveInput());

    // Штатная очистка. Общий stop-промис: первый вызов создаёт его СИНХРОННО
    // (интервал снят и подача отключена до первого await — асинхронных окон нет),
    // повторный ждёт тот же промис и отдаёт тот же результат — идемпотентность
    // из конструкции. Успех НЕ требует, чтобы звук когда-либо приходил.
    // На заглушку window.__dionStopCapture (её в коде быть не должно) стенд реагирует
    // поимённо — evaluate в stop() упадёт, и красный контроль поймает подмену.
    // Число созданных контекстов/графов runtime не считает: страницу перехватывает
    // стенд (см. tools/eval-audio-capture-reconnect.mjs).
    window.__dionStopCapture = () => {
      if (st.stopPromise) return st.stopPromise;
      st.stopping = true;
      clearInterval(st.poll);
      st.poll = null;
      // Звук шёл — факт процесса (только для журнала). Спрашиваем ДО отключения
      // и НЕ общаемся с портом во время и после close: процесс мёртв после
      // закрытия контекста, а «после stop чанков нет» доказывает стенд PCM.
      const askState = () => new Promise((resolve) => {
        const on = (ev) => {
          if (ev.data && ev.data.kind === 'state') {
            clearTimeout(timer);
            worklet.port.removeEventListener('message', on);
            resolve(ev.data.wasActive === true);
          }
        };
        const timer = setTimeout(() => {
          worklet.port.removeEventListener('message', on);
          resolve(null); // ответа нет — не спрашиваем больше и не считаем ошибкой
        }, 600);
        worklet.port.addEventListener('message', on);
        worklet.port.postMessage({ kind: 'state' });
      });
      st.stopPromise = (async () => {
        const wasActive = await askState();
        detach();
        worklet.port.onmessage = null;
        try { mute.disconnect(); } catch {}
        try { worklet.disconnect(); } catch {}
        // ctx.close — ровно один раз; ждём именно его, фактическое состояние
        // читаем из ctx.state после резолва (закрытый контекст отдаёт 'closed').
        if (ctx.state !== 'closed') await ctx.close().catch(() => {});
        return {
          stopped: true,
          pollCleared: st.poll === null,
          ctxState: ctx.state, // фактическое состояние контекста после close
          wasActive,           // вызывался ли process до отключения (в журнал; не условие успеха)
        };
      })();
      return st.stopPromise;
    };
    // Держим удержатели, пока очистка не выполнена (GC не собрал контекст в бою).
    window.__dionStopCapture.ctx = ctx;
    window.__dionStopCapture.worklet = worklet;
    return true;
  }, { workletCode: WORKLET_CODE });
  if (!started) throw new Error('[browser] нет входящего <audio> для захвата');

  return async () => {
    // Зовём по имени: заглушка вместо реальной очистки (window.__dionStopCapture
    // отсутствует) — ошибка evaluate, очистка не подтверждена.
    const res = await handle.page.evaluate(() =>
      window.__dionStopCapture()).catch(() => null);
    // Условия успеха — только снятый опрос и закрытый контекст: тишина на входе
    // остановке не мешает.
    return !!res && res.stopped === true && res.pollCleared === true
      && res.ctxState === 'closed';
  };
}
