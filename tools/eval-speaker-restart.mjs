// Сквозная проверка восстановления говорящего после перезапуска (R-2) на журнале-двойнике
// (без сети и DION): при повторном открытии того же журнала старые phrase.recognized без
// speaker.resolved получают speaker.resolved source 'indicator' по сохранённым интервалам
// speaker.active; готовые speaker.resolved не дублируются; неоднозначная фраза (пересечение
// с двумя именами) остаётся без события; llm при старте не вызывается.
// Запуск в контейнере: docker build -t dion-listener-r2 . && docker run --rm --entrypoint node dion-listener-r2 /app/tools/eval-speaker-restart.mjs
// Импорт только относительный (../src/...): файл переносим и в репозитории, и в /app.
// Это отчёт: код выхода 1 при провале, 0 — при успехе.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createJournal } from '../src/lib/journal.mjs';
import { createSpeaker } from '../src/speaker.mjs';

// Журнал-двойник: события с монотонными t (у реального журнала t = Date.now() и у соседних
// append может совпасть — стенд на phraseT тогда становится неустойчивым).
let fakeT = 0;
function makeJournal(dir) {
  const journal = createJournal(dir);
  const realAppend = journal.append;
  journal.append = (type, fields = {}) => {
    const now = Date.now();
    fakeT = Math.max(fakeT + 1, now);
    const saved = Date.now;
    Date.now = () => fakeT;
    try {
      return realAppend(type, fields);
    } finally {
      Date.now = saved;
    }
  };
  return journal;
}

let pass = 0, fail = 0;
const check = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); cond ? pass++ : fail++; };
const newDir = () => mkdtempSync(`${tmpdir()}/speaker-restart-`);

// Начало звука фраз (см. seedJournal): по нему находим фразу в журнале — t событий может
// совпасть (Date.now в мс между append), а времена start/end фраз различны.
const P1 = 1100; // решена по индикатору на первой встрече — не трогать
const P2 = 1000; // начало T0+1000, конец T0+5000: Один даёт ровно 50% покрытия,
// Двое — 50% от лучшего → срабатывает ветка конкурирующего имени, неоднозначна
const P3 = 4200; // целиком в интервале Двое — её должно восстановить
const P4 = 7000; // решена выводом по смыслу — не трогать

// Журнал первой встречи: два интервала индикатора и четыре фразы.
function seedJournal(dir, T0) {
  const journal = makeJournal(dir);
  journal.append('meeting.joined', { room: 'test', guestName: 'друг' });
  journal.append('speaker.active', { name: 'Один', start: T0 + 1000, end: T0 + 3000 });
  journal.append('speaker.active', { name: 'Двое', start: T0 + 4000, end: T0 + 6000 });
  const ph = [
    ['первая', T0 + P1, T0 + 2900],
    // Конец «второй» — ровно на границе интервала Двое (T0+5000): пересечения
    // целые, 2000/4000 и 1000/2000, без плавающей границы на T0+4000.
    ['вторая', T0 + P2, T0 + 5000],
    ['третья', T0 + P3, T0 + 5800],
    ['четвёртая', T0 + P4, T0 + 8000],
  ].map(([text, start, end]) => journal.append('phrase.recognized', { start, end, text }));
  journal.append('speaker.resolved', { phraseT: ph[0].t, name: 'Один', source: 'indicator' });
  journal.append('speaker.resolved', { phraseT: ph[3].t, name: 'Один', source: 'inferred' });
  journal.seal(); // встреча окончена: журнал закрыт, как после meeting.left
}

// Все speaker.resolved фразы, начавшейся в момент start (по t её события phrase.recognized).
function resolvedFor(journal, start) {
  const t = journal.events().find((p) => p.type === 'phrase.recognized' && p.start === start)?.t;
  if (t === undefined) return [];
  return journal.events().filter((e) => e.type === 'speaker.resolved' && e.phraseT === t);
}

// ── Часть 1: первое открытие журнала после перезапуска ─────────────────────────
const dir = newDir();
const T0 = Date.now() - 600000; // первая встреча была 10 минут назад
seedJournal(dir, T0);

// Открытие после перезапуска: журнал на этот раз не запечатан (как у listen.mjs).
const j1 = makeJournal(dir);
const eventsBefore = j1.events().length;
const phrasesBefore = j1.events().filter((e) => e.type === 'phrase.recognized').length;
const noLlmConfig = { LLM_URL: 'http://127.0.0.1:1/never', LLM_MODEL: 'none' };
const speaker = createSpeaker({ config: noLlmConfig, journal: j1, log: () => {} });

check('восстановлена фраза Двое', resolvedFor(j1, T0 + P3).length === 1 && resolvedFor(j1, T0 + P3)[0]?.name === 'Двое');
check('источник восстановления — indicator', resolvedFor(j1, T0 + P3)[0]?.source === 'indicator');
check('решённая по индикатору фраза Один не задублирована', resolvedFor(j1, T0 + P1).length === 1);
check('выведенная по смыслу фраза не задублирована', resolvedFor(j1, T0 + P4).length === 1);
check('неоднозначная фраза осталась без говорящего', resolvedFor(j1, T0 + P2).length === 0);
check('старые phrase.recognized не переопубликованы',
  j1.events().filter((e) => e.type === 'phrase.recognized').length === phrasesBefore);
check('добавлен только один speaker.resolved',
  j1.events().length === eventsBefore + 1 &&
  j1.events().slice(eventsBefore).every((e) => e.type === 'speaker.resolved'));

// Новые фразы после восстановления работают как раньше (по индикатору, без llm).
const liveStart = Date.now();
const live = j1.append('phrase.recognized', { start: liveStart, end: liveStart + 1500, text: 'новая' });
j1.append('speaker.active', { name: 'Трое', start: liveStart + 100, end: liveStart + 1400 });
check('новая фраза решена по индикатору',
  j1.events().some((e) => e.type === 'speaker.resolved' && e.phraseT === live.t && e.name === 'Трое'));

// Выход не виснет: ждущих фраз и очереди llm нет.
const drained = await Promise.race([
  speaker.drain().then(() => true),
  new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
]);
check('drain завершается', drained);

// ── Часть 2: повторное открытие того же журнала — дублей нет, восстановление идемпотентно ──
const j2 = makeJournal(dir);
const eventsBefore2 = j2.events().length;
createSpeaker({ config: noLlmConfig, journal: j2, log: () => {} });

check('повторное открытие не добавила никаких событий', j2.events().length === eventsBefore2);
check('после повторного открытия — Двое: одно событие', resolvedFor(j2, T0 + P3).length === 1);
check('после повторного открытия — Один: одно событие', resolvedFor(j2, T0 + P1).length === 1);
check('после повторного открытия — вывод по смыслу: одно событие', resolvedFor(j2, T0 + P4).length === 1);
check('после повторного открытия — неоднозначная: ноль событий', resolvedFor(j2, T0 + P2).length === 0);

// ── Часть 3: интервалов нет — восстановления нет, фразы не виснут в pending ────
{
  const dir3 = newDir();
  const journal = makeJournal(dir3);
  journal.append('phrase.recognized', { start: Date.now() - 60000, end: Date.now() - 55000, text: 'без индикатора' });
  const sp = createSpeaker({ config: noLlmConfig, journal, log: () => {} });
  check('без интервалов фраза осталась без говорящего',
    !journal.events().some((e) => e.type === 'speaker.resolved'));
  const drained3 = await Promise.race([
    sp.drain().then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
  ]);
  check('без интервалов drain завершается', drained3);
}

console.log(`\nИтог: ${pass} ok, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
