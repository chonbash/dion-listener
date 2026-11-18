// Браузер (src/browser.mjs): вход гостем в DION, скриншоты шагов, выход.
// Звук встречи на диск не пишется (AD-7, FR-15): ни webm, ни levels.json.
// Подмена userAgent обязательна: DION отклоняет HeadlessChrome как неподдерживаемый браузер.
import { writeFileSync } from 'node:fs';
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

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${fakeAudioPath}`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const context = await browser.newContext({
    locale: 'ru-RU',
    // dion отказывает «HeadlessChrome» как неподдерживаемому браузеру — не удалять!
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1440, height: 900 },
    permissions: ['microphone', 'camera'],
  });
  const page = await context.newPage();
  page.on('console', (m) => { if (/error/i.test(m.type())) log(`[page] ${m.text().slice(0, 200)}`); });

  try {
    await page.goto(config.ROOM_URL, { waitUntil: 'domcontentloaded' });
  } catch (err) {
    await shot(page, 'goto-failed');
    await browser.close();
    throw new JoinFailed(`переход по ссылке не удался: ${err.message}`);
  }
  await page.waitForTimeout(5000);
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
    await browser.close();
    throw new JoinFailed('нет входящего аудио');
  }

  await shot(page, 'listening');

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
// В странице создаётся canvas 1280×720 и подменяется navigator.mediaDevices.getDisplayMedia
// так, чтобы она возвращала canvas.captureStream(10); нажатие #btn-screensharing-off
// включает демонстрацию этого canvas.
// Во время нашей демонстрации id кнопки меняется на btn-screensharing-on (нажатие останавливает);
// когда экран показывает другой участник — btn-screensharing-disabled, начинать показ нельзя.
// Все клики кнопок — с timeout 3000 мс: зависший элемент не держит очередь Показа.
// Возвращает { draw(content), start(), stop(), isSharing(), isOtherSharing() };
// content — {title, lines} из buildShow (src/render.mjs). Ошибки Playwright — лог и false.
export async function installShow(handle, log = () => {}) {
  const { page } = handle;
  const CLICK_TIMEOUT = 3000; // мс, таймаут кликов по кнопкам демонстрации

  await page.evaluate(() => {
    if (window.__showCanvas) return; // уже установлено
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    canvas.style.display = 'none';
    document.body.appendChild(canvas);
    window.__showCanvas = canvas;
    const ctx = canvas.getContext('2d');
    let last = null; // последнее содержимое для перерисовки по таймеру
    const MAX_W = 1160; // максимальная ширина текста в px (canvas 1280, отступ 60)
    // Обрезка по ширине в px: посимвольно по measureText, хвост — «…».
    const fitText = (s, maxWidth) => {
      if (ctx.measureText(s).width <= maxWidth) return s;
      let out = '';
      for (const ch of s) {
        if (ctx.measureText(out + ch + '…').width > maxWidth) break;
        out += ch;
      }
      return `${out}…`;
    };
    // Обрезка строки «суть — ответственный — срок»: если не влезает даже на минимальном
    // шрифте, обрезаем только суть до первого « — », хвост (ответственный и срок) оставляем целиком.
    const fitLine = (s, maxWidth) => {
      if (ctx.measureText(s).width <= maxWidth) return s;
      const idx = s.indexOf(' — ');
      if (idx !== -1) {
        const tail = s.slice(idx); // « — ответственный — срок»
        const head = s.slice(0, idx);
        return fitText(head, Math.max(0, maxWidth - ctx.measureText(tail).width)) + tail;
      }
      return fitText(s, maxWidth);
    };
    // Кадр: белый фон, заголовок жирным сверху, строки с общим подобранным размером шрифта от y=170.
    window.__showDraw = (content) => {
      last = content ?? last;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      if (!last) return;
      ctx.fillStyle = '#1a1a1a';
      // Заголовок: bold 56px, при необходимости уменьшать на 4px до 40px, затем обрезать.
      const title = String(last.title ?? '');
      let titleSize = 56;
      ctx.font = `bold ${titleSize}px sans-serif`;
      while (titleSize > 40 && ctx.measureText(title).width > MAX_W) {
        titleSize -= 4;
        ctx.font = `bold ${titleSize}px sans-serif`;
      }
      ctx.fillText(fitText(title, MAX_W), 60, 90);
      // Строки: общий размер от 40px, уменьшать на 2px до 28px, пока самая широкая не влезет.
      const lines = (last.lines ?? []).map((line) => String(line));
      let lineSize = 40;
      ctx.font = `${lineSize}px sans-serif`;
      while (lineSize > 28 && lines.some((line) => ctx.measureText(line).width > MAX_W)) {
        lineSize -= 2;
        ctx.font = `${lineSize}px sans-serif`;
      }
      let y = 170;
      for (const line of lines) {
        ctx.fillText(fitLine(line, MAX_W), 60, y);
        y += lineSize * 1.3;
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
    // Нарисовать содержимое кадра {title, lines}.
    async draw(content) {
      try {
        await page.evaluate((c) => window.__showDraw(c), content);
      } catch (err) {
        log(`show.draw: ${err.message}`);
      }
    },

    // Включить демонстрацию: клик #btn-screensharing-off, ждать #btn-screensharing-on.
    // Уже идёт — true без клика; кнопка не появилась за 5 с — false.
    async start() {
      try {
        if (await visible('btn-screensharing-on')) return true;
        if (!(await visible('btn-screensharing-off'))) return false;
        await page.locator('#btn-screensharing-off').first().click({ timeout: CLICK_TIMEOUT }).catch((e) => log(`show.start: клик не удался: ${e.message}`));
        await page.locator('#btn-screensharing-on').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        const ok = await visible('btn-screensharing-on');
        log(ok ? 'Показ включён' : 'Показ не включился: #btn-screensharing-on не появилась');
        return ok;
      } catch (err) {
        log(`show.start: ${err.message}`);
        return false;
      }
    },

    // Выключить демонстрацию: клик #btn-screensharing-on, ждать #btn-screensharing-off до 5 с.
    async stop() {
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
  };
}

// Код AudioWorklet-процессора: копит моно Float32 и каждые 1600 отсчётов (~100 мс при 16 кГц)
// отправляет чанк в основной поток. Звук никуда не воспроизводится — выходной сигнал нулевой.
const WORKLET_CODE = `
class PcmChunker extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunks = [];
    this.total = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      this.chunks.push(ch.slice());
      this.total += ch.length;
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
export async function startAudioCapture(handle, onPcm) {
  // Приём чанков из страницы: base64 от Int16 → Int16Array; время конца чанка берём из страницы.
  // Копируем в свой Int16Array: буфер маленького base64 лежит в общем пуле Node, .buffer — чужая память.
  await handle.page.exposeFunction('__dionPcm', (b64, tEnd) => {
    const buf = Buffer.from(b64, 'base64');
    const samples = new Int16Array(buf.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(i * 2);
    onPcm(samples, typeof tEnd === 'number' ? tEnd : Date.now());
  });

  const started = await handle.page.evaluate(async (workletCode) => {
    const audio = [...document.querySelectorAll('audio')]
      .find((a) => a.srcObject && a.srcObject.getAudioTracks().length);
    if (!audio) return false;

    const ctx = new AudioContext({ sampleRate: 16000 });
    // Часы чанков — часы страницы: base = wall-clock страницы в момент старта контекста.
    // После сна хоста или скачка часов часы AudioContext расходятся с системными навсегда,
    // поэтому base перепривязывается при расхождении больше 2 с (см. onmessage).
    let base = Date.now() - ctx.currentTime * 1000;
    const url = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);

    const source = ctx.createMediaStreamSource(audio.srcObject);
    const worklet = new AudioWorkletNode(ctx, 'pcm-chunker');
    // Chrome не вызывает process() у узла, не связанного с выходом: подключаем через
    // нулевое усиление — звук не слышен (AD-7).
    const mute = ctx.createGain();
    mute.gain.value = 0;
    worklet.connect(mute).connect(ctx.destination);
    // Перепривязка часов: расхождение больше 2 с (сон хоста, скачок системных часов)
    // исправляется на чанке; лог — один раз за эпизод расхождения.
    const CLOCK_DRIFT_MS = 2000;
    let driftLogged = false;
    worklet.port.onmessage = (ev) => {
      const f32 = ev.data;
      const i16 = new Int16Array(f32.length);
      for (let i = 0; i < f32.length; i++) {
        const v = Math.max(-1, Math.min(1, f32[i]));
        i16[i] = v < 0 ? v * 32768 : v * 32767;
      }
      let tEnd = base + ctx.currentTime * 1000;
      const drift = tEnd - Date.now();
      if (Math.abs(drift) > CLOCK_DRIFT_MS) {
        base = Date.now() - ctx.currentTime * 1000;
        tEnd = base + ctx.currentTime * 1000;
        if (!driftLogged) {
          console.log(`[audio] часы звука перепривязаны, расхождение ${Math.round(drift)} мс`);
          driftLogged = true;
        }
      } else {
        driftLogged = false; // расхождение ушло — следующая перепривязка снова сообщается
      }
      window.__dionPcm(btoa(String.fromCharCode(...new Uint8Array(i16.buffer))), Math.round(tEnd));
    };
    source.connect(worklet);
    await ctx.resume();
    window.__dionCtx = ctx; // держим контекст, чтобы его не собрал GC
    return true;
  }, WORKLET_CODE);
  if (!started) throw new Error('[browser] нет входящего <audio> для захвата');
}
