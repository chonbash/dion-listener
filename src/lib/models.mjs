// HTTP-клиент моделей (src/lib/models.mjs): asr и llm на хосте, OpenAI-совместимые эндпоинты.
// Только fetch/FormData/Blob из Node (без npm-зависимостей). Модели берутся из config явными
// идентификаторами (AD-4). Ошибку вызова не глотает — её превращает в model.error вызывающий (AD-9).

// Системная подсказка распознавателю (история 8.1): точная фраза Активатора и вариант.
// Поле `prompt` эндпоинта /v1/audio/transcriptions (mlx-serve 26.11.2, Qwen3-ASR-1.7B-8bit)
// сервер принимает и передаёт модели (проверка 19.11.2026: prompt с названием языка меняет
// язык расшифровки), но на корректном русском входе эффект на слове «любезный» не заметен:
// ASR и без подсказки слышит его верно. Ошибок и задержки подсказка не добавляет.
export const ACTIVATOR_HINT =
  'В русскоязычной встрече могут прозвучать обращения «Эй, ты, любезный друг» или «Любезный друг». Записывай только реально произнесённое.';

// Распознавание речи: wav (Buffer) → текст. POST /v1/audio/transcriptions (multipart).
// config.asrHint === 'on' — слать подсказку ACTIVATOR_HINT в поле prompt (история 8.1).
export async function transcribe(config, wavBuffer, { timeoutMs = 10000 } = {}) {
  const form = new FormData();
  form.append('model', config.ASR_MODEL);
  form.append('language', 'ru');
  if (config.ASR_HINT === 'on') form.append('prompt', ACTIVATOR_HINT);
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'phrase.wav');
  let res;
  try {
    res = await fetch(`${config.ASR_URL}/v1/audio/transcriptions`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`asr: запрос не выполнен: ${err.message}`);
  }
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`asr: HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new Error(`asr: тело ответа не JSON: ${body.slice(0, 200)}`);
  }
  return data?.text ?? '';
}

// Запрос к llm с жёстким JSON-схемой ответом: messages → разобранный JSON. POST /v1/chat/completions.
// Ограничитель на процесс: одновременно выполняется не больше одного запроса, остальные ждут в
// очереди задач. priority: 'high' встаёт в начало очереди (путь Команды, NFR-2), обычный — в конец.
// Очередь и занятость слота проверяются и изменяются в одном микротask-цикле (queueMicrotask),
// постановка помечена временем вызова: high, вставший в очередь позже обычного, всё равно
// обходит его, если обычный ещё не получил слот.
// Таймаут timeoutMs отсчитывается от фактической отправки запроса, а не от постановки в очередь.
let llmBusy = false; // запрос выполняется
const highQueue = []; // приоритетные ('high'): [{ tPost, resolve }], в порядке прихода
const normalQueue = []; // обычные: [{ tPost, resolve }], в порядке прихода

// Следующий шаг диспетчера: отдать слот первому из очереди — сначала high (по времени
// вызова), затем обычные. Тот же микротask-цикл, что и постановка: без гонок «кто успел встать».
function pumpLlmQueue() {
  queueMicrotask(() => {
    if (llmBusy) return;
    const firstHigh = highQueue[0];
    const firstNormal = normalQueue[0];
    let entry;
    if (firstHigh && (!firstNormal || firstHigh.tPost <= firstNormal.tPost)) entry = highQueue.shift();
    else if (firstNormal) entry = normalQueue.shift();
    else return;
    llmBusy = true;
    entry.resolve(); // запрос пойдёт после своего await; слот занят заранее
  });
}

export async function chatJson(config, messages, schema, { timeoutMs = 20000, priority = 'normal' } = {}) {
  // Место в очереди занимает сам синхронный вызов (tPost — его момент), вход в слот
  // отложен на тот же микротask-цикл, что и постановка.
  await new Promise((resolve) => {
    (priority === 'high' ? highQueue : normalQueue).push({ tPost: Date.now(), resolve });
    pumpLlmQueue();
  });
  try {
    let res;
    try {
      res = await fetch(`${config.LLM_URL}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: config.LLM_MODEL,
          messages,
          temperature: 0,
          response_format: { type: 'json_schema', json_schema: { name: 'out', schema, strict: true } },
        }),
        // signal создаётся после получения слота: таймаут от фактической отправки, не от очереди
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(`llm: запрос не выполнен: ${err.message}`);
    }
    const body = await res.text();
    if (!res.ok) {
      throw new Error(`llm: HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      throw new Error(`llm: тело ответа не JSON: ${body.slice(0, 200)}`);
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new Error('llm: в ответе нет choices[0].message.content');
    }
    try {
      return JSON.parse(content);
    } catch {
      throw new Error(`llm: содержимое ответа не JSON: ${content.slice(0, 200)}`);
    }
  } finally {
    llmBusy = false;
    pumpLlmQueue(); // отдать слот следующему из очереди
  }
}
