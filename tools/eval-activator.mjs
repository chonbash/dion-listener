// Стенд точности Активатора (история 3.1, NFR-3; закрытие Задачи — история 7.5, FR-18):
// tools/eval-activator.mjs. Прогоняет tools/eval/activator.json через findActivator +
// parseAction (+ parseAddTaskText, + parseCloseTaskText) без журнала и сети.
// Это отчёт: код выхода всегда 0.
// Пороги: ложных срабатываний 0 (NFR-3), пропусков команд ≤ 10%.
// Для close_task дополнительно: извлечение текста закрытия (эталон closeText) и запрет
// закрытия без Активатора (отрицательные noActivator: фраза про выполненную задачу —
// не Команда, FR-7).
import { readFileSync } from 'node:fs';
import {
  findActivator,
  parseAction,
  parseAddTaskText,
  parseCloseTaskText,
} from '../src/lib/command.mjs';

const data = JSON.parse(
  readFileSync(new URL('./eval/activator.json', import.meta.url), 'utf8'),
);

// Сравнение текстов: без регистра и конечной точки.
const normTask = (s) => String(s ?? '').trim().replace(/\.+$/, '').toLowerCase();

console.log(`Стенд точности Активатора: команд ${data.commands.length}, посторонних фраз ${data.nonCommands.length}, без Активатора ${(data.noActivator ?? []).length}\n`);

console.log('=== Команды ===');
let missed = 0;
for (const c of data.commands) {
  const found = findActivator(c.text);
  const action = found ? parseAction(found.rest).action : undefined;
  const actual = action === null ? 'нет действия' : action;
  const expected = c.action === null ? 'нет действия' : c.action;
  if (actual !== expected) {
    missed += 1;
    console.log(`  ПРОПУСК: «${c.text}» ожидалось ${expected}, получено ${actual ?? 'нет Активатора'}`);
    continue;
  }
  if (c.action === 'add_task') {
    const taskText = parseAddTaskText(c.text);
    if (normTask(taskText) !== normTask(c.taskText)) {
      missed += 1;
      console.log(`  ПРОПУСК: «${c.text}» задача «${taskText}» ≠ эталон «${c.taskText}»`);
      continue;
    }
    console.log(`  ок: ${c.action} задача «${taskText}»`);
  } else if (c.action === 'close_task') {
    // Текст закрытия: эталон — часть после «выполнена/закрыта» (падеж нормализация теряет).
    const closeText = parseCloseTaskText(found.rest);
    if (normTask(closeText) !== normTask(c.closeText ?? '')) {
      missed += 1;
      console.log(`  ПРОПУСК: «${c.text}» закрытие «${closeText}» ≠ эталон «${c.closeText}»`);
      continue;
    }
    console.log(`  ок: ${c.action}${closeText ? ` «${closeText}»` : ' (без текста)'}`);
  } else {
    console.log(`  ок: ${actual}`);
  }
}

console.log('\n=== Посторонние фразы (Активатора быть не должно) ===');
let falsePositives = 0;
for (const text of data.nonCommands) {
  const found = findActivator(text);
  if (found) {
    falsePositives += 1;
    console.log(`  ЛОЖНОЕ СРАБАТЫВАНИЕ: «${text}» rest «${found.rest}»`);
  } else {
    console.log(`  ок: нет Активатора`);
  }
}

// FR-7 / FR-18: фраза о выполненной или закрытой задаче БЕЗ Активатора Командой
// не считается — close_task обязан появиться только вместе с Активатором.
console.log('\n=== Фразы о закрытии без Активатора (Командой не считаем) ===');
let falseCloses = 0;
for (const text of data.noActivator ?? []) {
  const found = findActivator(text);
  const action = found ? parseAction(found.rest).action : null;
  if (action === 'close_task') {
    falseCloses += 1;
    console.log(`  ЛОЖНОЕ ЗАКРЫТИЕ: «${text}» rest «${found.rest}»`);
  } else {
    console.log(`  ок: ${action === null ? 'нет действия' : action ?? 'нет Активатора'}`);
  }
}

const total = data.commands.length;
const missPct = total ? Math.round((missed / total) * 100) : 0;
console.log('\n=== Итог ===');
console.log(`Пропусков: ${missed}/${total} (${missPct}%)`);
console.log(`Ложных срабатываний: ${falsePositives}/${data.nonCommands.length}`);
console.log(`Ложных закрытий без Активатора: ${falseCloses}/${(data.noActivator ?? []).length}`);
console.log(`NFR-3 (ложных 0): ${falsePositives === 0 && falseCloses === 0 ? 'ВЫПОЛНЕНО' : 'НЕ ВЫПОЛНЕНО'}`);
console.log(`Пропусков ≤ 10%: ${missPct <= 10 ? 'ВЫПОЛНЕНО' : 'НЕ ВЫПОЛНЕНО'}`);
process.exit(0);
