// Генератор размеченного аудио стенда ASR-подсказки (история 8.2): tools/asr-hint-samples.mjs.
// Синтезирует каждый пример tools/eval/asr-hint.json через TTS на хосте (AD-7: звук
// синтетический, звук встречи не используется), затем ДОБАВЛЯЕТ ИСКАЖЕНИЯ обработкой PCM
// (детерминированный шум, паузы, позитивные и негативные клипы — TTS для этого не повторяется)
// и пишет в ASR_SAMPLES_DIR (по умолчанию out/asr-hint: генерируемое в Git не попадает).
// Запуск на хосте (TTS доступен по localhost):
//   ASR_SAMPLES_DIR=... node tools/asr-hint-samples.mjs
// Повторный пропуск: wav с тем же id не пересинтезируется, если уже есть (и в старом
// каталоге tools/eval/asr-hint тоже ищется — синтез не повторяется).
// Искажения применяются детерминированно (PRNG с фиксированным seed по id), поэтому повторный
// запуск даёт побитово тот же звук; конфигурация искажений — в ISKR 8.2-набора ниже.
import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const TTS_URL = process.env.TTS_URL || 'http://localhost:11234';
const TTS_MODEL = process.env.TTS_MODEL || 'mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16';
const OUT = process.env.ASR_SAMPLES_DIR || new URL('../out/asr-hint', import.meta.url).pathname;
// Куда смотреть готовые синтезы, чтобы не повторять TTS (исторический каталог 8.2).
const LEGACY_DIR = new URL('./eval/asr-hint', import.meta.url).pathname;

const data = JSON.parse(
  readFileSync(new URL('./eval/asr-hint.json', import.meta.url), 'utf8'),
);
mkdirSync(OUT, { recursive: true });

async function synthesize(text) {
  const res = await fetch(`${TTS_URL}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: TTS_MODEL, input: text, response_format: 'wav' }),
  });
  if (!res.ok) throw new Error(`TTS вернул ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return Buffer.from(await res.arrayBuffer());
}

// --- Детерминированный ПСЧ (mulberry32): seed — из id примера, ряд воспроизводим. ---
function seedFrom(id) {
  let h = 2166136261 >>> 0;
  for (const ch of id) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- Разбор и сборка mono 16-bit WAV по чанкам (fmt/data), с сохранением лишних чанков. ---
function parseWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('не RIFF/WAVE');
  }
  let off = 12;
  const chunks = [];
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = buf.subarray(off + 8, off + 8 + size);
    if (id === 'fmt ') {
      fmt = {
        format: body.readUInt16LE(0),
        channels: body.readUInt16LE(2),
        sampleRate: body.readUInt32LE(4),
        bits: body.readUInt16LE(14),
      };
    } else if (id === 'data') {
      data = body;
    } else {
      chunks.push({ id, body }); // LIST, fact и пр. сохраняем как есть
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('нет fmt или data');
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error(`ожидается PCM 16-bit, получено fmt=${fmt.format} bits=${fmt.bits}`);
  return { fmt, data, extra: chunks };
}

function buildWav(fmt, pcm, extra) {
  const parts = [];
  const head = Buffer.alloc(12);
  head.write('RIFF', 0);
  head.writeUInt32LE(4 + 36 + pcm.length + extra.reduce((n, c) => n + 8 + c.body.length, 0), 4);
  head.write('WAVE', 8);
  parts.push(head);
  const fmtChunk = Buffer.alloc(8 + 16);
  fmtChunk.write('fmt ', 0);
  fmtChunk.writeUInt32LE(16, 4);
  fmtChunk.writeUInt16LE(1, 8); // PCM
  fmtChunk.writeUInt16LE(fmt.channels, 10);
  fmtChunk.writeUInt32LE(fmt.sampleRate, 12);
  fmtChunk.writeUInt32LE(fmt.sampleRate * fmt.channels * 2, 16);
  fmtChunk.writeUInt16LE(fmt.channels * 2, 20);
  fmtChunk.writeUInt16LE(16, 22);
  parts.push(fmtChunk);
  for (const c of extra) {
    const ch = Buffer.alloc(8);
    ch.write(c.id, 0);
    ch.writeUInt32LE(c.body.length, 4);
    parts.push(ch, c.body);
  }
  const dh = Buffer.alloc(8);
  dh.write('data', 0);
  dh.writeUInt32LE(pcm.length, 4);
  parts.push(dh, pcm);
  return Buffer.concat(parts);
}

// --- Искажения PCM (int16, mono). Все параметры фиксированы или выводятся из seed(id). ---

// Детерминированный белый шум (отрицательные значения допустимы).
function addNoise(samples, rng, amplitude) {
  for (let i = 0; i < samples.length; i++) {
    samples[i] += Math.round((rng() * 2 - 1) * amplitude);
  }
}

// Тишина silenceMs в начале (имитация задержки речи/обрезанного начала).
function prependSilence(samples, sampleRate, silenceMs) {
  const n = Math.round((sampleRate * silenceMs) / 1000);
  const out = new Int16Array(n + samples.length);
  out.set(samples, n);
  return out;
}

// Усиление в gain раз и срезание пиков: mode 'pos' — только верхушка (позитивные клипы,
// низ остаётся в пределах), 'neg' — только нижняя половина (негативные клипы),
// 'both' — с обеих сторон. Перед срезом сигнал нормируется к порогу, чтобы клипы были
// гарантированы (TTS отдаёт пики на ~60 % шкалы). Счётчик срезанных отсчётов — для отчёта.
function clipSamples(samples, gain, mode) {
  const ceiling = Math.round(32767 * 0.98); // 32111
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  const norm = peak > 0 ? ceiling / peak : 1; // пик ровно у потолка
  const factor = gain * norm;
  const hi = mode === 'neg' ? 32767 : ceiling;
  const lo = mode === 'pos' ? -32768 : -ceiling;
  let clipped = 0;
  for (let i = 0; i < samples.length; i++) {
    let v = Math.round(samples[i] * factor);
    if (v > hi || v < lo) {
      clipped++;
      v = v > hi ? hi : lo;
    }
    samples[i] = v;
  }
  return clipped;
}

// Конфигурация искажений 8.2-набора (фиксируется в отчёте стенда).
// kind: noise — белый шум поверх сигнала; pause — тишина в начале; clip — усиление и срезание
// пиков; clip_mode: pos — позитивные клипы (срез только наверху), neg — негативные (только
// внизу), both — срез с двух сторон. Комбинации: 4 позитива с шумом (2 с паузой),
// 1 с позитивными клипами, 1 с негативными, 1 с обоими; 3 негатива (шум / оба клипа / чистый).
// Искажённые примеры помечены полем dist в tools/eval/asr-hint.json — стенд считает
// словоизменение ASR отдельно на чистых и искажённых.
const ISKR = {
  'pos-start-show': { kind: 'noise', amplitude: 1200, pauseMs: 500, dist: 'шум+пауза' },
  'pos-start-add': { kind: 'noise', amplitude: 2000, pauseMs: 800, dist: 'шум+пауза' },
  'pos-start-chrono': { kind: 'clip', clip_mode: 'pos', gain: 3.0, dist: 'позитивные клипы' },
  'pos-start-close': { kind: 'clip', clip_mode: 'neg', gain: 1.5, dist: 'негативные клипы' },
  'pos-mid-show': { kind: 'noise', amplitude: 2500, pauseMs: 400, dist: 'шум+пауза' },
  'pos-mid-add': { kind: 'noise', amplitude: 3000, pauseMs: 600, dist: 'шум+пауза' },
  'pos-variant': { kind: 'clip', clip_mode: 'both', gain: 4.0, dist: 'клипы оба' },
  // негативы: два искажённых соседа по звучанию и базовая линия без искажений
  'neg-beloved-friend': { kind: 'noise', amplitude: 1500, dist: 'шум' },
  'neg-loved-during': { kind: 'clip', clip_mode: 'both', gain: 3.0, dist: 'клипы оба' },
  // neg-plain, neg-task-talk, neg-courteous — чистые (базовая линия)
};

function distort(id, wavBuf) {
  const cfg = ISKR[id];
  const { fmt, data, extra } = parseWav(wavBuf);
  if (fmt.channels !== 1) throw new Error(`${id}: ожидается mono, получено ${fmt.channels} каналов`);
  const samples = new Int16Array(data.buffer, data.byteOffset, Math.floor(data.length / 2));
  const stats = { kind: 'clean', clipped: 0, peak: 0, pauseMs: 0, amplitude: 0, gain: 1 };
  let out = Int16Array.from(samples);
  if (cfg) {
    if (cfg.kind === 'noise') {
      addNoise(out, mulberry32(seedFrom(id)), cfg.amplitude);
      stats.amplitude = cfg.amplitude;
      stats.kind = 'noise';
    } else if (cfg.kind === 'clip') {
      stats.clipped = clipSamples(out, cfg.gain ?? 1, cfg.clip_mode);
      stats.gain = cfg.gain ?? 1;
      stats.kind = `clip_${cfg.clip_mode}`;
    }
    if (cfg.pauseMs) {
      out = prependSilence(out, fmt.sampleRate, cfg.pauseMs);
      stats.pauseMs = cfg.pauseMs;
      stats.kind += '+pause';
    }
  }
  for (let i = 0; i < out.length; i++) {
    const a = Math.abs(out[i]);
    if (a > stats.peak) stats.peak = a;
  }
  const pcm = Buffer.from(out.buffer, out.byteOffset, out.length * 2);
  return { wav: buildWav(fmt, pcm, extra), stats };
}

const report = [];
for (const s of data.samples) {
  const file = join(OUT, `${s.id}.wav`);
  let wav = null;
  const cfg = ISKR[s.id];
  // Готовый искажённый файл принимаем только если он соответствует текущей конфигурации
  // (иначе — пересобираем из чистого синтеза: конфиги 8.2 менялись).
  let fresh = false;
  if (existsSync(file)) {
    try {
      const meta = JSON.parse(readFileSync(file + '.meta.json', 'utf8'));
      fresh = cfg ? JSON.stringify(meta.cfg ?? null) === JSON.stringify(cfg) : !meta.cfg;
    } catch {
      fresh = false;
    }
  }
  if (fresh) {
    console.log(`пропуск ${s.id}: уже есть (${cfg?.kind ?? 'чистый'})`);
    continue;
  }
  // Чистый синтез: берём из исторического каталога 8.2, иначе синтезируем TTS.
  const legacy = join(LEGACY_DIR, `${s.id}.wav`);
  if (existsSync(legacy)) {
    wav = readFileSync(legacy);
    console.log(`синтез ${s.id}: чистый wav взят из tools/eval/asr-hint (TTS не повторяется)`);
  } else {
    process.stdout.write(`синтез ${s.id}... `);
    wav = await synthesize(s.text);
  }
  const { wav: out, stats } = distort(s.id, wav);
  writeFileSync(file, out);
  writeFileSync(file + '.meta.json', JSON.stringify({ id: s.id, cfg: cfg ?? null, ...stats }, null, 2) + '\n');
  report.push({ id: s.id, ...stats });
  console.log(
    `  ${s.id} [${stats.kind}] ${Math.round(out.length / 1024)} КиБ, пик ${stats.peak}, срезано ${stats.clipped} отсчётов`,
  );
}
console.log(`готово: ${data.samples.length} примеров в ${OUT}`);
