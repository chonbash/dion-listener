// Стенд ASR-подсказки (истории 8.1/8.2): tools/eval-asr-hint.mjs.
// Прогоняет размеченный набор wav через НАСТОЯЩИЙ ASR дважды — без подсказки и с подсказкой
// (поле prompt эндпоинта /v1/audio/transcriptions) — и считает ДВА РАЗНЫХ набора метрик:
//
// Метрики ASR (правильно ли услышана САМА ФРАЗА, без правил):
//   - словоизменение (WER-подобное): нормализация как в правилах (normalize из src/lib/command.mjs:
//     нижний регистр, Ё→Е — то есть е/е считается орфографией, не ошибкой; пунктуация — разделители),
//     расстояние Левенштейна по словам к эталонному тексту примера;
//   - искажённые входы (шум, паузы, клипы — см. tools/asr-hint-samples.mjs) считаются отдельно
//     от чистых (метка dist в tools/eval/asr-hint.json).
//
// Метрики детектора (нашёл ли Активатор+действие ПРАВИЛАМИ findActivator/parseAction):
//   пропуски на позитивах, ложные срабатывания на негативах; текст действия сравнивается
//   с эталоном тоже с нормализацией е/е.
//
// Правила Активатора в обоих прогонах не меняются. Это отчёт: код выхода всегда 0.
//
// Запуск в Docker (как остальные стенды):
//   docker build -t dion-listener . && docker run --rm --entrypoint node \
//     -e ASR_URL=http://host.docker.internal:11234 -v "$PWD/tools:/app/tools" \
//     -v "$PWD/out:/app/out" dion-listener /app/tools/eval-asr-hint.mjs
// Каталог wav: ASR_SAMPLES_DIR (в контейнере /app/out/asr-hint, на хосте out/asr-hint).
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/lib/config.mjs';
import { transcribe } from '../src/lib/models.mjs';
import {
  normalize,
  findActivator,
  parseAction,
  parseAddTaskText,
  parseCloseTaskText,
} from '../src/lib/command.mjs';

const data = JSON.parse(
  readFileSync(new URL('./eval/asr-hint.json', import.meta.url), 'utf8'),
);
// По умолчанию — генерируемое аудио в out/ (в Git не хранится); в контейнере путь /app/...
const defaultDir = existsSync(new URL('../out/asr-hint', import.meta.url).pathname)
  ? new URL('../out/asr-hint', import.meta.url).pathname
  : new URL('./eval/asr-hint', import.meta.url).pathname;
const dir = process.env.ASR_SAMPLES_DIR || defaultDir;
const missing = data.samples.filter((s) => !existsSync(join(dir, `${s.id}.wav`)));
if (missing.length) {
  console.error(`нет wav-файлов (${missing.length} из ${data.samples.length}) в ${dir}, например: ${missing.map((s) => s.id).join(', ')}`);
  console.error('сгенерируй на хосте: node tools/asr-hint-samples.mjs');
  process.exit(1);
}

// Эталон после той же нормализации, что и расшифровка: е/е — орфография, не ошибка ASR.
const normWords = (s) => normalize(s).split(' ').filter(Boolean);
const normTask = (s) => normalize(s ?? '').replace(/\.+$/, '');

// Словоизменение между эталоном и расшифровкой: расстояние Левенштейна по словам / длина эталона.
function asrErrors(sample, text) {
  const ref = normWords(sample.text);
  const hyp = normWords(text ?? '');
  const d = levenshteinWords(ref, hyp);
  return { dist: d, wer: ref.length ? d / ref.length : 0, ref: ref.length, hyp: hyp.length };
}

// Расстояние Левенштейна по словам (по образцу levenshtein из правил, но по элементам массива).
function levenshteinWords(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

// Одна конфигурация прогона: без подсказки / с подсказкой. Подсказка — та же константа,
// что шлёт transcribe при ASR_HINT=on; здесь она передаётся напрямую, чтобы стенд
// не зависел от окружения контейнера.
const CONFIGS = [
  { label: 'без подсказки', hint: false },
  { label: 'с подсказкой', hint: true },
];

// Расшифровать один пример в одной конфигурации; засечь задержку round-trip.
async function runOnce(sample, hint) {
  const wav = readFileSync(join(dir, `${sample.id}.wav`));
  const t0 = Date.now();
  try {
    // transcribe читает подсказку из config.ASR_HINT; меняем только на время вызова.
    config.ASR_HINT = hint ? 'on' : 'off';
    const text = await transcribe(config, wav, { timeoutMs: 30000 });
    return { text: (text ?? '').trim(), latencyMs: Date.now() - t0, error: null };
  } catch (err) {
    return { text: null, latencyMs: Date.now() - t0, error: err.message };
  } finally {
    config.ASR_HINT = 'off'; // состояние окружения не меняем надолго
  }
}

// Метрика детектора: нашли ли правила Активатор и действие (против разметки expect/action).
function checkDetector(sample, text) {
  const found = findActivator(text);
  const result = found ? parseAction(found.rest) : { action: undefined };
  const actual = !found ? 'нет Активатора' : result.action === null ? 'нет действия' : result.action;
  const expected = sample.expect === 'hit' ? sample.action : 'нет Активатора';
  if (actual !== expected) return { ok: false, detail: `ожидалось ${expected}, получено ${actual}` };
  // текст действия — с нормализацией е/е (орфографию не считаем ошибкой детектора)
  if (sample.action === 'add_task') {
    const taskText = parseAddTaskText(text);
    if (normTask(taskText) !== normTask(sample.taskText)) {
      return { ok: false, detail: `задача «${taskText}» ≠ эталон «${sample.taskText}»` };
    }
  }
  if (sample.action === 'close_task') {
    const closeText = parseCloseTaskText(found.rest);
    if (normTask(closeText) !== normTask(sample.closeText)) {
      return { ok: false, detail: `закрытие «${closeText}» ≠ эталон «${sample.closeText}»` };
    }
  }
  return { ok: true, detail: actual };
}

function median(a) {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)] ?? 0;
}

const summaries = [];
for (const cfg of CONFIGS) {
  console.log(`\n===== ${cfg.label}: ${data.samples.length} примеров =====`);
  const acc = {
    label: cfg.label,
    missed: 0, falsePos: 0, timeouts: 0,
    dist_total: 0, ref_total: 0,
    dist_clean: 0, ref_clean: 0, n_clean: 0,
    dist_isk: 0, ref_isk: 0, n_isk: 0,
    wer100: 0, // примеры, где расшифровка пустая или полностью разошлась
    latencies: [],
  };
  for (const s of data.samples) {
    const r = await runOnce(s, cfg.hint);
    acc.latencies.push(r.latencyMs);
    const iskl = !!s.dist;
    if (r.error) {
      const isTimeout = /timeout|AbortError|не выполнен/.test(r.error);
      acc.timeouts += 1;
      acc.missed += 1;
      if (iskl) { acc.n_isk++; } else { acc.n_clean++; }
      console.log(`  ОШИБКА${isTimeout ? ' (таймаут)' : ''} ASR [${s.kind}${iskl ? ' искаж.' : ''}] ${r.latencyMs} мс: ${r.error.slice(0, 120)}`);
      continue;
    }
    const asr = asrErrors(s, r.text);
    acc.dist_total += asr.dist;
    acc.ref_total += asr.ref;
    if (iskl) { acc.dist_isk += asr.dist; acc.ref_isk += asr.ref; acc.n_isk++; }
    else { acc.dist_clean += asr.dist; acc.ref_clean += asr.ref; acc.n_clean++; }
    if (asr.wer >= 1) acc.wer100++;
    const det = checkDetector(s, r.text);
    const tag = `${s.kind}${iskl ? `/${s.dist}` : ''}`;
    if (det.ok) {
      console.log(`  ок [${tag}] ASR ${asr.dist}/${asr.ref} слов (${Math.round(asr.wer * 100)}%) ${r.latencyMs} мс: «${r.text.slice(0, 70)}»`);
    } else if (s.kind === 'negative') {
      acc.falsePos += 1;
      console.log(`  ЛОЖНОЕ СРАБАТЫВАНИЕ [${tag}] ASR ${asr.dist}/${asr.ref} ${r.latencyMs} мс: «${r.text.slice(0, 70)}» (${det.detail})`);
    } else {
      acc.missed += 1;
      console.log(`  ПРОПУСК [${tag}] ASR ${asr.dist}/${asr.ref} ${r.latencyMs} мс: «${r.text.slice(0, 70)}» (${det.detail})`);
    }
  }
  acc.p50 = median(acc.latencies);
  acc.max = Math.max(...acc.latencies);
  delete acc.latencies;
  summaries.push(acc);
  const werAll = acc.ref_total ? ((acc.dist_total / acc.ref_total) * 100).toFixed(1) : '0';
  const werClean = acc.ref_clean ? ((acc.dist_clean / acc.ref_clean) * 100).toFixed(1) : '0';
  const werIsk = acc.ref_isk ? ((acc.dist_isk / acc.ref_isk) * 100).toFixed(1) : '0';
  console.log(
    `итог «${cfg.label}»: ASR — словоизменение ${werAll}% (чистые ${werClean}%, искажённые ${werIsk}%), полностью неверных ${acc.wer100}; детектор — пропусков ${acc.missed}, ложных ${acc.falsePos}; ошибок/таймаутов ASR ${acc.timeouts}; задержка медиана ${acc.p50} мс, максимум ${acc.max} мс`,
  );
}

const [base, hint] = summaries;
console.log('\n===== Сравнение (для критериев 8.2) =====');
const pct = (a) => (a.ref_total ? ((a.dist_total / a.ref_total) * 100).toFixed(1) : '0') + '%';
const pctc = (a) => (a.ref_clean ? ((a.dist_clean / a.ref_clean) * 100).toFixed(1) : '0') + '%';
const pcti = (a) => (a.ref_isk ? ((a.dist_isk / a.ref_isk) * 100).toFixed(1) : '0') + '%';
console.log(`ASR словоизменение:   без ${pct(base)} (чистые ${pctc(base)}, искажённые ${pcti(base)}) → с подсказкой ${pct(hint)} (чистые ${pctc(hint)}, искажённые ${pcti(hint)})`);
console.log(`ASR полностью неверных: без ${base.wer100} → с ${hint.wer100}`);
console.log(`детектор пропуски:    без ${base.missed} → с подсказкой ${hint.missed}`);
console.log(`детектор ложные:      без ${base.falsePos} → с подсказкой ${hint.falsePos}`);
console.log(`ошибки/таймауты ASR:  без ${base.timeouts} → с подсказкой ${hint.timeouts}`);
console.log(`задержка p50:         ${base.p50} мс → ${hint.p50} мс; максимум ${base.max} мс → ${hint.max} мс`);
const noRegression =
  hint.missed <= base.missed &&
  hint.falsePos === 0 &&
  hint.timeouts <= base.timeouts &&
  hint.dist_total <= base.dist_total;
console.log(
  hint.missed < base.missed || hint.dist_total < base.dist_total
    ? 'подсказка улучшила пропуски или словоизменение'
    : hint.missed > base.missed || hint.dist_total > base.dist_total
      ? 'ВНИМАНИЕ: подсказка ухудшила пропуски или словоизменение'
      : 'метрики одинаковы',
);
console.log(
  hint.falsePos > base.falsePos
    ? 'ВНИМАНИЕ: подсказка добавила ложные срабатывания'
    : 'новых ложных срабатываний нет',
);
console.log(
  `вердикт (меньше пропусков ИЛИ лучше словоизменение при 0 ложных): ${
    (hint.missed < base.missed || hint.dist_total < base.dist_total) && hint.falsePos === 0
      ? 'подсказка улучшает'
      : noRegression
        ? 'нет регресса, улучшение не доказано'
        : 'регресс'
  }`,
);
