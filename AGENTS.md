<!-- bmad:context -->
<!-- Verified 2026-11-17 against 0ec7d02. Managed by bmad-project-context; edits inside this block are replaced on refresh. Keep anything you want preserved outside the markers. -->

## dion-listener

ИИ-агент, который входит гостем в конференцию DION (dion.vc), слушает и протоколирует разговор, принимает команды и показывает протокол через демонстрацию экрана. Реализованы все 4 эпика: `listen.mjs` собирает обработчики `src/*.mjs` (Node + Playwright/Chromium в Docker), общий код — `src/lib/`, источник правды — журнал `events.jsonl` (см. архитектуру). Планирование по BMAD — в `_bmad-output/planning-artifacts/`.

## Policy

- Не коммить в `main`: работа в ветках, слияние через PR.
- Код генерирует только агент OpenCode на локальной Qwen: `opencode run --auto -m local/ddalcu/Qwen3.8-Flash-Next-MLX-Serve-mixed-4-8bit "<задача>"` из корня репозитория. Остальные агенты (Claude Code, Codex, DeepSeek) код не пишут — ставят OpenCode задачу, затем проверяют дифф, запускают проверку и ревьюят.
- В Docker-образе — только агентская часть. Модели (распознавание речи, LLM) работают на хосте и вызываются по HTTP на localhost; их идентификаторы с конкретной версией прописаны в конфигурации агента явно. Не выбирать модель в рантайме и не брать `latest`.
- Для прогонов используй тестовую комнату `dvzhdanov-agent`: передавай `ROOM_URL=https://dion.vc/event/dvzhdanov-agent` явно.

## Где что лежит

- Вход гостем — цикл попыток в `src/browser.mjs` (`joinMeeting`): заполняет пустые видимые поля именем гостя и жмёт кнопку по регэкспу `войти|присоединиться|продолжить|как гость|гост`; успех — появился `<audio>` с аудиодорожками в `srcObject`. Сломался вход после изменения UI DION — правь здесь, отлаживай по скриншотам `out/NN-join-N.png`.
- Звук всех участников DION присылает одним микшированным треком (одно `RTCPeerConnection`, один входящий аудиотрек; видео — 12 фиксированных слотов), его и пишет первый `<audio>`. Не разделяй говорящих по аудиотрекам — их нет; кто говорит, бери из индикатора говорящего в интерфейсе DION.
- Голос в комнату — через WAV во флаге `--use-file-for-fake-audio-capture` (у слушателя тишина, у «говоруна» `tools/talker.mjs` — синтез TTS).
- Показ — `installShow` в `src/browser.mjs`: подменяет `getDisplayMedia` потоком с `<canvas>` и жмёт `#btn-screensharing-off`; содержимое строит `buildShow` в `src/render.mjs`.
- Говорящий — рамка `[data-testid="green-frame"]` на плитке участника; имя — последняя строка её текста.
- Как подмешивать звук в микрофон DION — см. соседний `../dion-jingles` (только читать).

## Запуск и проверка

- Запускай только через Docker (команды — в README): путь `/out` зашит в `listen.mjs`, локальный `node listen.mjs` на него не пишет.
- Тестов, линтера и сборки нет; проверка — прогон в `dvzhdanov-agent` с «говоруном» (`tools/talker.mjs`, сценарии `tools/scripts/`) и разбор `out/`; стенды точности — `tools/eval-tasks.mjs`, `tools/eval-activator.mjs`.
- Код выхода `2` — вход не удался (нет входящего аудио); причину смотри по скриншотам в `out/`.
- Версию Playwright меняй только через `ARG PLAYWRIGHT_VERSION` в `Dockerfile`: она задаёт и базовый образ, и npm-пакет, браузеры образа привязаны к версии пакета.
- BMAD-инструментарий не в репозитории; если нет `_bmad/`, ставь: `npx bmad-method install --modules bmm --tools claude-code --communication-language Russian --document-output-language Russian`.

## Отличия от умолчаний

- Комментарии, логи и тексты документов — на русском.

## Известные ловушки

- Не убирай подмену `userAgent` в контексте Playwright: DION отклоняет `HeadlessChrome` как неподдерживаемый браузер.
- У кнопок панели DION нет `aria-label` — ищи по `id`: `#btn-microphone-off`, `#btn-camera-off`, `#btn-screensharing-off`. Счётчик участников — текст у кнопки `aria-label="Список участников"`. Гость входит с выключенным микрофоном.
- Запускай контейнеры с `--shm-size=1g`: на стандартных 64 МБ `/dev/shm` Chromium падает с `Target crashed`.
- `opencode run` запускай с `</dev/null` и сторожем (`perl -e 'alarm 900; exec @ARGV' opencode run ...`): при открытом stdin без терминала он ждёт EOF и висит без запросов к модели.
- `page.goto: net::ERR_CONNECTION_CLOSED` на dion.vc из контейнера — это локальный прокси `xray` (`127.0.0.1:8001`) на хосте разработчика: Docker Desktop гонит трафик контейнеров через него, а плечо `proxy-ru` сбрасывает dion.vc. Не правь код: в `~/.config/vpn/xray.json` первым правилом стоит `domain:dion.vc → direct` — проверь, что оно на месте.

<!-- /bmad:context -->
