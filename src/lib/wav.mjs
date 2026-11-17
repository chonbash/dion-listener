// WAV (src/lib/wav.mjs): упаковка Int16 PCM в WAV PCM16 моно (буфер в памяти, на диск не пишем).

// int16 — Int16Array моно 16 кГц по умолчанию; возвращает Buffer с готовым WAV.
export function pcmToWav(int16, sampleRate = 16000) {
  const n = int16.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);            // размер fmt-чанка
  buf.writeUInt16LE(1, 20);             // PCM
  buf.writeUInt16LE(1, 22);             // моно
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // байт/с
  buf.writeUInt16LE(2, 32);             // выровненный размер кадра
  buf.writeUInt16LE(16, 34);            // бит на отсчёт
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  Buffer.from(int16.buffer, int16.byteOffset, n * 2).copy(buf, 44);
  return buf;
}
