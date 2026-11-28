import { useState } from "react";
import { Check, Copy, Link2, Play, Plug } from "lucide-react";
import type { EngineRuntimeState } from "@simple/shared";
import { api } from "../api";

interface Props {
  activeModelId: string;
  engine: EngineRuntimeState;
  onEngineUpdated: (engine: EngineRuntimeState) => void;
}

export function ConnectView({ activeModelId, engine, onEngineUpdated }: Props) {
  const [upstreamUrl, setUpstreamUrl] = useState("http://127.0.0.1:11434");
  const [upstreamModel, setUpstreamModel] = useState("qwen3:30b-a3b");
  const [statusMsg, setStatusMsg] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [probeOut, setProbeOut] = useState<string | null>(null);

  const apiBase = window.location.origin.includes("5173")
    ? "http://127.0.0.1:11435"
    : window.location.origin;

  const snippets = [
    {
      id: "claude-code",
      title: "Claude Code (через Anthropic Messages API)",
      desc: "SiMplE транслирует /v1/messages (включая streaming, thinking и tool_use) в локальный движок.",
      code: `$env:ANTHROPIC_BASE_URL="${apiBase}"\n$env:ANTHROPIC_API_KEY="simple-local"\nclaude --model ${activeModelId}`
    },
    {
      id: "opencode",
      title: "OpenCode / Codex CLI / Aider (OpenAI-совместимый API)",
      desc: "Прямой OpenAI-совместимый эндпоинт на localhost.",
      code: `$env:OPENAI_BASE_URL="${apiBase}/v1"\n$env:OPENAI_API_KEY="simple-local"\naider --model openai/${activeModelId}`
    },
    {
      id: "curl",
      title: "Проверка через curl (Anthropic API)",
      desc: "Быстрый тест трансляции Anthropic Messages API.",
      code: `curl -X POST ${apiBase}/v1/messages ^\n  -H "Content-Type: application/json" ^\n  -H "anthropic-version: 2023-06-01" ^\n  -d "{\\"model\\":\\"${activeModelId}\\",\\"max_tokens\\":256,\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"Привет!\\"}]}"`
    }
  ];

  const copy = async (id: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1600);
  };

  const handleConnectUpstream = async () => {
    setStatusMsg("");
    try {
      const res = await api.connectUpstream(upstreamUrl, upstreamModel);
      onEngineUpdated(res.engine);
      setStatusMsg(`Подключено: ${upstreamUrl}`);
    } catch (err) {
      setStatusMsg(`Ошибка: ${(err as Error).message}`);
    }
  };

  const handleProbe = async () => {
    setProbeOut("Выполняю тестовый запрос в /v1/messages...");
    try {
      const res = await fetch("/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01"
        },
        body: JSON.stringify({
          model: activeModelId,
          max_tokens: 128,
          messages: [{ role: "user", content: "Проверка связи локального API" }]
        })
      });
      const json = await res.json();
      setProbeOut(JSON.stringify(json, null, 2));
    } catch (err) {
      setProbeOut(`Ошибка: ${(err as Error).message}`);
    }
  };

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-header">
          <div>
            <h1 className="page-title">Локальные API и подключение инструментов</h1>
            <p className="page-desc">
              Подключай Claude Code, Cursor, Continue или собственные скрипты к SiMplE, либо привяжи уже запущенный Ollama / LM Studio как бэкенд.
            </p>
          </div>
          <button type="button" className="btn primary" onClick={() => void handleProbe()}>
            <Play size={14} />
            Проверить /v1/messages
          </button>
        </div>

        {/* Connect Existing Ollama / LM Studio / llama-server */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title" style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                <Plug size={15} color="var(--tier-vram)" />
                Подключить существующий локальный сервер (Ollama / LM Studio / llama-server)
              </h2>
              <div className="panel-sub">
                Текущий режим: <span className="mono">{engine.mode}</span>
                {engine.upstreamUrl ? ` (${engine.upstreamUrl})` : ""}
              </div>
            </div>
            <button
              type="button"
              className="btn sm danger"
              onClick={() => void api.stopEngine().then((r) => onEngineUpdated(r.engine))}
            >
              Отключить бэкенд
            </button>
          </div>

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div className="field" style={{ flex: 1, minWidth: 220 }}>
              <label>URL OpenAI-совместимого сервера</label>
              <input
                className="input mono"
                value={upstreamUrl}
                onChange={(e) => setUpstreamUrl(e.target.value)}
                placeholder="http://127.0.0.1:11434"
              />
            </div>
            <div className="field" style={{ width: 220 }}>
              <label>Имя модели на сервере</label>
              <input
                className="input mono"
                value={upstreamModel}
                onChange={(e) => setUpstreamModel(e.target.value)}
                placeholder="qwen3:30b-a3b"
              />
            </div>
            <button type="button" className="btn primary" onClick={() => void handleConnectUpstream()}>
              <Link2 size={14} />
              Подключить бэкенд
            </button>
          </div>
          {statusMsg && (
            <div style={{ marginTop: 8, fontSize: 12.5, color: "var(--status-ok)" }}>{statusMsg}</div>
          )}
        </div>

        {probeOut && (
          <div className="panel">
            <div className="panel-head">
              <h2 className="panel-title">Ответ /v1/messages</h2>
            </div>
            <div className="cmd-block">{probeOut}</div>
          </div>
        )}

        {/* Integration Snippets */}
        {snippets.map((s) => (
          <div key={s.id} className="panel">
            <div className="panel-head">
              <div>
                <h2 className="panel-title">{s.title}</h2>
                <div className="panel-sub">{s.desc}</div>
              </div>
              <button type="button" className="btn sm" onClick={() => void copy(s.id, s.code)}>
                {copiedId === s.id ? <Check size={14} /> : <Copy size={14} />}
                {copiedId === s.id ? "Скопировано" : "Копировать"}
              </button>
            </div>
            <div className="cmd-block">{s.code}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
