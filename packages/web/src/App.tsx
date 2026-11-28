import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  Box,
  Layers,
  MessageSquareCode,
  Play,
  Plug,
  Square
} from "lucide-react";
import {
  DEFAULT_PLAN_OPTIONS,
  planModelTiers,
  type DownloadTaskState,
  type EngineRuntimeState,
  type HardwareProfile,
  type ModelSpec,
  type PlanOptions,
  type TelemetrySnapshot
} from "@simple/shared";
import { api, type AppStateResponse } from "./api";
import { StudioView } from "./components/StudioView";
import { ModelsView } from "./components/ModelsView";
import { TierVisualizer } from "./components/TierVisualizer";
import { MonitorView } from "./components/MonitorView";
import { ConnectView } from "./components/ConnectView";
import { DownloadTray } from "./components/DownloadTray";

type ViewId = "studio" | "tierer" | "models" | "monitor" | "connect";

export function App() {
  const [view, setView] = useState<ViewId>("studio");
  const [bootErr, setBootErr] = useState<string | null>(null);
  const [state, setState] = useState<AppStateResponse | null>(null);
  const [activeModelId, setActiveModelId] = useState<string>("qwen3-4b-q4");
  const [planOptions, setPlanOptions] = useState<PlanOptions>({ ...DEFAULT_PLAN_OPTIONS });
  const [telemetry, setTelemetry] = useState<TelemetrySnapshot | null>(null);
  const [logs, setLogs] = useState<Array<{ t: number; level: string; message: string }>>([]);
  const [downloads, setDownloads] = useState<DownloadTaskState[]>([]);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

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
    return planModelTiers(activeModel, state.hardware.active, planOptions);
  }, [state, activeModel, planOptions]);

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
      setActionMsg(`Загружаю ${res.plan.model.name} в llama-server...`);
      setTimeout(() => setActionMsg(null), 4000);
    }
  };

  const handleInstallRuntime = async (backend: "vulkan" | "cuda" | "cpu") => {
    try {
      const res = await api.installRuntime(backend);
      setDownloads((prev) => [res.task, ...prev.filter((d) => d.id !== res.task.id)]);
    } catch (err) {
      setActionMsg(`Ошибка установки llama.cpp: ${(err as Error).message}`);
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
      setActionMsg(`Ошибка скачивания модели: ${(err as Error).message}`);
    }
  };

  const handleCancelDownload = async (id: string) => {
    await api.cancelDownload(id);
  };

  const handleStopEngine = async () => {
    const res = await api.stopEngine();
    setState((prev) => (prev ? { ...prev, engine: res.engine } : prev));
  };

  const handleEngineUpdated = (engine: EngineRuntimeState) => {
    setState((prev) => (prev ? { ...prev, engine } : prev));
  };

  if (bootErr) {
    return (
      <div style={{ padding: 32, maxWidth: 560, margin: "0 auto" }}>
        <h1 className="page-title">Не удалось подключиться к серверу SiMplE</h1>
        <p className="page-desc" style={{ marginTop: 8 }}>
          {bootErr}. Запустите <span className="mono">SiMplE.exe</span> или{" "}
          <span className="mono">pnpm start</span>.
        </p>
      </div>
    );
  }

  if (!state || !currentPlan || !telemetry) {
    return (
      <div style={{ padding: 32, color: "var(--ink-muted)" }}>
        Инициализация SiMplE Local MoE Studio...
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
          <select
            className="select"
            style={{ maxWidth: 320 }}
            value={activeModelId}
            onChange={(e) => handleModelChange(e.target.value)}
            aria-label="Активная модель"
          >
            {state.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.provider === "LM Studio" ? "[LM Studio] " : m.localPath ? "[Скачано] " : ""}
                {m.name}
              </option>
            ))}
          </select>

          <span className={`pill ${currentPlan.fitVerdict}`}>{currentPlan.fitLabel}</span>

          <span className="pill mono" title="Оценка скорости генерации на активном железе">
            ~{currentPlan.performance.estDecodeTokPerSec} tok/s
          </span>
        </div>

        <div className="rail-right">
          {engine.status === "running" || engine.status === "starting" ? (
            <button type="button" className="btn sm danger" onClick={() => void handleStopEngine()}>
              <Square size={12} />
              Остановить
            </button>
          ) : (
            <button
              type="button"
              className="btn sm primary"
              onClick={() => void handleLaunchEngine()}
            >
              <Play size={12} />
              Запустить модель
            </button>
          )}
        </div>
      </header>

      <div className="app-body">
        <nav className="nav-rail" aria-label="Навигация">
          <button
            type="button"
            className={`nav-btn ${view === "studio" ? "active" : ""}`}
            onClick={() => setView("studio")}
            title="Студия: чат, агент и Live Preview"
          >
            <MessageSquareCode size={18} />
            <span className="nav-label">Чат</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${view === "tierer" ? "active" : ""}`}
            onClick={() => setView("tierer")}
            title="4-уровневый планировщик VRAM / RAM / NVMe"
          >
            <Layers size={18} />
            <span className="nav-label">Слои</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${view === "models" ? "active" : ""}`}
            onClick={() => setView("models")}
            title="Модели, загрузчик и железо"
          >
            <Box size={18} />
            <span className="nav-label">Модели</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${view === "monitor" ? "active" : ""}`}
            onClick={() => setView("monitor")}
            title="Телеметрия GPU/RAM и логи"
          >
            <Activity size={18} />
            <span className="nav-label">Монитор</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${view === "connect" ? "active" : ""}`}
            onClick={() => setView("connect")}
            title="Подключение OpenAI/Anthropic API и Ollama"
          >
            <Plug size={18} />
            <span className="nav-label">API</span>
          </button>
        </nav>

        <main className="main-stage">
          <DownloadTray tasks={downloads} onCancel={(id) => void handleCancelDownload(id)} />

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
                Скрыть
              </button>
            </div>
          )}

          {view === "studio" && (
            <StudioView
              activeModelId={activeModelId}
              models={state.models}
              engine={engine}
              onInstallRuntime={(b) => void handleInstallRuntime(b)}
              onDownloadModel={(id) => void handleDownloadModel({ modelId: id })}
              onLaunchModel={(id) => void handleLaunchEngine(id)}
              onOpenTab={(t) => setView(t)}
            />
          )}

          {view === "tierer" && (
            <TierVisualizer
              plan={currentPlan}
              models={state.models}
              options={planOptions}
              onModelChange={handleModelChange}
              onOptionsChange={handleOptionsChange}
              onLaunch={() => void handleLaunchEngine()}
            />
          )}

          {view === "models" && (
            <ModelsView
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

          {view === "monitor" && <MonitorView telemetry={telemetry} logs={logs} />}

          {view === "connect" && (
            <ConnectView
              activeModelId={activeModelId}
              engine={engine}
              onEngineUpdated={handleEngineUpdated}
            />
          )}
        </main>
      </div>

      <footer className="status-bar mono">
        <div className="status-group">
          <span>
            <span className={`dot ${statusDot}`} />
            {engine.status === "running" && `Запущен (${engine.mode})`}
            {engine.status === "starting" && "Загрузка весов..."}
            {engine.status === "stopped" && "Движок остановлен"}
            {engine.status === "error" && "Требуется настройка"}
          </span>
          <span>
            <span className="dot vram" />
            VRAM {currentPlan.tiers.vram.usedGb}/{state.hardware.active.vramGb}Г
          </span>
          <span>
            <span className="dot ram" />
            RAM {currentPlan.tiers.ram.usedGb}/{state.hardware.active.ramGb}Г
          </span>
          <span>
            <span className="dot ssd" />
            NVMe {state.hardware.active.freeDiskGb}Г свободно
          </span>
        </div>
        <div className="status-group">
          <span>{state.hardware.active.name}</span>
          <span>OpenAI + Anthropic API · :11435</span>
        </div>
      </footer>
    </div>
  );
}
