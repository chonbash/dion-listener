# Ревью: проверка технологий

Вердикт: всё сверено с реальностью.
- Playwright 1.49.1 — уже в Dockerfile, принято как есть.
- mlx-serve: эндпоинты проверены запросами. `/v1/models` работает. `/v1/audio/transcriptions` есть, но требует Qwen3-ASR.
- Qwen3-ASR (0.6B/1.7B, русский, MLX-сборки) подтверждён веб-поиском (github.com/QwenLM/Qwen3-ASR). Русский WER не проверен — закрывается проверкой 3.
- host.docker.internal — стандартный адрес хоста в Docker Desktop для macOS. NO_PROXY нужен из-за прокси xray (см. AGENTS.md).
