import crypto from "node:crypto";

export interface AnthropicRequest {
  model?: string;
  system?: string | Array<{ type: string; text?: string }>;
  messages: Array<{
    role: "user" | "assistant";
    content: string | Array<Record<string, unknown>>;
  }>;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  stream?: boolean;
  tools?: Array<{
    name: string;
    description?: string;
    input_schema?: Record<string, unknown>;
  }>;
}

export interface OpenAIChatRequest {
  model: string;
  messages: Array<Record<string, unknown>>;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string[];
  stream?: boolean;
  tools?: Array<Record<string, unknown>>;
}

export function anthropicToOpenAI(req: AnthropicRequest, defaultModel: string): OpenAIChatRequest {
  const messages: Array<Record<string, unknown>> = [];

  if (typeof req.system === "string" && req.system.trim()) {
    messages.push({ role: "system", content: req.system });
  } else if (Array.isArray(req.system)) {
    const combined = req.system
      .map((b) => (typeof b.text === "string" ? b.text : ""))
      .filter(Boolean)
      .join("\n");
    if (combined) messages.push({ role: "system", content: combined });
  }

  for (const msg of req.messages ?? []) {
    if (typeof msg.content === "string") {
      messages.push({ role: msg.role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    if (msg.role === "assistant") {
      const textParts: string[] = [];
      const toolCalls: Array<Record<string, unknown>> = [];
      for (const block of msg.content) {
        if (block.type === "text" && typeof block.text === "string") {
          textParts.push(block.text);
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: String(block.id ?? `call_${crypto.randomBytes(6).toString("hex")}`),
            type: "function",
            function: {
              name: String(block.name ?? ""),
              arguments: JSON.stringify(block.input ?? {})
            }
          });
        }
      }
      const out: Record<string, unknown> = {
        role: "assistant",
        content: textParts.join("\n") || null
      };
      if (toolCalls.length > 0) out.tool_calls = toolCalls;
      messages.push(out);
    } else {
      const textParts: string[] = [];
      for (const block of msg.content) {
        if (block.type === "text" && typeof block.text === "string") {
          textParts.push(block.text);
        } else if (block.type === "tool_result") {
          const content =
            typeof block.content === "string"
              ? block.content
              : JSON.stringify(block.content ?? "");
          messages.push({
            role: "tool",
            tool_call_id: String(block.tool_use_id ?? ""),
            content
          });
        }
      }
      if (textParts.length > 0) {
        messages.push({ role: "user", content: textParts.join("\n") });
      }
    }
  }

  const out: OpenAIChatRequest = {
    model: req.model || defaultModel,
    messages,
    max_tokens: req.max_tokens ?? 2048,
    temperature: req.temperature,
    top_p: req.top_p,
    stop: req.stop_sequences,
    stream: req.stream ?? false
  };

  if (Array.isArray(req.tools) && req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description ?? "",
        parameters: t.input_schema ?? { type: "object", properties: {} }
      }
    }));
  }

  return out;
}

export function openAIToAnthropicResponse(
  openaiRes: Record<string, unknown>,
  fallbackModel: string
): Record<string, unknown> {
  const choices = Array.isArray(openaiRes.choices) ? openaiRes.choices : [];
  const choice = (choices[0] ?? {}) as Record<string, unknown>;
  const message = (choice.message ?? {}) as Record<string, unknown>;
  const usage = (openaiRes.usage ?? {}) as Record<string, number>;

  const contentBlocks: Array<Record<string, unknown>> = [];

  if (typeof message.reasoning_content === "string" && message.reasoning_content.trim()) {
    contentBlocks.push({
      type: "thinking",
      thinking: message.reasoning_content
    });
  }

  if (typeof message.content === "string" && message.content.length > 0) {
    contentBlocks.push({
      type: "text",
      text: message.content
    });
  }

  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls as Array<Record<string, unknown>>) {
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      let parsedInput: Record<string, unknown> = {};
      try {
        parsedInput = JSON.parse(String(fn.arguments ?? "{}"));
      } catch {
        parsedInput = { raw: String(fn.arguments ?? "") };
      }
      contentBlocks.push({
        type: "tool_use",
        id: String(tc.id ?? `toolu_${crypto.randomBytes(6).toString("hex")}`),
        name: String(fn.name ?? "tool"),
        input: parsedInput
      });
    }
  }

  if (contentBlocks.length === 0) {
    contentBlocks.push({ type: "text", text: "" });
  }

  const finish = String(choice.finish_reason ?? "stop");
  const stopReason =
    finish === "tool_calls"
      ? "tool_use"
      : finish === "length"
        ? "max_tokens"
        : "end_turn";

  return {
    id: `msg_${crypto.randomBytes(10).toString("hex")}`,
    type: "message",
    role: "assistant",
    model: String(openaiRes.model ?? fallbackModel),
    content: contentBlocks,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0
    }
  };
}

export function formatAnthropicSse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
