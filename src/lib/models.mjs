// HTTP-клиент моделей (src/lib/models.mjs): asr и llm на хосте, OpenAI-совместимые эндпоинты.
// Только fetch/FormData/Blob из Node (без npm-зависимостей). Модели берутся из config явными
// идентификаторами (AD-4). Ошибку вызова не глотает — её превращает в model.error вызывающий (AD-9).

// Распознавание речи: wav (Buffer) → текст. POST /v1/audio/transcriptions (multipart).
export async function transcribe(config, wavBuffer, { timeoutMs = 10000 } = {}) {
  const form = new FormData();
  form.append('model', config.ASR_MODEL);
  form.append('language', 'ru');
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
// Используется в следующих историях (extrator, commands); сейчас только реализация.
export async function chatJson(config, messages, schema, { timeoutMs = 20000 } = {}) {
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
}
