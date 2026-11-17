// Говорун (история 1.3): второй гость в комнате, который проигрывает заранее
// синтезированные реплики — чтобы проверять слушателя без живых людей.
// Точка входа того же образа: docker run --entrypoint node dion-listener /app/tools/talker.mjs
// Звук синтетический (TTS), не звук встречи — AD-7 не нарушается.
// Логи с префиксом [talker].
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { joinMeeting, leaveMeeting, unmuteMicrophone, JoinFailed } from '../src/browser.mjs';
import { config } from '../src/lib/config.mjs';
import { pcmToWav } from '../src/lib/wav.mjs';

const log = (msg) => console.log(`[talker] ${msg}`);

const TALKER_NAME = process.env.TALKER_NAME || 'Говорун';
const TALKER_SCRIPT = process.env.TALKER_SCRIPT || '/app/tools/scripts/basic.txt';
const TTS_URL = process.env.TTS_URL || 'http://host.docker.internal:11234';
const TTS_MODEL = process.env.TTS_MODEL || 'mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16';
const TALKER_LEAD_SECONDS = Number(process.env.TALKER_LEAD_SECONDS || 30);
const OUT_ROOT = config.OUT_ROOT;

const SAMPLE_RATE = 48000;      // итоговая частота WAV для Chromium
const GAP_SECONDS = 2;          // пауза между репликами по умолчанию
const TAIL_SECONDS = 5;         // тишина в конце

process.on('SIGTERM', () => {
  log('SIGTERM — выхожу');
  process.exit(0);
});

// Разбор WAV: ищем чанки fmt/data, поддерживаем PCM16 моно.
// Возвращает {samples: Int16Array, sampleRate}.
function parseWav(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE')
    throw new Error('это не WAV (RIFF/WAVE)');
  let fmt = null;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(pos + 8),
        channels: buf.readUInt16LE(pos + 10),
        sampleRate: buf.readUInt32LE(pos + 12),
        bits: buf.readUInt16LE(pos + 22),
      };
    } else if (id === 'data') {
      if (!fmt) throw new Error('чанк data раньше fmt');
      if (fmt.format !== 1) throw new Error(`не PCM (формат ${fmt.format})`);
      if (fmt.bits !== 16) throw new Error(`не 16 бит (${fmt.bits})`);
      const count = Math.min(size, buf.length - pos - 8) >> 1;
      const monoCount = Math.floor(count / fmt.channels);
      const samples = new Int16Array(monoCount);
      for (let i = 0; i < monoCount; i++) {
        let v = 0;
        for (let ch = 0; ch < fmt.channels; ch++) v += buf.readInt16LE(pos + 8 + (i * fmt.channels + ch) * 2);
        samples[i] = Math.round(v / fmt.channels); // смешиваем каналы в моно
      }
      return { samples, sampleRate: fmt.sampleRate };
    }
    pos += 8 + size + (size % 2); // чанки выровнены по 2 байта
  }
  throw new Error('нет чанка data');
}

// Линейная интерполяция к SAMPLE_RATE.
function resample(samples, fromRate) {
  if (fromRate === SAMPLE_RATE) return samples;
  const ratio = SAMPLE_RATE / fromRate;
  const out = new Int16Array(Math.floor(samples.length * ratio));
  for (let i = 0; i < out.length; i++) {
    const x = i / ratio;
    const i0 = Math.floor(x);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    const frac = x - i0;
    out[i] = Math.round(samples[i0] * (1 - frac) + samples[i1] * frac);
  }
  return out;
}

// Синтез одной реплики: POST /v1/audio/speech → Int16Array 48 кГц моно.
async function synthesize(text) {
  const res = await fetch(`${TTS_URL}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: TTS_MODEL, input: text, response_format: 'wav' }),
  });
  if (!res.ok) throw new Error(`TTS вернул ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const { samples, sampleRate } = parseWav(buf);
  return resample(samples, sampleRate);
}

// Разбор сценария: строка — реплика; пустые и с # пропускаются; «pause N» — пауза N с.
function parseScript(path) {
  const items = [];
  for (const rawLine of readFileSync(path, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^pause\s+(\d+(?:\.\d+)?)$/i);
    if (m) items.push({ kind: 'pause', seconds: Number(m[1]) });
    else items.push({ kind: 'line', text: line });
  }
  return items;
}

// Локальное время в виде YYYYMMDD-HHMM (имена ожиданий и каталога встречи).
function stamp(now) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

async function main() {
  const items = parseScript(TALKER_SCRIPT);
  if (!items.some((it) => it.kind === 'line')) {
    log(`в сценарии ${TALKER_SCRIPT} нет реплик — нечего говорить`);
    process.exit(1);
  }
  log(`сценарий ${TALKER_SCRIPT}: ${items.filter((it) => it.kind === 'line').length} реплик(ы)`);

  // Собираем один WAV: тишина в начале + реплики с паузами + тишина в конце.
  const chunks = [new Int16Array(Math.round(TALKER_LEAD_SECONDS * SAMPLE_RATE))];
  const expectations = [];
  let cursor = TALKER_LEAD_SECONDS * SAMPLE_RATE;
  let first = true;
  for (const item of items) {
    if (item.kind === 'pause') {
      const n = Math.round(item.seconds * SAMPLE_RATE);
      chunks.push(new Int16Array(n));
      cursor += n;
      log(`пауза ${item.seconds} с`);
      continue;
    }
    if (!first) {
      const n = Math.round(GAP_SECONDS * SAMPLE_RATE);
      chunks.push(new Int16Array(n));
      cursor += n;
    }
    first = false;
    log(`синтез: ${item.text.slice(0, 60)}`);
    const samples = await synthesize(item.text);
    expectations.push({ text: item.text, offsetMs: Math.round((cursor / SAMPLE_RATE) * 1000) });
    chunks.push(samples);
    cursor += samples.length;
    log(`+${(samples.length / SAMPLE_RATE).toFixed(1)} с (отсчёт ${(cursor / SAMPLE_RATE).toFixed(1)} с)`);
  }
  chunks.push(new Int16Array(Math.round(TAIL_SECONDS * SAMPLE_RATE)));
  cursor += TAIL_SECONDS * SAMPLE_RATE;

  const total = Math.round(cursor);
  const pcm = new Int16Array(total);
  let off = 0;
  for (const c of chunks) { pcm.set(c, off); off += c.length; }

  const wav = pcmToWav(pcm, SAMPLE_RATE);
  writeFileSync('/tmp/talker.wav', wav);
  const durationSec = total / SAMPLE_RATE;
  log(`/tmp/talker.wav готов: ${durationSec.toFixed(1)} с, ${(wav.length / 1024 / 1024).toFixed(1)} МБ`);

  // Файл ожиданий: смещения реплик от начала WAV — по нему проверяют протокол слушателя.
  const runStamp = stamp(new Date());
  mkdirSync(OUT_ROOT, { recursive: true });
  const expectPath = `${OUT_ROOT}/talker-${runStamp}.json`;
  writeFileSync(expectPath, JSON.stringify({ name: TALKER_NAME, lines: expectations }, null, 2));
  log(`ожидания: ${expectPath}`);

  const handle = await joinMeeting(
    { ...config, GUEST_NAME: TALKER_NAME, meetingDir: `${OUT_ROOT}/talker-${runStamp}` },
    log,
    { fakeAudioPath: '/tmp/talker.wav' },
  );

  // Если микрофон выключен — включаем; не удалось — выходим с кодом 3.
  if (!(await unmuteMicrophone(handle, log))) {
    log('микрофон включить не удалось');
    await leaveMeeting(handle);
    process.exit(3);
  }
  log('микрофон включён');

  const waitMs = Math.round(durationSec * 1000) + 5000;
  log(`вещу ${(durationSec + 5).toFixed(0)} с…`);
  await new Promise((resolve) => setTimeout(resolve, waitMs));

  await leaveMeeting(handle);
  log('готово');
}

main().catch((err) => {
  if (err instanceof JoinFailed) {
    log(`вход не удался: ${err.message}`);
    process.exit(2);
  }
  log(`фатальная ошибка: ${err.stack || err.message}`);
  process.exit(1);
});
