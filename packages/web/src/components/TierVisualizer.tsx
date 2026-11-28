import { useState } from "react";
import { Copy, Check, Play, Cpu, HardDrive, Layers, Zap } from "lucide-react";
import type { KvQuant, ModelSpec, PlanOptions, TierPlan } from "@simple/shared";

interface Props {
  plan: TierPlan;
  models: ModelSpec[];
  options: PlanOptions;
  onModelChange: (modelId: string) => void;
  onOptionsChange: (patch: Partial<PlanOptions>) => void;
  onLaunch: () => void;
}

const CTX_CHOICES = [8192, 16384, 32768, 65536, 131072];

function pct(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.max(0, Math.min(100, (part / total) * 100));
}

export function TierVisualizer({
  plan,
  models,
  options,
  onModelChange,
  onOptionsChange,
  onLaunch
}: Props) {
  const [copied, setCopied] = useState(false);

  const { vram, ram, ssd, speculative } = plan.tiers;
  const vramScale = Math.max(vram.totalGb, vram.usedGb + vram.reserveGb, 1);
  const ramScale = Math.max(ram.totalGb, ram.usedGb + ram.reserveGb, 1);
  const ssdScale = Math.max(ssd.freeDiskGb, ssd.modelDiskGb, 1);

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(plan.llamaServer.commandLine);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-header">
          <div>
            <h1 className="page-title">4-уровневый планировщик MoE-памяти</h1>
            <p className="page-desc">
              Распределяет плотные слои, KV-кэш и экспертов между VRAM, RAM и NVMe SSD, собирая точные тензорные флаги для <span className="mono">llama-server</span>.
            </p>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <select
              className="select"
              value={plan.model.id}
              onChange={(e) => onModelChange(e.target.value)}
              aria-label="Выбор модели для планирования"
            >
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.source === "local-gguf" ? "[GGUF] " : ""}
                  {m.name}
                </option>
              ))}
            </select>
            <span className={`pill ${plan.fitVerdict}`}>{plan.fitLabel}</span>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="metrics-grid">
          <div className="metric-box">
            <div className="metric-label">Оценка генерации</div>
            <div className="metric-val mono" style={{ color: "var(--tier-vram)" }}>
              ~{plan.performance.estDecodeTokPerSec} tok/s
            </div>
            <div className="metric-sub mono">
              Prefill ~{plan.performance.estPrefillTokPerSec} tok/s
            </div>
          </div>

          <div className="metric-box">
            <div className="metric-label">Горячие MoE-слои в GPU</div>
            <div className="metric-val mono">
              {vram.totalMoELayers > 0
                ? `${vram.hotExpertLayers} / ${vram.totalMoELayers}`
                : "Dense"}
            </div>
            <div className="metric-sub">
              {vram.totalMoELayers > 0
                ? `${plan.performance.hotExpertRatioPct}% экспертов в VRAM`
                : "Без MoE-роутинга"}
            </div>
          </div>

          <div className="metric-box">
            <div className="metric-label">Чтение на 1 токен</div>
            <div className="metric-val mono">
              {plan.performance.activeReadVramMb + plan.performance.activeReadRamMb + plan.performance.activeReadSsdMb} МБ
            </div>
            <div className="metric-sub mono">
              V:{plan.performance.activeReadVramMb} · R:{plan.performance.activeReadRamMb} · S:{plan.performance.activeReadSsdMb}
            </div>
          </div>

          <div className="metric-box">
            <div className="metric-label">Узкое место</div>
            <div className="metric-val" style={{ fontSize: 16, marginTop: 8 }}>
              {plan.performance.bottleneck === "vram-bandwidth" && "Шина VRAM"}
              {plan.performance.bottleneck === "ram-bandwidth" && "Шина DDR RAM"}
              {plan.performance.bottleneck === "ssd-io" && "Случайное чтение NVMe"}
              {plan.performance.bottleneck === "oom" && "Нехватка памяти"}
            </div>
            <div className="metric-sub">{plan.hardware.gpuName}</div>
          </div>
        </div>

        {/* Signature Instrument: 4-Tier Stratification Cross-Section */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">Стратификация памяти · {plan.hardware.name}</h2>
              <div className="panel-sub">{plan.fitSummary}</div>
            </div>
            <div className="legend-row">
              <span className="legend-item">
                <span className="swatch" style={{ background: "#0284c7" }} /> Плотные/Attn
              </span>
              <span className="legend-item">
                <span className="swatch" style={{ background: "#0ea5e9" }} /> KV-кэш
              </span>
              <span className="legend-item">
                <span className="swatch" style={{ background: "#38bdf8" }} /> Горячие MoE
              </span>
              <span className="legend-item">
                <span className="swatch" style={{ background: "#e5a038" }} /> Тёплые MoE (RAM)
              </span>
              <span className="legend-item">
                <span className="swatch" style={{ background: "#8b7cf6" }} /> NVMe / Engram
              </span>
            </div>
          </div>

          <div className="strata-map">
            {/* Tier 1: VRAM */}
            <div className="tier-row">
              <div className="tier-row-head">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <Layers size={14} color="var(--tier-vram)" />
                  <strong>Уровень 1 · VRAM (GPU)</strong>
                  <span style={{ color: "var(--ink-subtle)" }}>
                    {plan.hardware.vramBandwidthGbps} ГБ/с
                  </span>
                </span>
                <span className="mono">
                  {vram.usedGb} / {vram.totalGb} ГБ ({vram.utilizationPct}%)
                </span>
              </div>
              <div className="tier-track" title={`VRAM: ${vram.usedGb} из ${vram.totalGb} ГБ`}>
                {vram.denseSharedGb > 0 && (
                  <div
                    className="tier-seg vram-dense"
                    style={{ width: `${pct(vram.denseSharedGb, vramScale)}%` }}
                  >
                    {vram.denseSharedGb >= 0.9 ? `${vram.denseSharedGb}Г` : ""}
                  </div>
                )}
                {vram.kvCacheGb > 0 && (
                  <div
                    className="tier-seg vram-kv"
                    style={{ width: `${pct(vram.kvCacheGb, vramScale)}%` }}
                  >
                    {vram.kvCacheGb >= 0.7 ? `KV ${vram.kvCacheGb}Г` : ""}
                  </div>
                )}
                {vram.hotExpertsGb > 0 && (
                  <div
                    className="tier-seg vram-hot"
                    style={{ width: `${pct(vram.hotExpertsGb, vramScale)}%` }}
                  >
                    {vram.hotExpertsGb >= 1.0 ? `MoE ${vram.hotExpertsGb}Г` : ""}
                  </div>
                )}
                <div
                  className="tier-seg reserve"
                  style={{
                    width: `${pct(vram.reserveGb, vramScale)}%`,
                    marginLeft: "auto"
                  }}
                >
                  ОС
                </div>
              </div>
            </div>

            {/* Tier 2: System RAM */}
            <div className="tier-row">
              <div className="tier-row-head">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <Cpu size={14} color="var(--tier-ram)" />
                  <strong>Уровень 2 · Системная RAM + CPU</strong>
                  <span style={{ color: "var(--ink-subtle)" }}>
                    {plan.hardware.ramBandwidthGbps} ГБ/с · {plan.hardware.cpuCores} ядер
                  </span>
                </span>
                <span className="mono">
                  {ram.usedGb} / {ram.totalGb} ГБ ({ram.utilizationPct}%)
                </span>
              </div>
              <div className="tier-track">
                {ram.spilledDenseGb > 0 && (
                  <div
                    className="tier-seg ram-spill"
                    style={{ width: `${pct(ram.spilledDenseGb, ramScale)}%` }}
                  >
                    Attn {ram.spilledDenseGb}Г
                  </div>
                )}
                {ram.warmExpertsGb > 0 && (
                  <div
                    className="tier-seg ram-warm"
                    style={{ width: `${pct(ram.warmExpertsGb, ramScale)}%` }}
                  >
                    {ram.warmExpertsGb >= 1.5
                      ? `${ram.warmExpertLayers} MoE-слоёв (${ram.warmExpertsGb}Г)`
                      : ""}
                  </div>
                )}
                <div
                  className="tier-seg reserve"
                  style={{
                    width: `${pct(ram.reserveGb, ramScale)}%`,
                    marginLeft: "auto"
                  }}
                >
                  Windows
                </div>
              </div>
            </div>

            {/* Tier 3: NVMe SSD */}
            <div className="tier-row">
              <div className="tier-row-head">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <HardDrive size={14} color="var(--tier-ssd)" />
                  <strong>Уровень 3 · NVMe SSD (холодный / mmap)</strong>
                  <span style={{ color: "var(--ink-subtle)" }}>
                    {ssd.mmapEnabled ? "--load-mode mmap" : "--load-mode auto (веса в VRAM/RAM)"}
                  </span>
                </span>
                <span className="mono">
                  Файл {ssd.modelDiskGb} ГБ / свободно {ssd.freeDiskGb} ГБ
                </span>
              </div>
              <div className="tier-track">
                {ssd.coldExpertsGb > 0 && (
                  <div
                    className="tier-seg ssd-cold"
                    style={{ width: `${pct(ssd.coldExpertsGb, ssdScale)}%` }}
                  >
                    Своп MoE {ssd.coldExpertsGb}Г
                  </div>
                )}
                {ssd.engramStreamGb > 0 && (
                  <div
                    className="tier-seg ssd-engram"
                    style={{ width: `${pct(ssd.engramStreamGb, ssdScale)}%` }}
                  >
                    Engram {ssd.engramStreamGb}Г
                  </div>
                )}
                {ssd.coldExpertsGb === 0 && ssd.engramStreamGb === 0 && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      paddingLeft: 10,
                      fontSize: 12,
                      color: "var(--ink-subtle)"
                    }}
                  >
                    Стриминг весов с диска не требуется — все веса помещаются в VRAM + RAM
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Tuning Controls */}
        <div className="panel">
          <div className="panel-head">
            <h2 className="panel-title">Тюнинг слоёв и контекста</h2>
            <span className="panel-sub">Изменения пересчитывают флаги мгновенно</span>
          </div>

          <div className="controls-grid">
            <div className="field">
              <label>
                <span>Окно контекста</span>
                <span className="mono">{options.ctxSize.toLocaleString("ru-RU")} tok</span>
              </label>
              <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                {CTX_CHOICES.filter((c) => c <= plan.model.maxCtx).map((ctx) => (
                  <button
                    key={ctx}
                    type="button"
                    className={`btn sm ${options.ctxSize === ctx ? "primary" : ""}`}
                    onClick={() => onOptionsChange({ ctxSize: ctx })}
                  >
                    {ctx / 1024}K
                  </button>
                ))}
              </div>
            </div>

            <div className="field">
              <label>
                <span>Квантование KV-кэша</span>
                <span className="mono">{vram.kvCacheGb} ГБ</span>
              </label>
              <div style={{ display: "flex", gap: 6 }}>
                {(["f16", "q8_0", "q4_0"] as KvQuant[]).map((q) => (
                  <button
                    key={q}
                    type="button"
                    className={`btn sm ${options.kvQuant === q ? "primary" : ""}`}
                    onClick={() => onOptionsChange({ kvQuant: q })}
                  >
                    {q.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>

            <div className="field">
              <label>
                <span>Горячие MoE-слои в VRAM</span>
                <span className="mono">
                  {options.hotExpertLayersOverride === "auto"
                    ? `Авто (${vram.hotExpertLayers})`
                    : `${vram.hotExpertLayers} / ${vram.totalMoELayers}`}
                </span>
              </label>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0, vram.totalMoELayers)}
                  value={vram.hotExpertLayers}
                  disabled={!plan.model.isMoE}
                  onChange={(e) =>
                    onOptionsChange({ hotExpertLayersOverride: Number(e.target.value) })
                  }
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => onOptionsChange({ hotExpertLayersOverride: "auto" })}
                >
                  Авто
                </button>
              </div>
            </div>

            <div className="field">
              <label>
                <span>Flash Attention + Turbo (-np 1 --cache-reuse)</span>
                <span className="mono">{options.turboMode ? "TURBO" : "STD"}</span>
              </label>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className={`btn sm ${options.flashAttn ? "primary" : ""}`}
                  onClick={() => onOptionsChange({ flashAttn: !options.flashAttn })}
                >
                  FA: {options.flashAttn ? "ON" : "OFF"}
                </button>
                <button
                  type="button"
                  className={`btn sm ${options.turboMode ? "primary" : ""}`}
                  onClick={() => onOptionsChange({ turboMode: !options.turboMode })}
                >
                  <Zap size={12} /> Turbo: {options.turboMode ? "ON" : "OFF"}
                </button>
              </div>
            </div>

            <div className="field">
              <label>
                <span>Уровень 4 · Speculative / MTP</span>
                <span className="mono">{speculative.enabled ? `~${speculative.estimatedSpeedup}x` : "Выкл"}</span>
              </label>
              <button
                type="button"
                className={`btn sm ${options.useSpeculative ? "primary" : ""}`}
                onClick={() => onOptionsChange({ useSpeculative: !options.useSpeculative })}
              >
                <Zap size={13} />
                {options.useSpeculative ? "Draft-ускорение активно" : "Включить Speculative"}
              </button>
            </div>

            <div className="field">
              <label>
                <span>Политика --mmap (SSD)</span>
                <span className="mono">{options.mmapPolicy}</span>
              </label>
              <div style={{ display: "flex", gap: 6 }}>
                {(["auto", "on", "off"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`btn sm ${options.mmapPolicy === mode ? "primary" : ""}`}
                    onClick={() => onOptionsChange({ mmapPolicy: mode })}
                  >
                    {mode === "auto" ? "Авто" : mode === "on" ? "mmap" : "no-mmap"}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Warnings & Recommendations */}
        {(plan.warnings.length > 0 || plan.recommendations.length > 0) && (
          <div className="alert-list">
            {plan.warnings.map((w, i) => (
              <div key={`w-${i}`} className={`alert-item ${plan.fitVerdict === "oom" ? "err" : ""}`}>
                {w}
              </div>
            ))}
            {plan.recommendations.map((r, i) => (
              <div key={`r-${i}`} className="alert-item tip">
                {r}
              </div>
            ))}
          </div>
        )}

        {/* Exact Generated llama-server Command */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">Сгенерированная команда запуска llama-server</h2>
              <div className="panel-sub">
                Автоматические regex-правила <span className="mono">-ot</span> выносят холодные MoE-слои в RAM/CPU, оставляя attention и горячие эксперты в GPU.
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn sm" onClick={copyCommand}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {copied ? "Скопировано" : "Копировать"}
              </button>
              <button type="button" className="btn sm primary" onClick={onLaunch}>
                <Play size={14} />
                Запустить с этим планом
              </button>
            </div>
          </div>
          <div className="cmd-block">{plan.llamaServer.commandLine}</div>
        </div>
      </div>
    </div>
  );
}
