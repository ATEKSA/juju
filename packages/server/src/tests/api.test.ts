import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { SimpleServer } from "../server.js";

test("SimpleServer rejects chat with 503 when stopped, then proxies live OpenAI/Anthropic + real agent tool_calls", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "simple-server-test-"));

  // Deterministic fake llama-server fetch implementation (no TCP sockets needed)
  const mockLlamaFetch: typeof fetch = async (_url, init) => {
    const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
      messages?: Array<{ role: string; content: string }>;
      stream?: boolean;
    };
    const lastUser = [...(reqBody.messages ?? [])].reverse().find((m) => m.role === "user")?.content ?? "";

    const responseObj = lastUser.includes("index.html")
      ? {
          id: "chatcmpl-live",
          model: "qwen3-4b-q4",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                reasoning_content: "Создаю чистый HTML по запросу пользователя.",
                content: "Готово! Предлагаю записать новый index.html.",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: JSON.stringify({
                        path: "index.html",
                        content: "<!doctype html><html><body><h1>Live AI Page</h1></body></html>"
                      })
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ],
          usage: { prompt_tokens: 40, completion_tokens: 55 }
        }
      : {
          id: "chatcmpl-live-2",
          model: "qwen3-4b-q4",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Привет от живого бэкенда!" },
              finish_reason: "stop"
            }
          ],
          usage: { prompt_tokens: 12, completion_tokens: 8 }
        };

    return new Response(JSON.stringify(responseObj), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  const srv = new SimpleServer({ rootDir: tmpDir, port: 0, host: "127.0.0.1", fetchImpl: mockLlamaFetch });
  await srv.init();

  try {
    // 1. No canned responses! When engine is stopped, chat returns 503 with clear setup message
    const stoppedRes = await srv.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "Content-Type": "application/json" },
      body: { model: "qwen3-4b-q4", messages: [{ role: "user", content: "Привет" }] }
    });
    assert.equal(stoppedRes.status, 503);
    assert.match(stoppedRes.json<{ error: string }>().error, /не запущен/i);

    // 2. Connect upstream backend (simulating running llama-server or Ollama)
    const conn = await srv.inject({
      method: "POST",
      url: "/api/engine/connect",
      headers: { "Content-Type": "application/json" },
      body: { upstreamUrl: "http://127.0.0.1:11436", modelName: "qwen3-4b-q4" }
    });
    assert.equal(conn.status, 200);

    // 3. Real agent tool_calls flow -> approval -> workspace file update -> Live Preview
    const chatRes = await srv.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "Content-Type": "application/json" },
      body: {
        model: "qwen3-4b-q4",
        agent_mode: true,
        messages: [{ role: "user", content: "создай index.html" }]
      }
    });
    assert.equal(chatRes.status, 200);
    const chat = chatRes.json<{ simple_approval?: { id: string } }>();
    assert.ok(chat.simple_approval?.id);

    const approved = await srv.inject({
      method: "POST",
      url: `/api/workspace/approvals/${chat.simple_approval!.id}/approve`
    });
    assert.equal(approved.json<{ status: string }>().status, "executed");

    const preview = await srv.inject({ method: "GET", url: "/api/workspace/preview/index.html" });
    assert.match(preview.text, /Live AI Page/);

    // 4. Anthropic /v1/messages SSE streaming translation
    const anthStream = await srv.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
      body: {
        model: "qwen3-4b-q4",
        max_tokens: 128,
        stream: true,
        messages: [{ role: "user", content: "Привет!" }]
      }
    });
    assert.equal(anthStream.status, 200);
    assert.match(anthStream.text, /event: message_start/);
    assert.match(anthStream.text, /Привет от живого бэкенда!/);
    assert.match(anthStream.text, /event: message_stop/);
  } finally {
    await srv.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
