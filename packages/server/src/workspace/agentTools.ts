import type { WorkspaceNode } from "@simple/shared";

export interface ExtractedAgentAction {
  toolName: "write_file" | "run_command" | "open_browser";
  summary: string;
  args: Record<string, unknown>;
}

export interface ReadOnlyToolCall {
  id: string;
  name: "list_files" | "read_file" | "youtube_search" | "youtube_watch" | "web_fetch";
  args: Record<string, unknown>;
}

export const AGENT_TOOLS_OPENAI = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "Показать список файлов и папок в активном локальном воркспейсе пользователя.",
      parameters: {
        type: "object",
        properties: {
          subdir: { type: "string", description: "Опциональная подпапка внутри воркспейса" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Прочитать содержимое файла на ПК пользователя (внутри активного воркспейса).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Относительный путь файла, например index.html или src/app.ts" }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Создать или изменить файл на ПК пользователя (требует подтверждения пользователя).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Относительный путь файла, например index.html" },
          content: { type: "string", description: "Полное содержимое файла" }
        },
        required: ["path", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Выполнить команду в терминале в папке воркспейса пользователя (требует подтверждения).",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Команда для выполнения" }
        },
        required: ["command"]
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

export function buildAgentSystemPrompt(tree: WorkspaceNode[], workspaceRoot: string, lang: "ru" | "en" = "ru"): string {
  const files = flattenTree(tree).slice(0, 60);
  if (lang === "en") {
    return [
      "You are an autonomous local AI coding & research agent inside SiMplE Studio.",
      `User's local workspace folder: ${workspaceRoot}`,
      `Files in workspace: ${files.length > 0 ? files.join(", ") : "(empty)"}.`,
      "You have real tools on the user's PC: list_files, read_file, write_file, run_command, youtube_search, youtube_watch, web_fetch, open_browser.",
      "Always inspect files with read_file before editing them when needed. Use youtube_search / youtube_watch to find or summarize YouTube videos, and open_browser to open URLs.",
      'If tool calling is unavailable, you may wrap edits in <write_file path="index.html">...code...</write_file>.',
      "Reply concisely in the user's language."
    ].join("\n");
  }
  return [
    "Ты автономный локальный ИИ-агент внутри SiMplE Studio.",
    `Активная папка воркспейса на ПК пользователя: ${workspaceRoot}`,
    `Файлы в воркспейсе: ${files.length > 0 ? files.join(", ") : "(пусто)"}.`,
    "У тебя есть реальные инструменты на ПК пользователя: list_files, read_file, write_file, run_command, youtube_search, youtube_watch, web_fetch, open_browser.",
    "Используй read_file для чтения файлов проекта, youtube_search и youtube_watch для поиска и просмотра/пересказа видео на YouTube, open_browser для открытия ссылок в браузере, и write_file для создания/правки файлов.",
    'Если нативный tool calling недоступен, можешь оборачивать файлы в <write_file path="index.html">...код...</write_file>.',
    "Отвечай кратко и по делу на языке пользователя."
  ].join("\n");
}

const READ_ONLY_NAMES = new Set([
  "list_files",
  "read_file",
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
        toolName: "write_file",
        summary: `Записать файл ${parsed.path}`,
        args: { path: parsed.path, content: parsed.content }
      });
    } else if (tc.name === "run_command" && typeof parsed.command === "string") {
      mutating.push({
        toolName: "run_command",
        summary: `Выполнить команду: ${parsed.command}`,
        args: { command: parsed.command }
      });
    } else if (tc.name === "open_browser" && typeof parsed.url === "string") {
      mutating.push({
        toolName: "open_browser",
        summary: `Открыть в браузере: ${parsed.url}`,
        args: { url: parsed.url }
      });
    }
  }

  return { readOnly, mutating };
}

export function extractFallbackActions(fullText: string, userPrompt: string): ExtractedAgentAction[] {
  const actions: ExtractedAgentAction[] = [];

  const tagRx = /<write_file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/write_file>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRx.exec(fullText)) !== null) {
    const filePath = m[1].trim();
    const content = m[2].trim();
    if (filePath && content) {
      actions.push({
        toolName: "write_file",
        summary: `Записать файл ${filePath}`,
        args: { path: filePath, content }
      });
    }
  }

  const openRx = /<open_browser>([\s\S]*?)<\/open_browser>/gi;
  while ((m = openRx.exec(fullText)) !== null) {
    const url = m[1].trim();
    if (/^https?:\/\//i.test(url)) {
      actions.push({
        toolName: "open_browser",
        summary: `Открыть в браузере: ${url}`,
        args: { url }
      });
    }
  }

  if (actions.length > 0) return actions;

  const lowerPrompt = userPrompt.toLowerCase();
  const wantsFile = /(html|хтмл|страниц|сайт|файл|index\.html|создай|сделай|напиши|обнови|create|build)/i.test(
    lowerPrompt
  );
  if (wantsFile) {
    const htmlMatch = /```html[^\n]*\n([\s\S]*?)```/i.exec(fullText);
    if (htmlMatch && htmlMatch[1].trim().length > 40) {
      actions.push({
        toolName: "write_file",
        summary: "Сохранить HTML-код из ответа модели в index.html",
        args: { path: "index.html", content: htmlMatch[1].trim() }
      });
    }
  }

  return actions;
}
