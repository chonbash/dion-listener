// Стенд раскладки общего кадра на РЕАЛЬНОМ Canvas (история 7.2, FR-16): без сети,
// без DION и без моделей. Ничего из src/browser.mjs стенд не вырезает: локальная
// страница поднимается через route.fulfill по http://localhost/ (safe context:
// на about:blank у navigator нет mediaDevices, а installShow его подменяет), на
// неё ставится настоящий installShow({page}) — те же константы, раскладки и
// отрисовка (__showDraw), что уходят в страницу DION. До установки перехвачен
// через page.evaluate CanvasRenderingContext2D.prototype.fillText: оригинал
// вызывается как раньше, а каждая реально отрисованная строка записывается с
// шрифтом и координатами в window.__ft. После show.draw(content) из Node
// сравниваются ФАКТИЧЕСКИЕ строки и размеры кадра (не исходные items).
// Сценарии: основной — 12 задач (9 открытых, 3 закрытых) и 3 хайлайта;
// отдельный перегруженный кадр. Проверки только по тому, что действительно
// рисовалось: от обязательного из базы при переполнении требуется то, что
// отрисовано, а не весь список.
//  1) основной кадр (12/3/3): все строки базы плюс закрытые и хайлайты, все
//     три закрытые видны (обязательная), нижняя строка не ниже нижнего края
//     кадра (обязательная); порядок секций — фактическими индексами строк в
//     canvas; открытые рисуются размером базы (обязательная);
//  2) перегруз: все открытые попали на кадр; отрисованные открытые строки базы
//     не потеряны и не уменьшились (обязательная, именно строки открытых);
//     закрытые скрыты свёрткой «…и ещё N»; кадр не переполнен;
//  3) остаток места — строкам в порядке документа: если на перегруженном
//     кадре попались закрытые, хайлайты обязаны остаться целиком;
//  4) риск ревью: открытый префикс не режется бюджетом второстепенных
//     секций (открытая задача не исчезает, пока префикс влезает без них).
// Запуск в контейнере: docker run --rm --shm-size=1g --entrypoint node dion-listener /app/tools/eval-canvas-layout.mjs
// Это отчёт: код выхода 1 при провале, 0 — при успехе.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { buildShow } from '../src/render.mjs';
import { installShow } from '../src/browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0, diag = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); cond ? pass++ : fail++; };
// Диагностика: проверка не выносит вердикт (проверки, требующие все
// необязательные строки одновременно, обязательными не являются).
const note = (name, msg) => { console.log(`diag ${name}: ${msg}`); diag++; };
// Печатать фактические строки/шрифты/макс y при провале — для разбора.
let lastFrame = null;
const dumpFrame = () => {
  if (!lastFrame) return;
  console.log(`  отрисовано ${lastFrame.rows.length} строк, max y = ${lastFrame.bottom}:`);
  for (const r of lastFrame.rows) console.log(`    y=${r.y} size=${r.size} font="${r.font}" text="${r.text}"`);
};
const report = (name, cond) => {
  check(name, cond);
  if (!cond) dumpFrame();
};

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
try {
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();

  // Локальная страница по http://localhost/ (route.fulfill, реальной сети нет):
  // http — безопасный контекст, navigator.mediaDevices существует (на
  // about:blank его нет, и installShow падает на подмене getDisplayMedia).
  await page.route('http://localhost/**', (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<html><body></body></html>',
  }));
  await page.goto('http://localhost/');

  // До installShow: перехват fillText через page.evaluate — оригинал вызывается
  // как раньше, каждая отрисованная строка записывается с шрифтом и
  // координатами в window.__ft (запись включается только на время show.draw).
  await page.evaluate(() => {
    window.__ft = [];
    window.__ftOn = false;
    const proto = CanvasRenderingContext2D.prototype;
    const orig = proto.fillText;
    proto.fillText = function (text, x, y, ...rest) {
      if (window.__ftOn) window.__ft.push({ text: String(text), font: this.font, x, y });
      return orig.call(this, text, x, y, ...rest);
    };
  });

  // Настоящий installShow из src/browser.mjs (handle — только page).
  const show = await installShow({ page }, (m) => console.log(`[show] ${m}`));

  // ── Состояние: задачи/хайлайты с различимыми маркерами в тексте ────────────
  const now = Date.now();
  const mkState = (nOpen, nClosed, nHl, long = false) => {
    const tasks = new Map();
    for (let i = 1; i <= nOpen; i++) {
      tasks.set(`O${i}`, {
        id: `O${i}`,
        text: long
          ? `задача${i} подготовить подробный отчёт по проекту с приложениями расчётами и пояснениями`
          : `задача${i}`,
        owner: 'Пётр', due: 'завтра', origin: 'auto', closedAt: null,
      });
    }
    for (let i = 1; i <= nClosed; i++) {
      tasks.set(`C${i}`, {
        id: `C${i}`,
        text: `закрытая${i}`,
        owner: 'Анна', due: 'вчера', origin: 'auto', closedAt: now + i,
      });
    }
    return {
      tasks,
      topics: long
        ? [{ t: now, title: 'темабюджет детальный разбор с пояснениями и уточнениями по статьям' }]
        : [{ t: now, title: 'бюджет' }],
      highlights: Array.from({ length: nHl }, (_, i) => ({ t: now + i, text: `решение${i + 1}` })),
      goal: long
        ? 'максимально подробная цель встречи растянутая настолько чтобы хронология занимала заметную часть кадра'
        : 'договориться о сроках',
      joinedAt: now,
      phrases: [],
    };
  };

  // Кадры: нижний край canvas (поля PAD=120 задаёт сам __showDraw).
  const FRAME_BOTTOM = await page.evaluate(() => window.__showCanvas.height);
  const isFold = (s) => /…(и ещё|ещё) \d/.test(s);
  const foldDropped = (rows) => {
    const f = rows.find(isFold);
    return f ? Number(/(\d+)/.exec(f)[1]) : 0;
  };

  // Нарисовать кадр и вернуть ФАКТИЧЕСКИЕ строки canvas (после show.draw).
  async function drawFrame(content) {
    await page.evaluate(() => { window.__ft = []; window.__ftOn = true; });
    await show.draw(content);
    const rows = await page.evaluate(() => {
      window.__ftOn = false;
      return window.__ft.map((r) => ({
        ...r,
        size: Number(/(\d+(?:\.\d+)?)px/.exec(r.font)?.[1] ?? 0),
      }));
    });
    lastFrame = {
      rows,
      texts: rows.map((r) => r.text),
      bottom: rows.reduce((a, r) => Math.max(a, r.y), 0),
    };
    return lastFrame;
  }
  const shows = (f, marker) => {
    const m = marker.toLowerCase();
    return f.rows.some((r) => !isFold(r.text) && r.text.toLowerCase().includes(m));
  };
  // Индекс первой строки метки в фактическом порядке отрисовки (−1 — нет).
  // Используется проверкой порядка секций (firstOf).
  const rowIndex = (f, marker) => {
    const m = marker.toLowerCase();
    return f.rows.findIndex((r) => !isFold(r.text) && r.text.toLowerCase().includes(m));
  };
  // Порядок секций РЕАЛЬНЫМИ индексами строк canvas: заголовки идут по порядку,
  // первая строка каждой следующей секции — ниже последней строки предыдущей.
  // Границы секций — и по индексам строк (отрисовка сверху вниз), и по y.
  const SECTIONS = ['Задачи', 'Хронология', 'Хайлайты'];
  const sectionOrder = (f) => {
    const heads = SECTIONS.map((t) => f.rows.findIndex((r) => r.text === t));
    if (heads.some((i) => i === -1)) return false;
    if (heads.some((i, k) => k > 0 && i <= heads[k - 1])) return false;
    for (let k = 0; k + 1 < heads.length; k++) {
      const lastOfCur = heads[k + 1] - 1; // строки секции — до её следующей
      if (heads[k + 1] <= 0 || f.rows[lastOfCur].y > f.rows[heads[k + 1]].y) return false;
    }
    return true;
  };
  // Порядок секций по ПЕРВЫМ СТРОКАМ содержательных меток (не только
  // заголовков): первая «задачаN» выше первой строки «Хронологии», та — выше
  // первой «решениеN». Проверяет тот же порядок независимым маркером.
  const sectionOrderMarks = (f) => {
    const firstOf = (m) => rowIndex(f, m);
    const t = firstOf('задача1');
    const c = f.rows.findIndex((r) => r.text === 'Хронология');
    const h = f.rows.findIndex((r) => r.text === 'Хайлайты');
    const r1 = firstOf('решение1');
    if ([t, c, h, r1].some((i) => i === -1)) return false;
    return t < c && c < h && h < r1;
  };
  // Размер текста ОТКРЫТЫХ задач: максимум среди их строк. Строки секции
  // «Задачи» — с нумерацией «N. …» (taskItems в src/render.mjs); строки
  // «Выполнено: …» из Хронологии и заголовки секций не считаются. Метка
  // обязана попасть в ту же строку, что и размер: общий кадр сливает текст
  // item и meta (в закрытых там «выполнено») в одну строку.
  const isTaskRow = (r) => /^\d+\.\s/.test(r.text) && !isFold(r.text) && !/выполнено/i.test(r.text);
  const openTaskSize = (f) => {
    const sizes = f.rows.filter(isTaskRow).map((r) => r.size);
    return sizes.length ? Math.max(...sizes) : 0;
  };

  // ── 1. Основной кадр: 12 задач (9 открытых, 3 закрытых), 3 хайлайта ────────
  const base = await drawFrame(buildShow(mkState(9, 0, 3), 'live_board'));
  check('база (без закрытых): 9 открытых и 3 хайлайта отрисованы',
    Array.from({ length: 9 }, (_, i) => `задача${i + 1}`).every((m) => shows(base, m))
      && Array.from({ length: 3 }, (_, i) => `решение${i + 1}`).every((m) => shows(base, m)));
  report('база: порядок секций реальными индексами строк', sectionOrder(base));

  const main = await drawFrame(buildShow(mkState(9, 3, 3), 'live_board'));
  report('основной кадр: порядок секций реальными индексами строк', sectionOrder(main));
  report('основной кадр: порядок секций первыми строками меток', sectionOrderMarks(main));
  check('основной кадр: все строки базы отрисованы',
    base.rows.every((r) => main.texts.includes(r.text)));
  report('основной кадр: все 3 закрытые задачи отрисованы',
    Array.from({ length: 3 }, (_, i) => `закрытая${i + 1}`).every((m) => shows(main, m)));
  note('основной кадр', 'свёртки и скрытие необязательного — не обязательная проверка');
  report('основной кадр: без переполнения (нижняя строка в кадре)', main.bottom <= FRAME_BOTTOM + 1e-6);
  // Открытые не мельчают (FR-16/FR-12): размер именно строк открытых задач
  // равен размеру строк базы (там те же 9 открытых без закрытых).
  report('основной кадр: открытые задачи того же размера, что в базе',
    openTaskSize(base) > 0 && openTaskSize(main) === openTaskSize(base));

  // ── 2. Перегруженный кадр: обязательное важнее закрытых ────────────────────
  // Длинная цель и тема раздувают второстепенное; 9 открытых — обязательное.
  // Сравниваем между базой и перегрузом только обязательственные строки —
  // открытые задачи (строки «Хайлайтов»/«Хронологии» второстепенные: перегруз
  // вправе их скрыть, и их исчезновение проверкой не является).
  const overloadBase = await drawFrame(buildShow(mkState(9, 0, 0, true), 'live_board'));
  const over = await drawFrame(buildShow(mkState(9, 30, 3, true), 'live_board'));
  report('перегруз: все 9 открытых задач отрисованы',
    Array.from({ length: 9 }, (_, i) => `задача${i + 1}`).every((m) => shows(over, m)));
  // Каждая отрисованная обязательственная строка базы осталась на кадре
  // (строки открытых задач — по общему признаку isTaskRow).
  report('перегруз: отрисованные открытые базы не потеряны',
    overloadBase.rows.filter(isTaskRow).every((r) => over.texts.includes(r.text)));
  // Открытые не мельчают при перегрузе (FR-16/FR-12): размер именно строк
  // открытых задач не меньше их размера на базе.
  report('перегруз: открытые задачи не мельче базы',
    openTaskSize(overloadBase) > 0 && openTaskSize(over) >= openTaskSize(overloadBase));
  report('перегруз: закрытые скрыты свёрткой «…и ещё N задач»',
    !shows(over, 'закрытая1') && foldDropped(over.texts) >= 30);
  report('перегруз: без переполнения (нижняя строка в кадре)', over.bottom <= FRAME_BOTTOM + 1e-6);

  // ── 3. Остаток места — строкам в порядке документа ─────────────────────────
  // Умеренный перегруз: если на кадр попали закрытые задачи, то и последние
  // хайлайты обязаны остаться (строки «Задач» идут в документе раньше).
  {
    const f = await drawFrame(buildShow(mkState(5, 4, 3, true), 'live_board'));
    const closedShown = Array.from({ length: 4 }, (_, i) => `закрытая${i + 1}`).filter((m) => shows(f, m));
    const hlShown = Array.from({ length: 3 }, (_, i) => `решение${i + 1}`).filter((m) => shows(f, m));
    report('умеренный перегруз: все 5 открытых отрисованы',
      Array.from({ length: 5 }, (_, i) => `задача${i + 1}`).every((m) => shows(f, m)));
    report('умеренный перегруз: закрытые не идут в ущерб хайлайтам',
      closedShown.length === 0 || hlShown.length === 3);
    report('умеренный перегруз: без переполнения (нижняя строка в кадре)', f.bottom <= FRAME_BOTTOM + 1e-6);
  }

  // ── 4. Риск ревью: открытый префикс не режется бюджетом второстепенных ─────
  // Если полный открытый префикс не влезает вместе с заголовками/свёртками
  // второстепенных секций, commonLayout обязан убрать второстепенное совсем и
  // принять открытые на весь бюджет (FR-16): открытая задача не имеет права
  // исчезнуть с кадра, пока её префикс влезает без «Хронологии»/«Хайлайтов».
  // Кандидат построен измерением высот (тот же wrapText/measureText): с
  // прочими секциями префикс режется (8 из 9), без них — влезает целиком.
  {
    const st = mkState(9, 0, 3, true);
    for (const t of st.tasks.values())
      t.text = `задача${t.id.slice(1)} ${'подробный отчёт по проекту с приложениями расчётами и пояснениями '.repeat(3)}`.trim();
    st.goal = Array.from({ length: 80 }, (_, i) => `подробность${i + 1}`).join(' ');
    const f = await drawFrame(buildShow(st, 'live_board'));
    report('бюджет открытых: все 9 открытых отрисованы (префикс не режется второстепенными)',
      Array.from({ length: 9 }, (_, i) => `задача${i + 1}`).every((m) => shows(f, m)));
    report('бюджет открытых: без переполнения (нижняя строка в кадре)', f.bottom <= FRAME_BOTTOM + 1e-6);
  }
  // ── 5. Целевой кейс приоритета открытых (регрессия ревью 7.2: 8 из 9) ──────
  // Кадру хватает места на 8 открытых вместе со свёртками второстепенных
  // секций, но 9-я открытая не влезает — прежняя реализация отпускала
  // согласованный диапазон ниже последней открытой (у цикла while не было
  // нижнего порога, fallback смотрел только n===0): рисовались 8 открытых из
  // 9, девятая пропадала молча — свёртка «…и ещё 4 задачи» прятала её вместе
  // с закрытыми (при 0 закрытых — «…и ещё 1 задача» — молчала о ней вовсе).
  // Теперь диапазон открытых не опускается ниже последней открытой:
  // второстепенные уступают ей место. Кандидат построен пометкой
  // «подробный отчёт… ×3» (2 строки на задачу): 9 открытых × 2 строки плюс
  // заголовки и свёртки прочими секциями — на строку больше бюджета.
  {
    const st = mkState(9, 3, 3);
    for (const t of st.tasks.values())
      t.text += ' подробный отчёт по проекту с приложениями расчётами и пояснениями'.repeat(3);
    const f = await drawFrame(buildShow(st, 'live_board'));
    report('приоритет открытых: все 9 открытых отрисованы (восьмая из девяти — прежний дефект)',
      Array.from({ length: 9 }, (_, i) => `задача${i + 1}`).every((m) => shows(f, m)));
    report('приоритет открытых: без переполнения (нижняя строка в кадре)', f.bottom <= FRAME_BOTTOM + 1e-6);
  }
} finally {
  await browser.close();
}

console.log(`\n${pass} ок, ${fail} провалено, ${diag} диагностик`);
process.exit(fail ? 1 : 0);
