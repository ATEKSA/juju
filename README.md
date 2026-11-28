# SiMplE — Local MoE AI Orchestrator & Studio

Локальный оркестратор, 4-уровневый планировщик MoE-памяти (VRAM → RAM/CPU → NVMe SSD + Speculative Decoding), локальный OpenAI/Anthropic API-прокси и агентский Studio-воркспейс с Live Preview — собственный open-source аналог **Strata** поверх `llama.cpp` / GGUF.

## Возможности

- **Бинарный инспектор GGUF (v2/v3):** читает только первые 16 МБ заголовка любого `.gguf` (даже 250+ ГБ), выделяя плотные/attention-слои, маршрутизируемых MoE-экспертов (`blk.*.ffn_*_exps`) и таблицы Engram.
- **4-уровневый планировщик памяти:** рассчитывает оптимальное распределение между GPU VRAM (плотные слои + KV-кэш + горячие MoE-слои), системной RAM/CPU (тёплые MoE-слои) и NVMe SSD (`--mmap`), прогнозирует `tok/s` и генерирует точную команду `llama-server` с regex-флагами `-ot`.
- **Локальные OpenAI + Anthropic API (`/v1/chat/completions` и `/v1/messages`):** включает трансляцию стриминга SSE, `thinking` и `tool_use` — можно подключать **Claude Code**, **OpenCode**, **Aider**, **Cursor** напрямую к `http://127.0.0.1:11435`.
- **Studio-интерфейс:** локальный чат, агентский режим с подтверждением изменения файлов (`Подтвердить` / `Отклонить`), редактор файлов воркспейса, Live Preview, живая телеметрия GPU/RAM (`nvidia-smi` + SSE) и консоль `llama-server`.
- **CLI `simple`:** `status`, `plan`, `inspect <file.gguf>`, `connect`, `setup` (автоустановка `llama.cpp` для CUDA / Vulkan / CPU).

## Быстрый старт

```bash
# 1. Установка зависимостей
pnpm install

# 2. Запуск в режиме разработки (API :11435 + Studio UI :5173)
pnpm dev

# Или production-сборка (всё на одном порту http://127.0.0.1:11435)
pnpm build
pnpm start

# 3. Сборка автономного Windows-инсталлера для отправки друзьям (release/SiMplE-Setup.exe)
pnpm build && pnpm build:exe
```

## Использование CLI

```bash
# Проверить план запуска модели на ноутбуке 8 ГБ VRAM + 32 ГБ RAM
pnpm simple plan inkling-2-mini-sq10 --vram 8 --ram 32
pnpm simple plan deepseek-v4-1-flash-iq2 --vram 8 --ram 32

# Разобрать любой локальный .gguf файл и получить оптимальные флаги llama-server
pnpm simple inspect ./models/Qwen3-30B-A3B-Q4_K_M.gguf --vram 8 --ram 32

# Скачать готовый llama-server (Windows CUDA / Vulkan / CPU)
pnpm simple setup --backend cuda

# Показать переменные окружения для Claude Code / OpenCode
pnpm simple connect
```
