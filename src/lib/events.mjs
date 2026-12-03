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
  'task.closed': { description: 'задача закрыта как выполненная (FR-18); закрытие необратимо, повторное для той же id игнорируется', fields: { id: 'идентификатор задачи', source: 'command — по Команде «задача выполнена» (speech — из речи, история 7.6)', phraseT: 't события phrase.recognized с Командой (необязательно)' } },
  'goal.set': { description: 'цель встречи', fields: { goal: 'формулировка цели', source: 'start | title | inferred' } },
  'topic.started': { description: 'тема обсуждения началась', fields: { title: 'название темы' } },
  'highlight.added': { description: 'хайлайт: заметное решение, договорённость или вывод', fields: { text: 'формулировка хайлайта' } },
  'command.recognized': { description: 'команда распознана активатором', fields: { action: 'show_tasks | add_task | chronology | close_task', text: 'текст команды', phraseT: 't события phrase.recognized' } },
  'command.rejected': { description: 'команда не понята или не выполнена', fields: { text: 'текст команды', reason: 'причина отказа', phraseT: 't события phrase.recognized (необязательно)', source: 'chat — команда из чата (необязательно)', stage: 'код этапа отказа Показа (необязательно, Q-3): no_button | click_failed | no_confirm | error' } },
  'show.started': { description: 'Показ включён или его содержимое заменено', fields: { action: 'show_tasks | chronology', phraseT: 't события phrase.recognized', latencyMs: 'задержка от команды до показа, мс (необязательно)', file: 'имя файла кадра в каталоге встречи (необязательно)' } },
  'show.stopped': { description: 'Показ выключен', fields: { reason: 'причина: timeout (таймер режима LIVE_BOARD=0) | exit (выход из встречи) | …' } },
  'show.updated': { description: 'Живой экран перерисован сам, без новой Команды (история 7.1, FR-16/NFR-7)', fields: { event: 'тип события из журнала, которое вызвало перерисовку', latencyMs: 'задержка от t того события до перерисовки кадра, мс' } },
  // История 7.4 (FR-13): ожидание чужой демонстрации снято, Показ больше не пишет
  // show.deferred. Тип оставлен в каталоге: старые журналы (Эпик 4) содержат его
  // события, и replay не должен падать на неизвестном типе.
  'show.deferred': { description: 'УСТАРЕЛО (снято историей 7.4): экран занят другим участником, ответ ждёт; читается из старых журналов, новых событий не бывает', fields: { action: 'show_tasks | chronology', phraseT: 't события phrase.recognized' } },
  'chat.received': { description: 'сообщение получено из чата встречи (Эпик 6)', fields: { author: 'автор сообщения', text: 'текст сообщения' } },
  'chat.sent': { description: 'ответ отправлен в чат встречи (Эпик 6)', fields: { text: 'текст ответа', kind: 'tasks | chronology | task_added | task_closed | rejected | summary' } },
  'model.error': { description: 'сбой вызова модели (AD-9)', fields: { role: 'llm | asr', message: 'текст ошибки' } },
  'capture.reconnected': { description: 'захват звука переподключён после пересоздания аудиотрека DION (R-1), без перезапуска встречи', fields: { reason: 'src_change | track_ended', t0: 'момент события по часам страницы, epoch ms' } },
  'capture.stalled': { description: 'захват звука отсоединился: под <audio> нет живого трека (R-1); одно событие на эпизод, попытки повторяются каждым следующим опросом входа', fields: { reason: 'src_change | track_ended', t0: 'момент события по часам страницы, epoch ms' } },
};

// Событие: {...поля, t, type}. Поля не перетирают t и type. Неизвестный тип — ошибка: каталог (AD-11) нельзя обойти.
export function makeEvent(type, fields = {}) {
  if (!Object.hasOwn(EVENTS, type)) throw new Error(`[events] неизвестный тип события: ${type}`);
  return { ...fields, t: Date.now(), type };
}
