import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { SimpleServer } from "../server.js";
import { parsePairingInput } from "../engine/networkShare.js";
import { ThinkStreamParser } from "../workspace/thinkParser.js";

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

test("Saved chats persist to disk and Remote Host Mode enforces Bearer token + blocks remote file access", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "simple-v02-test-"));
  const srv = new SimpleServer({ rootDir: tmpDir, port: 11435, host: "127.0.0.1" });
  await srv.init();

  try {
    // 1. Saved chats CRUD
    const savedRes = await srv.inject({
      method: "POST",
      url: "/api/chats",
      headers: { "Content-Type": "application/json" },
      body: {
        title: "Test Project Chat",
        modelId: "qwen3-4b-q4",
        messages: [{ id: "m1", role: "user", content: "Hello!", createdAt: Date.now() }]
      }
    });
    assert.equal(savedRes.status, 200);
    const chatId = savedRes.json<{ chat: { id: string } }>().chat.id;

    const listRes = await srv.inject({ method: "GET", url: "/api/chats" });
    assert.equal(listRes.json<{ chats: unknown[] }>().chats.length, 1);

    const delRes = await srv.inject({ method: "DELETE", url: `/api/chats/${chatId}` });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json<{ chats: unknown[] }>().chats.length, 0);

    // 2. Remote Host Mode security boundary
    const blockedOff = await srv.inject({
      method: "GET",
      url: "/api/peer/info",
      remoteAddress: "192.168.1.55"
    });
    assert.equal(blockedOff.status, 403);

    const enabledRes = await srv.inject({
      method: "POST",
      url: "/api/network/share",
      headers: { "Content-Type": "application/json" },
      body: { enabled: true }
    });
    const token = enabledRes.json<{ token: string }>().token;
    assert.ok(token.startsWith("smpl_"));

    // Wrong token -> 401
    const badAuth = await srv.inject({
      method: "GET",
      url: "/api/peer/info",
      remoteAddress: "192.168.1.55",
      headers: { Authorization: "Bearer wrong" }
    });
    assert.equal(badAuth.status, 401);

    // Valid token on /api/peer/info -> 200
    const okPeer = await srv.inject({
      method: "GET",
      url: "/api/peer/info",
      remoteAddress: "192.168.1.55",
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(okPeer.status, 200);

    // Valid token trying to read HOST's local workspace files -> ALWAYS 403!
    const blockedFiles = await srv.inject({
      method: "GET",
      url: "/api/workspace/file?path=index.html",
      remoteAddress: "192.168.1.55",
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(blockedFiles.status, 403);
  } finally {
    await srv.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("LlamaRunner recursively discovers nested custom/LM-Studio GGUFs, sums split shards, and skips mmproj", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "simple-lmstudio-test-"));
  const customModels = path.join(tmpDir, "lmstudio-fake-models");
  const nestedRepo = path.join(customModels, "lmstudio-community", "Qwen3-MoE-Demo");
  await fsp.mkdir(nestedRepo, { recursive: true });

  // Build minimal valid GGUF v3 header (0 tensors, 2 metadata keys)
  const enc = new TextEncoder();
  const u32 = (v: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v, 0);
    return b;
  };
  const u64 = (v: number) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(v), 0);
    return b;
  };
  const str = (s: string) => {
    const raw = Buffer.from(enc.encode(s));
    return Buffer.concat([u64(raw.length), raw]);
  };
  const gguf = Buffer.concat([
    Buffer.from("GGUF"),
    u32(3),
    u64(0),
    u64(2),
    str("general.architecture"),
    u32(8),
    str("qwen3moe"),
    str("general.name"),
    u32(8),
    str("LMStudio-Test-Model")
  ]);

  await fsp.writeFile(path.join(nestedRepo, "demo-00001-of-00002.gguf"), gguf);
  await fsp.writeFile(path.join(nestedRepo, "demo-00002-of-00002.gguf"), Buffer.alloc(4096));
  await fsp.writeFile(path.join(nestedRepo, "mmproj-model-f16.gguf"), gguf);

  const srv = new SimpleServer({ rootDir: tmpDir, port: 0, host: "127.0.0.1" });
  await srv.init();

  try {
    const addRes = await srv.inject({
      method: "POST",
      url: "/api/models/dirs",
      headers: { "Content-Type": "application/json" },
      body: { path: customModels }
    });
    assert.equal(addRes.status, 200);
    const data = addRes.json<{ local: Array<{ name: string; localPath?: string }> }>();
    const found = data.local.filter((m) => m.localPath?.includes("lmstudio-fake-models"));
    assert.equal(found.length, 1); // Skipped shard 00002 and skipped mmproj!
    assert.match(found[0].name, /LMStudio-Test-Model/);
  } finally {
    await srv.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Cloudflare Tunnel proxied traffic from 127.0.0.1 enforces Bearer auth and blocks local files & chats", async () => {
  const parsed = parsePairingInput("https://fast-gpu-demo.trycloudflare.com#smpl_test12345");
  assert.equal(parsed.baseUrl, "https://fast-gpu-demo.trycloudflare.com");
  assert.equal(parsed.token, "smpl_test12345");

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "simple-tunnel-sec-test-"));
  const srv = new SimpleServer({ rootDir: tmpDir, port: 11435, host: "127.0.0.1" });
  await srv.init();

  try {
    // Host Mode OFF: tunnel request coming from 127.0.0.1 with CF headers must be blocked (403)
    const blockedOff = await srv.inject({
      method: "GET",
      url: "/api/peer/info",
      remoteAddress: "127.0.0.1",
      headers: {
        Host: "fast-gpu-demo.trycloudflare.com",
        "CF-Connecting-IP": "203.0.113.5",
        "CF-Ray": "8a1b2c3d4e5f-WAW"
      }
    });
    assert.equal(blockedOff.status, 403);

    // Enable Host Mode
    const enabled = await srv.inject({
      method: "POST",
      url: "/api/network/share",
      headers: { "Content-Type": "application/json" },
      body: { enabled: true }
    });
    const token = enabled.json<{ token: string }>().token;

    // Wrong token via Cloudflare Tunnel -> 401
    const wrongTok = await srv.inject({
      method: "GET",
      url: "/api/peer/info",
      remoteAddress: "127.0.0.1",
      headers: {
        Host: "fast-gpu-demo.trycloudflare.com",
        "CF-Connecting-IP": "203.0.113.5",
        Authorization: "Bearer wrong"
      }
    });
    assert.equal(wrongTok.status, 401);

    // Valid token via Cloudflare Tunnel on /api/peer/info -> 200
    const okPeer = await srv.inject({
      method: "GET",
      url: "/api/peer/info",
      remoteAddress: "127.0.0.1",
      headers: {
        Host: "fast-gpu-demo.trycloudflare.com",
        "CF-Connecting-IP": "203.0.113.5",
        Authorization: `Bearer ${token}`
      }
    });
    assert.equal(okPeer.status, 200);

    // Valid token via Cloudflare Tunnel trying to access host workspace files or chats -> ALWAYS 403!
    const blockedFile = await srv.inject({
      method: "GET",
      url: "/api/workspace/file?path=index.html",
      remoteAddress: "127.0.0.1",
      headers: {
        Host: "fast-gpu-demo.trycloudflare.com",
        "CF-Connecting-IP": "203.0.113.5",
        Authorization: `Bearer ${token}`
      }
    });
    assert.equal(blockedFile.status, 403);

    const blockedChats = await srv.inject({
      method: "GET",
      url: "/api/chats",
      remoteAddress: "127.0.0.1",
      headers: {
        Host: "fast-gpu-demo.trycloudflare.com",
        Authorization: `Bearer ${token}`
      }
    });
    assert.equal(blockedChats.status, 403);

    // Spoofed localhost.evil.com Host header from 127.0.0.1 -> ALSO 403!
    const spoofedHost = await srv.inject({
      method: "GET",
      url: "/api/chats",
      remoteAddress: "127.0.0.1",
      headers: {
        Host: "localhost.evil.com",
        Authorization: `Bearer ${token}`
      }
    });
    assert.equal(spoofedHost.status, 403);

    // Peer model switching via /api/peer/select-model must reject unknown/un-downloaded modelId
    const badModel = await srv.inject({
      method: "POST",
      url: "/api/peer/select-model",
      remoteAddress: "127.0.0.1",
      headers: {
        Host: "fast-gpu-demo.trycloudflare.com",
        "CF-Connecting-IP": "203.0.113.5",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: { modelId: "not-downloaded-id" }
    });
    assert.equal(badModel.status, 404);
  } finally {
    await srv.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("ThinkStreamParser + streaming SSE splits <think>, emits live simple_stats, and runs Auto-PC multi-step tool loop", async () => {
  // 1. Character-by-character <think> tag boundary stress test
  const parser = new ThinkStreamParser();
  const sample = "Префикс <think>Шаг 1: проверяю ПК.\nШаг 2: готово!</think>Итоговый ответ.";
  let gotThink = "";
  let gotContent = "";
  for (const ch of sample) {
    const res = parser.push(ch);
    gotThink += res.thinking;
    gotContent += res.content;
  }
  const tail = parser.flush();
  gotThink += tail.thinking;
  gotContent += tail.content;
  assert.equal(gotThink, "Шаг 1: проверяю ПК.\nШаг 2: готово!");
  assert.equal(gotContent, "Префикс Итоговый ответ.");

  // 2. End-to-end streaming SSE with inline <think> + Auto-PC multi-step tool execution
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "simple-v04-stream-test-"));
  let callCount = 0;

  const mockSseFetch: typeof fetch = async () => {
    callCount += 1;
    const enc = new TextEncoder();
    const lines =
      callCount === 1
        ? [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "<thi" } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "nk>Запишу заметку на ПК.</think>" } }] })}\n\n`,
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "tc_auto_1",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({ path: "auto-note.txt", content: "Привет от авто-агента!" })
                        }
                      }
                    ]
                  }
                }
              ]
            })}\n\n`,
            "data: [DONE]\n\n"
          ]
        : [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "Файл создан успешно." } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Готово! Создал auto-note.txt." } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], timings: { predicted_n: 28, predicted_per_second: 62.5 } })}\n\n`,
            "data: [DONE]\n\n"
          ];

    const stream = new ReadableStream({
      start(controller) {
        for (const l of lines) controller.enqueue(enc.encode(l));
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };

  const srv = new SimpleServer({ rootDir: tmpDir, port: 0, host: "127.0.0.1", fetchImpl: mockSseFetch });
  await srv.init();

  try {
    await srv.inject({
      method: "POST",
      url: "/api/engine/connect",
      headers: { "Content-Type": "application/json" },
      body: { upstreamUrl: "http://127.0.0.1:11436", modelName: "qwen3-8b" }
    });

    const res = await srv.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "Content-Type": "application/json" },
      body: {
        model: "qwen3-8b",
        stream: true,
        agent_mode: true,
        auto_pc_agent: true,
        messages: [{ role: "user", content: "Создай auto-note.txt" }]
      }
    });
    assert.equal(res.status, 200);
    assert.equal(callCount, 2); // Executed write_file automatically & looped back to model!
    assert.match(res.text, /Запишу заметку на ПК\./);
    assert.match(res.text, /simple_tool_event/);
    assert.match(res.text, /simple_stats/);
    assert.match(res.text, /62\.5/);

    const written = await srv.inject({ method: "GET", url: "/api/workspace/file?path=auto-note.txt" });
    assert.equal(written.status, 200);
    assert.equal(written.json<{ content: string }>().content, "Привет от авто-агента!");
  } finally {
    await srv.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
