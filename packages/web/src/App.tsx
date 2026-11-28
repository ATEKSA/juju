import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  Box,
  Layers,
  MessageSquareCode,
  Play,
  Plug,
  RefreshCw,
  Square,
  Wifi
} from "lucide-react";
import {
  DEFAULT_PLAN_OPTIONS,
  planModelTiers,
  type DownloadTaskState,
  type EngineRuntimeState,
  type HardwareProfile,
  type ModelSpec,
  type NetworkShareConfig,
  type PlanOptions,
  type SavedChatSession,
  type TelemetrySnapshot
} from "@simple/shared";
import { api, type AppStateResponse } from "./api";
import { tr, type Lang } from "./i18n";
import { StudioView } from "./components/StudioView";
import { ModelsView } from "./components/ModelsView";
import { TierVisualizer } from "./components/TierVisualizer";
import { MonitorView } from "./components/MonitorView";
import { ConnectView } from "./components/ConnectView";
import { DownloadTray } from "./components/DownloadTray";

type ViewId = "studio" | "tierer" | "models" | "monitor" | "connect";

export function App() {
  const [lang, setLang] = useState<Lang>(() => {
    try {
      return localStorage.getItem("simple_lang") === "en" ? "en" : "ru";
    } catch {
      return "ru";
    }
  });
  const [view, setView] = useState<ViewId>("studio");
  const [bootErr, setBootErr] = useState<string | null>(null);
  const [state, setState] = useState<AppStateResponse | null>(null);
  const [activeModelId, setActiveModelId] = useState<string>("qwen3-4b-q4");
  const [planOptions, setPlanOptions] = useState<PlanOptions>({ ...DEFAULT_PLAN_OPTIONS });
  const [telemetry, setTelemetry] = useState<TelemetrySnapshot | null>(null);
  const [logs, setLogs] = useState<Array<{ t: number; level: string; message: string }>>([]);
  const [downloads, setDownloads] = useState<DownloadTaskState[]>([]);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  const switchLang = (next: Lang) => {
    setLang(next);
    try {
      localStorage.setItem("simple_lang", next);
    } catch {
      // ignore
    }
  };

  const refreshState = async () => {
    const res = await api.getState();
    setState(res);
    setTelemetry(res.telemetry);
    setLogs(res.logs);
    setDownloads(res.downloads);
  };

  useEffect(() => {
    let active = true;
    api
      .getState()
      .then((res) => {
        if (!active) return;
        setState(res);
        setActiveModelId(res.activeModelId);
        setPlanOptions(res.activePlan.options);
        setTelemetry(res.telemetry);
        setLogs(res.logs);
        setDownloads(res.downloads);
      })
      .catch((err) => {
        if (active) setBootErr((err as Error).message);
      });

    const es = new EventSource("/api/events");
    es.addEventListener("telemetry", (ev) => {
      try {
        const snap = JSON.parse((ev as MessageEvent).data) as TelemetrySnapshot;
        setTelemetry(snap);
        setState((prev) => (prev ? { ...prev, engine: snap.engine } : prev));
      } catch {
        // ignore
      }
    });
    es.addEventListener("log", (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as {
          t: number;
          level: string;
          message: string;
        };
        setLogs((prev) => [...prev.slice(-199), entry]);
      } catch {
        // ignore
      }
    });
    es.addEventListener("download", (ev) => {
      try {
        const task = JSON.parse((ev as MessageEvent).data) as DownloadTaskState;
        setDownloads((prev) => [task, ...prev.filter((d) => d.id !== task.id)]);
        if (task.status === "done") {
          void refreshState();
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener("network", (ev) => {
      try {
        const net = JSON.parse((ev as MessageEvent).data) as NetworkShareConfig;
        setState((prev) => (prev ? { ...prev, network: net } : prev));
      } catch {
        // ignore
      }
    });

    return () => {
      active = false;
      es.close();
    };
  }, []);

  const activeModel: ModelSpec | null = useMemo(() => {
    if (!state) return null;
    return state.models.find((m) => m.id === activeModelId) ?? state.models[0] ?? null;
  }, [state, activeModelId]);

  const currentPlan = useMemo(() => {
    if (!state || !activeModel) return null;
    return planModelTiers(activeModel, state.hardware.active, {
      ...planOptions,
      rpcNodes: state.cluster?.nodes ?? [],
      lang
    });
  }, [state, activeModel, planOptions, lang]);

  const handleSelectHardware = async (
    presetId: string | null,
    custom?: Partial<HardwareProfile>
  ) => {
    const res = await api.selectHardware(presetId, custom);
    setState((prev) =>
      prev
        ? {
            ...prev,
            hardware: { ...prev.hardware, active: res.active },
            activePlan: res.plan
          }
        : prev
    );
  };

  const handleModelChange = (modelId: string) => {
    setActiveModelId(modelId);
    const found = state?.models.find((m) => m.id === modelId);
    if (found) {
      setPlanOptions((prev) => ({
        ...prev,
        ctxSize: Math.min(found.defaultCtx, found.maxCtx),
        hotExpertLayersOverride: "auto"
      }));
    }
    void api.computePlan(modelId, { hotExpertLayersOverride: "auto" }).catch(() => undefined);
  };

  const handleOptionsChange = (patch: Partial<PlanOptions>) => {
    setPlanOptions((prev) => {
      const next = { ...prev, ...patch };
      void api.computePlan(activeModelId, next).catch(() => undefined);
      return next;
    });
  };

  const handleLaunchEngine = async (modelIdOverride?: string) => {
    const targetId = modelIdOverride ?? activeModelId;
    if (modelIdOverride) setActiveModelId(modelIdOverride);
    setActionMsg(null);
    const res = await api.startEngine(targetId, planOptions);
    setState((prev) => (prev ? { ...prev, engine: res.engine, activePlan: res.plan } : prev));
    if (res.engine.status === "error" && res.engine.lastError) {
      setActionMsg(res.engine.lastError);
    } else {
      setActionMsg(
        lang === "en"
          ? `Loading ${res.plan.model.name} into llama-server...`
          : `Загружаю ${res.plan.model.name} в llama-server...`
      );
      setTimeout(() => setActionMsg(null), 4000);
    }
  };

  const handleInstallRuntime = async (backend: "vulkan" | "cuda" | "cpu") => {
    try {
      const res = await api.installRuntime(backend);
      setDownloads((prev) => [res.task, ...prev.filter((d) => d.id !== res.task.id)]);
    } catch (err) {
      setActionMsg(`Install error: ${(err as Error).message}`);
    }
  };

  const handleDownloadModel = async (params: {
    modelId?: string;
    hfRepo?: string;
    ggufHint?: string;
    directUrl?: string;
    label?: string;
  }) => {
    try {
      const res = await api.downloadModel(params);
      setDownloads((prev) => [res.task, ...prev.filter((d) => d.id !== res.task.id)]);
    } catch (err) {
      setActionMsg(`Download error: ${(err as Error).message}`);
    }
  };

  const handleStopEngine = async () => {
    const res = await api.stopEngine();
    setState((prev) => (prev ? { ...prev, engine: res.engine } : prev));
  };

  const handleSelectPeerModel = async (modelId: string) => {
    setActionMsg(tr(lang, "friendSwitching"));
    try {
      const res = await api.selectPeerModel(modelId);
      setState((prev) => (prev ? { ...prev, engine: res.engine } : prev));
      setTimeout(() => setActionMsg(null), 4000);
    } catch (err) {
      setActionMsg((err as Error).message);
    }
  };

  const handleRefreshPeerModels = async () => {
    try {
      const res = await api.refreshPeerModels();
      setState((prev) => (prev ? { ...prev, engine: res.engine } : prev));
    } catch (err) {
      setActionMsg((err as Error).message);
    }
  };

  const handleEngineUpdated = (engine: EngineRuntimeState) => {
    setState((prev) => (prev ? { ...prev, engine } : prev));
  };

  const handleNetworkUpdated = (network: NetworkShareConfig) => {
    setState((prev) => (prev ? { ...prev, network } : prev));
  };

  const handleChatsChanged = (chats: SavedChatSession[]) => {
    setState((prev) => (prev ? { ...prev, chats } : prev));
  };

  if (bootErr) {
    return (
      <div style={{ padding: 32, maxWidth: 560, margin: "0 auto" }}>
        <h1 className="page-title">Cannot connect to SiMplE server</h1>
        <p className="page-desc" style={{ marginTop: 8 }}>
          {bootErr}. Launch <span className="mono">SiMplE.exe</span> or{" "}
          <span className="mono">pnpm start</span>.
        </p>
      </div>
    );
  }

  if (!state || !currentPlan || !telemetry) {
    return (
      <div style={{ padding: 32, color: "var(--ink-muted)" }}>
        Initializing SiMplE Local MoE Studio...
      </div>
    );
  }

  const engine = state.engine;
  const statusDot =
    engine.status === "running"
      ? "ok"
      : engine.status === "starting"
        ? "warn"
        : engine.status === "error"
          ? "err"
          : "";

  return (
    <div className="app-shell">
      <header className="top-rail">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <span>SiMplE</span>
          <span className="brand-sub">MoE Studio</span>
        </div>

        <div className="rail-controls">
          {engine.mode === "remote-peer" ? (
            <>
              <span className="pill ssd-stream" title={engine.remotePeerName ?? ""}>
                <Wifi size={12} /> {tr(lang, "remoteBadge")}
              </span>
              {engine.remoteModels && engine.remoteModels.length > 0 ? (
                <select
                  className="select"
                  style={{ maxWidth: 340 }}
                  value={engine.activeModelId ?? engine.remoteModels[0].id}
                  onChange={(e) => void handleSelectPeerModel(e.target.value)}
                  aria-label="Friend PC active model"
                >
                  {engine.remoteModels.map((rm) => (
                    <option key={rm.id} value={rm.id}>
                      {rm.active ? "● " : ""}
                      {rm.provider === "LM Studio" ? "[LM Studio] " : ""}
                      {rm.name} ({rm.fileSizeGb}G)
                    </option>
                  ))}
                </select>
              ) : (
                <span className="pill good">{engine.activeModelName || "Remote GPU"}</span>
              )}
              <button
                type="button"
                className="btn sm"
                onClick={() => void handleRefreshPeerModels()}
                title={tr(lang, "refresh")}
              >
                <RefreshCw size={12} />
              </button>
              {engine.lastTokPerSec > 0 && (
                <span className="pill mono">{engine.lastTokPerSec} tok/s</span>
              )}
            </>
          ) : (
            <>
              <select
                className="select"
                style={{ maxWidth: 320 }}
                value={activeModelId}
                onChange={(e) => handleModelChange(e.target.value)}
                aria-label="Active model"
              >
                {state.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.provider === "LM Studio" ? "[LM Studio] " : m.localPath ? "[Local] " : ""}
                    {m.name}
                  </option>
                ))}
              </select>

              <span className={`pill ${currentPlan.fitVerdict}`}>{currentPlan.fitLabel}</span>
              <span className="pill mono">~{currentPlan.performance.estDecodeTokPerSec} tok/s</span>
            </>
          )}
        </div>

        <div className="rail-right">
          <div className="lang-toggle" role="group" aria-label="Language">
            <button
              type="button"
              className={lang === "ru" ? "active" : ""}
              onClick={() => switchLang("ru")}
            >
              RU
            </button>
            <button
              type="button"
              className={lang === "en" ? "active" : ""}
              onClick={() => switchLang("en")}
            >
              EN
            </button>
          </div>

          {engine.status === "running" || engine.status === "starting" ? (
            <button type="button" className="btn sm danger" onClick={() => void handleStopEngine()}>
              <Square size={12} />
              {tr(lang, "stopModel")}
            </button>
          ) : (
            <button
              type="button"
              className="btn sm primary"
              onClick={() => void handleLaunchEngine()}
            >
              <Play size={12} />
              {tr(lang, "startModel")}
            </button>
          )}
        </div>
      </header>

      <div className="app-body">
        <nav className="nav-rail" aria-label="Navigation">
          <button
            type="button"
            className={`nav-btn ${view === "studio" ? "active" : ""}`}
            onClick={() => setView("studio")}
          >
            <MessageSquareCode size={18} />
            <span className="nav-label">{tr(lang, "navChat")}</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${view === "tierer" ? "active" : ""}`}
            onClick={() => setView("tierer")}
          >
            <Layers size={18} />
            <span className="nav-label">{tr(lang, "navLayers")}</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${view === "models" ? "active" : ""}`}
            onClick={() => setView("models")}
          >
            <Box size={18} />
            <span className="nav-label">{tr(lang, "navModels")}</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${view === "monitor" ? "active" : ""}`}
            onClick={() => setView("monitor")}
          >
            <Activity size={18} />
            <span className="nav-label">{tr(lang, "navMonitor")}</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${view === "connect" ? "active" : ""}`}
            onClick={() => setView("connect")}
          >
            <Plug size={18} />
            <span className="nav-label">{tr(lang, "navConnect")}</span>
          </button>
        </nav>

        <main className="main-stage">
          <DownloadTray tasks={downloads} onCancel={(id) => void api.cancelDownload(id)} />

          {actionMsg && (
            <div
              style={{
                padding: "8px 14px",
                background: "var(--bg-well)",
                borderBottom: "1px solid var(--border-strong)",
                fontSize: 12.5,
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12
              }}
            >
              <span>{actionMsg}</span>
              <button type="button" className="btn sm" onClick={() => setActionMsg(null)}>
                ×
              </button>
            </div>
          )}

          <div key={view} className="view-enter">
            {view === "studio" && (
              <StudioView
                lang={lang}
                activeModelId={activeModelId}
                models={state.models}
                engine={engine}
                initialChats={state.chats ?? []}
                onChatsChanged={handleChatsChanged}
                onInstallRuntime={(b) => void handleInstallRuntime(b)}
                onDownloadModel={(id) => void handleDownloadModel({ modelId: id })}
                onLaunchModel={(id) => void handleLaunchEngine(id)}
                onSelectPeerModel={(id) => void handleSelectPeerModel(id)}
                onRefreshPeerModels={() => void handleRefreshPeerModels()}
                onOpenTab={(t) => setView(t)}
              />
            )}

            {view === "tierer" && (
              <TierVisualizer
                lang={lang}
                plan={currentPlan}
                options={planOptions}
                clusterNodes={state.cluster?.nodes ?? []}
                onOptionsChange={handleOptionsChange}
                onLaunch={() => void handleLaunchEngine()}
                onOpenConnect={() => setView("connect")}
              />
            )}

            {view === "models" && (
              <ModelsView
                lang={lang}
                hardware={state.hardware.active}
                detectedHardware={state.hardware.detected}
                presets={state.hardware.presets}
                models={state.models}
                modelDirs={state.modelDirs ?? []}
                activeModelId={activeModelId}
                modelsDir={state.modelsDir}
                engine={engine}
                onSelectHardware={handleSelectHardware}
                onOpenPlanner={(id) => {
                  handleModelChange(id);
                  setView("tierer");
                }}
                onModelsUpdated={(models, nextId, modelDirs) => {
                  setState((prev) =>
                    prev
                      ? {
                          ...prev,
                          models,
                          modelDirs: modelDirs ?? prev.modelDirs
                        }
                      : prev
                  );
                  if (nextId) handleModelChange(nextId);
                }}
                onInstallRuntime={(b) => void handleInstallRuntime(b)}
                onDownloadModel={(p) => void handleDownloadModel(p)}
                onLaunchModel={(id) => {
                  void handleLaunchEngine(id);
                  setView("studio");
                }}
              />
            )}

            {view === "monitor" && <MonitorView lang={lang} telemetry={telemetry} logs={logs} />}

            {view === "connect" && (
              <ConnectView
                lang={lang}
                activeModelId={activeModelId}
                engine={engine}
                network={state.network}
                clusterNodes={state.cluster?.nodes ?? []}
                rpcWorker={
                  state.cluster?.worker ?? {
                    running: false,
                    port: 50052,
                    pid: null,
                    binaryFound: false
                  }
                }
                onEngineUpdated={handleEngineUpdated}
                onNetworkUpdated={handleNetworkUpdated}
                onSelectPeerModel={(id) => void handleSelectPeerModel(id)}
                onRefreshPeerModels={() => void handleRefreshPeerModels()}
                onClusterUpdated={(nodes, worker) =>
                  setState((prev) =>
                    prev
                      ? {
                          ...prev,
                          cluster: {
                            nodes,
                            worker: worker ?? prev.cluster.worker
                          }
                        }
                      : prev
                  )
                }
              />
            )}
          </div>
        </main>
      </div>

      <footer className="status-bar mono">
        <div className="status-group">
          <span>
            <span className={`dot ${statusDot}`} />
            {engine.status === "running" && `${tr(lang, "engineRunning")} (${engine.mode})`}
            {engine.status === "starting" && tr(lang, "engineStarting")}
            {engine.status === "stopped" && tr(lang, "engineStopped")}
            {engine.status === "error" && tr(lang, "engineError")}
          </span>
          <span>
            <span className="dot vram" />
            VRAM {currentPlan.tiers.vram.usedGb}/{state.hardware.active.vramGb}G
          </span>
          <span>
            <span className="dot ram" />
            RAM {currentPlan.tiers.ram.usedGb}/{state.hardware.active.ramGb}G
          </span>
          <span>
            <span className="dot ssd" />
            NVMe {state.hardware.active.freeDiskGb}G free
          </span>
        </div>
        <div className="status-group">
          <span>
            {state.network.tunnel?.status === "running"
              ? "Internet Tunnel: LIVE"
              : state.network.enabled
                ? "Host Mode: ON"
                : state.hardware.active.name}
          </span>
          <span>OpenAI + Anthropic API · :11435</span>
        </div>
      </footer>
    </div>
  );
}
