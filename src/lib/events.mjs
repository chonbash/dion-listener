// Каталог типов событий встречи (AD-11): единственное место, где описаны типы и поля.
// Новый тип добавляется сюда, прежде чем его начнут использовать.
// Соглашение: тип — прошедшее время «домен.факт»; каждое событие несёт t — epoch ms по часам Node.
export const EVENTS = {
  'meeting.joined': { description: 'гость вошёл в комнату', fields: { room: 'комната', guestName: 'имя гостя', title: 'название встречи в DION (необязательно)', silent: 'true в тихом режиме — без демонстрации экрана (необязательно, отсутствует в обычном режиме)' } },
  'meeting.mode': { description: 'смена режима встречи (пишется при продолжении прерванной встречи, чтобы не повторять meeting.joined)', fields: { silent: 'true в тихом режиме — без демонстрации экрана (необязательно, отсутствует в обычном режиме)' } },
  'meeting.left': { description: 'гость покинул встречу', fields: { reason: 'причина: timeout | signal | …' } },
  'phrase.recognized': { description: 'фраза распознана asr', fields: { start: 'начало звука (epoch ms)', end: 'конец звука (epoch ms); по start и end говорящий сопоставляется с индикатором', text: 'текст фразы' } },
  'speaker.active': { description: 'участник говорил: интервал, пока в его плитке горела рамка говорящего green-frame (конец — по времени Node)', fields: { name: 'имя из индикатора', start: 'начало (epoch ms)', end: 'конец (epoch ms)' } },
  'speaker.resolved': { description: 'говорящий фразы определён (AD-8)', fields: { phraseT: 't события phrase.recognized', name: 'имя', source: 'indicator | inferred' } },
  'task.extracted': { description: 'задача извлечена llm', fields: { id: 'идентификатор задачи', text: 'формулировка задачи', owner: 'ответственный', due: 'срок', origin: 'auto | manual' } },
  'task.updated': { description: 'изменение задачи по id — отдельный тип, не повтор task.extracted', fields: { id: 'идентификатор задачи', text: 'новая формулировка (необязательно)', owner: 'новый ответственный (необязательно)', due: 'новый срок (необязательно)' } },
  'task.added': { description: 'задача добавлена командой вручную', fields: { id: 'идентификатор задачи', text: 'формулировка задачи', owner: 'ответственный', due: 'срок', origin: 'auto | manual' } },
  'goal.set': { description: 'цель встречи', fields: { goal: 'формулировка цели', source: 'start | title | inferred' } },
  'topic.started': { description: 'тема обсуждения началась', fields: { title: 'название темы' } },
  'highlight.added': { description: 'хайлайт: заметное решение, договорённость или вывод', fields: { text: 'формулировка хайлайта' } },
  'command.recognized': { description: 'команда распознана активатором', fields: { action: 'show_tasks | add_task | chronology', text: 'текст команды', phraseT: 't события phrase.recognized' } },
  'command.rejected': { description: 'команда не понята', fields: { text: 'текст команды', reason: 'причина отказа', phraseT: 't события phrase.recognized (необязательно)' } },
  'show.started': { description: 'Показ включён или его содержимое заменено', fields: { action: 'show_tasks | chronology', phraseT: 't события phrase.recognized', latencyMs: 'задержка от команды до показа, мс (необязательно)', file: 'имя файла кадра в каталоге встречи (необязательно)' } },
  'show.stopped': { description: 'Показ выключен', fields: { reason: 'причина: command | …' } },
  'show.deferred': { description: 'экран занят другим участником, ответ ждёт', fields: { action: 'show_tasks | chronology', phraseT: 't события phrase.recognized' } },
  'chat.received': { description: 'сообщение получено из чата встречи (Эпик 6)', fields: { author: 'автор сообщения', text: 'текст сообщения' } },
  'chat.sent': { description: 'ответ отправлен в чат встречи (Эпик 6)', fields: { text: 'текст ответа', kind: 'tasks | chronology | task_added | rejected | summary' } },
  'model.error': { description: 'сбой вызова модели (AD-9)', fields: { role: 'llm | asr', message: 'текст ошибки' } },
};

// Событие: {...поля, t, type}. Поля не перетирают t и type. Неизвестный тип — ошибка: каталог (AD-11) нельзя обойти.
export function makeEvent(type, fields = {}) {
  if (!Object.hasOwn(EVENTS, type)) throw new Error(`[events] неизвестный тип события: ${type}`);
  return { ...fields, t: Date.now(), type };
}
