# Контейнер-слушатель: отдельный участник dion.vc без расширения.
# Виртуальный микрофон — тишина из WAV; звук встречи на диск не пишется (AD-7).
# Одна версия на образ и npm-пакет: браузеры образа привязаны к версии Playwright.
ARG PLAYWRIGHT_VERSION=1.49.1
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble
ARG PLAYWRIGHT_VERSION

WORKDIR /app
RUN npm init -y >/dev/null && npm install playwright@${PLAYWRIGHT_VERSION} >/dev/null
COPY listen.mjs /app/listen.mjs
COPY src /app/src
COPY tools /app/tools

ENTRYPOINT ["node", "/app/listen.mjs"]
