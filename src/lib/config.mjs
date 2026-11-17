// Конфигурация агента: только переменные окружения (AD-4, Соглашения).
// Модели задаются здесь явными идентификаторами с версией — в рантайме не выбираются.
import { existsSync, readdirSync, readFileSync } from 'node:fs';

// Локальное время Node в виде YYYYMMDD-HHMM (для имени каталога встречи).
function stamp(now) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

const ROOM_URL = process.env.ROOM_URL || 'https://dion.vc/event/dvzhdanov-1';
// Последний сегмент пути комнаты — например «dvzhdanov-1». Ссылка не парсится — не падаем, room = 'room'.
let room = 'room';
let roomUrlError = null;
try {
  room = new URL(ROOM_URL).pathname.split('/').filter(Boolean).pop() || 'room';
} catch (err) {
  roomUrlError = `ROOM_URL не является корректной ссылкой: ${err.message}`;
}
const OUT_ROOT = process.env.OUT_ROOT || '/out';

export const config = {
  ROOM_URL,
  GUEST_NAME: process.env.GUEST_NAME || 'Запись встречи (ИИ)',
  LLM_URL: process.env.LLM_URL || 'http://host.docker.internal:11234',
  ASR_URL: process.env.ASR_URL || 'http://host.docker.internal:11234',
  LLM_MODEL: process.env.LLM_MODEL || 'ddalcu/Qwen3.8-Flash-Next-MLX-Serve-mixed-4-8bit',
  ASR_MODEL: process.env.ASR_MODEL || 'mlx-community/Qwen3-ASR-1.7B-8bit',
  // 0 — без лимита времени (слушать, пока не уйдут участники или не придёт сигнал).
  LISTEN_SECONDS: Number(process.env.LISTEN_SECONDS || 0),
  // Сколько секунд ждать после ухода последнего участника (остался только бот).
  ALONE_SECONDS: Number(process.env.ALONE_SECONDS || 60),
  OUT_ROOT,
  room,
  // Текст ошибки парсинга ROOM_URL (null, если ссылка корректна).
  roomUrlError,
  // Каталог встречи: out/<YYYYMMDD-HHMM>-<комната>/ (Соглашения).
  meetingDir: `${OUT_ROOT}/${stamp(new Date())}-${room}`,
};

// Продолжение прерванной встречи (AD-2): ищет в OUT_ROOT каталоги
// <YYYYMMDD-HHMM>-<room> для этой комнаты и берёт самый поздний по имени.
// Если в его events.jsonl есть meeting.joined и нет meeting.left — возвращает его,
// иначе — config.meetingDir (новая встреча).
export function resolveMeetingDir(cfg) {
  const prefix = `-${cfg.room}`;
  const re = /^\d{8}-\d{4}/;
  let candidates = [];
  try {
    candidates = readdirSync(cfg.OUT_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory() && re.test(d.name) && d.name.endsWith(prefix))
      .map((d) => d.name)
      .sort();
  } catch {
    // Нет каталога OUT_ROOT — встреча новая.
    return cfg.meetingDir;
  }
  const latest = candidates[candidates.length - 1];
  if (!latest) return cfg.meetingDir;
  const dir = `${cfg.OUT_ROOT}/${latest}`;
  const file = `${dir}/events.jsonl`;
  if (!existsSync(file)) return cfg.meetingDir;
  let joined = false;
  let left = false;
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const type = JSON.parse(line)?.type;
        if (type === 'meeting.joined') joined = true;
        if (type === 'meeting.left') left = true;
      } catch {
        // повреждённая строка — пропускаем
      }
    }
  } catch {
    return cfg.meetingDir;
  }
  return joined && !left ? dir : cfg.meetingDir;
}
