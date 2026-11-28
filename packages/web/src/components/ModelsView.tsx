import { useRef, useState } from "react";
import {
  CheckCircle2,
  Download,
  FolderPlus,
  FolderSearch,
  HardDrive,
  Play,
  Search,
  SlidersHorizontal,
  Trash2,
  Upload
} from "lucide-react";
import {
  planModelTiers,
  type EngineRuntimeState,
  type GgufInspectionResult,
  type HardwareProfile,
  type ModelSpec
} from "@simple/shared";
import { api, type HfRepoFile, type ModelDirEntry } from "../api";
import { tr, type Lang } from "../i18n";

interface Props {
  lang: Lang;
  hardware: HardwareProfile;
  detectedHardware: HardwareProfile;
  presets: HardwareProfile[];
  models: ModelSpec[];
  modelDirs: ModelDirEntry[];
  activeModelId: string;
  modelsDir: string;
  engine: EngineRuntimeState;
  onSelectHardware: (presetId: string | null, custom?: Partial<HardwareProfile>) => Promise<void>;
  onOpenPlanner: (modelId: string) => void;
  onModelsUpdated: (models: ModelSpec[], activeId?: string, modelDirs?: ModelDirEntry[]) => void;
  onInstallRuntime: (backend: "vulkan" | "cuda" | "cpu") => void;
  onDownloadModel: (params: { modelId?: string; hfRepo?: string; ggufHint?: string; directUrl?: string; label?: string }) => void;
  onLaunchModel: (modelId: string) => void;
}

export function ModelsView({
  lang,
  hardware,
  detectedHardware,
  presets,
  models,
  modelDirs,
  activeModelId,
  modelsDir,
  engine,
  onSelectHardware,
  onOpenPlanner,
  onModelsUpdated,
  onInstallRuntime,
  onDownloadModel,
  onLaunchModel
}: Props) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [inspectResult, setInspectResult] = useState<GgufInspectionResult | null>(null);
  const [inspectErr, setInspectErr] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [newDirPath, setNewDirPath] = useState("");
  const [dirErr, setDirErr] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [category, setCategory] = useState<"all" | "downloaded" | "fast" | "coding" | "moe">("all");

  const [hfRepoInput, setHfRepoInput] = useState("unsloth/Qwen3-4B-GGUF");
  const [hfFiles, setHfFiles] = useState<HfRepoFile[]>([]);
  const [hfLoading, setHfLoading] = useState(false);
  const [hfErr, setHfErr] = useState<string | null>(null);

  const [customVram, setCustomVram] = useState(String(hardware.vramGb));
  const [customRam, setCustomRam] = useState(String(hardware.ramGb));
  const [customDisk, setCustomDisk] = useState(String(hardware.freeDiskGb));

  const handleFile = async (file: File) => {
    setInspectErr(null);
    try {
      const res = await api.inspectGgufFile(file);
      setInspectResult(res.inspection);
      const updated = [res.inspection.spec, ...models.filter((m) => m.id !== res.inspection.spec.id)];
      onModelsUpdated(updated, res.inspection.spec.id);
    } catch (err) {
      setInspectErr((err as Error).message);
    }
  };

  const handleScan = async () => {
    setScanning(true);
    try {
      const res = await api.scanModels();
      onModelsUpdated(res.all, undefined, res.modelDirs);
    } finally {
      setScanning(false);
    }
  };

  const handleAddDir = async () => {
    if (!newDirPath.trim()) return;
    setDirErr(null);
    try {
      const res = await api.addModelDir(newDirPath.trim());
      setNewDirPath("");
      onModelsUpdated(res.all, undefined, res.modelDirs);
    } catch (err) {
      setDirErr((err as Error).message);
    }
  };

  const handleRemoveDir = async (dirPath: string) => {
    const res = await api.removeModelDir(dirPath);
    onModelsUpdated(res.all, undefined, res.modelDirs);
  };

  const handleBrowseHf = async () => {
    if (!hfRepoInput.trim()) return;
    setHfLoading(true);
    setHfErr(null);
    try {
      const res = await api.listHfFiles(hfRepoInput.trim());
      setHfFiles(res.files);
      if (res.files.length === 0) setHfErr("В этом репозитории не найдено .gguf файлов.");
    } catch (err) {
      setHfErr((err as Error).message);
    } finally {
      setHfLoading(false);
    }
  };

  const filteredModels = models.filter((m) => {
    if (category === "downloaded" && !m.localPath) return false;
    if (category === "fast" && m.fileSizeGb > 5.2) return false;
    if (category === "coding" && !/coder|qwen3|inkling|gpt-oss/i.test(`${m.name} ${m.notes}`)) return false;
    if (category === "moe" && !m.isMoE) return false;
    if (searchTerm.trim()) {
      const q = searchTerm.toLowerCase();
      return (
        m.name.toLowerCase().includes(q) ||
        m.family.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q) ||
        m.notes.toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-header">
          <div>
            <h1 className="page-title">{tr(lang, "modelsTitle")}</h1>
            <p className="page-desc">{tr(lang, "modelsDesc")}</p>
          </div>
          <button type="button" className="btn" onClick={() => void handleScan()} disabled={scanning}>
            <FolderSearch size={14} />
            {scanning ? tr(lang, "scanning") : tr(lang, "scanFolders")}
          </button>
        </div>

        {/* Auto-Discovered Model Folders (SiMplE + LM Studio + Custom) */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">Папки с локальными моделями (SiMplE + LM Studio)</h2>
              <div className="panel-sub">
                Модели из LM Studio подхватываются автоматически (включая вложенные папки и многотомные .gguf). Можно добавить любую свою папку.
              </div>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 10 }}>
            {modelDirs.map((d) => (
              <div
                key={d.path}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  padding: "6px 10px",
                  background: "var(--bg-well)",
                  border: "1px solid var(--border)",
                  borderRadius: "var(--radius-sm)",
                  fontSize: 12.5
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <span className={`pill ${d.exists ? "optimal" : ""}`}>{d.source}</span>
                  <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {d.path}
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ color: d.exists ? "var(--status-ok)" : "var(--ink-subtle)", fontSize: 12 }}>
                    {d.exists ? "активна" : "не найдена"}
                  </span>
                  {d.removable && (
                    <button
                      type="button"
                      className="btn sm danger"
                      onClick={() => void handleRemoveDir(d.path)}
                      title="Удалить папку из сканирования"
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input
              className="input mono"
              style={{ flex: 1, minWidth: 260 }}
              value={newDirPath}
              onChange={(e) => setNewDirPath(e.target.value)}
              placeholder="Например: D:\LMStudio\models или C:\Users\...\models"
            />
            <button type="button" className="btn" onClick={() => void handleAddDir()}>
              <FolderPlus size={14} />
              Добавить папку
            </button>
          </div>
          {dirErr && (
            <div className="alert-item err" style={{ marginTop: 8 }}>
              {dirErr}
            </div>
          )}
        </div>

        {/* 1-Click llama.cpp Runtime Installer */}
        <div className="panel">
          <div className="panel-head" style={{ marginBottom: 4 }}>
            <div>
              <h2 className="panel-title" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                {engine.llamaFound && <CheckCircle2 size={15} color="var(--status-ok)" />}
                Движок llama-server (локальный C++/GPU инференс)
              </h2>
              <div className="panel-sub mono">
                {engine.llamaFound
                  ? `Установлен: ${engine.llamaBinaryPath}`
                  : `Не установлен · Папка моделей: ${modelsDir}`}
              </div>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn sm primary"
                onClick={() => onInstallRuntime("vulkan")}
              >
                <Download size={13} /> Установить Vulkan (универсальный GPU)
              </button>
              <button type="button" className="btn sm" onClick={() => onInstallRuntime("cuda")}>
                <Download size={13} /> Установить CUDA + DLL (NVIDIA)
              </button>
              <button type="button" className="btn sm" onClick={() => onInstallRuntime("cpu")}>
                <HardDrive size={13} /> Только CPU
              </button>
            </div>
          </div>
        </div>

        {/* Model Filter & Search Bar */}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <input
            className="input"
            style={{ flex: 1, minWidth: 220 }}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder={tr(lang, "searchModels")}
          />
          {(
            [
              ["all", tr(lang, "filterAll")],
              ["downloaded", tr(lang, "filterDownloaded")],
              ["fast", tr(lang, "filterFast")],
              ["coding", tr(lang, "filterCoding")],
              ["moe", tr(lang, "filterMoe")]
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`btn sm ${category === id ? "primary" : ""}`}
              onClick={() => setCategory(id)}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Model Compatibility Matrix with 1-Click Download & Launch */}
        <div className="panel" style={{ padding: 0, overflowX: "auto" }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>{lang === "en" ? "Model" : "Модель"}</th>
                <th>{lang === "en" ? "Params" : "Параметры"}</th>
                <th>{lang === "en" ? "Size / Quant" : "Размер / Квант"}</th>
                <th>{lang === "en" ? "Hardware Fit" : "Вердикт под твой ПК"}</th>
                <th>{lang === "en" ? "Speed" : "Скорость"}</th>
                <th style={{ textAlign: "right" }}>{lang === "en" ? "Action" : "Действие"}</th>
              </tr>
            </thead>
            <tbody>
              {filteredModels.map((m) => {
                const plan = planModelTiers(m, hardware, { lang });
                const isSelected = m.id === activeModelId;
                const isDownloaded = Boolean(m.localPath);
                return (
                  <tr key={m.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>
                        {m.name}
                        {m.provider === "LM Studio" && (
                          <span className="pill ssd-stream" style={{ marginLeft: 8 }}>
                            LM Studio
                          </span>
                        )}
                        {isDownloaded && m.provider !== "LM Studio" && (
                          <span className="pill optimal" style={{ marginLeft: 8 }}>
                            Скачано
                          </span>
                        )}
                        {isSelected && (
                          <span className="pill good" style={{ marginLeft: 6 }}>
                            Выбрана
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 2 }}>
                        {m.notes}
                      </div>
                    </td>
                    <td className="mono">
                      <div>{m.totalParamsB}B</div>
                      <div style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                        {m.isMoE ? `${m.activeParamsB}B актив.` : "Dense"}
                      </div>
                    </td>
                    <td className="mono">
                      <div>{m.fileSizeGb} ГБ</div>
                      <div style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>{m.quant}</div>
                    </td>
                    <td>
                      <span className={`pill ${plan.fitVerdict}`}>{plan.fitLabel}</span>
                      <div className="mono" style={{ fontSize: 11.5, color: "var(--ink-subtle)", marginTop: 4 }}>
                        V:{plan.tiers.vram.usedGb}Г · R:{plan.tiers.ram.usedGb}Г
                      </div>
                    </td>
                    <td
                      className="mono"
                      style={{
                        color: plan.fitVerdict === "oom" ? "var(--status-err)" : "var(--tier-vram)"
                      }}
                    >
                      ~{plan.performance.estDecodeTokPerSec} tok/s
                    </td>
                    <td style={{ textAlign: "right" }}>
                      <div style={{ display: "inline-flex", gap: 6 }}>
                        {isDownloaded ? (
                          <button
                            type="button"
                            className="btn sm primary"
                            onClick={() => onLaunchModel(m.id)}
                          >
                            <Play size={12} /> Запустить
                          </button>
                        ) : (
                          m.hfRepo && (
                            <button
                              type="button"
                              className="btn sm primary"
                              onClick={() => onDownloadModel({ modelId: m.id })}
                            >
                              <Download size={12} /> Скачать
                            </button>
                          )
                        )}
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => onOpenPlanner(m.id)}
                        >
                          Слои
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Custom Hugging Face Repo Downloader */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">Скачать любой .gguf с Hugging Face</h2>
              <div className="panel-sub">
                Вставь имя репозитория (например <span className="mono">unsloth/Qwen3-30B-A3B-GGUF</span> или <span className="mono">bartowski/...</span>), выбери квант и скачай прямо в папку <span className="mono">models/</span>.
              </div>
            </div>
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input
              className="input mono"
              style={{ flex: 1, minWidth: 260 }}
              value={hfRepoInput}
              onChange={(e) => setHfRepoInput(e.target.value)}
              placeholder="unsloth/Qwen3-4B-GGUF"
            />
            <button
              type="button"
              className="btn primary"
              disabled={hfLoading}
              onClick={() => void handleBrowseHf()}
            >
              <Search size={14} />
              {hfLoading ? "Ищу файлы..." : "Показать .gguf файлы"}
            </button>
          </div>

          {hfErr && (
            <div className="alert-item err" style={{ marginTop: 10 }}>
              {hfErr}
            </div>
          )}

          {hfFiles.length > 0 && (
            <div style={{ marginTop: 12, maxHeight: 240, overflowY: "auto" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Файл в репозитории</th>
                    <th>Размер</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {hfFiles.map((f) => (
                    <tr key={f.path}>
                      <td className="mono">{f.path}</td>
                      <td className="mono">{(f.size / 1e9).toFixed(2)} ГБ</td>
                      <td style={{ textAlign: "right" }}>
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() =>
                            onDownloadModel({
                              directUrl: f.downloadUrl,
                              ggufHint: f.path.split("/").pop(),
                              label: f.path.split("/").pop()
                            })
                          }
                        >
                          <Download size={12} /> Скачать
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Hardware Profile Picker */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">Профиль оборудования для расчётов</h2>
              <div className="panel-sub">{hardware.notes || hardware.cpuName}</div>
            </div>
            <select
              className="select"
              value={hardware.id}
              onChange={(e) => {
                const id = e.target.value;
                void onSelectHardware(id === "detected-local" ? null : id);
              }}
            >
              <option value="detected-local">Автоопределение ({detectedHardware.ramGb} ГБ RAM)</option>
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div className="field" style={{ width: 130 }}>
              <label>VRAM (ГБ)</label>
              <input
                className="input mono"
                type="number"
                min={0}
                max={256}
                step={1}
                value={customVram}
                onChange={(e) => setCustomVram(e.target.value)}
              />
            </div>
            <div className="field" style={{ width: 130 }}>
              <label>RAM (ГБ)</label>
              <input
                className="input mono"
                type="number"
                min={4}
                max={1024}
                step={4}
                value={customRam}
                onChange={(e) => setCustomRam(e.target.value)}
              />
            </div>
            <div className="field" style={{ width: 150 }}>
              <label>Свободный NVMe (ГБ)</label>
              <input
                className="input mono"
                type="number"
                min={10}
                max={16000}
                step={10}
                value={customDisk}
                onChange={(e) => setCustomDisk(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="btn"
              onClick={() =>
                void onSelectHardware(null, {
                  name: `Свой ПК · ${customVram} ГБ VRAM + ${customRam} ГБ RAM`,
                  vramGb: Number(customVram) || 8,
                  ramGb: Number(customRam) || 32,
                  freeDiskGb: Number(customDisk) || 350
                })
              }
            >
              <SlidersHorizontal size={14} />
              Применить вручную
            </button>
          </div>
        </div>

        {/* Drag-and-Drop Binary GGUF Inspector */}
        <div
          className={`dropzone ${dragOver ? "over" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            const f = e.dataTransfer.files[0];
            if (f) void handleFile(f);
          }}
          onClick={() => fileInputRef.current?.click()}
        >
          <div>
            <div style={{ fontWeight: 600, display: "flex", alignItems: "center", gap: 8 }}>
              <Upload size={15} color="var(--tier-vram)" />
              Инспектор бинарного заголовка GGUF (перетащи любой .gguf)
            </div>
            <div style={{ color: "var(--ink-muted)", fontSize: 12.5, marginTop: 3 }}>
              Читает только первые 16 МБ файла (даже для 250 ГБ модели) и сразу строит оптимальный 4-уровневый план.
            </div>
          </div>
          <button type="button" className="btn sm">
            Выбрать .gguf
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".gguf"
            style={{ display: "none" }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFile(f);
            }}
          />
        </div>

        {inspectErr && <div className="alert-item err">{inspectErr}</div>}

        {inspectResult && (
          <div className="panel">
            <div className="panel-head">
              <div>
                <h2 className="panel-title">Разобран GGUF: {inspectResult.modelName}</h2>
                <div className="panel-sub mono">
                  v{inspectResult.version} · {inspectResult.architecture} · {inspectResult.quantLabel} · {inspectResult.blockCount} слоёв ·{" "}
                  {inspectResult.isMoE
                    ? `MoE ${inspectResult.expertCount} экспертов (${inspectResult.expertUsedCount} активных)`
                    : "Dense"}
                </div>
              </div>
              <button
                type="button"
                className="btn sm primary"
                onClick={() => onOpenPlanner(inspectResult.spec.id)}
              >
                Открыть в планировщике
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
