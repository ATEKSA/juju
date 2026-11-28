import type { WorkspaceNode } from "@simple/shared";

export interface ExtractedAgentAction {
  toolName: "write_file" | "run_command";
  summary: string;
  args: Record<string, unknown>;
}

export const AGENT_TOOLS_OPENAI = [
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Создать или перезаписать файл в локальном воркспейсе пользователя (например, index.html, style.css, app.js). Пользователь увидит запрос на подтверждение перед записью.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Относительный путь файла в воркспейсе, например index.html"
          },
          content: {
            type: "string",
            description: "Полное содержимое файла"
          }
        },
        required: ["path", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Предложить выполнить терминальную команду в папке воркспейса (требует подтверждения пользователя).",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Команда для выполнения"
          }
        },
        required: ["command"]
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

export function buildAgentSystemPrompt(tree: WorkspaceNode[]): string {
  const files = flattenTree(tree);
  return [
    "Ты локальный ассистент-разработчик внутри SiMplE Studio.",
    `Файлы в текущем воркспейсе: ${files.length > 0 ? files.join(", ") : "(пусто)"}.`,
    "Когда пользователь просит создать, изменить или обновить файл (например HTML/CSS/JS страницу для Live Preview):",
    "1. Вызови инструмент write_file(path, content) с ПОЛНЫМ готовым кодом файла, ИЛИ оберни полный код в тег:",
    '<write_file path="index.html">...полный код...</write_file>',
    "2. Отвечай кратко и по делу на языке пользователя."
  ].join("\n");
}

/**
 * Extracts proposed file writes or commands from either:
 * 1) Real OpenAI tool_calls emitted by the model
 * 2) <write_file path="...">...</write_file> tags
 * 3) Complete ```html fenced code block when the user explicitly asked to create/update an HTML file
 */
export function extractAgentActions(params: {
  toolCalls: Array<{ name: string; arguments: string }>;
  fullText: string;
  userPrompt: string;
}): ExtractedAgentAction[] {
  const actions: ExtractedAgentAction[] = [];

  for (const tc of params.toolCalls) {
    try {
      const parsed = JSON.parse(tc.arguments) as Record<string, unknown>;
      if (tc.name === "write_file" && typeof parsed.path === "string" && typeof parsed.content === "string") {
        actions.push({
          toolName: "write_file",
          summary: `Записать файл ${parsed.path}`,
          args: { path: parsed.path, content: parsed.content }
        });
      } else if (tc.name === "run_command" && typeof parsed.command === "string") {
        actions.push({
          toolName: "run_command",
          summary: `Выполнить команду: ${parsed.command}`,
          args: { command: parsed.command }
        });
      }
    } catch {
      // ignore malformed JSON tool call
    }
  }

  if (actions.length > 0) return actions;

  // Fallback 1: <write_file path="...">...</write_file>
  const tagRx = /<write_file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/write_file>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRx.exec(params.fullText)) !== null) {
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
  if (actions.length > 0) return actions;

  // Fallback 2: fenced ```html block if user asked to build/update an HTML page
  const lowerPrompt = params.userPrompt.toLowerCase();
  const wantsFile = /(html|хтмл|страниц|сайт|файл|index\.html|создай|сделай|напиши|обнови|create|build)/i.test(
    lowerPrompt
  );
  if (wantsFile) {
    const htmlMatch = /```html[^\n]*\n([\s\S]*?)```/i.exec(params.fullText);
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
