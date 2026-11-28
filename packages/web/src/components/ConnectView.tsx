import { useState } from "react";
import {
  Check,
  Cloud,
  Copy,
  Globe,
  Link2,
  Loader2,
  Network,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  Unplug,
  Wifi
} from "lucide-react";
import type { ClusterNode, EngineRuntimeState, NetworkShareConfig } from "@simple/shared";
import { api, type RpcWorkerStatus } from "../api";
import { tr, type Lang } from "../i18n";

interface Props {
  lang: Lang;
  activeModelId: string;
  engine: EngineRuntimeState;
  network: NetworkShareConfig;
  clusterNodes: ClusterNode[];
  rpcWorker: RpcWorkerStatus;
  onEngineUpdated: (engine: EngineRuntimeState) => void;
  onNetworkUpdated: (cfg: NetworkShareConfig) => void;
  onSelectPeerModel: (modelId: string) => void;
  onRefreshPeerModels: () => void;
  onClusterUpdated: (nodes: ClusterNode[], worker?: RpcWorkerStatus) => void;
}

const CLOUD_PRESETS = [
  { name: "DeepSeek API (V4.1 / R1)", url: "https://api.deepseek.com", model: "deepseek-chat" },
  { name: "OpenRouter (DeepSeek / Claude / GPT)", url: "https://openrouter.ai/api", model: "deepseek/deepseek-chat" },
  { name: "Groq (Ultra-Fast)", url: "https://api.groq.com/openai", model: "llama-3.3-70b-versatile" },
  { name: "Local Ollama", url: "http://127.0.0.1:11434", model: "qwen3:30b-a3b" }
];

export function ConnectView({
  lang,
  activeModelId,
  engine,
  network,
  clusterNodes,
  rpcWorker,
  onEngineUpdated,
  onNetworkUpdated,
  onSelectPeerModel,
  onRefreshPeerModels,
  onClusterUpdated
}: Props) {
  const en = lang === "en";
  const [pairingInput, setPairingInput] = useState("");
  const [peerStatus, setPeerStatus] = useState<string | null>(null);
  const [peerErr, setPeerErr] = useState<string | null>(null);
  const [connectingPeer, setConnectingPeer] = useState(false);

  // Multi-PC RPC Cluster
  const [rpcAddr, setRpcAddr] = useState("");
  const [rpcName, setRpcName] = useState("Friend RTX Node");
  const [rpcVram, setRpcVram] = useState("12");
  const [rpcRam, setRpcRam] = useState("32");
  const [rpcErr, setRpcErr] = useState<string | null>(null);

  // Cloud / External OpenAI Upstream
  const [upstreamUrl, setUpstreamUrl] = useState("https://api.deepseek.com");
  const [upstreamModel, setUpstreamModel] = useState("deepseek-chat");
  const [upstreamKey, setUpstreamKey] = useState("");
  const [statusMsg, setStatusMsg] = useState("");

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [probeOut, setProbeOut] = useState<string | null>(null);
  const [tunnelBusy, setTunnelBusy] = useState(false);

  const tunnel = network.tunnel ?? {
    status: "stopped" as const,
    publicUrl: null,
    pairingCode: null,
    binaryFound: false,
    downloadPct: 0,
    error: null
  };

  const handleStartTunnel = async () => {
    setTunnelBusy(true);
    try {
      const cfg = await api.startTunnel();
      onNetworkUpdated(cfg);
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleStopTunnel = async () => {
    setTunnelBusy(true);
    try {
      const cfg = await api.stopTunnel();
      onNetworkUpdated(cfg);
    } finally {
      setTunnelBusy(false);
    }
  };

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
        en
          ? `Connected to ${res.peerInfo.hostName} (${res.peerInfo.gpuName}) · ${res.peerInfo.activeModelName}`
          : `Подключено к ${res.peerInfo.hostName} (${res.peerInfo.gpuName}) · ${res.peerInfo.activeModelName}`
      );
    } catch (err) {
      setPeerErr((err as Error).message);
    } finally {
      setConnectingPeer(false);
    }
  };

  const handleAddRpcNode = async () => {
    if (!rpcAddr.trim()) return;
    setRpcErr(null);
    try {
      const res = await api.saveClusterNode({
        name: rpcName.trim() || rpcAddr.trim(),
        address: rpcAddr.trim(),
        vramGb: Number(rpcVram) || 8,
        ramGb: Number(rpcRam) || 32,
        enabled: true
      });
      setRpcAddr("");
      onClusterUpdated(res.nodes);
    } catch (err) {
      setRpcErr((err as Error).message);
    }
  };

  const handleToggleRpcWorker = async () => {
    setRpcErr(null);
    try {
      const res = rpcWorker.running ? await api.stopRpcWorker() : await api.startRpcWorker(50052);
      onClusterUpdated(clusterNodes, res.worker);
    } catch (err) {
      setRpcErr((err as Error).message);
    }
  };

  const handleConnectUpstream = async () => {
    setStatusMsg("");
    try {
      const res = await api.connectUpstream(upstreamUrl, upstreamModel, upstreamKey);
      onEngineUpdated(res.engine);
      setStatusMsg(en ? `Connected: ${upstreamModel}` : `Подключено: ${upstreamModel}`);
    } catch (err) {
      setStatusMsg(`Error: ${(err as Error).message}`);
    }
  };

  const handleProbe = async () => {
    setProbeOut("Testing /v1/messages...");
    try {
      const res = await fetch("/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: activeModelId,
          max_tokens: 128,
          messages: [{ role: "user", content: "Ping" }]
        })
      });
      setProbeOut(JSON.stringify(await res.json(), null, 2));
    } catch (err) {
      setProbeOut(`Error: ${(err as Error).message}`);
    }
  };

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

        {/* 1. Multi-PC Distributed RPC Cluster (Combine VRAM + RAM!) */}
        <div className="panel featured">
          <div className="panel-head">
            <div>
              <h2 className="panel-title" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Network size={16} color="#c4b5fd" />
                {en
                  ? "Multi-PC RPC Cluster (Combine VRAM + RAM across PCs)"
                  : "Мульти-ПК RPC-кластер (сложить VRAM + RAM нескольких ПК)"}
              </h2>
              <div className="panel-sub">
                {en
                  ? "Pool GPUs & RAM via llama.cpp --rpc so 125B–763B models split layers across your PC + your friends' PCs."
                  : "Объединяет видеокарты и ОЗУ через llama.cpp --rpc: слои 125B–763B моделей раскидываются сразу на твой ПК и ПК друзей."}
              </div>
            </div>
            <button
              type="button"
              className={`btn sm ${rpcWorker.running ? "danger" : "accent"}`}
              onClick={() => void handleToggleRpcWorker()}
            >
              {rpcWorker.running
                ? en
                  ? `Stop RPC Worker (:${rpcWorker.port})`
                  : `Остановить RPC-узел (:${rpcWorker.port})`
                : en
                  ? "Start RPC Worker (:50052)"
                  : "Отдать свою GPU в кластер (:50052)"}
            </button>
          </div>

          {clusterNodes.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12 }}>
              {clusterNodes.map((n) => (
                <div
                  key={n.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "8px 12px",
                    background: "rgba(255,255,255,0.035)",
                    border: "1px solid var(--border)",
                    borderRadius: 9
                  }}
                >
                  <div>
                    <strong style={{ fontSize: 13 }}>{n.name}</strong>
                    <span className="mono" style={{ marginLeft: 10, fontSize: 12, color: "var(--ink-muted)" }}>
                      {n.address} · +{n.vramGb}G VRAM · +{n.ramGb}G RAM
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <div
                      className={`switch violet ${n.enabled ? "on" : ""}`}
                      role="switch"
                      aria-checked={n.enabled}
                      tabIndex={0}
                      onClick={() =>
                        void api.saveClusterNode({ ...n, enabled: !n.enabled }).then((r) => onClusterUpdated(r.nodes))
                      }
                    />
                    <button
                      type="button"
                      className="btn sm danger"
                      onClick={() => void api.removeClusterNode(n.id).then((r) => onClusterUpdated(r.nodes))}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div className="field" style={{ flex: 1, minWidth: 190 }}>
              <label>{en ? "Friend RPC Address" : "Адрес RPC друга (IP:50052)"}</label>
              <input
                className="input mono"
                value={rpcAddr}
                onChange={(e) => setRpcAddr(e.target.value)}
                placeholder="192.168.1.50:50052"
              />
            </div>
            <div className="field" style={{ width: 150 }}>
              <label>{en ? "Node Name" : "Название"}</label>
              <input className="input" value={rpcName} onChange={(e) => setRpcName(e.target.value)} />
            </div>
            <div className="field" style={{ width: 92 }}>
              <label>+VRAM (G)</label>
              <input className="input mono" type="number" value={rpcVram} onChange={(e) => setRpcVram(e.target.value)} />
            </div>
            <div className="field" style={{ width: 92 }}>
              <label>+RAM (G)</label>
              <input className="input mono" type="number" value={rpcRam} onChange={(e) => setRpcRam(e.target.value)} />
            </div>
            <button type="button" className="btn primary" onClick={() => void handleAddRpcNode()}>
              <Plus size={14} /> {en ? "Add Node" : "Добавить"}
            </button>
          </div>
          {rpcErr && (
            <div className="alert-item err" style={{ marginTop: 10 }}>
              {rpcErr}
            </div>
          )}
        </div>

        {/* 2. Friend PC Remote GPU Peer */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Wifi size={16} color="var(--tier-vram)" />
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

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input
              className="input mono"
              style={{ flex: 1, minWidth: 280 }}
              value={pairingInput}
              onChange={(e) => setPairingInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleConnectPeer();
              }}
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

          {engine.mode === "remote-peer" && (
            <div
              style={{
                marginTop: 14,
                padding: "12px 14px",
                borderRadius: 11,
                background: "rgba(167, 139, 250, 0.06)",
                border: "1px solid rgba(167, 139, 250, 0.25)",
                display: "flex",
                flexDirection: "column",
                gap: 8
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div>
                  <strong style={{ fontSize: 13 }}>{tr(lang, "friendModelsTitle")}</strong>
                  <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>{tr(lang, "friendModelsSub")}</div>
                </div>
                <button type="button" className="btn sm" onClick={onRefreshPeerModels}>
                  <RefreshCw size={12} /> {tr(lang, "refresh")}
                </button>
              </div>
              {engine.remoteModels && engine.remoteModels.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {engine.remoteModels.map((rm) => {
                    const isCurrent = rm.id === engine.activeModelId;
                    return (
                      <div
                        key={rm.id}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                          padding: "8px 10px",
                          borderRadius: 8,
                          background: isCurrent ? "rgba(52, 211, 153, 0.08)" : "rgba(255,255,255,0.03)",
                          border: isCurrent
                            ? "1px solid rgba(52, 211, 153, 0.35)"
                            : "1px solid var(--border)"
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, fontSize: 12.5 }}>
                            {rm.name}
                            {rm.provider === "LM Studio" && (
                              <span className="pill ssd-stream" style={{ marginLeft: 8 }}>
                                LM Studio
                              </span>
                            )}
                          </div>
                          <div className="mono" style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                            {rm.fileSizeGb} GB · {rm.quant} {rm.isMoE ? "· MoE" : ""} {rm.supportsThinking ? "· Thinking" : ""}
                          </div>
                        </div>
                        <button
                          type="button"
                          className={`btn sm ${isCurrent ? "" : "primary"}`}
                          disabled={engine.status === "starting"}
                          onClick={() => onSelectPeerModel(rm.id)}
                        >
                          <Play size={12} />
                          {isCurrent
                            ? engine.status === "starting"
                              ? tr(lang, "friendSwitching")
                              : en
                                ? "Active"
                                : "Активна"
                            : en
                              ? "Load on friend PC"
                              : "Выбрать"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: "var(--ink-subtle)" }}>
                  {en
                    ? "Ask your friend to update to SiMplE v0.4.0+ to list & switch all their downloaded models remotely."
                    : "Попроси друга обновиться до SiMplE v0.4.0+, чтобы видеть и переключать все его модели прямо отсюда."}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 3. Host Mode: Share YOUR GPU (1-Click Public Internet Tunnel + LAN) */}
        <div className="panel featured">
          <div className="panel-head">
            <div>
              <h2 className="panel-title" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <ShieldCheck size={16} color={network.enabled ? "var(--status-ok)" : "var(--ink-muted)"} />
                {tr(lang, "hostTitle")}
              </h2>
              <div className="panel-sub">{tr(lang, "hostSub")}</div>
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <button
                type="button"
                className={`btn sm ${network.enabled ? "danger" : "primary"}`}
                onClick={() => void api.setNetworkShare(!network.enabled).then(onNetworkUpdated)}
              >
                {network.enabled ? tr(lang, "hostDisable") : tr(lang, "hostEnable")}
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => void api.rotateNetworkToken().then(onNetworkUpdated)}
              >
                <RefreshCw size={12} />
                {tr(lang, "rotateToken")}
              </button>
            </div>
          </div>

          {/* 1-Click Public Internet Tunnel (Cloudflare Quick Tunnel — No Radmin / No VPN!) */}
          <div
            style={{
              padding: "14px 16px",
              borderRadius: 12,
              background:
                tunnel.status === "running"
                  ? "linear-gradient(180deg, rgba(52, 211, 153, 0.09), rgba(52, 211, 153, 0.03))"
                  : "rgba(255, 255, 255, 0.03)",
              border:
                tunnel.status === "running"
                  ? "1px solid rgba(52, 211, 153, 0.35)"
                  : "1px solid var(--border-strong)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
              marginBottom: network.enabled ? 14 : 0
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                flexWrap: "wrap"
              }}
            >
              <div style={{ minWidth: 0, flex: 1 }}>
                <div
                  style={{
                    fontWeight: 600,
                    fontSize: 13.5,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8
                  }}
                >
                  <Globe
                    size={15}
                    color={tunnel.status === "running" ? "var(--status-ok)" : "var(--tier-vram)"}
                  />
                  {tr(lang, "tunnelTitle")}
                </div>
                <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 3 }}>
                  {tr(lang, "tunnelSub")}
                </div>
              </div>

              {tunnel.status === "stopped" || tunnel.status === "error" ? (
                <button
                  type="button"
                  className="btn primary"
                  disabled={tunnelBusy}
                  onClick={() => void handleStartTunnel()}
                >
                  <Globe size={14} />
                  {tr(lang, "tunnelStartBtn")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn sm danger"
                  disabled={tunnelBusy}
                  onClick={() => void handleStopTunnel()}
                >
                  <Square size={12} />
                  {tr(lang, "tunnelStopBtn")}
                </button>
              )}
            </div>

            {tunnel.status === "downloading" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    fontSize: 12,
                    color: "var(--ink-muted)"
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Loader2 size={13} className="spin" />
                    {tr(lang, "tunnelDownloading")}
                  </span>
                  <span className="mono">{tunnel.downloadPct}%</span>
                </div>
                <div className="dl-track">
                  <div className="dl-fill" style={{ width: `${Math.max(4, tunnel.downloadPct)}%` }} />
                </div>
              </div>
            )}

            {tunnel.status === "starting" && (
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  fontSize: 12.5,
                  color: "var(--tier-vram)"
                }}
              >
                <Loader2 size={14} className="spin" />
                {tr(lang, "tunnelStarting")}
              </div>
            )}

            {tunnel.status === "running" && tunnel.pairingCode && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  padding: "10px 12px",
                  background: "rgba(0, 0, 0, 0.35)",
                  border: "1px solid rgba(52, 211, 153, 0.32)",
                  borderRadius: 9,
                  flexWrap: "wrap"
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 11.5, color: "var(--status-ok)", marginBottom: 2 }}>
                    {tr(lang, "tunnelReady")}
                  </div>
                  <div
                    className="mono"
                    style={{ fontSize: 12.5, wordBreak: "break-all", color: "var(--ink)" }}
                  >
                    {tunnel.pairingCode}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => void copy("tunnel-public", tunnel.pairingCode!)}
                >
                  {copiedId === "tunnel-public" ? <Check size={13} /> : <Copy size={13} />}
                  {copiedId === "tunnel-public" ? tr(lang, "copied") : tr(lang, "copyCode")}
                </button>
              </div>
            )}

            {tunnel.status === "error" && tunnel.error && (
              <div className="alert-item err">{tunnel.error}</div>
            )}
          </div>

          {network.enabled && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ fontSize: 12, color: "var(--ink-subtle)" }}>{tr(lang, "tunnelLanHeader")}</div>
              {network.addresses.map((addr) => (
                <div
                  key={addr.ip}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    padding: "8px 12px",
                    background: "rgba(255,255,255,0.03)",
                    border: "1px solid var(--border)",
                    borderRadius: 9
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>{addr.iface}</div>
                    <div className="mono" style={{ fontSize: 12.5, wordBreak: "break-all" }}>
                      {addr.pairingCode}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => void copy(addr.ip, addr.pairingCode)}
                  >
                    {copiedId === addr.ip ? <Check size={13} /> : <Copy size={13} />}
                    {copiedId === addr.ip ? tr(lang, "copied") : tr(lang, "copyCode")}
                  </button>
                </div>
              ))}
              <div className="alert-item tip">{tr(lang, "hostFirewallTip")}</div>
            </div>
          )}
        </div>

        {/* 4. Cloud Turbo Bridge (DeepSeek API / OpenRouter / Ollama + Local Agent!) */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Cloud size={15} color="var(--tier-vram)" />
                {en
                  ? "Cloud Turbo Bridge & Ollama (DeepSeek 763B / OpenRouter + Local Agent)"
                  : "Cloud Turbo Bridge и Ollama (DeepSeek 763B / OpenRouter + локальный агент)"}
              </h2>
              <div className="panel-sub">
                {en
                  ? "Run massive 700B+ models via API at 120+ tok/s while keeping full local file editing, YouTube & Live Preview."
                  : "Запускай гигантские модели 700B+ по API на 120+ tok/s, сохраняя локальный доступ агента к твоим файлам, YouTube и Live Preview."}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 12 }}>
            {CLOUD_PRESETS.map((p) => (
              <button
                key={p.name}
                type="button"
                className="btn sm"
                onClick={() => {
                  setUpstreamUrl(p.url);
                  setUpstreamModel(p.model);
                }}
              >
                {p.name}
              </button>
            ))}
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div className="field" style={{ flex: 1, minWidth: 200 }}>
              <label>Base URL</label>
              <input className="input mono" value={upstreamUrl} onChange={(e) => setUpstreamUrl(e.target.value)} />
            </div>
            <div className="field" style={{ width: 190 }}>
              <label>Model ID</label>
              <input className="input mono" value={upstreamModel} onChange={(e) => setUpstreamModel(e.target.value)} />
            </div>
            <div className="field" style={{ width: 200 }}>
              <label>API Key ({en ? "optional for local" : "для облака"})</label>
              <input
                className="input mono"
                type="password"
                value={upstreamKey}
                onChange={(e) => setUpstreamKey(e.target.value)}
                placeholder="sk-..."
              />
            </div>
            <button type="button" className="btn primary" onClick={() => void handleConnectUpstream()}>
              <Link2 size={14} /> {en ? "Connect" : "Подключить"}
            </button>
          </div>
          {statusMsg && (
            <div style={{ marginTop: 8, fontSize: 12.5, color: "var(--status-ok)" }}>{statusMsg}</div>
          )}
        </div>

        {probeOut && (
          <div className="panel">
            <div className="panel-head">
              <h2 className="panel-title">/v1/messages</h2>
            </div>
            <div className="cmd-block">{probeOut}</div>
          </div>
        )}

        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">Claude Code & OpenCode Local Endpoints</h2>
              <div className="panel-sub mono">
                OpenAI: {apiBase}/v1 · Anthropic: {apiBase}/v1/messages
              </div>
            </div>
            <button
              type="button"
              className="btn sm"
              onClick={() =>
                void copy(
                  "cli",
                  `$env:ANTHROPIC_BASE_URL="${apiBase}"\n$env:ANTHROPIC_API_KEY="simple-local"\nclaude --model ${activeModelId}`
                )
              }
            >
              {copiedId === "cli" ? <Check size={14} /> : <Copy size={14} />}
              {copiedId === "cli" ? tr(lang, "copied") : tr(lang, "copyCode")}
            </button>
          </div>
          <div className="cmd-block">{`$env:ANTHROPIC_BASE_URL="${apiBase}"\n$env:ANTHROPIC_API_KEY="simple-local"\nclaude --model ${activeModelId}`}</div>
        </div>
      </div>
    </div>
  );
}
