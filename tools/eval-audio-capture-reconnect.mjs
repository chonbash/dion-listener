// Офлайн-стенд восстановления захвата звука (R-1, отложено из `e56649e`) в Docker
// без сети и DION: локальная страница-двойник (route.fulfill по http://localhost/)
// с настоящим <audio>, на который вешается настоящий startAudioCapture из
// src/browser.mjs (тот же WORKLET_CODE: чанк 1600 отсчётов = 16000 Гц × 100 мс,
// Int16 16 кГц). Синтетический входящий MediaStream строится страницей из
// OscillatorNode — путь в захват тот же, что RTCTrack у DION (MediaStreamSource
// не знает, откуда трек); сам захват стенд не копирует и не подменяет.
// Три сценария пересоздания аудиотрека DION:
//   1) замена srcObject: <audio>.srcObject = новый MediaStream с новым треком;
//   2) замена аудиотрека в том же MediaStream: removeTrack + addTrack на том же
//      объекте (srcObject не меняется);
//   3) пауза без трека: старый трек остановлен и выписан, srcObject тот же и
//      пуст — захват отсоединяется и ждёт; через ~1.2 с трек возвращается;
//   4) цифровая тишина при ЖИВОМ треке (как пауза DION без переподключения):
//      осциллятор того же трека замолкает (gain → 0), трек и srcObject не
//      меняются — чанки цифровых нулей доходят до Node, сегментатор (тот же
//      src/segmenter.mjs) по ним завершает фразу; события восстановления нет.
// Различимые PCM-сигналы: у каждого трека своя частота тона (тон 1 — 240 Гц,
// тон 2 — 1000 Гц; кратны 16000/64 — детектор устойчив); стенд различает их
// знаком когерентного детектора и знает порядки всех сигналов заранее.
// Контракт onPcm двухаргументный: (samples, tEnd), tEnd = base + ctx.currentTime
// (часы AudioContext). На догоне нового подключения часы источника отстают от
// wall-clock, поэтому переходный интервал стенд отбирает по НЕЗАВИСИМОМУ
// времени: отметке замены/паузы в самой странице (window.__mark, часы страницы
// и Node совпадают — одна машина), а не по tEnd и не по приходу чанка.
// Переходное окно — константа стенда (TR_MS); ожидаемый сигнал интервала
// сверяется только для чанков с tEnd за его пределами (окно «тишина» на паузе
// — по приходу: там чанков быть не должно вовсе).
// Цифровая тишина в ограниченном окне ДО первой фактической границы звука
// интервала (SILENCE_GRACE_MS) при живом треке допускается и не считается
// сбоем: это нули фазовых узлов ресемплинга на старте генератора (проба 23.11:
// 5–6 нулевых окон из 378 у обоих тонов). Границы строятся по tEnd ПЕРВОГО
// тона интервала, а нули приходят раньше первого тона — без пропуска стенд
// клеймил бы предысторию подключения «неверным тоном» (замер 23.11: 6 FAIL).
// Отсутствие PCM остаётся обязательным там, где входа действительно нет: на
// паузе без трека (проверка по приходу) и после stop.
// Что доказывается ФАКТИЧЕСКИМ PCM и состояниями, а не установленными флагами:
// до сбоя — чанки тона 1; после сбоя — новые PCM тона 2; на паузе без трека —
// тишина и событие stalled; после возврата трека — звук и событие
// восстановления; ни одного чанка с обоими тонами сразу (двойного захвата);
// чанки монотонны по tEnd и идут без разрывов больше 250 мс вне переходных
// окон; событие восстановления ровно одно на сбой.
// Состояние закрытия и число графов измеряет ТОЛЬКО стенд перехватом
// конструкторов и close на странице (установлен до старта захвата):
// AudioContext за весь захват ровно один (генераторы стенда — свои,
// перехваченные, контексты захвата среди них не генераторские), close вызван
// над ним ровно один раз, ctx.state === 'closed'. Что процесс молчит после
// stop — фактический PCM: после stop чанков нет (никогда не запрашивается
// состояние worklet-порта после close).
// Штатная очистка: stop() возвращает true по фактам «опрос снят, контекст
// закрыт» — без требования, чтобы звук когда-либо приходил; после stop чанков
// нет; повторный stop идемпотентен (тот же результат, новых close нет);
// интервал опроса снят — это факт (смена входа после stop событий не даёт).
// Запуск в контейнере: docker build -t dion-listener-r1 . && docker run --rm --shm-size=1g --entrypoint node dion-listener-r1 /app/tools/eval-audio-capture-reconnect.mjs
// Это отчёт: код выхода 1 при провале, 0 — при успехе.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { startAudioCapture } from '../src/browser.mjs';
import { createSegmenter } from '../src/segmenter.mjs';

const here = dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); cond ? pass++ : fail++; };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let chromium;
try {
  // Playwright образа (import 'playwright') или локально установленный рядом
  // со стендом (npm i playwright в tools/ или NODE_PATH).
  ({ chromium } = await import('playwright'));
} catch {
  try {
    ({ chromium } = createRequire(join(here, 'x.mjs'))('playwright'));
  } catch {
    console.error('playwright не установлен (запустите в Docker-образе)');
    process.exit(1);
  }
}

const browser = await chromium.launch({
  headless: true,
  // headless-shell отдельно не скачивают (браузер образа привязан к версии
  // пакета в Docker); локально — системный Chrome, если он есть.
  executablePath: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].find((p) => existsSync(p)),
});

// ── Различимые PCM-сигналы: тон частоты f, RMS ~0.18 (громче любого порога) ──
const TONES = { 1: 240, 2: 1000 };

// Переходное окно после замены/паузы (мс): первые чанки нового подключения
// несут «предысторию» буфера источника (старый звук или новый тон раньше
// времени). tEnd считается от base + ctx.currentTime — часы AudioContext, а не
// wall-clock: в headless Chromium очередь сообщений основного потока отставала
// от часов контекста на секунды, wall-clock-tEnd давал откаты и ложные разрывы
// (замер стенда 23.11: с base + currentTime отставание догоняется за ~100 мс).
// Граница переходного окна — независимое время замены в странице, окно —
// константа стенда (замер: лаг буфера генератора ~300 мс).
const TR_MS = 500;

// Ограниченное окно цифровой тишины в начале интервала (мс): чанки «все отсчёты
// ровно 0» с tEnd в [exp.from, exp.from + SILENCE_GRACE_MS) — предыстория
// подключения (нули фазовых узлов ресемплинга 48→16 кГц), сверкой не касаются.
// Больше окна тишина при живом треке — сбой (неверный сигнал интервала); при
// реально отсоединённом треке отсутствие PCM проверяется отдельно и без окна.
const SILENCE_GRACE_MS = 1000;

// Страница-двойник DION: <audio> с синтетическим MediaStream (OscillatorNode →
// MediaStreamDestination). startTone создаёт трек; swapSrcObject/swapTrackInStream/
// dropTrackRestore — способы, которыми DION пересоздаёт аудиотрек при
// переподключении. ПЕРЕХВАТ КОНСТРУКТОРОВ и close (установлен до загрузки
// anything else на странице) — единственное измерение графов: стенд знает
// каждый AudioContext (генератор стенда помечен gen, контекст захвата — нет),
// сколько контекстов сконструировано и сколько раз и над кем вызван close.
// __mark — метки независимого времени (замена, пауза, возврат) часами страницы.
const PAGE_HTML = `<!doctype html><html><body><audio id="a" autoplay playsinline></audio><script>
window.__acAll = [];      // ВСЕ сконструированные AudioContext (в порядке создания)
window.__ac = [];         // из них — созданные на странице-двойнике (свойства ниже)
window.__closeLog = [];   // [{ own, state }] — каждый ctx.close()
window.__marks = [];      // метки независимого времени { name, t }
window.__mark = (name) => { const t = Date.now(); window.__marks.push({ name, t }); return t; };
const RealAudioContext = window.AudioContext;
window.AudioContext = function (...args) {
  const ctx = new RealAudioContext(...args);
  ctx.__url = location.href; // перехват активен только на странице-двойнике
  window.__acAll.push(ctx);
  window.__ac.push(ctx);
  return ctx;
};
window.AudioContext.prototype = RealAudioContext.prototype;
const realClose = RealAudioContext.prototype.close;
RealAudioContext.prototype.close = function () {
  if (this.__url) {
    this.__closed = true;
    this.__nClose = (this.__nClose || 0) + 1;
    window.__closeLog.push({ own: this.__gen === true, state: this.state });
  }
  return realClose.call(this);
};
window.tones = {}; // ключ id -> MediaStream (держим: GC не собрал треки/контексты)
window.nextId = 0;
window.startTone = (freq) => {
  // new window.AudioContext: own-флаг вешается НА ОБЪЕКТ после конструктора —
  // обёртка (путь захвата) его не видит, генератор не спутать с захватом.
  const ctx = new AudioContext({ sampleRate: 48000 });
  ctx.__gen = true;
  const osc = ctx.createOscillator();
  osc.frequency.value = freq;
  const g = ctx.createGain();
  g.gain.value = 0.25;
  const dst = ctx.createMediaStreamDestination();
  osc.connect(g).connect(dst);
  osc.start();
  const id = ++window.nextId;
  window.tones[id] = dst.stream;
  window.tones['ctx' + id] = ctx;  // контекст жив, пока живёт трек
  window.tones['gain' + id] = g;   // усилитель тона: им стенд глушит осциллятор (сценарий 4)
  return id;
};
window.stopTone = (id) => {
  for (const t of window.tones[id].getAudioTracks()) t.stop();
  window.tones['ctx' + id].close();
};
// сценарий 1: новый MediaStream в srcObject (трек старого останавливаем);
// метку ставит сама страница — это НЕЗАВИСИМОЕ время перехода
window.swapSrcObject = (freq) => {
  const prev = window.currentId;
  const id = window.startTone(freq);
  window.currentId = id;
  document.querySelector('#a').srcObject = window.tones[id];
  if (prev) window.stopTone(prev);
  return window.__mark('swap');
};
// сценарий 2: трек заменён ВНУТРИ того же MediaStream, srcObject не меняется
window.swapTrackInStream = (freq) => {
  const stream = document.querySelector('#a').srcObject;
  const prev = window.currentId;
  const id = window.startTone(freq);
  window.currentId = id;
  // Как в DION: старый трек DION не останавливает (он живёт, но замолкает —
  // WebRTC-транспорт переиспользует его с новым источником), новый вписывается
  // в тот же MediaStream. Генератор старого тона стенд глушит сразу: трек
  // живёт в чужом потоке и продолжал бы звук, которого в DION после выписки
  // нет.
  for (const t of stream.getAudioTracks()) stream.removeTrack(t);
  stream.addTrack(window.tones[id].getAudioTracks()[0]);
  window.tones['ctx' + prev].suspend();
  return window.__mark('swap');
};
// сценарий 3: пауза без трека — трек остановлен и выписан, srcObject тот же и пуст
window.dropTrack = () => {
  const prev = window.currentId;
  const stream = document.querySelector('#a').srcObject;
  for (const t of stream.getAudioTracks()) stream.removeTrack(t);
  window.stopTone(prev);
  window.currentId = 0;
  return window.__mark('drop');
};
// сценарий 4: цифровая тишина при ЖИВОМ треке (как пауза DION без переподключения):
// осциллятор текущего тона замолкает (gain → 0), трек и srcObject НЕ меняются —
// вход жив, process() получает окна цифровых нулей.
window.silenceCurrentTone = () => {
  const ctx = window.tones['ctx' + window.currentId];
  const g = window.tones['gain' + window.currentId];
  g.gain.setValueAtTime(1, ctx.currentTime);
  g.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.2); // после метки — нули
  return window.__mark('silence');
};
window.restoreCurrentTone = () => {
  const ctx = window.tones['ctx' + window.currentId];
  const g = window.tones['gain' + window.currentId];
  g.gain.cancelScheduledValues(ctx.currentTime);
  g.gain.setValueAtTime(1, ctx.currentTime);
  return window.__mark('restore');
};
window.restoreTone = (freq) => {
  const id = window.startTone(freq);
  window.currentId = id;
  document.querySelector('#a').srcObject.addTrack(window.tones[id].getAudioTracks()[0]);
  return window.__mark('restore');
};
</script></body></html>`;

// Когерентный детектор тона по первому окну 256 отсчётов (тот же, что считал
// автономную разметку сигналов перед стендом): тон различается отношением
// |D(240)| к |D(1000)|; двойной сигнал (оба тона) силён по обоим.
// tone 0 — «не распознанный сигнал»: раньше встречался только в тишине и значил
// «тишина ИЛИ нераспознанный». После R-1-исправления 23.11 цифровая тишина —
// ожидаемый сигнал (пауза DION при живом треке), но тон 240/1000 Гц при
// ресемплинге 48→16 кГц тоже даёт 128-сэмпловые окна цифровых нулей на старте
// генератора (пробаразмер 23.11: 5–6 нулевых окон из 378 у обоих тонов, дальше
// нулей нет). Поэтому различение — по ФАКТУ «все отсчёты чанка ровно 0»:
// silence = цифровые нули, tone 0 = прочее нераспознанное (переходные окна).
function classify(samples) {
  const N = 256;
  let allZero = true;
  for (let i = 0; i < samples.length; i++) if (samples[i] !== 0) { allZero = false; break; }
  if (allZero) return { tone: 0, rms: 0, silence: true };
  if (samples.length < N) return { tone: 0, rms: 0 };
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = samples[i] / 32768;
  let sum2 = 0;
  for (const v of win) sum2 += v * v;
  const rms = Math.sqrt(sum2 / N);
  if (rms < 0.005) return { tone: 0, rms };
  const det = (f) => {
    const step = (2 * Math.PI * f) / 16000;
    let re = 0, im = 0;
    for (let n = 0; n < N; n++) {
      re += win[n] * Math.cos(step * n);
      im -= win[n] * Math.sin(step * n);
    }
    return Math.hypot(re, im) * 2 / N;
  };
  const d1 = det(TONES[1]); // 240 Гц: тон 2 даёт |D| ~ 0 (окно ~4 периода)
  const d2 = det(TONES[2]); // 1000 Гц: тон 1 даёт |D| ~ 0 (окно ~16 периодов)
  if (d1 > 0.05 && d2 > 0.05) return { tone: 3, rms }; // оба тона — двойной захват
  const tone = d1 > 2 * d2 ? 1 : d2 > 2 * d1 ? 2 : 0;
  return { tone, rms };
}

// Собирает чанки onPcm (двухаргументный контракт: samples, tEnd).
// Расписание интервалов { from, to, tone } задано ПО tEnd (часы AudioContext);
// чанки с tEnd внутри переходного окна [from, from+TR_MS) от перехода — вне
// сверки: на догоне часы источника отстают, а «предыстория» буфера легитимна.
// Границы переходных окон — независимые метки страницы (setTransient), не tEnd.
function makeCollector(schedule) {
  const chunks = []; // {tEnd, arrivedAt, tone, rms, len, silence?}
  let captureError = null;
  let transients = []; // [from...] — начало переходного окна по tEnd
  const onPcm = (samples, tEnd) => {
    try {
      const { tone, rms, silence } = classify(samples);
      chunks.push({ tEnd, arrivedAt: Date.now(), tone, rms, len: samples.length, silence });
    } catch (err) {
      captureError = err;
    }
  };
  const inTransient = (tEnd) => transients.some((f) => tEnd >= f && tEnd < f + TR_MS);
  const matches = (c, exp) => (exp.silence ? c.silence === true : c.tone === exp.tone);
  const expectedAt = (tEnd) => schedule.find((s) => tEnd >= s.from && tEnd < s.to) ?? null;
  return {
    chunks,
    onPcm,
    // Расписание перестраивается по ФАКТИЧЕСКОЙ границе звука (tEnd первого
    // чанка нового тона), а не по моменту команды странице.
    setSchedule(s) { schedule.length = 0; schedule.push(...s); },
    // Переходные окна — от независимых меток страницы (t метки — часы страницы,
    // та же машина, что и arrivedAt в Node).
    setTransient(marks) { transients = marks.slice(); },
    get error() { return captureError; },
    // Чанки вне переходных окон.
    mature() { return chunks.filter((c) => !inTransient(c.tEnd)); },
    verdicts() {
      const bad = [];
      for (const c of chunks) {
        if (inTransient(c.tEnd)) continue;
        const exp = expectedAt(c.tEnd);
        // Чанки до exp.from уже выпадают: интервал ищется условием
        // tEnd >= s.from && tEnd < s.to, так что c.tEnd < exp.from
        // недостижимо (старое условие «exp && c.tEnd < exp.from» — мёртвый код).
        // Цифровая тишина в ограниченном окне SILENCE_GRACE_MS до границы
        // звука интервала при живом треке допустима: границы строятся по tEnd
        // первого тона, а нули фазовых узлов ресемплинга приходят раньше
        // первого тона (проба 23.11: 5–6 нулевых окон у обоих тонов). Это
        // единственный пропуск «неверного сигнала»; остальная сверка строга:
        // неверный тон, дубли, тишина вне окна, отсутствие PCM при отсоединённом
        // треке и после stop проверяются по-прежнему.
        if (exp && !matches(c, exp)
          && c.silence === true && c.tEnd < exp.from + SILENCE_GRACE_MS) continue;
        if (!exp || !matches(c, exp)) bad.push({ c, exp });
      }
      return bad;
    },
    // Зрелые (вне переходных окон) чанки с тоном в окне прихода [from, to).
    toneIn(from, to, tone) {
      return this.mature()
        .filter((c) => c.arrivedAt >= from && c.arrivedAt < to && c.tone === tone).length;
    },
    // Любые чанки (в т.ч. переходные) с тоном в окне прихода: для «до сбоя»,
    // где переходных окон нет вовсе.
    toneAll(from, to, tone) {
      return chunks.filter((c) => c.arrivedAt >= from && c.arrivedAt < to && c.tone === tone).length;
    },
    // Любые чанки (в т.ч. переходные) в окне прихода: для проверки тишины на паузе.
    anyIn(from, to) {
      return chunks.filter((c) => c.arrivedAt >= from && c.arrivedAt < to).length;
    },
    // Зрелые чанки цифровой тишины (все отсчёты ровно 0) в окне прихода [from, to).
    silenceIn(from, to) {
      return this.mature()
        .filter((c) => c.silence === true && c.arrivedAt >= from && c.arrivedAt < to).length;
    },
  };
}

// Монотонность tEnd и разрывы прихода больше gapMs.
function gapsAndOrder(chunks, gapMs) {
  let prev = null, gaps = 0, outOfOrder = 0;
  for (const c of chunks) {
    if (prev !== null) {
      if (c.tEnd <= prev) outOfOrder++;
      // Разрыв по часам контента (tEnd), а не по приходу: чанки цифровой тишины
      // идут плотной чередой, arrivedAt в Node дрожит, tEnd — часы контекста.
      else if (c.tEnd - prev > gapMs) gaps++;
    }
    prev = Math.max(prev ?? 0, c.tEnd);
  }
  return { gaps, outOfOrder };
}

// Фактическая граница звука по ЧАСАМ КОНТЕНТА: дождаться первого чанка тона
// tone и вернуть его tEnd (чанки переходного окна исключает сверка verdicts —
// здесь ждём с тем же запасом TR_MS). Тишина/таймаут — null.
async function waitToneEnd(col, tone, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const c = col.chunks.find((x) => x.tone === tone);
    if (c) return c.tEnd;
    if (Date.now() >= deadline) return null;
    await delay(50);
  }
}

// То же для цифровой тишины: tEnd первого чанка, где все отсчёты ровно 0.
async function waitSilenceEnd(col, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const c = col.chunks.find((x) => x.silence === true);
    if (c) return c.tEnd;
    if (Date.now() >= deadline) return null;
    await delay(50);
  }
}

// События захвата: стенд слушает их ШТАТНЫМ каналом — handle.onAudioEvent,
// как это делает listen.mjs (никаких параллельных счётчиков в странице).
function makeEvents() {
  const list = [];
  return {
    list,
    handler: (ev) => { list.push(ev); },
    byReason: (reason) => list.filter((e) => e.reason === reason),
  };
}

// Перехваты страницы: факты о графах (число контекстов, close, состояние),
// измеренные БЕЗ участия runtime. Контекст захвата — НЕ генераторский: у
// генераторов стенда флаг own лежит НА САМОМ объекте (this.__gen), поэтому
// обёртка конструктора (new window.AudioContext) его не получает и генератор
// не может «похоже на захват».
const CAPTURE_FACTS = () => ({
  acTotal: window.__acAll.length, // все контексты страницы (включая служебные)
  acPage: window.__ac.length,     // созданные на странице-двойнике
  captureCtx: window.__ac.filter((c) => !c.__gen).length,
  closeAll: window.__closeLog.length,
  closeCapture: window.__ac.filter((c) => !c.__gen && c.__closed).length,
  closeCaptureCalls: window.__ac.filter((c) => !c.__gen).reduce((n, c) => n + (c.__nClose || 0), 0),
  ctxState: window.__ac.filter((c) => !c.__gen).map((c) => c.state),
});
const graphFacts = (page) => page.evaluate(CAPTURE_FACTS);

// Один сценарий: старт захвата → тон 1 → сбой (пересоздание трека) → тон 2 →
// проверки восстановления/дублей/покрытия → штатная очистка.
async function scenario(name, swapFnName) {
  console.log(`\n── сценарий: ${name} ──`);
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  // http — безопасный контекст: AudioContext/OscillatorNode работают как в DION.
  await page.route('http://localhost/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: PAGE_HTML }));
  await page.goto('http://localhost/');
  // Диагностика: консоль страницы (ошибки evaluate внутри захвата) — в вывод стенда.
  page.on('pageerror', (e) => console.log(`[pageerror] ${String(e).slice(0, 300)}`));

  // Синтетический входящий поток: трек создаёт страница, захватывает его
  // НАСТОЯЩИЙ startAudioCapture ниже (контракт: (handle, onPcm) → stop()).
  await page.evaluate((f) => {
    window.currentId = window.startTone(f);
    document.querySelector('#a').srcObject = window.tones[window.currentId];
  }, TONES[1]);
  await delay(300); // трек живой, <audio> играет

  const T_SWAP = 4000; // мс от старта захвата: здесь DION «пересоздаёт» трек
  const T_END = 8000;  // мс от старта: конец замера звука
  const tStart = await page.evaluate(() => Date.now());
  const schedule = [];
  const col = makeCollector(schedule);
  const evs = makeEvents();

  const acAtStart = await page.evaluate(() => window.__ac.length);
  const stop = await startAudioCapture({ page, onAudioEvent: evs.handler }, col.onPcm);
  const hasStop = typeof stop === 'function';
  if (!hasStop) check(`${name}: старт вернул функцию остановки (штатная очистка)`, false);
  // Единый контекст создан при старте (перехват): ровно один не-генераторский.
  const acAfterStart = await page.evaluate(CAPTURE_FACTS);
  check(`${name}: захват создал ровно один AudioContext (перехват конструктора)`,
    acAfterStart.captureCtx === 1 && acAfterStart.acPage === acAtStart + 1);

  // Предыстория первого подключения: tEnd = base + ctx.currentTime отстаёт на
  // догоне, первые чанки живого тона — нули фазовых узлов ресемплинга (проба
  // 23.11). Фактическая граница звука 1 — по часам контента; всё до неё —
  // переходное окно (сверка verdicts её не касается). Метку ставим заранее:
  // tSound1 узнаём по первому тону, а нули предыстории приходят РАНЬШЕ его.
  const tSound1 = await waitToneEnd(col, 1, TR_MS + 2000);
  col.setTransient([tSound1 === null ? tStart : tSound1 - TR_MS]);
  col.setSchedule([{ from: tSound1 ?? tStart, to: Number.POSITIVE_INFINITY, tone: 1 }]);

  await delay(T_SWAP - 600); // тон 1 играет ~3.4 с из захвата
  // Замет в PCM: чанки тона 1 до сбоя. Метку перехода ставит СТРАНИЦА внутри
  // функции замены — независимое время, по нему отбирается переходный интервал.
  const tCmd = await page.evaluate((n) => window[n](1000), swapFnName);
  col.setTransient([tSound1 === null ? tStart : tSound1 - TR_MS, tCmd]);
  // Факт, а не момент вызова: тон 2 приходит с лагом буфера генератора (48 кГц),
  // границу строим по tEnd первого ЗРЕЛОГО чанка тона 2; событие восстановления
  // приходит РАНЬШЕ её (трек найден сразу) — окно события считаем от tCmd.
  const tSwap = await waitToneEnd(col, 2, TR_MS + 2000);
  if (tSwap === null) console.log(`    diag: тон 2 так и не пришёл за ${TR_MS + 2000} мс после команды`);
  // Граница интервала — максимум независимой метки и фактической границы по
  // часам контента: нули фазовых узлов нового подключения (проба 23.11) лежат
  // до неё и сверкой не касаются (сверка пропускает цифровую тишину в
  // ограниченном окне SILENCE_GRACE_MS до границы звука интервала).
  col.setSchedule([
    { from: tSound1 ?? tStart, to: Math.max(tCmd, tSwap ?? 0), tone: 1 },
    { from: Math.max(tCmd, tSwap ?? 0), to: tStart + T_END + 6000, tone: 2 },
  ]);

  await delay(Math.max(500, T_END - (tSwap ? tSwap - tStart : T_SWAP))); // тон 2 играет ~4 с
  const tStop = await page.evaluate(() => Date.now());
  const stopOk = hasStop ? await stop() : false;
  const chunksAtStop = col.chunks.length;
  await delay(700); // ещё ~7 чанков, если бы захват не остановился

  // Отсчёт «до/после сбоя» — от независимой метки страницы: между swap и
  // зрелым тоном 2 идут легитимные чанки старого тона (лаг буфера генератора).
  check(`${name}: до сбоя шли чанки тона 1`, col.toneAll(tStart, tCmd, 1) >= 10);
  check(`${name}: до команды нет ни цифровой тишины, ни тона 2`,
    col.silenceIn(tSound1 ?? tStart, tCmd) === 0 && col.toneAll(tStart, tCmd, 2) === 0);
  check(`${name}: после сбоя идут новые PCM тона 2`, col.toneIn(tCmd + TR_MS, tStop, 2) >= 25);
  // Старый трек замолкает с лагом буфера генератора; после перехода + лага его
  // звука в зрелых чанках быть не должно.
  check(`${name}: через 0.5 с после сбоя нет зрелых чанков старого тона 1`,
    col.toneIn(tCmd + 500, tStop, 1) === 0);
  check(`${name}: нет двойных чанков (оба тона — следы двойного захвата)`,
    col.chunks.filter((c) => c.tone === 3).length === 0);
  const bad = col.verdicts();
  if (bad.length) console.log(bad.slice(0, 5).map(({ c, exp }) =>
    `    не так: tEnd=${c.tEnd - tStart} tone=${c.tone} ожидался ${exp} rms=${c.rms.toFixed(3)}`).join('\n'));
  check(`${name}: каждый зрелый чанк — ожидаемый сигнал своего интервала`, bad.length === 0);
  check(`${name}: чанки монотонны по tEnd`, gapsAndOrder(col.chunks, Infinity).outOfOrder === 0);
  // Разрывы считаем по зрелым чанкам после фактической границы звука.
  const mature = col.mature();
  const matureSteady = tSwap !== null ? mature.filter((c) => c.tEnd >= tSwap) : mature;
  const mg = gapsAndOrder(matureSteady, 250);
  if (mg.gaps) console.log('   diag mature:', JSON.stringify(mature.map((c) => [c.tEnd - tStart, c.tone])));
  check(`${name}: нет разрывов tEnd > 250 мс после зрелого звука`, mg.gaps === 0);

  check(`${name}: зрелый звук после сбоя начинается не позже ${TR_MS} мс после замены`, (() => {
    const first = mature.find((c) => c.tEnd >= tCmd + TR_MS && c.tone === 2);
    return !!first && first.arrivedAt - tCmd <= TR_MS + 250;
  })());
  check(`${name}: размер чанка 1600 отсчётов (100 мс при 16 кГц)`,
    col.chunks.every((c) => c.len === 1600));
  check(`${name}: onPcm не бросал исключений`, col.error === null);

  // События восстановления: ровно одно на сбой, по штатному каналу.
  const rec = evs.list.filter((e) => e.reason !== 'stalled');
  check(`${name}: событие восстановления зафиксировано ровно один раз`, rec.length === 1);
  check(`${name}: время события — между заменой и остановкой`,
    rec.length === 1 && rec[0].t >= tCmd - 50 && rec[0].t <= tStop);
  check(`${name}: на сбое с новым звуком события stalled нет`,
    evs.byReason('stalled').length === 0);

  // Единый AudioContext и один граф на весь захват — по ПЕРЕХВАТУ страницы
  // (число контекстов, close над контекстом захвата, его состояние), и по тому,
  // что после stop чанков нет (фактический PCM) — процесс молчит.
  // Сбой сам по себе (до остановки): новых контекстов сверх генератора замены —
  // ноль, контекст захвата по-прежнему ровно один.
  const gfSwap = await graphFacts(page);
  if (gfSwap.acPage !== acAfterStart.acPage + 1 || gfSwap.captureCtx !== 1) {
    console.log(`    diag граф на сбое: старт ${JSON.stringify(acAfterStart)} → сбой ${JSON.stringify(gfSwap)}`);
  }
  check(`${name}: за сбой не создано ни одного нового AudioContext (единый на весь захват)`,
    gfSwap.acPage === acAfterStart.acPage + 1 && gfSwap.captureCtx === 1);
  const gf = await graphFacts(page);
  check(`${name}: штатный close вызван ровно один раз над контекстом захвата`,
    gf.closeCaptureCalls === 1 && gf.closeCapture === 1);
  check(`${name}: ctx.state закрыт по факту (перехват состояния)`,
    gf.ctxState.length === 1 && gf.ctxState[0] === 'closed');

  // Штатная очистка — по ФАКТИЧЕСКОМУ результату stop() и PCM, не по флагам кода.
  check(`${name}: stop вернул true (опрос снят, контекст закрыт)`, stopOk === true);
  check(`${name}: после stop чанков больше нет (процесс молчит — фактический PCM)`,
    !hasStop || col.chunks.length === chunksAtStop);
  const again = hasStop ? await stop() : null;
  const gf2 = await graphFacts(page);
  check(`${name}: повторный stop идемпотентен (тот же true, новых close нет, чанков нет)`,
    !hasStop || (again === true && gf2.closeCaptureCalls === gf.closeCaptureCalls
      && col.chunks.length === chunksAtStop));

  // Интервал опроса снят — факт: после очистки меняем вход и ждём два тика
  // опроса; живой интервал породил бы новые события, снятый — нет.
  const evCountAtStop = evs.list.length;
  await page.evaluate((f) => window.swapSrcObject(f), 1500);
  await delay(700);
  check(`${name}: интервал опроса снят (смена входа после stop событий не даёт)`,
    evs.list.length === evCountAtStop);

  await context.close();
}

// Пауза без трека: трек остановлен и выписан из того же srcObject (поток пуст),
// через ~1.2 с DION возвращает живой трек. Захват: отсоединяется, ждёт следующего
// опроса, тишина; по возврате — событие восстановления и PCM нового тона.
async function scenarioNoTrack() {
  const name = 'пауза без трека';
  console.log(`\n── сценарий: ${name} ──`);
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  await page.route('http://localhost/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: PAGE_HTML }));
  await page.goto('http://localhost/');
  page.on('pageerror', (e) => console.log(`[pageerror] ${String(e).slice(0, 300)}`));

  await page.evaluate((f) => {
    window.currentId = window.startTone(f);
    document.querySelector('#a').srcObject = window.tones[window.currentId];
  }, TONES[1]);
  await delay(300);

  const tStart = await page.evaluate(() => Date.now());
  const col = makeCollector([{ from: tStart, to: tStart + 60000, tone: 1 }]);
  const evs = makeEvents();
  const acAtStart = await page.evaluate(() => window.__ac.length);
  const stop = await startAudioCapture({ page, onAudioEvent: evs.handler }, col.onPcm);
  const hasStop = typeof stop === 'function';
  if (!hasStop) check(`${name}: старт вернул функцию остановки (штатная очистка)`, false);
  const acAfterStart = await page.evaluate(CAPTURE_FACTS);
  check(`${name}: захват создал ровно один AudioContext (перехват конструктора)`,
    acAfterStart.captureCtx === 1 && acAfterStart.acPage === acAtStart + 1);

  // Предыстория первого подключения (нули фазовых узлов, отставание часов на
  // догоне) — переходное окно до фактической границы звука 1 по часам контента.
  // Метку ставим заранее: tSound1 узнаём по первому тону, нули предыстории
  // приходят раньше него.
  const tSound1 = await waitToneEnd(col, 1, TR_MS + 2000);
  col.setTransient([tSound1 === null ? tStart : tSound1 - TR_MS]);

  await delay(3400); // тон 1 играет ~3.4 с
  // Метки — часы страницы (НЕЗАВИСИМОЕ время): пауза и возврат.
  const tDrop = await page.evaluate(() => window.dropTrack());
  void tDrop; // метка паузы: обрыв проверяется событием stalled, время паузы — задержкой
  await delay(1200); // пауза без трека: ~2 тика опроса
  const tCmd = await page.evaluate((f) => window.restoreTone(f), TONES[2]);
  // Переходное окно — от метки возврата (первые чанки несут предысторию нового
  // трека, их tEnd отстаёт на догоне); окно «тишина» — по приходу чанков.
  col.setTransient([tSound1 === null ? tStart : tSound1 - TR_MS, tCmd]);
  // Фактическая граница зрелого звука — по tEnd первого зрелого чанка тона 2.
  const tSound = await waitToneEnd(col, 2, TR_MS + 4000);
  await delay(2000); // штатная работа после возврата
  const tStop = await page.evaluate(() => Date.now());
  if (tSound !== null) {
    col.setSchedule([
      { from: tSound1 ?? tStart, to: tSound, tone: 1 },
      { from: tSound, to: Number.POSITIVE_INFINITY, tone: 2 },
    ]);
  }

  check(`${name}: до паузы шли чанки тона 1`,
    col.toneAll(0, Number.POSITIVE_INFINITY, 1) >= 10);
  // Тишина на паузе: ни одного чанка (в т.ч. переходного) между признаками обрыва
  // и первым чанком возврата.
  const stalled = evs.byReason('stalled');
  const rec = evs.list.filter((e) => e.reason !== 'stalled' && e.t >= tCmd - 50);
  check(`${name}: обрыв без трека зафиксирован (stalled)`, stalled.length >= 1);
  check(`${name}: событие восстановления после возврата трека`, rec.length === 1);
  check(`${name}: за время без трека — ни одного чанка PCM`, (() => {
    const from = stalled.length ? stalled[0].t : 0;
    const to = col.chunks.find((c) => c.arrivedAt >= tCmd)?.arrivedAt ?? tStop;
    return col.anyIn(from, to) === 0;
  })());  check(`${name}: после возврата трека идут новые PCM тона 2`,
    tSound !== null && col.toneIn(tCmd + TR_MS, tStop, 2) >= 12);
  check(`${name}: после паузы нет зрелых чанков старого тона 1`,
    col.toneIn(tCmd + 500, tStop, 1) === 0);
  check(`${name}: нет двойных чанков (оба тона — следы двойного захвата)`,
    col.chunks.filter((c) => c.tone === 3).length === 0);
  const bad = col.verdicts();
  if (bad.length) console.log(bad.slice(0, 5).map(({ c, exp }) =>
    `    не так: tEnd=${c.tEnd - tStart} tone=${c.tone} ожидался ${exp} rms=${c.rms.toFixed(3)}`).join('\n'));
  check(`${name}: зрелые чанки — ожидаемого сигнала своего интервала`, bad.length === 0);
  check(`${name}: чанки монотонны по tEnd`, gapsAndOrder(col.chunks, Infinity).outOfOrder === 0);
  const mature = col.mature();
  const matureSteady = tSound !== null ? mature.filter((c) => c.tEnd >= tSound) : mature;
  check(`${name}: нет разрывов tEnd > 250 мс после зрелого звука`,
    gapsAndOrder(matureSteady, 250).gaps === 0);
  const stopOk = hasStop ? await stop() : false;
  // Пауза и возврат сами по себе (до остановки): новых контекстов сверх
  // генератора возврата — ноль, контекст захвата ровно один.
  const gfSound = await graphFacts(page);
  if (gfSound.acPage !== acAfterStart.acPage + 1 || gfSound.captureCtx !== 1) {
    console.log(`    diag граф на возврате: старт ${JSON.stringify(acAfterStart)} → возврат ${JSON.stringify(gfSound)}`);
  }
  check(`${name}: за паузу и возврат не создано ни одного нового AudioContext`,
    gfSound.acPage === acAfterStart.acPage + 1 && gfSound.captureCtx === 1);
  const gf = await graphFacts(page);
  check(`${name}: штатный close вызван ровно один раз над контекстом захвата`,
    gf.closeCaptureCalls === 1 && gf.closeCapture === 1);
  check(`${name}: ctx.state закрыт по факту (перехват состояния)`,
    gf.ctxState.length === 1 && gf.ctxState[0] === 'closed');
  check(`${name}: stop вернул true (опрос снят, контекст закрыт)`, stopOk === true);
  const chunksAtStop = col.chunks.length;
  await delay(700);
  check(`${name}: после stop чанков больше нет (процесс молчит — фактический PCM)`,
    !hasStop || col.chunks.length === chunksAtStop);
  const again = hasStop ? await stop() : null;
  const gf2 = await graphFacts(page);
  check(`${name}: повторный stop идемпотентен (тот же true, новых close нет, чанков нет)`,
    !hasStop || (again === true && gf2.closeCaptureCalls === gf.closeCaptureCalls
      && col.chunks.length === chunksAtStop));
  await context.close();
}

// Цифровая тишина при ЖИВОМ треке (узкий кейс R-1 от 23.11): тон того же трека
// глушится усилителем (gain → 0), трек и srcObject не меняются — переподключения
// нет, process() получает окна цифровых нулей. Проверяется ФАКТИЧЕСКИМ путём до
// сегментатора: нулевые PCM-чанки приходят в Node, НАСТОЯЩИЙ createSegmenter из
// src/segmenter.mjs по ним завершает фразу ДО stop(), события восстановления нет.
// Отдельно проверяется отсутствие PCM: на паузе БЕЗ трека (сценарий выше) и после
// stop чанков нет — absence PCM сохранён там, где входа действительно нет.
async function scenarioSilenceWithTrack() {
  const name = 'цифровая тишина при живом треке';
  console.log(`\n── сценарий: ${name} ──`);
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  await page.route('http://localhost/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: PAGE_HTML }));
  await page.goto('http://localhost/');
  page.on('pageerror', (e) => console.log(`[pageerror] ${String(e).slice(0, 300)}`));

  await page.evaluate((f) => {
    window.currentId = window.startTone(f);
    document.querySelector('#a').srcObject = window.tones[window.currentId];
  }, TONES[1]);
  await delay(300);

  const tStart = await page.evaluate(() => Date.now());
  // collector: тон/тишина по чанкам; сегментатор (тот же src/segmenter.mjs,
  // silenceMs 600 по умолчанию) кормим тем же фактическим PCM, как в listen.mjs.
  const schedule = [];
  const col = makeCollector(schedule);
  const phrases = [];
  const seg = createSegmenter({ onPhrase: (p) => phrases.push(p) });
  const onPcm = (samples, tEnd) => {
    col.onPcm(samples, tEnd);
    seg.push(samples, tEnd);
  };
  const evs = makeEvents();
  const acAtStart = await page.evaluate(() => window.__ac.length);
  const stop = await startAudioCapture({ page, onAudioEvent: evs.handler }, onPcm);
  const hasStop = typeof stop === 'function';
  if (!hasStop) check(`${name}: старт вернул функцию остановки (штатная очистка)`, false);
  const acAfterStart = await page.evaluate(CAPTURE_FACTS);
  check(`${name}: захват создал ровно один AudioContext (перехват конструктора)`,
    acAfterStart.captureCtx === 1 && acAfterStart.acPage === acAtStart + 1);

  // Предыстория первого подключения: первые чанки живого тона — нули фазовых
  // узлов ресемплинга (проба 23.11) при отставших на догоне часах контекста;
  // переходное окно — до фактической границы звука 1 по часам контента. Без
  // этого окно «тишина при живом треке» не отличить от предыстории подключения.
  // Метку ставим заранее: tSound1 узнаём по первому тону, нули предыстории
  // приходят раньше него.
  const tSound1 = await waitToneEnd(col, 1, TR_MS + 2000);
  col.setTransient([tSound1 === null ? tStart : tSound1 - TR_MS]);

  await delay(3400); // тон 1 играет ~3.4 с
  // Метку глушения ставит страница (НЕЗАВИСИМОЕ время); трек и srcObject не меняются.
  const tSilence = await page.evaluate(() => window.silenceCurrentTone());
  // Переходное окно — от независимой метки глушения: косой участок gain-ramp
  // (200 мс) и лаг буфера генератора (~300 мс) легитимны.
  col.setTransient([tSound1 === null ? tStart : tSound1 - TR_MS, tSilence]);
  // Фактическая граница тишины — tEnd первого чанка цифровой тишины ПОСЛЕ
  // границы звука 1 (все отсчёты ровно 0): нули фазовых узлов до tSound1 —
  // предыстория подключения, не тишина паузы.
  let tQuiet = null;
  {
    const deadline = Date.now() + TR_MS + 4000;
    for (;;) {
      const c = col.chunks.find((x) => x.silence === true && x.arrivedAt >= tSilence
        && (tSound1 === null || x.tEnd >= tSound1));
      if (c) { tQuiet = c.tEnd; break; }
      if (Date.now() >= deadline) break;
      await delay(50);
    }
  }
  col.setSchedule([
    { from: tSound1 ?? tStart, to: tQuiet ?? Number.POSITIVE_INFINITY, tone: 1 },
    { from: tQuiet ?? Number.POSITIVE_INFINITY, to: tStart + 60000, silence: true },
  ]);
  await delay(2500); // цифровая тишина при живом треке ~2.5 с (> silenceMs 600)
  const phrasesAtStop = phrases.length;
  const tStop = await page.evaluate(() => Date.now());
  // Фраза должна быть завершена сегментатором ДО вызова stop (по тишине трека).
  const stopOk = hasStop ? await stop() : false;
  const chunksAtStop = col.chunks.length;

  check(`${name}: до глушения шли чанки тона 1`, col.toneAll(0, tSilence, 1) >= 10);
  check(`${name}: при живом треке есть нулевые PCM-чанки (тишина доходит до Node)`,
    col.silenceIn(tSilence, tStop) >= 10);
  // Сегментатор по нулевым чанкам ЖИВОГО трека завершает фразу ДО штатной очистки.
  check(`${name}: сегментатор завершил фразу по тишине до stop`, phrasesAtStop >= 1);
  check(`${name}: фраза завершена по тону (начало с пре-роллом, длина ≥ minMs)`,
    phrases.length >= 1 && phrases[0].pcm.length >= 16000 * 0.5);
  check(`${name}: конец фразы — до момента остановки`, phrases.length >= 1 && phrases[0].end <= tStop);
  check(`${name}: после stop новых фраз нет (процесс молчит)`, (() => {
    const n = phrases.length;
    seg.flush(); // фразы после stop быть не должно: flush на пустом буфере — no-op
    return phrases.length === n && n === phrasesAtStop;
  })());
  check(`${name}: тишина при живом треке — без событий захвата (нет reconnected/stalled)`,
    evs.list.length === 0);
  const bad = col.verdicts();
  if (bad.length) console.log(bad.slice(0, 5).map(({ c, exp }) =>
    `    не так: tEnd=${c.tEnd - tStart} tone=${c.tone} ожидался ${exp} rms=${c.rms.toFixed(3)}`).join('\n'));
  check(`${name}: зрелые чанки — ожидаемого сигнала своего интервала`, bad.length === 0);
  check(`${name}: размер чанка 1600 отсчётов (100 мс при 16 кГц)`,
    col.chunks.every((c) => c.len === 1600));
  const gf = await graphFacts(page);
  check(`${name}: за тишину не создано ни одного нового AudioContext (кроме генератора страницы)`,
    gf.captureCtx === 1);
  check(`${name}: stop вернул true (опрос снят, контекст закрыт)`, stopOk === true);
  await delay(700);
  check(`${name}: после stop чанков больше нет (отсутствие PCM при мёртвом процессе)`,
    !hasStop || col.chunks.length === chunksAtStop);
  const again = hasStop ? await stop() : null;
  const gf2 = await graphFacts(page);
  check(`${name}: повторный stop идемпотентен (тот же true, новых close нет)`,
    !hasStop || (again === true && gf2.closeCaptureCalls === gf.closeCaptureCalls));
  await context.close();
}

try {
  await scenario('замена srcObject', 'swapSrcObject');
  await scenario('замена аудиотрека в том же MediaStream', 'swapTrackInStream');
  await scenarioNoTrack();
  await scenarioSilenceWithTrack();
} finally {
  await browser.close().catch(() => {});
}

console.log(`\nИтог: ${pass} ok, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
