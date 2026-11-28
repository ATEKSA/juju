import os from "node:os";
import path from "node:path";
import type { PendingToolApproval, WorkspaceNode } from "@simple/shared";

export interface ExtractedAgentAction {
  id?: string;
  toolName: PendingToolApproval["toolName"];
  summary: string;
  args: Record<string, unknown>;
}

export interface ReadOnlyToolCall {
  id: string;
  name:
    | "list_files"
    | "read_file"
    | "search_files"
    | "system_info"
    | "list_processes"
    | "youtube_search"
    | "youtube_watch"
    | "web_fetch";
  args: Record<string, unknown>;
}

export const AGENT_TOOLS_OPENAI = [
  {
    type: "function",
    function: {
      name: "list_files",
      description:
        "Показать файлы и папки в воркспейсе или в любой папке на ПК (например 'Desktop', 'Downloads', 'Documents', 'C:\\Users\\...').",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Папка (относительная, 'Desktop', 'Downloads', '~' или полный путь C:\\...)"
          }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Прочитать текстовый файл в воркспейсе или по любому пути на ПК пользователя.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Путь к файлу (например index.html, Desktop/notes.txt или C:\\...)" }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Найти файлы по имени или тексту внутри файлов в указанной папке или воркспейсе.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Имя файла (например adb.exe) или искомый текст" },
          path: { type: "string", description: "Корневая папка поиска (по умолчанию воркспейс; можно 'Desktop', 'Downloads', 'C:\\...')" }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Создать или перезаписать файл в воркспейсе или в любой папке на ПК (Desktop, Documents, C:\\...).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Путь файла (например index.html или Desktop/script.py)" },
          content: { type: "string", description: "Полное содержимое файла" }
        },
        required: ["path", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Точечно заменить фрагмент текста в существующем файле без полной перезаписи.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Путь к файлу" },
          target: { type: "string", description: "Точный существующий текст для замены" },
          replacement: { type: "string", description: "Новый текст" }
        },
        required: ["path", "target", "replacement"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Удалить файл или папку на ПК пользователя.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Путь к файлу или папке" }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "move_file",
      description: "Переместить или переименовать файл/папку на ПК.",
      parameters: {
        type: "object",
        properties: {
          from: { type: "string", description: "Откуда (исходный путь)" },
          to: { type: "string", description: "Куда (новый путь)" }
        },
        required: ["from", "to"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Выполнить PowerShell-команду на ПК пользователя (с полным системным PATH, UTF-8, доступом к python, node, git, adb, winget, системным утилитам).",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Команда PowerShell для выполнения" },
          cwd: { type: "string", description: "Опциональная рабочая папка" }
        },
        required: ["command"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "open_app",
      description: "Запустить программу, файл или папку на ПК (например notepad, calc, explorer, code, chrome, spotify, C:\\...).",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Имя программы или путь к файлу/папке" },
          args: { type: "string", description: "Опциональные аргументы запуска" }
        },
        required: ["target"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "system_info",
      description: "Получить реальные характеристики ПК пользователя: ОС, CPU, ОЗУ, диски, пути Desktop/Downloads/Documents.",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "list_processes",
      description: "Показать запущенные программы и процессы на ПК пользователя (PID, RAM, заголовок окна).",
      parameters: {
        type: "object",
        properties: {
          filter: { type: "string", description: "Опциональный фильтр по имени процесса (например chrome, code, python)" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "clipboard",
      description: "Прочитать ('get') или записать ('set') текст в буфер обмена Windows.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["get", "set"] },
          text: { type: "string", description: "Текст для записи при action='set'" }
        },
        required: ["action"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "youtube_search",
      description: "Искать видео на YouTube по запросу и получить названия, каналы и ссылки.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Поисковый запрос на YouTube" }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "youtube_watch",
      description: "Получить описание и субтитры (текст) видео на YouTube и показать его плеер в Studio.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Ссылка на YouTube видео или его ID" }
        },
        required: ["url"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "open_browser",
      description: "Открыть веб-страницу или видео YouTube в реальном браузере на ПК пользователя.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Полная ссылка https://..." }
        },
        required: ["url"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "Загрузить и прочитать текст любой публичной веб-страницы.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Полная ссылка https://..." }
        },
        required: ["url"]
      }
    }
  }
];

function flattenTree(nodes: WorkspaceNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    if (n.kind === "file") out.push(n.path);
    else if (n.children) out.push(...flattenTree(n.children));
  }
  return out;
}

export function buildAgentSystemPrompt(
  tree: WorkspaceNode[],
  workspaceRoot: string,
  lang: "ru" | "en" = "ru",
  autoPcAgent = false
): string {
  const files = flattenTree(tree).slice(0, 60);
  const home = os.homedir();
  const desktop = path.join(home, "Desktop");
  const downloads = path.join(home, "Downloads");

  if (lang === "en") {
    return [
      "You are a powerful autonomous local PC & coding AI agent inside SiMplE Studio.",
      `User PC OS: ${os.type()} ${os.release()} | Home: ${home} | Desktop: ${desktop} | Downloads: ${downloads}`,
      `Active workspace folder: ${workspaceRoot}`,
      `Files in workspace: ${files.length > 0 ? files.join(", ") : "(empty)"}.`,
      "You have real tools directly on the user's PC:",
      "- Files anywhere on PC: list_files, read_file, search_files, write_file, edit_file, delete_file, move_file (accepts workspace paths, Desktop/..., Downloads/..., or full C:\\... paths).",
      "- System & Apps: run_command (PowerShell with full Windows PATH & UTF-8), open_app (launch programs/files/folders), system_info, list_processes, clipboard.",
      "- Web & Media: youtube_search, youtube_watch, web_fetch, open_browser.",
      autoPcAgent
        ? "FULL PC AUTO MODE IS ON: call tools step by step! If a command fails (for example a CLI tool is not in PATH), inspect the PC (search_files / run_command) to find it, fix the issue, and complete the task end-to-end."
        : "Read-only tools run immediately; mutating PC actions ask the user for 1-click confirmation and then feed the output back to you.",
      'If native tool calling fails on the current model, you may emit <tool name="run_command">{"command":"..."}</tool> or <write_file path="index.html">...code...</write_file>.',
      "Be proactive, verify results with tools instead of guessing, and reply clearly in the user's language."
    ].join("\n");
  }

  return [
    "Ты мощный автономный ИИ-агент управления ПК и кодинга внутри SiMplE Studio.",
    `ПК пользователя: ${os.type()} ${os.release()} | Home: ${home} | Desktop: ${desktop} | Downloads: ${downloads}`,
    `Активная папка воркспейса: ${workspaceRoot}`,
    `Файлы в воркспейсе: ${files.length > 0 ? files.join(", ") : "(пусто)"}.`,
    "У тебя есть реальные инструменты прямо на ПК пользователя:",
    "- Файлы по всему ПК: list_files, read_file, search_files, write_file, edit_file, delete_file, move_file (принимают пути воркспейса, Desktop/..., Downloads/... или полные пути C:\\...).",
    "- Система и программы: run_command (PowerShell с полным системным PATH и UTF-8), open_app (запуск любых программ, файлов и папок), system_info, list_processes, clipboard.",
    "- Интернет и YouTube: youtube_search, youtube_watch, web_fetch, open_browser.",
    autoPcAgent
      ? "РЕЖИМ «АВТО-ПК» ВКЛЮЧЁН: ты можешь выполнять многошаговые задачи автономно! Если команда вернула ошибку (например утилита не найдена в PATH), сам найди её на ПК через search_files / run_command, исправь ошибку и доведи задачу до реального результата."
      : "Инструменты чтения/поиска выполняются сразу; изменение файлов и запуск команд запрашивают у пользователя подтверждение в 1 клик, после чего вывод возвращается тебе.",
    'Если текущая модель не поддерживает нативные tool_calls, можешь выводить <tool name="run_command">{"command":"..."}</tool>, <write_file path="index.html">...код...</write_file> или <open_app>notepad</open_app>.',
    "Действуй как настоящий инженер-агент: проверяй реальное состояние ПК инструментами, не выдумывай выводы команд, отвечай понятно на языке пользователя."
  ].join("\n");
}

const READ_ONLY_NAMES = new Set([
  "list_files",
  "read_file",
  "search_files",
  "system_info",
  "list_processes",
  "youtube_search",
  "youtube_watch",
  "web_fetch"
]);

export function splitToolCalls(
  toolCalls: Array<{ id: string; name: string; arguments: string }>
): { readOnly: ReadOnlyToolCall[]; mutating: ExtractedAgentAction[] } {
  const readOnly: ReadOnlyToolCall[] = [];
  const mutating: ExtractedAgentAction[] = [];

  for (const tc of toolCalls) {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(tc.arguments || "{}") as Record<string, unknown>;
    } catch {
      continue;
    }

    if (READ_ONLY_NAMES.has(tc.name)) {
      readOnly.push({
        id: tc.id,
        name: tc.name as ReadOnlyToolCall["name"],
        args: parsed
      });
    } else if (tc.name === "write_file" && typeof parsed.path === "string" && typeof parsed.content === "string") {
      mutating.push({
        id: tc.id,
        toolName: "write_file",
        summary: `Записать файл ${parsed.path}`,
        args: { path: parsed.path, content: parsed.content }
      });
    } else if (
      tc.name === "edit_file" &&
      typeof parsed.path === "string" &&
      typeof parsed.target === "string" &&
      typeof parsed.replacement === "string"
    ) {
      mutating.push({
        id: tc.id,
        toolName: "edit_file",
        summary: `Изменить файл ${parsed.path}`,
        args: { path: parsed.path, target: parsed.target, replacement: parsed.replacement }
      });
    } else if (tc.name === "delete_file" && typeof parsed.path === "string") {
      mutating.push({
        id: tc.id,
        toolName: "delete_file",
        summary: `Удалить ${parsed.path}`,
        args: { path: parsed.path }
      });
    } else if (tc.name === "move_file" && typeof parsed.from === "string" && typeof parsed.to === "string") {
      mutating.push({
        id: tc.id,
        toolName: "move_file",
        summary: `Переместить ${parsed.from} -> ${parsed.to}`,
        args: { from: parsed.from, to: parsed.to }
      });
    } else if (tc.name === "run_command" && typeof parsed.command === "string") {
      mutating.push({
        id: tc.id,
        toolName: "run_command",
        summary: `Выполнить команду: ${parsed.command}`,
        args: { command: parsed.command, ...(typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}) }
      });
    } else if (tc.name === "open_app" && typeof parsed.target === "string") {
      mutating.push({
        id: tc.id,
        toolName: "open_app",
        summary: `Запустить приложение: ${parsed.target}`,
        args: { target: parsed.target, ...(typeof parsed.args === "string" ? { args: parsed.args } : {}) }
      });
    } else if (tc.name === "open_browser" && typeof parsed.url === "string") {
      mutating.push({
        id: tc.id,
        toolName: "open_browser",
        summary: `Открыть в браузере: ${parsed.url}`,
        args: { url: parsed.url }
      });
    } else if (tc.name === "clipboard" && (parsed.action === "get" || parsed.action === "set")) {
      mutating.push({
        id: tc.id,
        toolName: "clipboard",
        summary: parsed.action === "get" ? "Прочитать буфер обмена" : "Записать в буфер обмена",
        args: { action: parsed.action, ...(typeof parsed.text === "string" ? { text: parsed.text } : {}) }
      });
    }
  }

  return { readOnly, mutating };
}

/**
 * Extracts fallback XML/tag tool calls for models without strong native OpenAI tool_calls.
 */
export function extractFallbackToolCalls(
  fullText: string,
  userPrompt: string
): { readOnly: ReadOnlyToolCall[]; mutating: ExtractedAgentAction[] } {
  const syntheticRaw: Array<{ id: string; name: string; arguments: string }> = [];
  let idx = 0;

  // Generic <tool name="...">{"..."}</tool>
  const genericRx = /<tool\s+name=["']([a-z0-9_]+)["']\s*>([\s\S]*?)<\/tool>/gi;
  let m: RegExpExecArray | null;
  while ((m = genericRx.exec(fullText)) !== null) {
    syntheticRaw.push({
      id: `xml_${++idx}`,
      name: m[1].trim(),
      arguments: m[2].trim() || "{}"
    });
  }

  const parsed = splitToolCalls(syntheticRaw);
  const mutating = [...parsed.mutating];

  const tagRx = /<write_file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/write_file>/gi;
  while ((m = tagRx.exec(fullText)) !== null) {
    const filePath = m[1].trim();
    const content = m[2].trim();
    if (filePath && content) {
      mutating.push({
        id: `wf_${++idx}`,
        toolName: "write_file",
        summary: `Записать файл ${filePath}`,
        args: { path: filePath, content }
      });
    }
  }

  const cmdRx = /<run_command>([\s\S]*?)<\/run_command>/gi;
  while ((m = cmdRx.exec(fullText)) !== null) {
    const command = m[1].trim();
    if (command) {
      mutating.push({
        id: `cmd_${++idx}`,
        toolName: "run_command",
        summary: `Выполнить команду: ${command}`,
        args: { command }
      });
    }
  }

  const appRx = /<open_app>([\s\S]*?)<\/open_app>/gi;
  while ((m = appRx.exec(fullText)) !== null) {
    const target = m[1].trim();
    if (target) {
      mutating.push({
        id: `app_${++idx}`,
        toolName: "open_app",
        summary: `Запустить приложение: ${target}`,
        args: { target }
      });
    }
  }

  const openRx = /<open_browser>([\s\S]*?)<\/open_browser>/gi;
  while ((m = openRx.exec(fullText)) !== null) {
    const url = m[1].trim();
    if (/^https?:\/\//i.test(url)) {
      mutating.push({
        id: `web_${++idx}`,
        toolName: "open_browser",
        summary: `Открыть в браузере: ${url}`,
        args: { url }
      });
    }
  }

  if (parsed.readOnly.length > 0 || mutating.length > 0) {
    return { readOnly: parsed.readOnly, mutating };
  }

  const lowerPrompt = userPrompt.toLowerCase();
  const wantsFile = /(html|хтмл|страниц|сайт|файл|index\.html|создай|сделай|напиши|обнови|create|build)/i.test(
    lowerPrompt
  );
  if (wantsFile) {
    const htmlMatch = /```html[^\n]*\n([\s\S]*?)```/i.exec(fullText);
    if (htmlMatch && htmlMatch[1].trim().length > 40) {
      mutating.push({
        id: `html_${++idx}`,
        toolName: "write_file",
        summary: "Сохранить HTML-код из ответа модели в index.html",
        args: { path: "index.html", content: htmlMatch[1].trim() }
      });
    }
  }

  return { readOnly: [], mutating };
}

export function extractFallbackActions(fullText: string, userPrompt: string): ExtractedAgentAction[] {
  return extractFallbackToolCalls(fullText, userPrompt).mutating;
}
