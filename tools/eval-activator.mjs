// Стенд точности Активатора (история 3.1, NFR-3): tools/eval-activator.mjs.
// Прогоняет tools/eval/activator.json через findActivator + parseAction (+ parseAddTaskText)
// без журнала и сети. Это отчёт: код выхода всегда 0.
// Пороги: ложных срабатываний 0 (NFR-3), пропусков команд ≤ 10%.
import { readFileSync } from 'node:fs';
import { findActivator, parseAction, parseAddTaskText } from '../src/lib/command.mjs';

const data = JSON.parse(
  readFileSync(new URL('./eval/activator.json', import.meta.url), 'utf8'),
);

// Сравнение текста задачи: без регистра и конечной точки.
const normTask = (s) => String(s ?? '').trim().replace(/\.+$/, '').toLowerCase();

console.log(`Стенд точности Активатора: команд ${data.commands.length}, посторонних фраз ${data.nonCommands.length}\n`);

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

const total = data.commands.length;
const missPct = total ? Math.round((missed / total) * 100) : 0;
console.log('\n=== Итог ===');
console.log(`Пропусков: ${missed}/${total} (${missPct}%)`);
console.log(`Ложных срабатываний: ${falsePositives}/${data.nonCommands.length}`);
console.log(`NFR-3 (ложных 0): ${falsePositives === 0 ? 'ВЫПОЛНЕНО' : 'НЕ ВЫПОЛНЕНО'}`);
console.log(`Пропусков ≤ 10%: ${missPct <= 10 ? 'ВЫПОЛНЕНО' : 'НЕ ВЫПОЛНЕНО'}`);
process.exit(0);
