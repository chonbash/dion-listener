// Конфигурация агента: только переменные окружения (AD-4, Соглашения).
// Модели задаются здесь явными идентификаторами с версией — в рантайме не выбираются.
import { existsSync, readdirSync } from 'node:fs';
import { readEvents } from './journal.mjs';

// Локальное время Node в виде YYYYMMDD-HHMM (для имени каталога встречи).
function stamp(now) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

// Экранирует комнату для RegExp (имена комнат могут содержать спецсимволы).
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
  GUEST_NAME: process.env.GUEST_NAME || 'Любезный друг (ИИ, запись)',
  LLM_URL: process.env.LLM_URL || 'http://host.docker.internal:11234',
  ASR_URL: process.env.ASR_URL || 'http://host.docker.internal:11234',
  LLM_MODEL: process.env.LLM_MODEL || 'ddalcu/Qwen3.8-Flash-Next-MLX-Serve-mixed-4-8bit',
  ASR_MODEL: process.env.ASR_MODEL || 'mlx-community/Qwen3-ASR-1.7B-8bit',
  // Автозакрытие Задачи из речи (история 7.6, FR-18): 'on' — Экстрактор пишет
  // task.closed {source:'speech'}; 'off' (по умолчанию) — закрытие только Командой (7.5).
  // Автоматическое закрытие по умолчанию выключено до приёмки: на стенде 20.11.2026
  // 0 ложных достигнуто ценой полноты 0/4 (SM-C4 с полезной полнотой не пройден).
  CLOSE_FROM_SPEECH: process.env.CLOSE_FROM_SPEECH === 'on' ? 'on' : 'off',
  // Подсказка распознавателю (история 8.1): 'on' — слать фразу Активатора в поле prompt
  // ASR, 'off' (по умолчанию) — не слать. Эффект подсказки на корректном русском не доказан
  // (замеры 19.11.2026, mlx-serve 26.11.2), по умолчанию выключена.
  ASR_HINT: process.env.ASR_HINT === 'on' ? 'on' : 'off',
  // 0 — без лимита времени (слушать, пока не уйдут участники или не придёт сигнал).
  LISTEN_SECONDS: Number(process.env.LISTEN_SECONDS || 0),
  // Сколько секунд ждать после ухода последнего участника (остался только бот).
  ALONE_SECONDS: Number(process.env.ALONE_SECONDS || 60),
  // Сколько секунд ждать, если с момента входа в комнате никого, кроме бота, так и не было.
  EMPTY_SECONDS: Number(process.env.EMPTY_SECONDS || 900),
  // Тихий режим: только слушает — без демонстрации экрана и реакции на команды экраном.
  // '1' или 'true' (без регистра) — true; по умолчанию false.
  SILENT: ['1', 'true'].includes(String(process.env.SILENT ?? '').trim().toLowerCase()),
  // Итог встречи в чат при выходе из тихого режима (по умолчанию false — в тишине молчит).
  SILENT_SUMMARY: ['1', 'true'].includes(String(process.env.SILENT_SUMMARY ?? '').trim().toLowerCase()),
  // Живой экран (история 7.1, FR-16): Показ по Команде висит до конца встречи и
  // обновляется сам. '0' или 'false' (без регистра) — прежний режим Эпика 4: ответ
  // на команду держится 30 с и гаснет. По умолчанию true.
  LIVE_BOARD: !['0', 'false'].includes(String(process.env.LIVE_BOARD ?? '').trim().toLowerCase()),
  OUT_ROOT,
  room,
  // Текст ошибки парсинга ROOM_URL (null, если ссылка корректна).
  roomUrlError,
  // Каталог встречи: out/<YYYYMMDD-HHMM>-<комната>/ (Соглашения).
  meetingDir: `${OUT_ROOT}/${stamp(new Date())}-${room}`,
};

// Продолжение прерванной встречи (AD-2): ищет в OUT_ROOT каталоги
// <YYYYMMDD-HHMM>-<room> или <YYYYMMDD-HHMM>-<room>-<суффикс> для этой комнаты
// (имя сопоставляется строго, endsWith не годится) и берёт самый поздний:
// сначала по базовому имени, затем по числовому суффиксу.
// Если в его events.jsonl есть meeting.joined и нет meeting.left — возвращает его.
// Если последний каталог завершён (есть meeting.left), но совпадает с config.meetingDir
// (новый запуск в ту же минуту) — возвращает свободный вариант с суффиксом (-2, -3, …),
// иначе — config.meetingDir (новая встреча).
export function resolveMeetingDir(cfg) {
  // Строгое имя каталога встречи этой комнаты: <YYYYMMDD-HHMM>-<room>(-<суффикс>)?.
  const nameRe = new RegExp(`^\\d{8}-\\d{4}-${escapeRe(cfg.room)}(-\\d+)?$`);
  // Разбить имя на базовую часть <YYYYMMDD-HHMM>-<room> и числовой суффикс
  // (без суффикса — 1). Суффикс отсекаем по точному префиксу комнаты: комната сама
  // может кончаться числом («room1»), по регэкспу её не отделить от «room1-2».
  const baseSuffix = `-${cfg.room}`;
  function splitName(name) {
    if (name.endsWith(baseSuffix)) return [name, 1];
    const m = new RegExp(`^\\d{8}-\\d{4}-${escapeRe(cfg.room)}-(\\d+)$`).exec(name);
    return m ? [name.slice(0, m.index), Number(m[1])] : [name, 1];
  }
  let candidates = [];
  try {
    candidates = readdirSync(cfg.OUT_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory() && nameRe.test(d.name))
      .map((d) => d.name);
  } catch {
    // Нет каталога OUT_ROOT — встреча новая.
    return cfg.meetingDir;
  }
  // В OUT_ROOT нет ни одного каталога этой комнаты — встреча новая.
  if (candidates.length === 0) return cfg.meetingDir;
  // Порядок: базовое имя (YYYYMMDD-HHMM-<room>), затем числовой суффикс.
  candidates.sort((a, b) => {
    const [baseA, suffixA] = splitName(a);
    const [baseB, suffixB] = splitName(b);
    return baseA < baseB ? -1 : baseA > baseB ? 1 : suffixA - suffixB;
  });
  // Каталог встречи: журнал читаем только через readEvents (AD-11).
  // Каталог без events.jsonl (создан, а вход не состоялся) — завершённый, встреча не состоялась.
  const status = (name) => {
    const events = readEvents(`${cfg.OUT_ROOT}/${name}`);
    return {
      name,
      joined: events.some((e) => e.type === 'meeting.joined'),
      left: events.some((e) => e.type === 'meeting.left'),
    };
  };
  const unfinished = (st) => st.joined && !st.left;
  // Самое позднее незавершённое событие (AD-2): из всех каталогов этой комнаты —
  // на случай, когда прошлая встреча оборвалась в каталоге с суффиксом, а позже
  // в OUT_ROOT появились завершённые каталоги.
  const open = candidates.map(status).filter(unfinished).pop();
  if (open) return `${cfg.OUT_ROOT}/${open.name}`;
  // Самый поздний каталог завершён, но совпадает с именем новой встречи по базовому
  // имени (запуск в ту же минуту, в том числе когда latest — уже суффикс прошлой
  // chain'ы): берём первый свободный суффикс -2, -3, …, иначе новая встреча пишется
  // поверх прошлой.
  const latest = candidates[candidates.length - 1];
  const baseName = splitName(latest)[0];
  if (baseName === cfg.meetingDir.slice(cfg.OUT_ROOT.length + 1)) {
    for (let n = 2; ; n++) {
      const name = `${baseName}-${n}`;
      if (!existsSync(`${cfg.OUT_ROOT}/${name}`)) return `${cfg.OUT_ROOT}/${name}`;
    }
  }
  return cfg.meetingDir;
}
