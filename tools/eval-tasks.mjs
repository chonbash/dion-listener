// Стенд точности извлечения задач (SM-2): tools/eval-tasks.mjs.
// Запуск в контейнере: docker run --rm --entrypoint node dion-listener /app/tools/eval-tasks.mjs [файлы]
// Без файлов — все /app/tools/eval/*.json. EVAL_MODEL переопределяет LLM_MODEL.
// Это отчёт: код выхода всегда 0, ошибки llm печатаются и работа продолжается.
import { readdirSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { config as baseConfig } from '../src/lib/config.mjs';
import { extractTasks } from '../src/lib/tasks.mjs';

const WINDOW_SIZE = 8;   // окно последних реплик для извлечения
const STEP = 3;         // вызываем после каждых 3 новых реплик
const MAX_EXTRA = 1;    // порог лишних задач на диалог
const MIN_RECALL = 50;  // порог полноты, %

const config = process.env.EVAL_MODEL
  ? { ...baseConfig, LLM_MODEL: process.env.EVAL_MODEL }
  : baseConfig;

// Список файлов эталонных диалогов: аргументы или все *.json в tools/eval.
function collectFiles(args) {
  if (args.length) return args;
  const dir = new URL('./eval', import.meta.url).pathname;
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => `${dir}/${f}`);
}

// Значимое слово: длина ≥ 4; сравнение по первым 5 буквам (нечёткое, формы слов различаются).
function significantWords(text) {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^a-zа-яё0-9]+/i)
    .filter((w) => w.length >= 4)
    .map((w) => w.slice(0, 5));
}

// Эталонная задача сопоставляется с полученной, если совпал owner (без регистра)
// и хотя бы одно значимое слово expected.text встречается в text полученной.
function matches(expected, task) {
  const owner = String(expected.owner ?? '').trim().toLowerCase();
  const taskOwner = String(task.owner ?? '').trim().toLowerCase();
  if (!owner || !taskOwner) return false;
  if (!taskOwner.includes(owner) && !owner.includes(taskOwner)) return false;
  const haystack = String(task.text ?? '').toLowerCase();
  return significantWords(expected.text).some((w) => haystack.includes(w));
}

// Имитация встречи: идём по репликам окнами, накапливаем список задач.
// Возвращает { tasks, llmCallsMs, errors }.
async function simulateMeeting(dialog) {
  const phrases = dialog.phrases ?? [];
  const tasks = [];
  const llmCallsMs = [];
  const errors = [];
  let nextId = 1;

  for (let done = STEP; done <= phrases.length + STEP - 1; done += STEP) {
    const window = phrases.slice(Math.max(0, done - WINDOW_SIZE), done);
    if (!window.length) break;
    const t0 = Date.now();
    try {
      const { added, updated } = await extractTasks(config, {
        phrases: window,
        tasks: tasks.map(({ id, text, owner, due }) => ({ id, text, owner, due })),
      });
      llmCallsMs.push(Date.now() - t0);
      for (const a of added) tasks.push({ id: `t${nextId++}`, ...a });
      for (const u of updated) {
        const task = tasks.find((t) => t.id === u.id);
        if (!task) continue;
        if (u.owner !== null) task.owner = u.owner;
        if (u.due !== null) task.due = u.due;
      }
    } catch (err) {
      llmCallsMs.push(Date.now() - t0);
      errors.push(`ошибка llm: ${err.message}`);
    }
  }
  return { tasks, llmCallsMs, errors };
}

// Дубль-слова задач для «спорных»: тот же набор значимых слов, что у извлечения.
function sharesWord(a, b) {
  const wordsB = new Set(significantWords(b.text));
  return significantWords(a.text).some((w) => wordsB.has(w));
}

// Сопоставление с эталоном: каждая эталонная задача — не более одного раза.
// Полученная, не сопоставившаяся по owner, но с общим значимым словом с ещё
// не найденной эталонной — «спорная»: выводится для ручной сверки, не лишняя,
// а эталонная не считается пропущенной.
function compareToExpected(tasks, expected) {
  const used = new Set();
  const found = [];
  const disputed = [];
  const missed = [];
  const unmatchedExpected = [...expected];
  for (const exp of expected) {
    const hit = tasks.find((t) => !used.has(t.id) && matches(exp, t));
    if (hit) {
      used.add(hit.id);
      found.push({ exp, task: hit });
      unmatchedExpected.splice(unmatchedExpected.indexOf(exp), 1);
    }
  }
  const extra = [];
  for (const t of tasks) {
    if (used.has(t.id)) continue;
    const exp = unmatchedExpected.find((e) => sharesWord(t, e));
    if (exp) {
      used.add(t.id);
      disputed.push({ exp, task: t });
      unmatchedExpected.splice(unmatchedExpected.indexOf(exp), 1);
    } else {
      extra.push(t);
    }
  }
  missed.push(...unmatchedExpected);
  return { found, missed, extra, disputed };
}

const fmtTask = (t) => `${t.text} — ${t.owner} — ${t.due}`;

async function main() {
  const files = collectFiles(process.argv.slice(2));
  console.log(`Стенд точности задач: ${files.length} диалог(ов), модель ${config.LLM_MODEL}\n`);

  let totalMissed = 0;
  let totalExpected = 0;
  let totalFound = 0;
  let maxExtraPerDialog = 0;
  let totalDisputed = 0;
  let allOk = true;

  for (const file of files) {
    const name = basename(file);
    console.log(`=== ${name} ===`);
    let dialog;
    try {
      dialog = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      console.log(`  не удалось прочитать файл: ${err.message}\n`);
      allOk = false;
      continue;
    }

    const { tasks, llmCallsMs, errors } = await simulateMeeting(dialog);
    for (const e of errors) console.log(`  ${e}`);

    const { found, missed, extra, disputed } = compareToExpected(tasks, dialog.expected ?? []);

    console.log(`  Получено задач: ${tasks.length}`);
    for (const t of tasks) console.log(`    + ${fmtTask(t)}`);
    for (const { exp, task } of found) console.log(`  найдена: "${exp.text}" ← ${fmtTask(task)}`);
    for (const { exp, task } of disputed) console.log(`  СПОРНАЯ (другой ответственный: ${task.owner} вместо ${exp.owner}): "${exp.text}" ← ${fmtTask(task)}`);
    for (const exp of missed) console.log(`  ПРОПУЩЕНА: "${exp.text}" (owner: ${exp.owner})`);
    for (const t of extra) console.log(`  ЛИШНЯЯ: ${fmtTask(t)}`);

    const totalMs = llmCallsMs.reduce((s, ms) => s + ms, 0);
    const avg = llmCallsMs.length ? Math.round(totalMs / llmCallsMs.length) : 0;
    console.log(`  Вызовов llm: ${llmCallsMs.length}, время: ${totalMs} мс (средний ${avg} мс)`);

    const expectedCount = (dialog.expected ?? []).length;
    const recall = expectedCount ? Math.round((found.length / expectedCount) * 100) : 100;
    console.log(`  Полнота: ${found.length}/${expectedCount} (${recall}%), лишних: ${extra.length}, спорных: ${disputed.length}\n`);

    totalMissed += missed.length;
    totalFound += found.length;
    totalExpected += expectedCount;
    totalDisputed += disputed.length;
    maxExtraPerDialog = Math.max(maxExtraPerDialog, extra.length);
    if (extra.length > MAX_EXTRA || recall < MIN_RECALL) allOk = false;
  }

  const totalRecall = totalExpected ? Math.round((totalFound / totalExpected) * 100) : 100;
  console.log('=== Итог ===');
  console.log(`Найдено: ${totalFound}/${totalExpected}, пропущено: ${totalMissed}, полнота: ${totalRecall}%`);
  console.log(`Лишних на диалог (макс.): ${maxExtraPerDialog}`);
  console.log(`Спорных: ${totalDisputed}`);
  console.log(allOk ? 'ВЕРДИКТ: SM-2 пройдено' : 'ВЕРДИКТ: SM-2 НЕ пройдено');
  process.exit(0);
}

main().catch((err) => {
  console.error(`Стенд завершился с ошибкой: ${err.message}`);
  process.exit(0);
});
