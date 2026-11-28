# SiMplE — Local MoE AI Orchestrator & Studio

Локальный оркестратор, 4-уровневый планировщик MoE-памяти (**VRAM → RAM/CPU → NVMe SSD + Speculative Decoding**), OpenAI/Anthropic API-прокси и агентский Studio-воркспейс с **Live Preview** — open-source аналог **Strata** поверх `llama.cpp` / GGUF.

## Скачать для Windows (1 клик)

**[Скачать SiMplE-Setup.exe (Windows x64)](https://github.com/ATEKSA/juju/releases/latest/download/SiMplE-Setup.exe)**

- Не требует установки Node.js, Python, Git или Visual C++ (всё уже встроено).
- Ставится в `%LOCALAPPDATA%\SiMplE` без прав администратора и создаёт ярлык **SiMplE Studio** на Рабочем столе.
- Скачивание `llama-server` (Vulkan / CUDA / CPU) и `.gguf` моделей с Hugging Face работает прямо из интерфейса Studio.

> При первом запуске неподписанного `.exe` Windows SmartScreen может показать предупреждение — нажмите **«Подробнее» → «Выполнить в любом случае»**.

## Возможности

- **1-клик установка движка и моделей прямо из Studio:** автоматический поиск актуальных бинарных сборок `ggml-org/llama.cpp` (Vulkan, CUDA + `cudart` DLL, CPU) и скачивание любых `.gguf` с Hugging Face с живым прогресс-баром.
- **Бинарный инспектор GGUF (v2/v3):** читает только первые 16 МБ заголовка любого `.gguf` (даже 250+ ГБ), выделяя плотные/attention-слои, маршрутизируемых MoE-экспертов (`blk.*.ffn_*_exps`) и таблицы Engram.
- **4-уровневый планировщик памяти:** рассчитывает оптимальное распределение между GPU VRAM (плотные слои + KV-кэш + горячие MoE-слои), системной RAM/CPU (тёплые MoE-слои) и NVMe SSD (`--mmap`), прогнозирует `tok/s` и генерирует точную команду `llama-server` с regex-флагами `-ot`.
- **Локальные OpenAI + Anthropic API (`/v1/chat/completions` и `/v1/messages`):** поддерживает SSE-стриминг, `thinking` и `tool_use` — можно подключать **Claude Code**, **OpenCode**, **Aider**, **Cursor** напрямую к `http://127.0.0.1:11435`.
- **Studio-интерфейс:** локальный чат с рендером Markdown, реальный агентский tool-calling с подтверждением изменения файлов (`Подтвердить` / `Отклонить`), редактор файлов, Live Preview, живая телеметрия GPU/RAM (`nvidia-smi` + SSE) и консоль `llama-server`.
- **CLI `simple`:** `status`, `plan`, `inspect <file.gguf>`, `connect`, `setup`.

## Сборка из исходников

```powershell
# 1. Установка зависимостей
pnpm install

# 2. Запуск в режиме разработки (API :11435 + Studio UI :5173)
pnpm dev

# 3. Production-сборка (всё на одном порту http://127.0.0.1:11435)
pnpm build
pnpm start

# 4. Сборка автономного Windows-инсталлера (release/SiMplE-Setup.exe)
pnpm build
pnpm build:exe
```

## Использование CLI

```powershell
# Построить 4-уровневый план запуска модели (например под 8 ГБ VRAM + 32 ГБ RAM)
pnpm simple plan inkling-2-mini-sq10 --vram 8 --ram 32
pnpm simple plan qwen3-30b-a3b-q4 --vram 8 --ram 32

# Разобрать любой локальный .gguf файл и получить оптимальные флаги llama-server
pnpm simple inspect .\models\Qwen3-30B-A3B-Q4_K_M.gguf --vram 8 --ram 32

# Показать переменные окружения для Claude Code / OpenCode
pnpm simple connect
```
