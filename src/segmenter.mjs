// Сегментатор (src/segmenter.mjs): поток Int16 16 кГц → фразы по громкости.
// Ничего не пишет на диск и в журнал (AD-7); знает только про src/lib (Соглашения).
// Логирование — только через переданную log (SEGMENT_LOG=1 включает её в listen.mjs).

// PCM-чанки приходят от захвата (~100 мс); на выходе — фразы {pcm, start, end} через onPhrase.
export function createSegmenter({
  onPhrase,
  log,
  sampleRate = 16000,
  silenceMs = 600,
  minMs = 500,
  maxMs = 20000,
  threshold,
}) {
  const windowSamples = Math.max(1, Math.round(sampleRate * 0.02)); // окно 20 мс
  const silenceWindows = Math.max(1, Math.round(silenceMs / 20));   // тишина для конца фразы
  const minSamples = Math.round(sampleRate * minMs / 1000);
  const maxSamples = Math.round(sampleRate * maxMs / 1000);
  const preRollSamples = Math.round(sampleRate * 0.2);              // захват 200 мс перед фразой
  const noiseWindowMs = 5000;

  let phrase = [];          // окна текущей фразы (Int16Array по windowSamples)
  let preRoll = [];         // последние окна тишины перед началом фразы
  let silenceRun = 0;       // подряд идущих окон тишины
  let phraseStart = 0;      // epoch ms начала фразы
  let lastEnd = 0;          // epoch ms конца последнего окна
  let phraseCount = 0;
  let total = 0;            // отсчётов в phrase
  const noiseStamps = [];   // метки времени тишины для медианы шумового RMS
  const noiseRms = [];      // RMS тишины (нормированные единицы) за последние 5 с

  // RMS окна в нормированных единицах (Int16/32768).
  function rms(win) {
    let sum = 0;
    for (let i = 0; i < win.length; i++) {
      const v = win[i] / 32768;
      sum += v * v;
    }
    return Math.sqrt(sum / win.length);
  }

  // Порог: явный threshold, иначе адаптивный — max(0.01, 3 × медиана шума за 5 с).
  function currentThreshold() {
    if (threshold !== undefined) return threshold;
    if (noiseRms.length < 5) return 0.01; // мало данных о шуме — нижняя граница
    const sorted = [...noiseRms].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return Math.max(0.01, 3 * median);
  }

  // Выбросить записи шума старше noiseWindowMs.
  function pruneNoise(now) {
    while (noiseStamps.length && now - noiseStamps[0] > noiseWindowMs) {
      noiseStamps.shift();
      noiseRms.shift();
    }
  }

  function pushNoise(now, value) {
    noiseStamps.push(now);
    noiseRms.push(value);
    pruneNoise(now);
  }

  // Собрать Int16Array из окон фразы.
  function collect(wins, samples) {
    const pcm = new Int16Array(samples);
    let off = 0;
    for (const w of wins) {
      pcm.set(w, off);
      off += w.length;
    }
    return pcm;
  }

  // Отдать фразу целиком (flush): конец — время последнего окна.
  function emit() {
    if (total === 0) return;
    const pcm = collect(phrase, total);
    const start = phraseStart;
    const end = lastEnd;
    phraseCount += 1;
    logPhrase(pcm, start, end);
    onPhrase({ pcm, start, end });
    phrase = [];
    preRoll = [];
    total = 0;
    silenceRun = 0;
  }

  // Принудительная граница по maxMs: отдать ровно maxSamples отсчётов,
  // остаток (если окно вышло за границу) — начало следующей фразы.
  function cutAtMax() {
    const chunk = new Int16Array(maxSamples);
    let off = 0;
    const rest = [];
    for (const win of phrase) {
      if (off + win.length <= maxSamples) {
        chunk.set(win, off);
        off += win.length;
      } else {
        const take = maxSamples - off;
        if (take > 0) chunk.set(win.subarray(0, take), off);
        rest.push(win.subarray(take));
      }
    }
    const start = phraseStart;
    const end = start + Math.round((maxSamples / sampleRate) * 1000);
    logPhrase(chunk, start, end);
    onPhrase({ pcm: chunk, start, end });
    phrase = rest;
    total = rest.reduce((s, w) => s + w.length, 0);
    phraseStart = end;
    silenceRun = 0;
  }

  // Лог фразы для SEGMENT_LOG=1: длительность и средний RMS.
  function logPhrase(pcm, start, end) {
    if (!log) return;
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) {
      const v = pcm[i] / 32768;
      sum += v * v;
    }
    const ms = Math.round((pcm.length / sampleRate) * 1000);
    log(`фраза ${phraseCount}: ${ms} мс, RMS ${Math.sqrt(sum / Math.max(1, pcm.length)).toFixed(4)} (${start}–${end})`);
  }

  // Один чанк Int16 от захвата; tEnd — epoch ms конца чанка.
  function push(samples, tEnd) {
    const startOfChunk = tEnd - Math.round((samples.length / sampleRate) * 1000);
    let pos = 0;
    while (pos < samples.length) {
      const end = Math.min(pos + windowSamples, samples.length);
      const win = samples.subarray(pos, end);
      const winEnd = startOfChunk + Math.round((end / sampleRate) * 1000);
      pos = end;
      lastEnd = winEnd;
      pruneNoise(winEnd);
      const level = rms(win);
      const voiced = level > currentThreshold();

      if (phrase.length === 0) {
        if (voiced) {
          // начало фразы: захват 200 мс тишины перед первым громким окном
          const pre = preRoll;
          preRoll = [];
          phrase = [...pre, win];
          total = pre.reduce((s, w) => s + w.length, 0) + win.length;
          phraseStart = winEnd - Math.round((total / sampleRate) * 1000);
          silenceRun = 0;
        } else {
          // тишина вне фразы — обновляем шумовой профиль и пре-ролл
          pushNoise(winEnd, level);
          preRoll.push(win);
          let preTotal = preRoll.reduce((s, w) => s + w.length, 0);
          while (preTotal > preRollSamples && preRoll.length > 1) {
            preTotal -= preRoll.shift().length;
          }
        }
      } else if (voiced) {
        phrase.push(win);
        total += win.length;
        silenceRun = 0;
        if (total >= maxSamples) cutAtMax();
      } else {
        // тихое окно внутри фразы: держим его, ждём молчания silenceMs подряд
        phrase.push(win);
        total += win.length;
        silenceRun += 1;
        if (total >= maxSamples) {
          cutAtMax();
        } else if (silenceRun >= silenceWindows) {
          // конец фразы — начало серии тихих окон; сами тихие окна не входят
          const trimSamples = total - silenceRun * windowSamples;
          if (trimSamples < minSamples) {
            // короткая фраза отбрасывается в шум
            phrase = [];
            preRoll = [];
            total = 0;
            silenceRun = 0;
          } else {
            while (silenceRun > 0) {
              total -= phrase.pop().length;
              silenceRun -= 1;
            }
            const pcm = collect(phrase, total);
            const start = phraseStart;
            const phEnd = start + Math.round((total / sampleRate) * 1000);
            phraseCount += 1;
            logPhrase(pcm, start, phEnd);
            onPhrase({ pcm, start, end: phEnd });
            phrase = [];
            preRoll = [];
            total = 0;
          }
        }
      }
    }
  }

  // Отдать незаконченную фразу (при выходе).
  function flush() {
    if (phrase.length && total >= minSamples) emit();
    phrase = [];
    preRoll = [];
    total = 0;
    silenceRun = 0;
  }
  return { push, flush };
}
