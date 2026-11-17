// Браузер (src/browser.mjs): вход гостем в DION, скриншоты шагов, выход.
// Звук встречи на диск не пишется (AD-7, FR-15): ни webm, ни levels.json.
// Подмена userAgent обязательна: DION отклоняет HeadlessChrome как неподдерживаемый браузер.
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

// Ошибка неудачного входа (нет входящего аудио) — listen.mjs даёт код выхода 2.
export class JoinFailed extends Error {}

// Тишина 1 с, 48 кГц моно — «виртуальный микрофон» (не звук встречи, пишется в /tmp).
function silenceWav(path) {
  const sr = 48000, n = sr;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  writeFileSync(path, buf);
}

// Вход гостем: возвращает {browser, context, page, shot} или кидает JoinFailed.
// log — функция (msg) => void для логов модуля.
export async function joinMeeting(config, log) {
  silenceWav('/tmp/silence.wav');

  // Скриншоты шагов — в каталог встречи, шаблон NN-имя.png.
  let step = 0;
  async function shot(page, name) {
    const file = `${config.meetingDir}/${String(++step).padStart(2, '0')}-${name}.png`;
    await page.screenshot({ path: file }).catch(() => {});
    log(`скриншот ${file}`);
  }

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--use-file-for-fake-audio-capture=/tmp/silence.wav',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const context = await browser.newContext({
    locale: 'ru-RU',
    // dion отказывает «HeadlessChrome» как неподдерживаемому браузеру — не удалять!
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1440, height: 900 },
    permissions: ['microphone', 'camera'],
  });
  const page = await context.newPage();
  page.on('console', (m) => { if (/error/i.test(m.type())) log(`[page] ${m.text().slice(0, 200)}`); });

  try {
    await page.goto(config.ROOM_URL, { waitUntil: 'domcontentloaded' });
  } catch (err) {
    await shot(page, 'goto-failed');
    await browser.close();
    throw new JoinFailed(`переход по ссылке не удался: ${err.message}`);
  }
  await page.waitForTimeout(5000);
  await shot(page, 'opened');

  // Гостевой вход: заполняем видимые текстовые поля именем и жмём кнопку входа.
  for (let attempt = 0; attempt < 6; attempt++) {
    const joined = await page.evaluate(() =>
      [...document.querySelectorAll('audio')].some((a) => a.srcObject && a.srcObject.getAudioTracks().length));
    if (joined) break;
    const inputs = page.locator('input[type="text"]:visible, input:not([type]):visible');
    for (let i = 0; i < await inputs.count(); i++) {
      const el = inputs.nth(i);
      if (!(await el.inputValue())) await el.fill(config.GUEST_NAME).catch(() => {});
    }
    const btn = page.getByRole('button', { name: /войти|присоединиться|продолжить|как гость|гост/i }).first();
    if (await btn.count()) {
      log(`нажимаю: ${(await btn.innerText().catch(() => '?')).trim()}`);
      await btn.click().catch((e) => log(`клик не удался ${e.message}`));
    } else {
      log('кнопка входа не найдена');
    }
    await page.waitForTimeout(5000);
    await shot(page, `join-${attempt}`);
  }

  // Успех входа — появился <audio> с аудиодорожками в srcObject.
  const started = await page.evaluate(() =>
    [...document.querySelectorAll('audio')].some((a) => a.srcObject && a.srcObject.getAudioTracks().length));
  if (!started) {
    await shot(page, 'failed');
    await browser.close();
    throw new JoinFailed('нет входящего аудио');
  }

  await shot(page, 'listening');
  return { browser, context, page, shot };
}

// Выход из встречи: закрыть браузер.
export async function leaveMeeting(handle) {
  await handle.browser.close().catch(() => {});
}
