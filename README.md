# dion-listener

Docker-контейнер на Playwright: входит в комнату [dion.vc](https://dion.vc) гостем, без расширений, и ведёт журнал событий встречи. Каркас: `listen.mjs` собирает модули из `src/`, состояние встречи — свёртка журнала `events.jsonl`.

Виртуальный микрофон — тишина из WAV. Звук встречи на диск не пишется.

## Запуск

```sh
docker build -t dion-listener .
docker run --rm --shm-size=1g --stop-timeout 30 -e ROOM_URL=https://dion.vc/event/<комната> -v "$PWD/out:/out" dion-listener
```

Переменные окружения:

| Переменная       | По умолчанию                                            | Что задаёт                              |
|------------------|---------------------------------------------------------|------------------------------------------|
| `ROOM_URL`       | `https://dion.vc/event/dvzhdanov-1`                     | комната                                  |
| `GUEST_NAME`     | `Запись встречи (ИИ)`                                   | имя гостя                                |
| `LISTEN_SECONDS` | `0`                                                     | сколько секунд слушать; 0 — без лимита   |
| `ALONE_SECONDS`  | `60`                                                    | сколько секунд ждать после ухода последнего участника |
| `EMPTY_SECONDS`  | `900`                                                   | сколько секунд ждать, если с входа в комнате никого, кроме бота, не было |
| `LLM_URL`        | `http://host.docker.internal:11234`                     | адрес LLM на хосте                       |
| `LLM_MODEL`      | `ddalcu/Qwen3.8-Flash-Next-MLX-Serve-mixed-4-8bit`      | модель LLM (с версией)                   |
| `ASR_URL`        | `http://host.docker.internal:11234`                     | адрес распознавания речи на хосте        |
| `ASR_MODEL`      | `mlx-community/Qwen3-ASR-1.7B-8bit`                     | модель ASR (с версией)                   |
| `OUT_ROOT`       | `/out`                                                  | корень каталогов встреч                  |

## Результаты в `out/`

Каждая встреча — каталог `out/<YYYYMMDD-HHMM>-<комната>/`:

- `events.jsonl` — журнал событий встречи (одна строка JSON на событие);
- `transcript.md` — расшифровка: фразы с временем и говорящим;
- `protocol.md` — протокол: цель, задачи, хронология, журнал команд;
- `NN-*.png` — скриншоты шагов входа.

Если после перезапуска в той же комнате предыдущая встреча не была завершена (в её `events.jsonl` есть `meeting.joined`, но нет `meeting.left`), она продолжается в своём каталоге, а не в новом.

Аудио не пишется. Код выхода `2` — войти не удалось (нет входящего аудио), смотрите скриншоты.

Ассистент выходит сам через `ALONE_SECONDS` после ухода последнего участника, через `EMPTY_SECONDS`, если с входа в комнате никого не было, или по `docker stop`; протокол финализируется во всех случаях. При `docker stop` протокол финализируется до 10 с, поэтому контейнер запускают с `--stop-timeout 30`.

## Говорун

Второй гость в комнате, который говорит заранее синтезированные реплики (TTS на хосте) — чтобы проверять слушателя без живых людей. Звук синтетический, не звук встречи.

```sh
docker build -t dion-listener .
docker run --rm --shm-size=1g --stop-timeout 30 --entrypoint node \
  -e ROOM_URL=https://dion.vc/event/<комната> \
  -v "$PWD/out:/out" \
  dion-listener /app/tools/talker.mjs
```

`--shm-size=1g` обязателен: на стандартных 64 МБ `/dev/shm` Chromium падает с «Target crashed».

Запуск одновременно со слушателем — слушатель в одном терминале, говорун в другом:

```sh
# терминал 1: слушатель (вход через TALKER_LEAD_SECONDS секунд тишины в начале WAV)
docker run --rm --shm-size=1g --stop-timeout 30 -e LISTEN_SECONDS=120 -v "$PWD/out:/out" dion-listener

# терминал 2: говорун
docker run --rm --shm-size=1g --stop-timeout 30 --entrypoint node -v "$PWD/out:/out" dion-listener /app/tools/talker.mjs
```

Переменные окружения:

| Переменная             | По умолчанию                                            | Что задаёт                                  |
|------------------------|---------------------------------------------------------|----------------------------------------------|
| `ROOM_URL`             | `https://dion.vc/event/dvzhdanov-1`                     | комната                                      |
| `TALKER_NAME`          | `Говорун`                                               | имя гостя-говорунa                           |
| `TALKER_SCRIPT`        | `/app/tools/scripts/basic.txt`                          | путь к сценарию реплик                       |
| `TTS_URL`              | `http://host.docker.internal:11234`                     | адрес TTS на хосте                           |
| `TTS_MODEL`            | `mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16`           | модель TTS (с версией)                       |
| `TALKER_LEAD_SECONDS`  | `30`                                                    | тишина в начале WAV, пока слушатель входит   |
| `OUT_ROOT`             | `/out`                                                  | корень каталогов встреч                      |

Формат сценария: текстовый файл, строка — реплика; пустые строки и строки с `#` пропускаются; строка вида `pause 5` — пауза 5 с. Между репликами пауза 2 с.

Результаты: `/tmp/talker.wav` (одна дорожка: тишина в начале + реплики + 5 с тишины), каталог встречи `out/talker-<YYYYMMDD-HHMM>/` (скриншоты) и файл ожиданий `out/talker-<YYYYMMDD-HHMM>.json` — `{name, lines:[{text, offsetMs}]}` со смещениями реплик от начала WAV по ним проверяют протокол слушателя.

## Лицензия

[MIT](LICENSE)
