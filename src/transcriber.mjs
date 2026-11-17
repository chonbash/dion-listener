// Транскрибер (src/transcriber.mjs): очередь фраз → asr → phrase.recognized.
// Знает только про src/lib (AD-3). PCM фразы живёт в элементе очереди только до отправки
// в asr, после — сбрасывается; в журнал и на диск звук не попадает (AD-7).
// Ошибка или таймаут asr — событие model.error и переход к следующей фразе, без повтора (AD-9).
// Очередь обрабатывается строго последовательно, чтобы события шли по порядку фраз.
import { pcmToWav } from './lib/wav.mjs';
import { transcribe } from './lib/models.mjs';

export function createTranscriber({ config, journal, log }) {
  const queue = []; // фразы {pcm, start, end}, ещё не распознанные
  let running = false; // очередь обрабатывается — одна фраза за раз

  async function process(phrase) {
    const { pcm, start, end } = phrase;
    let text;
    try {
      const wav = pcmToWav(pcm, 16000);
      text = await transcribe(config, wav);
    } catch (err) {
      // Сбой модели не роняет встречу и не повторяется (AD-9); звук уже не нужен.
      journal.append('model.error', { role: 'asr', message: err.message });
      return;
    } finally {
      phrase.pcm = null; // звук не хранится после отправки (AD-7)
    }
    const trimmed = (text ?? '').trim();
    // Пусто или одна пунктуация/пробелы — фразу не пишем.
    if (!trimmed || !/[\p{L}\p{N}]/u.test(trimmed)) return;
    const ev = journal.append('phrase.recognized', { start, end, text: trimmed });
    // Задержка от конца фразы до распознавания: t события − end.
    log(`+${ev.t - end} мс: ${trimmed.slice(0, 60)}`);
  }

  async function loop() {
    running = true;
    while (queue.length) {
      await process(queue.shift());
    }
    running = false;
  }

  return {
    // Поставить фразу сегментера {pcm, start, end} в очередь.
    push(phrase) {
      queue.push(phrase);
      if (!running) loop();
    },

    // Дождаться, пока очередь опустеет (для выхода).
    drain() {
      return new Promise((resolve) => {
        const check = () => {
          if (!running && !queue.length) resolve();
          else setTimeout(check, 100);
        };
        check();
      });
    },
  };
}
