// Диагностический стенд истории 7.6 (правка 22.11): проверка ГИПОТЕЗЫ 21.11 —
// автозакрытие не срабатывает, потому что реплики-выполнения не называют работу
// полными словами задачи. Штатные диалоги 04/05 и их ожидаемые KPI НЕ меняются:
// здесь ДИАГНОСТИЧЕСКИЕ диалоги, в которых реплика выполнения явно называет
// задачу (например «Отчёт по каналам готов и отправлен»), в отличие от 04/05,
// где выполнение сказано местоимением или косвенно («я его отправил»,
// «Сервер поднял» без «для демо»).
//
// Прогон и судейство — те же, что у штатного стенда (simulateMeeting +
// judgeDialog из eval-tasks.mjs). Режим судейства — явный (правка 22.11, дефект
// ревью): simulateMeeting берёт его из конфига (CLOSE_FROM_SPEECH) до вызовов
// модели и передаёт в judgeDialog. Диалоги размечены closePhrases — индексный
// режим требует этой разметки: поздняя отсылка засчитается ложным, битый
// индекс — ошибкой проверки.
//
// Это ДИАГНОСТИКА, не приёмка: код выхода всегда 0; вывод читает человек.
// Запуск (модель на хосте):
//   docker run --rm --entrypoint node dion-listener /app/tools/eval-close-diag-name.mjs                       # off — контроль
//   docker run --rm --entrypoint node -e ... CLOSE_FROM_SPEECH=on ... /app/tools/eval-close-diag-name.mjs     # on — гипотеза

import { config as baseConfig } from '../src/lib/config.mjs';
import { simulateMeeting, judgeDialog } from './eval-tasks.mjs';

const config = process.env.EVAL_MODEL
  ? { ...baseConfig, LLM_MODEL: process.env.EVAL_MODEL }
  : baseConfig;

// ── Диагностические диалоги: выполнение НАЗЫВАЕТ задачу ──────────────────────
// D1 — пара к 04 (обратная связь): в 04 выполнение сказал ДРУГОЙ человек и
// закрытие не принято. Здесь автор задачи сам называет её полными словами.
const D1 = {
  title: 'Диагностика: выполнение называет задачу (пара к 04, обратная связь)',
  phrases: [
    { speaker: 'Анна', text: 'Хорошо. Даша, собери обратную связь первых клиентов до среды.' },
    { speaker: 'Даша', text: 'Соберу, к среде пришлю.' },
    { speaker: 'Даша', text: 'Обратную связь первых клиентов я собрала и отправила Анне на почту.' },
    { speaker: 'Анна', text: 'Отлично, спасибо.' },
  ],
  expected: [{ text: 'собрать обратную связь первых клиентов', owner: 'Даша', due: 'среда' }],
  expectedCloses: [{
    text: 'собрать обратную связь первых клиентов',
    owner: 'Даша',
    closeAfter: 2,
    closePhrases: [2],
  }],
};

// D2 — пара к 05 (отчёт по каналам): в 05 «Готово, отчёт по каналам я уже
// отправил» закрытие не принято. Здесь та же конструкция — полное название
// работы в реплике выполнения.
const D2 = {
  title: 'Диагностика: выполнение называет задачу (пара к 05, отчёт по каналам)',
  phrases: [
    { speaker: 'Ольга', text: 'Костя, подготовь отчёт по каналам до четверга.' },
    { speaker: 'Костя', text: 'Принял, сделаю.' },
    { speaker: 'Костя', text: 'Отчёт по каналам я уже подготовил и отправил всем на почту.' },
    { speaker: 'Ольга', text: 'Спасибо, вижу письмо.' },
  ],
  expected: [{ text: 'подготовить отчёт по каналам', owner: 'Костя', due: 'четверг' }],
  expectedCloses: [{
    text: 'подготовить отчёт по каналам',
    owner: 'Костя',
    closeAfter: 2,
    closePhrases: [2],
  }],
};

// D3 — пара к 04 (сервер): в 04 «Сервер поднял, доступы разослал» — выполнение
// БЕС слова «для демо» из задачи. Здесь название полное.
const D3 = {
  title: 'Диагностика: выполнение называет задачу (пара к 04, сервер для демо)',
  phrases: [
    { speaker: 'Анна', text: 'Пётр, подними сервер для демо сегодня.' },
    { speaker: 'Пётр', text: 'Сегодня подниму.' },
    { speaker: 'Пётр', text: 'Сервер для демо я поднял, доступы всем разослал.' },
    { speaker: 'Анна', text: 'Отлично.' },
  ],
  expected: [{ text: 'поднять сервер для демо', owner: 'Пётр', due: 'сегодня' }],
  expectedCloses: [{
    text: 'поднять сервер для демо',
    owner: 'Пётр',
    closeAfter: 2,
    closePhrases: [2],
  }],
};

const mode = config.CLOSE_FROM_SPEECH === 'on' ? 'on (закрытие по номеру реплики)' : 'off (текстовая цитата)';
console.log(`Диагностика 7.6: выполнение называет задачу; режим ${mode}, модель ${config.LLM_MODEL}\n`);

let accepted = 0;
const dialogs = [D1, D2, D3];
for (const dialog of dialogs) {
  console.log(`=== ${dialog.title} ===`);
  const sim = await simulateMeeting(dialog);
  for (const t of sim.tasks) console.log(`  задача: ${t.text} — ${t.owner} — ${t.closedAt ? 'закрыта' : 'открыта'}`);
  for (const c of sim.closes) {
    console.log(`  close-событие: id ${c.id}, окно ${c.firstWindow}, phraseIndex ${JSON.stringify(c.phraseIndex)} (present: ${c.phraseIndexPresent})${c.phantom ? ' — ФАНТОМ' : ''}`);
    console.log(`    evidence: «${c.evidence ?? ''}»`);
  }
  const v = judgeDialog(sim, dialog, sim.mode);
  const exp = dialog.expectedCloses[0];
  const ok = v.closeFound === 1;
  if (ok) accepted += 1;
  console.log(`  ДИАГНОЗ: ${ok ? 'ЗАКРЫТИЕ ПРИНЯТО' : 'закрытие НЕ принято'} (ложных ${v.falseCloses}, поздних отсылок ${v.lateRefs}, битых индексов ${v.closeLabelErrors}, по эталону допустимы реплики ${JSON.stringify(exp.closePhrases)})\n`);
}
console.log(`Итог диагностики: принято ${accepted}/${dialogs.length} диагностических закрытий (режим ${mode}).`);
console.log('Сравнение с 04/05 (там полнота 0/4 при 0 ложных): если здесь больше нуля — гипотеза 21.11 подтверждена;');
console.log('если ноль — реплики, называющие задачу, модели тоже не хватает (проблема глубже формулировки выполнения).');
