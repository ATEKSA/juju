import { useState } from "react";
import { Check, Copy, Link2, Play, Plug, RefreshCw, ShieldCheck, Unplug, Wifi } from "lucide-react";
import type { EngineRuntimeState, NetworkShareConfig } from "@simple/shared";
import { api } from "../api";
import { tr, type Lang } from "../i18n";

interface Props {
  lang: Lang;
  activeModelId: string;
  engine: EngineRuntimeState;
  network: NetworkShareConfig;
  onEngineUpdated: (engine: EngineRuntimeState) => void;
  onNetworkUpdated: (cfg: NetworkShareConfig) => void;
}

export function ConnectView({
  lang,
  activeModelId,
  engine,
  network,
  onEngineUpdated,
  onNetworkUpdated
}: Props) {
  const [pairingInput, setPairingInput] = useState("");
  const [peerStatus, setPeerStatus] = useState<string | null>(null);
  const [peerErr, setPeerErr] = useState<string | null>(null);
  const [connectingPeer, setConnectingPeer] = useState(false);

  const [upstreamUrl, setUpstreamUrl] = useState("http://127.0.0.1:11434");
  const [upstreamModel, setUpstreamModel] = useState("qwen3:30b-a3b");
  const [statusMsg, setStatusMsg] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [probeOut, setProbeOut] = useState<string | null>(null);

  const apiBase = window.location.origin.includes("5173")
    ? "http://127.0.0.1:11435"
    : window.location.origin;

  const copy = async (id: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1600);
  };

  const handleConnectPeer = async () => {
    if (!pairingInput.trim()) return;
    setConnectingPeer(true);
    setPeerErr(null);
    setPeerStatus(null);
    try {
      const res = await api.connectPeer(pairingInput.trim());
      onEngineUpdated(res.engine);
      setPeerStatus(
        lang === "en"
          ? `Connected to ${res.peerInfo.hostName} (${res.peerInfo.gpuName}) · model: ${res.peerInfo.activeModelName}`
          : `Подключено к ${res.peerInfo.hostName} (${res.peerInfo.gpuName}) · модель: ${res.peerInfo.activeModelName}`
      );
    } catch (err) {
      setPeerErr((err as Error).message);
    } finally {
      setConnectingPeer(false);
    }
  };

  const handleToggleHost = async () => {
    const cfg = await api.setNetworkShare(!network.enabled);
    onNetworkUpdated(cfg);
  };

  const handleRotateToken = async () => {
    const cfg = await api.rotateNetworkToken();
    onNetworkUpdated(cfg);
  };

  const handleConnectUpstream = async () => {
    setStatusMsg("");
    try {
      const res = await api.connectUpstream(upstreamUrl, upstreamModel);
      onEngineUpdated(res.engine);
      setStatusMsg(`Connected: ${upstreamUrl}`);
    } catch (err) {
      setStatusMsg(`Error: ${(err as Error).message}`);
    }
  };

  const handleProbe = async () => {
    setProbeOut("Testing /v1/messages...");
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
          messages: [{ role: "user", content: "Ping" }]
        })
      });
      const json = await res.json();
      setProbeOut(JSON.stringify(json, null, 2));
    } catch (err) {
      setProbeOut(`Error: ${(err as Error).message}`);
    }
  };

  const snippets = [
    {
      id: "claude-code",
      title: "Claude Code (Anthropic Messages API)",
      desc:
        lang === "en"
          ? "SiMplE translates /v1/messages (streaming, thinking, tool_use) to your local or Friend PC model."
          : "SiMplE транслирует /v1/messages (streaming, thinking, tool_use) в локальную модель или ПК друга.",
      code: `$env:ANTHROPIC_BASE_URL="${apiBase}"\n$env:ANTHROPIC_API_KEY="simple-local"\nclaude --model ${activeModelId}`
    },
    {
      id: "opencode",
      title: "OpenCode / Codex CLI / Aider (OpenAI API)",
      desc: lang === "en" ? "Direct OpenAI-compatible localhost endpoint." : "Прямой OpenAI-совместимый эндпоинт на localhost.",
      code: `$env:OPENAI_BASE_URL="${apiBase}/v1"\n$env:OPENAI_API_KEY="simple-local"\naider --model openai/${activeModelId}`
    }
  ];

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-header">
          <div>
            <h1 className="page-title">{tr(lang, "connectTitle")}</h1>
            <p className="page-desc">{tr(lang, "connectDesc")}</p>
          </div>
          <button type="button" className="btn primary" onClick={() => void handleProbe()}>
            <Play size={14} />
            Test /v1/messages
          </button>
        </div>

        {/* 1. Connect to Friend's PC (Remote GPU Client + Local Files Agent!) */}
        <div className="panel" style={{ borderColor: engine.mode === "remote-peer" ? "var(--tier-ssd)" : undefined }}>
          <div className="panel-head">
            <div>
              <h2 className="panel-title" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Wifi size={16} color="var(--tier-ssd)" />
                {tr(lang, "friendConnectTitle")}
              </h2>
              <div className="panel-sub">{tr(lang, "friendConnectSub")}</div>
            </div>
            {engine.mode === "remote-peer" && (
              <button
                type="button"
                className="btn sm danger"
                onClick={() => void api.stopEngine().then((r) => onEngineUpdated(r.engine))}
              >
                <Unplug size={13} />
                {tr(lang, "disconnectBtn")}
              </button>
            )}
          </div>

          {engine.mode === "remote-peer" && (
            <div className="alert-item tip" style={{ marginBottom: 12 }}>
              <strong>{tr(lang, "remoteBadge")}:</strong> {engine.activeModelName} ({engine.upstreamUrl})
            </div>
          )}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input
              className="input mono"
              style={{ flex: 1, minWidth: 280 }}
              value={pairingInput}
              onChange={(e) => setPairingInput(e.target.value)}
              placeholder={tr(lang, "pairingPlaceholder")}
            />
            <button
              type="button"
              className="btn primary"
              disabled={connectingPeer}
              onClick={() => void handleConnectPeer()}
            >
              <Link2 size={14} />
              {connectingPeer ? "..." : tr(lang, "connectFriendBtn")}
            </button>
          </div>
          {peerStatus && (
            <div style={{ marginTop: 8, fontSize: 12.5, color: "var(--status-ok)" }}>{peerStatus}</div>
          )}
          {peerErr && (
            <div className="alert-item err" style={{ marginTop: 8 }}>
              {peerErr}
            </div>
          )}
        </div>

        {/* 2. Host Mode: Share YOUR GPU with a Friend */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <ShieldCheck size={16} color={network.enabled ? "var(--status-ok)" : "var(--ink-muted)"} />
                {tr(lang, "hostTitle")}
              </h2>
              <div className="panel-sub">{tr(lang, "hostSub")}</div>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className={`btn sm ${network.enabled ? "danger" : "primary"}`}
                onClick={() => void handleToggleHost()}
              >
                {network.enabled ? tr(lang, "hostDisable") : tr(lang, "hostEnable")}
              </button>
              <button type="button" className="btn sm" onClick={() => void handleRotateToken()}>
                <RefreshCw size={12} />
                {tr(lang, "rotateToken")}
              </button>
            </div>
          </div>

          {network.enabled ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {network.addresses.length === 0 ? (
                <div className="panel-sub">No active LAN/VPN IPv4 interfaces detected.</div>
              ) : (
                network.addresses.map((addr) => (
                  <div
                    key={addr.ip}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      padding: "8px 10px",
                      background: "var(--bg-well)",
                      border: "1px solid var(--border-strong)",
                      borderRadius: "var(--radius-sm)"
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 12, color: "var(--ink-subtle)" }}>{addr.iface}</div>
                      <div className="mono" style={{ fontSize: 12.5, wordBreak: "break-all" }}>
                        {addr.pairingCode}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn sm primary"
                      onClick={() => void copy(addr.ip, addr.pairingCode)}
                    >
                      {copiedId === addr.ip ? <Check size={13} /> : <Copy size={13} />}
                      {copiedId === addr.ip ? tr(lang, "copied") : tr(lang, "copyCode")}
                    </button>
                  </div>
                ))
              )}
              <div className="alert-item tip">{tr(lang, "hostFirewallTip")}</div>
            </div>
          ) : (
            <div style={{ fontSize: 12.5, color: "var(--ink-subtle)" }}>
              {lang === "en"
                ? "Host Mode is currently OFF — only localhost (127.0.0.1) can access this server."
                : "Host Mode сейчас выключен — доступ открыт только с этого ПК (127.0.0.1)."}
            </div>
          )}
        </div>

        {/* 3. External Ollama / LM Studio */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title" style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                <Plug size={15} color="var(--tier-vram)" />
                Ollama / LM Studio / OpenAI Server
              </h2>
              <div className="panel-sub mono">
                mode: {engine.mode} {engine.upstreamUrl ? `(${engine.upstreamUrl})` : ""}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div className="field" style={{ flex: 1, minWidth: 220 }}>
              <label>URL</label>
              <input
                className="input mono"
                value={upstreamUrl}
                onChange={(e) => setUpstreamUrl(e.target.value)}
                placeholder="http://127.0.0.1:11434"
              />
            </div>
            <div className="field" style={{ width: 220 }}>
              <label>Model ID</label>
              <input
                className="input mono"
                value={upstreamModel}
                onChange={(e) => setUpstreamModel(e.target.value)}
                placeholder="qwen3:30b-a3b"
              />
            </div>
            <button type="button" className="btn primary" onClick={() => void handleConnectUpstream()}>
              <Link2 size={14} />
              Connect
            </button>
          </div>
          {statusMsg && (
            <div style={{ marginTop: 8, fontSize: 12.5, color: "var(--status-ok)" }}>{statusMsg}</div>
          )}
        </div>

        {probeOut && (
          <div className="panel">
            <div className="panel-head">
              <h2 className="panel-title">/v1/messages response</h2>
            </div>
            <div className="cmd-block">{probeOut}</div>
          </div>
        )}

        {snippets.map((s) => (
          <div key={s.id} className="panel">
            <div className="panel-head">
              <div>
                <h2 className="panel-title">{s.title}</h2>
                <div className="panel-sub">{s.desc}</div>
              </div>
              <button type="button" className="btn sm" onClick={() => void copy(s.id, s.code)}>
                {copiedId === s.id ? <Check size={14} /> : <Copy size={14} />}
                {copiedId === s.id ? tr(lang, "copied") : tr(lang, "copyCode")}
              </button>
            </div>
            <div className="cmd-block">{s.code}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
