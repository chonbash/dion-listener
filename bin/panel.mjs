#!/usr/bin/env node
// Страница управления (Эпик 5, часть 2): HTTP-сервер на node:http без npm-зависимостей.
// GET / — панель, GET /m/<dir>/ — встреча (протокол + кадры), JSON API join/stop/status.
// Всё управление — через bin/lib/core.mjs; файл отдаёт только то, что уже лежит в out/.
import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join as pathJoin } from 'node:path';
import { active, join as coreJoin, meetings, OUT, roomFromUrl, stop } from './lib/core.mjs';

const HOST = process.env.PANEL_HOST || '127.0.0.1';
const PORT = Number(process.env.PANEL_PORT) || 8765;

// ---------- Мини-рендер Markdown (подмножество: то, что пишет protocol.md) ----------

// Экран текста от HTML — весь текст из журнала попадает на страницу только так.
function esc(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// Инлайновые элементы: картинки, ссылки, **жирный**, `код`. Вход уже экранирован;
// URL из журнала фильтруем: и картинки, и ссылки — только относительные пути внутри
// каталога встречи. Внешние URL в <img>/<a> не превращаем: текст из речи не должен
// дёргать сеть и вести на чужие сайты с машины оператора.
function inline(escaped) {
  return escaped
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) =>
      safeUrl(url) ? `<img src="${url}" alt="${alt}" loading="lazy">` : m)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, url) =>
      safeUrl(url) ? `<a href="${url}">${text}</a>` : m)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

// Ссылка или картинка: только относительный путь внутри каталога встречи — протокол
// пишет их сам и только такие («show-01-show_tasks.png»). Схемы (http, javascript:,
// data:), «/…», «//host» и «/\host» (браузер разворачивает их в http://host) — мимо.
function safeUrl(url) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return false;
  if (/^[/\\]/.test(url)) return false;
  return !url.includes('..') && url.trim() !== '';
}

function isTableRow(line) {
  const t = line.trim();
  return t.startsWith('|') && t.endsWith('|') && t.length > 1;
}

// Разделитель таблицы: |---|:--:|.
function isTableSep(line) {
  return isTableRow(line) && /^\|?[\s:|-]+\|?$/.test(line.trim()) && line.includes('-');
}

// Ячейки строки таблицы: режем по незаэкранированным «|»; «\|» — часть текста (так пишет render.mjs).
function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replaceAll('\\|', '|'));
}

function renderMarkdown(src) {
  const lines = String(src).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    // Заголовки #/##/###
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      out.push(`<h${level}>${inline(esc(h[2]))}</h${level}>`);
      i++;
      continue;
    }
    // Таблица: строка |…|, за ней разделитель
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const header = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      out.push(
        '<table><thead><tr>' +
        header.map((c) => `<th>${inline(esc(c))}</th>`).join('') +
        '</tr></thead><tbody>' +
        rows.map((r) => `<tr>${r.map((c) => `<td>${inline(esc(c))}</td>`).join('')}</tr>`).join('') +
        '</tbody></table>',
      );
      continue;
    }
    // Маркированный список «- »
    if (/^[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^[-*]\s+/, ''));
        i++;
      }
      out.push(`<ul>${items.map((it) => `<li>${inline(esc(it))}</li>`).join('')}</ul>`);
      continue;
    }
    // Нумерованный список «1. »
    if (/^\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\d+\.\s+/, ''));
        i++;
      }
      out.push(`<ol>${items.map((it) => `<li>${inline(esc(it))}</li>`).join('')}</ol>`);
      continue;
    }
    // Абзац: подряд идущие обычные строки, внутри — <br>
    const para = [];
    while (
      i < lines.length && lines[i].trim() &&
      !/^(#{1,3})\s/.test(lines[i]) && !/^[-*]\s+/.test(lines[i]) &&
      !/^\d+\.\s+/.test(lines[i]) && !isTableRow(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    out.push(`<p>${para.map((l) => inline(esc(l))).join('<br>')}</p>`);
  }
  return out.join('\n');
}

// ---------- Общая разметка страниц ----------

const CSS = `
*{box-sizing:border-box}
body{margin:0;background:#111314;color:#f9fafb;font:16px/1.55 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif}
.wrap{max-width:960px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:26px;margin:8px 0 20px}
h2{font-size:19px;margin:28px 0 12px}
h3{font-size:16px;margin:20px 0 8px}
a{color:#7ab8ff}
.muted{color:rgba(249,250,251,.6)}
.card{background:#1b1e20;border-radius:12px;padding:16px;margin:0 0 12px}
label{display:block;font-size:14px;margin:10px 0 4px;color:rgba(249,250,251,.8)}
input{width:100%;padding:10px 12px;border:1px solid #33373a;border-radius:8px;background:#111314;color:#f9fafb;font:inherit}
input:focus{outline:2px solid #7ab8ff;outline-offset:-1px}
label.row{display:flex;align-items:center;gap:8px}
input[type=checkbox]{width:auto;padding:0;accent-color:#7ab8ff}
button{border:0;border-radius:8px;padding:10px 16px;font:inherit;font-weight:600;cursor:pointer;background:#e8eef4;color:#111314}
button.secondary{background:#2a2e31;color:#f9fafb}
button.danger{background:#8f2f2f;color:#fff}
button:hover{filter:brightness(1.12)}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px}
.badge{display:inline-block;padding:2px 10px;border-radius:999px;font-size:13px;font-weight:600}
.badge.ok{background:#1e4620;color:#8ee39a}
.badge.warn{background:#4a3a12;color:#e8c76c}
.badge.err{background:#4a1d1d;color:#e88b8b}
.kv{display:grid;grid-template-columns:auto 1fr;gap:2px 12px;font-size:14px;margin:10px 0}
.kv .k{color:rgba(249,250,251,.6)}
table{border-collapse:collapse;width:100%;font-size:15px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #2a2e31;vertical-align:top}
th{color:rgba(249,250,251,.6);font-weight:600;font-size:13px;text-transform:uppercase}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}
.cards figure{margin:0;background:#1b1e20;border-radius:12px;overflow:hidden}
.cards img{display:block;width:100%;height:auto}
.cards figcaption{padding:8px 10px;font-size:13px;color:rgba(249,250,251,.6)}
#msg{margin-top:10px;font-weight:600}
#msg.err{color:#e88b8b}
#msg.ok{color:#8ee39a}
@media (max-width:640px){.wrap{padding:12px 10px 40px}h1{font-size:22px}}
`;

function page(title, body) {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head>
<body><div class="wrap">
${body}
</div></body>
</html>`;
}

// ---------- Страницы ----------

// JS панели — отдельной строкой: в нём свои backticks и ${}, не мешая шаблону страницы.
const PANEL_JS = [
  "const $ = (s) => document.querySelector(s);",
  "const esc = (s) => String(s ?? '').replace(/[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]));",
  "async function api(path, body) {",
  "  const opts = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };",
  "  const res = await fetch(path, opts);",
  "  return res.json();",
  "}",
  "function fmtTime(ms) {",
  "  if (!ms) return '—';",
  "  const d = new Date(ms), p = (n) => String(n).padStart(2, '0');",
  "  return p(d.getDate()) + '.' + p(d.getMonth() + 1) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());",
  "}",
  "function minsSince(ms) { return ms ? Math.max(0, Math.round((Date.now() - ms) / 60000)) : null; }",
  // Комната попадает в onclick — оставляем только безопасные символы.
  "const quote = (s) => String(s ?? '').replace(/[^a-zA-Z0-9_-]/g, '');",
  "function currentMeeting(a, meets) {",
  "  const ms = a.startedAt ? Date.parse(a.startedAt) : null;",
  "  return meets.find((m) => m.room === a.room && m.endedAt === null && (ms === null || m.startedAt >= ms - 5 * 60000))",
  "    ?? meets.find((m) => m.room === a.room && ms !== null && m.startedAt >= ms - 5 * 60000)",
  "    ?? meets.find((m) => m.room === a.room);",
  "}",
  "function renderActive(rows, meets) {",
  "  if (!rows.length) {",
  "    $('#active').innerHTML = '<div class=\"card muted\">Никого нет на встречах — подключите выше.</div>';",
  "    return;",
  "  }",
  "  $('#active').innerHTML = rows.map((a) => {",
  "    const m = currentMeeting(a, meets);",
  "    let badge = '<span class=\"badge warn\">остановлен</span>';",
  "    if (a.state === 'running') badge = '<span class=\"badge ok\">в комнате</span>';",
  "    else if (a.exitCode === 2) badge = '<span class=\"badge err\">не вошёл</span>';",
  "    const min = m && m.durationMin != null ? m.durationMin",
  // «идёт» — только если встреча действительно идёт (в журнале есть незакрытый вход).
  "      : (a.state === 'running' && m && m.inProgress ? minsSince(m.startedAt || (a.startedAt ? Date.parse(a.startedAt) : null)) : null);",
  "    const dir = m ? encodeURIComponent(m.dir_name) : null;",
  "    return '<div class=\"card\">' +",
  // Пометка о тихом режиме (SILENT=1) рядом с состоянием.
  "      '<div class=\"row\" style=\"margin:0;justify-content:space-between\"><strong>' + esc(a.room) + '</strong><span>' + (a.silent ? '<span class=\"badge\">тихий</span> ' : '') + badge + '</span></div>' +",
  "      '<div class=\"kv\">' +",
  "      '<span class=\"k\">На встрече</span><span>' + (min != null ? min + ' мин' : '—') + '</span>' +",
  "      '<span class=\"k\">Фраз</span><span>' + (m ? m.phrases : '—') + '</span>' +",
  "      '<span class=\"k\">Задач</span><span>' + (m ? m.tasks : '—') + '</span>' +",
  "      '<span class=\"k\">Последняя активность</span><span>' + fmtTime(m && m.lastActivityAt) + '</span>' +",
  "      '</div><div class=\"row\">' +",
  "      '<button class=\"danger\" onclick=\"stopRoom(\\'' + quote(a.room) + '\\')\">Вывести</button>' +",
  "      (dir ? ' <a href=\"/m/' + dir + '/\"><button class=\"secondary\">Протокол</button></a>' : '') +",
  "      '</div></div>';",
  "  }).join('');",
  "}",
  "function renderPast(meets) {",
  "  if (!meets.length) { $('#past').innerHTML = '<span class=\"muted\">Встреч нет в out/</span>'; return; }",
  "  $('#past').innerHTML = '<table><thead><tr><th>Дата</th><th>Комната</th><th>Длительность</th><th>Задач</th><th>Цель</th><th></th></tr></thead><tbody>' +",
  "    meets.map((m) => '<tr>' +",
  "      '<td>' + esc(m.startedAtLabel) + '</td>' +",
  "      '<td>' + esc(m.room) + '</td>' +",
  "      '<td>' + (m.durationMin != null ? m.durationMin + ' мин' : (m.inProgress ? 'идёт' : 'завершена')) + '</td>' +",
  "      '<td>' + m.tasks + '</td>' +",
  "      '<td class=\"muted\">' + esc(m.goal || '—') + '</td>' +",
  "      '<td><a href=\"/m/' + encodeURIComponent(m.dir_name) + '/\">Открыть</a></td>' +",
  "      '</tr>').join('') + '</tbody></table>';",
  "}",
  "async function refresh() {",
  "  try {",
  "    const st = await api('/api/status');",
  "    renderActive(st.active, st.meetings);",
  "    renderPast(st.meetings);",
  "  } catch {",
  "    $('#active').innerHTML = '<div class=\"card muted\">Сервер недоступен</div>';",
  "  }",
  "}",
  "async function stopRoom(room) {",
  "  const msg = $('#msg');",
  "  msg.className = 'muted';",
  "  msg.textContent = 'Вывожу ' + room + '… (финализация протокола до 30 с)';",
  "  const res = await api('/api/stop', { room });",
  "  if (!res.ok) { msg.className = 'err'; msg.textContent = res.error || 'не удалось вывести'; }",
  "  setTimeout(refresh, 1500);",
  "}",
  "$('#join').addEventListener('submit', async (ev) => {",
  "  ev.preventDefault();",
  "  const msg = $('#msg');",
  "  msg.className = 'muted';",
  "  msg.textContent = 'Подключаю…';",
  "  const body = { url: $('#url').value.trim() };",
  "  const name = $('#name').value.trim();",
  "  if (name) body.name = name;",
  "  if ($('#silent').checked) body.silent = true;",
  "  try {",
  "    const res = await api('/api/join', body);",
  "    if (res.ok) {",
  "      msg.className = 'ok';",
  "      msg.textContent = 'Подключён к ' + res.room + ' — вход займёт до минуты.';",
  "      $('#name').value = '';",
  "    } else {",
  "      msg.className = 'err';",
  "      msg.textContent = res.error || 'не удалось подключить';",
  "    }",
  "  } catch {",
  "    msg.className = 'err';",
  "    msg.textContent = 'сервер недоступен';",
  "  }",
  "  refresh();",
  "});",
  "refresh();",
  "setInterval(refresh, 5000);",
].join('\n');

const PANEL_HTML = page('Любезный друг — управление', `
<h1>Любезный друг</h1>

<div class="card">
  <h2 style="margin-top:0">Подключить к встрече</h2>
  <form id="join">
    <label for="url">Ссылка на встречу DION</label>
    <input id="url" name="url" type="url" placeholder="https://dion.vc/event/dvzhdanov-1" required>
    <label for="name">Имя (необязательно)</label>
    <input id="name" name="name" type="text" placeholder="Запись встречи (ИИ)">
    <label class="row" style="margin:10px 0 0"><input id="silent" name="silent" type="checkbox" style="width:auto"> Тихий режим (только слушает)</label>
    <div class="row"><button type="submit">Подключить</button></div>
  </form>
  <div id="msg" class="muted"></div>
</div>

<h2>Сейчас на встречах</h2>
<div id="active" class="grid"><div class="card muted">Загрузка…</div></div>

<h2>Прошлые встречи</h2>
<div class="card" id="past"><span class="muted">Загрузка…</span></div>

<script>
${PANEL_JS}
</script>
`);

// Страница встречи: protocol.md + галерея кадров show-*.png.
// base href — со слэшем на конце: относительные ссылки протокола (кадры) должны
// разрешаться внутри /m/<каталог>/, а не на уровне корня панели.
function meetingPage(meet) {
  const dir = basename(meet.dir);
  const protocolPath = pathJoin(meet.dir, 'protocol.md');
  let body;
  if (existsSync(protocolPath)) {
    const html = renderMarkdown(readFileSync(protocolPath, 'utf8'));
    body = `<div class="card">${html}</div>`;
  } else {
    body = '<div class="card muted">Протокола ещё нет — встреча не завершилась или в ней не было реплик.</div>';
  }
  const frames = meet.files.length
    ? `<h2>Кадры демонстрации (${meet.files.length})</h2><div class="cards">` +
      meet.files.map((f) => {
        const href = `/m/${encodeURIComponent(dir)}/${encodeURIComponent(f)}`;
        return `<figure><a href="${href}"><img src="${href}" alt="${esc(f)}" loading="lazy"></a>` +
          `<figcaption>${esc(f)}</figcaption></figure>`;
      }).join('') +
      '</div>'
    : '';
  const transcript = existsSync(pathJoin(meet.dir, 'transcript.md'))
    ? `<div class="row"><a href="/m/${encodeURIComponent(dir)}/transcript">Полная расшифровка (transcript.md)</a></div>`
    : '';
  return page(`Встреча ${meet.room}`, `
<base href="/m/${encodeURIComponent(dir)}/">
<div class="row" style="justify-content:space-between">
  <a href="/">← Панель управления</a>
  <span class="muted">${esc(meet.startedAtLabel)} · ${esc(meet.room)}</span>
</div>
<h1>Протокол встречи</h1>
${body}
${transcript}
${frames}
`);
}

// Страница расшифровки: тот же рендер Markdown.
function transcriptPage(meet) {
  const html = renderMarkdown(readFileSync(pathJoin(meet.dir, 'transcript.md'), 'utf8'));
  const dir = basename(meet.dir);
  return page(`Расшифровка ${meet.room}`, `
<div class="row"><a href="/">← Панель</a> · <a href="/m/${encodeURIComponent(dir)}/">← Протокол</a></div>
<h1>Расшифровка</h1>
<div class="card">${html}</div>
`);
}

// ---------- HTTP-сервер ----------

function send(res, code, type, body, location) {
  if (Buffer.isBuffer(body) || typeof body?.pipe === 'function') {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...SECURITY_HEADERS });
    // Файл мог исчезнуть между проверкой и чтением — иначе необработанный error уронит панель.
    body.on('error', () => res.destroy());
    body.pipe(res);
    return;
  }
  const buf = Buffer.from(body);
  res.writeHead(code, {
    'content-type': type,
    'content-length': buf.length,
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
    ...(location ? { location } : {}),
  });
  res.end(buf);
}

function sendJson(res, code, obj) {
  send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj));
}

function notFound(res) {
  send(res, 404, 'text/plain; charset=utf-8', 'Не найдено\n');
}

// Заголовки безопасности на все ответы: панель нельзя встроить в iframe (clickjacking).
const SECURITY_HEADERS = {
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'self'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'",
};

// Проверка Host: только «127.0.0.1:<порт>», «localhost:<порт>» или «PANEL_HOST:<порт>».
// Защита от DNS-rebinding: страница на чужом домене после смены DNS на 127.0.0.1
// пришла бы на панель с Host вида evil.example — такой Host отклоняем.
function allowedHost(req) {
  const host = String(req.headers.host || '');
  if (!host) return false;
  let parsed;
  try {
    parsed = new URL(`http://${host}`); // хост с портом; IPv6-скобки URL разбирает сам
  } catch {
    return false;
  }
  if (parsed.port && parsed.port !== String(PORT)) return false;
  return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === HOST;
}

// Для POST сверяем Origin (если он есть) с хостом панели: запрос с чужого источника — мимо.
function allowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // curl и одностраничные клиенты без CORS Origin не шлют
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const samePort = !parsed.port || parsed.port === String(PORT);
  return (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === HOST) && samePort;
}

// Тело POST: только application/json, до 64 КБ.
function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      reject(new Error('тело принимаю только в application/json'));
      req.resume();
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error('слишком большое тело запроса'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('не корректный JSON'));
      }
    });
    req.on('error', reject);
  });
}

// Белые списки путей: каталог — только из meetings(), файл — по шаблону.
// Файлы журнала и служебные файлы встречи наружу не отдаём (events.jsonl, debug.log, *.tmp и прочее).
const FILE_RE = /^[\w.-]+$/;
const FILE_DENY = [/^events\.jsonl$/i, /^debug\.log$/i, /\.tmp$/i, /^\./];
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json',
  '.jsonl': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

async function handler(req, res) {
  // Host из запроса проверяем до разбора пути: панель отвечает только «своему» хосту.
  if (!allowedHost(req)) {
    return send(res, 403, 'text/plain; charset=utf-8', 'Host не совпадает с адресом панели\n');
  }
  if (req.method === 'POST' && !allowedOrigin(req)) {
    return send(res, 403, 'text/plain; charset=utf-8', 'Источник запроса не совпадает с панелью\n');
  }

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, `http://${req.headers.host}`).pathname);
  } catch {
    return send(res, 400, 'text/plain; charset=utf-8', 'Некорректный путь запроса\n');
  }
  const path = pathname;

  if (req.method === 'GET' && path === '/') {
    return send(res, 200, 'text/html; charset=utf-8', PANEL_HTML);
  }

  if (req.method === 'GET' && path === '/api/status') {
    const acts = await active();
    // dir_name — имя каталога встречи; абсолютный путь dir клиенту не отдаём.
    const meets = meetings().slice(0, 30).map(({ dir, ...m }) => ({ ...m, dir_name: basename(dir) }));
    return sendJson(res, 200, { active: acts, meetings: meets });
  }

  if (req.method === 'POST' && path === '/api/join') {
    try {
      const body = await readJson(req);
      // Ссылку проверяет roomFromUrl внутри join: только https://dion.vc/…
      // build: false — не собирать docker-образ внутри HTTP-запроса.
      const { room } = await coreJoin(String(body.url || ''), {
        name: body.name ? String(body.name).slice(0, 80) : undefined,
        // Тихий режим — только настоящий boolean из JSON: строка «false» не должна включать SILENT.
        silent: body.silent === true,
        build: false,
      });
      return sendJson(res, 200, { ok: true, room });
    } catch (err) {
      return sendJson(res, 200, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && path === '/api/stop') {
    try {
      const body = await readJson(req);
      const room = String(body.room || '');
      // Комната — только из активных контейнеров: не даём дёргать docker произвольными именами.
      const acts = await active();
      if (!acts.some((a) => a.room === room)) {
        return sendJson(res, 200, { ok: false, error: `нет друга в комнате ${room}` });
      }
      await stop(room);
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 200, { ok: false, error: err.message });
    }
  }

  // /m/<dir> без слэша перенаправляем на /m/<dir>/ — иначе относительные ссылки
  // протокола (кадры, расшифровка) разрезились бы мимо каталога встречи.
  const m = /^\/m\/([^/]+)(?:\/(.*))?$/.exec(path);
  if (req.method === 'GET' && m) {
    const dirName = m[1];
    const rest = m[2] ?? null; // null — нет косой черты вовсе: /m/<dir> → редирект на /m/<dir>/
    // Каталог — только тот, что вернула meetings(): имена уже проходят шаблон встречи.
    const meet = meetings().find((x) => basename(x.dir) === dirName);
    if (!meet) return notFound(res);
    if (rest === null) {
      return send(res, 302, 'text/plain; charset=utf-8', 'Перенаправление…', `/m/${encodeURIComponent(dirName)}/`);
    }
    if (rest === '' || rest === 'index.html') {
      return send(res, 200, 'text/html; charset=utf-8', meetingPage(meet));
    }
    if (rest === 'transcript' || rest === 'transcript/') {
      if (!existsSync(pathJoin(meet.dir, 'transcript.md'))) return notFound(res);
      return send(res, 200, 'text/html; charset=utf-8', transcriptPage(meet));
    }
    if (!FILE_RE.test(rest) || rest.includes('..') || FILE_DENY.some((re) => re.test(rest))) return notFound(res);
    const file = pathJoin(meet.dir, rest); // meet.dir — из out/, rest — по белому шаблону
    if (!existsSync(file) || !statSync(file).isFile()) return notFound(res);
    const mime = MIME[extname(rest).toLowerCase()];
    if (!mime) return notFound(res);
    return send(res, 200, mime, createReadStream(file));
  }

  return notFound(res);
}

const server = createServer((req, res) => {
  handler(req, res).catch((err) => {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message });
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Страница управления: http://${HOST}:${PORT} (остановка — Ctrl-C)`);
});
