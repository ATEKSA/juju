import { useState } from "react";
import { Check, Cloud, Copy, Cpu, Flame, HardDrive, Layers, Network, Play, Zap } from "lucide-react";
import type { ClusterNode, KvQuant, PlanOptions, TierPlan } from "@simple/shared";
import type { Lang } from "../i18n";

interface Props {
  lang: Lang;
  plan: TierPlan;
  options: PlanOptions;
  clusterNodes: ClusterNode[];
  onOptionsChange: (patch: Partial<PlanOptions>) => void;
  onLaunch: () => void;
  onOpenConnect: () => void;
}

const CTX_CHOICES = [8192, 16384, 32768, 65536, 131072];

function pct(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.max(0, Math.min(100, (part / total) * 100));
}

export function TierVisualizer({
  lang,
  plan,
  options,
  clusterNodes,
  onOptionsChange,
  onLaunch,
  onOpenConnect
}: Props) {
  const [copied, setCopied] = useState(false);
  const en = lang === "en";

  const { vram, ram, ssd, speculative } = plan.tiers;
  const vramScale = Math.max(vram.totalGb, vram.usedGb + vram.reserveGb, 1);
  const ramScale = Math.max(ram.totalGb, ram.usedGb + ram.reserveGb, 1);
  const ssdScale = Math.max(ssd.freeDiskGb, ssd.modelDiskGb, 1);
  const activeClusterCount = clusterNodes.filter((n) => n.enabled).length;

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(plan.llamaServer.commandLine);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const bottleneckLabel = () => {
    if (plan.performance.bottleneck === "vram-bandwidth") return en ? "VRAM Bandwidth" : "Шина VRAM";
    if (plan.performance.bottleneck === "ram-bandwidth") return en ? "DDR RAM Bandwidth" : "Шина DDR RAM";
    if (plan.performance.bottleneck === "ssd-io") return en ? "NVMe DirectIO / I/O" : "Чтение NVMe SSD";
    return en ? "Memory Wall" : "Нехватка памяти";
  };

  const showUnlockCard =
    plan.fitVerdict === "oom" || plan.fitVerdict === "ssd-stream" || plan.fitVerdict === "extreme-stream";

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-header">
          <div>
            <h1 className="page-title">
              {en ? "4-Tier MoE Memory Architecture" : "4-уровневый планировщик MoE-памяти"}
            </h1>
            <p className="page-desc">
              {en
                ? `Stratifies dense attention, KV cache, and MoE experts across VRAM, RAM, NVMe DirectIO, and RPC Cluster nodes for ${plan.model.name}.`
                : `Распределяет плотные слои, KV-кэш и экспертов ${plan.model.name} между VRAM, RAM, NVMe DirectIO и узлами RPC-кластера.`}
            </p>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            {activeClusterCount > 0 && (
              <span className="pill ssd-stream">
                <Network size={12} /> +{activeClusterCount} RPC
              </span>
            )}
            <span className={`pill ${plan.fitVerdict}`}>{plan.fitLabel}</span>
            <button type="button" className="btn primary" onClick={onLaunch}>
              <Play size={13} />
              {en ? "Launch Plan" : "Запустить с планом"}
            </button>
          </div>
        </div>

        {/* Unlock Heavy Giant Models Card (Extreme DirectIO + Multi-PC Cluster + Cloud Bridge) */}
        {showUnlockCard && (
          <div className="panel featured">
            <div className="panel-head" style={{ marginBottom: 10 }}>
              <div>
                <h2 className="panel-title" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <Flame size={16} color="#c4b5fd" />
                  {en
                    ? `How to run ${plan.model.name} on this hardware`
                    : `Как запустить ${plan.model.name} даже на этом ПК`}
                </h2>
                <div className="panel-sub">
                  {en
                    ? "Choose one of 3 real execution modes: NVMe DirectIO streaming, Multi-PC RPC Cluster (combine VRAM+RAM with friends), or Cloud Turbo Bridge with your local agent."
                    : "Выбери один из 3 реальных способов: Экстрим NVMe DirectIO, Мульти-ПК RPC-кластер (сложить VRAM+RAM с другом) или Cloud Bridge с локальным агентом."}
                </div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <button
                type="button"
                className={`btn ${options.extremeStream ? "primary" : "accent"}`}
                onClick={() =>
                  onOptionsChange({
                    extremeStream: !options.extremeStream,
                    kvQuant: !options.extremeStream ? "q4_0" : "q8_0",
                    ctxSize: !options.extremeStream ? 16384 : 32768
                  })
                }
              >
                <Flame size={14} />
                {options.extremeStream
                  ? en
                    ? "Extreme DirectIO Active (--load-mode dio)"
                    : "Экстрим DirectIO активен (--load-mode dio)"
                  : en
                    ? "Unlock Extreme NVMe DirectIO"
                    : "Включить Экстрим NVMe DirectIO"}
              </button>
              <button type="button" className="btn" onClick={onOpenConnect}>
                <Network size={14} />
                {en ? "Add Friend PC (RPC Cluster)" : "Сложить VRAM+RAM с ПК друга (RPC)"}
              </button>
              <button type="button" className="btn" onClick={onOpenConnect}>
                <Cloud size={14} />
                {en ? "DeepSeek / OpenRouter Cloud (120+ tok/s)" : "DeepSeek / OpenRouter API (120+ tok/s)"}
              </button>
            </div>
          </div>
        )}

        {/* KPI Strip */}
        <div className="metrics-grid">
          <div className="metric-box">
            <div className="metric-label">{en ? "Estimated Generation" : "Оценка генерации"}</div>
            <div className="metric-val mono" style={{ color: "var(--tier-vram)" }}>
              ~{plan.performance.estDecodeTokPerSec} tok/s
            </div>
            <div className="metric-sub mono">
              Prefill ~{plan.performance.estPrefillTokPerSec} tok/s
            </div>
          </div>

          <div className="metric-box">
            <div className="metric-label">{en ? "Hot MoE Layers in GPU" : "Горячие MoE-слои в GPU"}</div>
            <div className="metric-val mono">
              {vram.totalMoELayers > 0 ? `${vram.hotExpertLayers} / ${vram.totalMoELayers}` : "Dense"}
            </div>
            <div className="metric-sub">
              {vram.totalMoELayers > 0
                ? en
                  ? `${plan.performance.hotExpertRatioPct}% experts cached in VRAM`
                  : `${plan.performance.hotExpertRatioPct}% экспертов в VRAM`
                : en
                  ? "Standard dense architecture"
                  : "Плотная архитектура"}
            </div>
          </div>

          <div className="metric-box">
            <div className="metric-label">{en ? "Bandwidth per Token" : "Чтение на 1 токен"}</div>
            <div className="metric-val mono">
              {plan.performance.activeReadVramMb +
                plan.performance.activeReadRamMb +
                plan.performance.activeReadSsdMb}{" "}
              {en ? "MB" : "МБ"}
            </div>
            <div className="metric-sub mono">
              V:{plan.performance.activeReadVramMb} · R:{plan.performance.activeReadRamMb} · S:
              {plan.performance.activeReadSsdMb}
            </div>
          </div>

          <div className="metric-box">
            <div className="metric-label">{en ? "Primary Bottleneck" : "Узкое место"}</div>
            <div className="metric-val" style={{ fontSize: 17, marginTop: 9 }}>
              {bottleneckLabel()}
            </div>
            <div className="metric-sub">{plan.hardware.gpuName}</div>
          </div>
        </div>

        {/* Sleek Precision Stratification Cross-Section */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">
                {en ? "Memory Stratification" : "Стратификация памяти"} · {plan.hardware.name}
              </h2>
              <div className="panel-sub">{plan.fitSummary}</div>
            </div>
            <div className="legend-row">
              <span className="legend-item">
                <span className="swatch" style={{ background: "#0ea5e9" }} />
                {en ? "Dense/Attn" : "Плотные/Attn"}
              </span>
              <span className="legend-item">
                <span className="swatch" style={{ background: "#7dd3fc" }} />
                KV
              </span>
              <span className="legend-item">
                <span className="swatch" style={{ background: "#22d3ee" }} />
                {en ? "Hot MoE" : "Горячие MoE"}
              </span>
              <span className="legend-item">
                <span className="swatch" style={{ background: "#f59e0b" }} />
                {en ? "Warm RAM MoE" : "Тёплые RAM MoE"}
              </span>
              <span className="legend-item">
                <span className="swatch" style={{ background: "#a78bfa" }} />
                NVMe / Engram
              </span>
            </div>
          </div>

          <div className="strata-map">
            {/* Tier 1: VRAM */}
            <div className="tier-row">
              <div className="tier-row-head">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                  <Layers size={14} color="var(--tier-vram)" />
                  <strong>{en ? "Tier 1 · GPU VRAM" : "Уровень 1 · VRAM (GPU)"}</strong>
                  <span style={{ color: "var(--ink-subtle)" }}>
                    {plan.hardware.vramBandwidthGbps} {en ? "GB/s" : "ГБ/с"}
                  </span>
                </span>
                <span className="mono">
                  {vram.usedGb} / {vram.totalGb} {en ? "GB" : "ГБ"} ({vram.utilizationPct}%)
                </span>
              </div>
              <div className="tier-track">
                {vram.denseSharedGb > 0 && (
                  <div
                    className="tier-seg vram-dense"
                    style={{ width: `${pct(vram.denseSharedGb, vramScale)}%` }}
                  />
                )}
                {vram.kvCacheGb > 0 && (
                  <div
                    className="tier-seg vram-kv"
                    style={{ width: `${pct(vram.kvCacheGb, vramScale)}%` }}
                  />
                )}
                {vram.hotExpertsGb > 0 && (
                  <div
                    className="tier-seg vram-hot"
                    style={{ width: `${pct(vram.hotExpertsGb, vramScale)}%` }}
                  />
                )}
                <div
                  className="tier-seg reserve"
                  style={{ width: `${pct(vram.reserveGb, vramScale)}%` }}
                />
              </div>
              <div className="tier-breakdown mono">
                <span>Attn/Dense: {vram.denseSharedGb}G</span>
                <span>KV ({options.kvQuant.toUpperCase()}): {vram.kvCacheGb}G</span>
                <span>Hot MoE: {vram.hotExpertsGb}G ({vram.hotExpertLayers}L)</span>
                <span>OS Reserve: {vram.reserveGb}G</span>
              </div>
            </div>

            {/* Tier 2: RAM */}
            <div className="tier-row">
              <div className="tier-row-head">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                  <Cpu size={14} color="var(--tier-ram)" />
                  <strong>{en ? "Tier 2 · System RAM + CPU" : "Уровень 2 · Системная RAM + CPU"}</strong>
                  <span style={{ color: "var(--ink-subtle)" }}>
                    {plan.hardware.ramBandwidthGbps} {en ? "GB/s" : "ГБ/с"} · {plan.hardware.cpuCores}{" "}
                    {en ? "cores" : "ядер"}
                  </span>
                </span>
                <span className="mono">
                  {ram.usedGb} / {ram.totalGb} {en ? "GB" : "ГБ"} ({ram.utilizationPct}%)
                </span>
              </div>
              <div className="tier-track">
                {ram.spilledDenseGb > 0 && (
                  <div
                    className="tier-seg ram-spill"
                    style={{ width: `${pct(ram.spilledDenseGb, ramScale)}%` }}
                  />
                )}
                {ram.warmExpertsGb > 0 && (
                  <div
                    className="tier-seg ram-warm"
                    style={{ width: `${pct(ram.warmExpertsGb, ramScale)}%` }}
                  />
                )}
                <div
                  className="tier-seg reserve"
                  style={{ width: `${pct(ram.reserveGb, ramScale)}%` }}
                />
              </div>
              <div className="tier-breakdown mono">
                {ram.spilledDenseGb > 0 && <span>Spilled Attn: {ram.spilledDenseGb}G</span>}
                <span>
                  Warm MoE: {ram.warmExpertsGb}G ({ram.warmExpertLayers}L)
                </span>
                <span>OS Reserve: {ram.reserveGb}G</span>
              </div>
            </div>

            {/* Tier 3: NVMe */}
            <div className="tier-row">
              <div className="tier-row-head">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                  <HardDrive size={14} color="var(--tier-ssd)" />
                  <strong>{en ? "Tier 3 · NVMe SSD" : "Уровень 3 · NVMe SSD"}</strong>
                  <span style={{ color: "var(--ink-subtle)" }}>
                    {options.extremeStream
                      ? "--load-mode dio (DirectIO)"
                      : ssd.mmapEnabled
                        ? "--load-mode mmap"
                        : "--load-mode auto"}
                  </span>
                </span>
                <span className="mono">
                  {en ? "File" : "Файл"} {ssd.modelDiskGb}G / {ssd.freeDiskGb}G {en ? "free" : "свободно"}
                </span>
              </div>
              <div className="tier-track">
                {ssd.coldExpertsGb > 0 && (
                  <div
                    className="tier-seg ssd-cold"
                    style={{ width: `${pct(ssd.coldExpertsGb, ssdScale)}%` }}
                  />
                )}
                {ssd.engramStreamGb > 0 && (
                  <div
                    className="tier-seg ssd-engram"
                    style={{ width: `${pct(ssd.engramStreamGb, ssdScale)}%` }}
                  />
                )}
              </div>
              <div className="tier-breakdown mono">
                {ssd.coldExpertsGb > 0 && <span>Cold MoE Stream: {ssd.coldExpertsGb}G</span>}
                {ssd.engramStreamGb > 0 && <span>Engram Tables: {ssd.engramStreamGb}G</span>}
                {ssd.coldExpertsGb === 0 && ssd.engramStreamGb === 0 && (
                  <span>
                    {en
                      ? "No disk weight streaming required — all weights stay in VRAM + RAM"
                      : "Стриминг весов с диска не нужен — модель полностью в VRAM + RAM"}
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Premium Tuning Controls (Segmented Controls + Custom Slider + Smooth Toggles) */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">{en ? "Layer & Performance Tuning" : "Тюнинг слоёв и ускорение"}</h2>
              <div className="panel-sub">
                {en ? "Adjustments recalculate llama-server flags live" : "Все изменения мгновенно пересчитывают флаги llama-server"}
              </div>
            </div>
          </div>

          <div className="controls-grid">
            <div className="field">
              <label>
                <span>{en ? "Context Window" : "Окно контекста"}</span>
                <span className="mono">{options.ctxSize.toLocaleString(en ? "en-US" : "ru-RU")} tok</span>
              </label>
              <div className="seg-group">
                {CTX_CHOICES.filter((c) => c <= plan.model.maxCtx).map((ctx) => (
                  <button
                    key={ctx}
                    type="button"
                    className={`seg-btn ${options.ctxSize === ctx ? "active" : ""}`}
                    onClick={() => onOptionsChange({ ctxSize: ctx })}
                  >
                    {ctx / 1024}K
                  </button>
                ))}
              </div>
            </div>

            <div className="field">
              <label>
                <span>{en ? "KV Cache Precision" : "Квантование KV-кэша"}</span>
                <span className="mono">{vram.kvCacheGb} GB</span>
              </label>
              <div className="seg-group">
                {(["f16", "q8_0", "q4_0"] as KvQuant[]).map((q) => (
                  <button
                    key={q}
                    type="button"
                    className={`seg-btn ${options.kvQuant === q ? "active" : ""}`}
                    onClick={() => onOptionsChange({ kvQuant: q })}
                  >
                    {q.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>

            <div className="field">
              <label>
                <span>{en ? "Hot MoE Layers in VRAM" : "Горячие MoE-слои в VRAM"}</span>
                <span className="mono">
                  {options.hotExpertLayersOverride === "auto"
                    ? `${en ? "Auto" : "Авто"} (${vram.hotExpertLayers})`
                    : `${vram.hotExpertLayers} / ${vram.totalMoELayers}`}
                </span>
              </label>
              <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                <input
                  className="range-slider"
                  type="range"
                  min={0}
                  max={Math.max(0, vram.totalMoELayers)}
                  value={vram.hotExpertLayers}
                  disabled={!plan.model.isMoE}
                  onChange={(e) =>
                    onOptionsChange({ hotExpertLayersOverride: Number(e.target.value) })
                  }
                />
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => onOptionsChange({ hotExpertLayersOverride: "auto" })}
                >
                  {en ? "Auto" : "Авто"}
                </button>
              </div>
            </div>

            <div className="field">
              <label>
                <span>{en ? "Memory Load Mode" : "Режим загрузки (--load-mode)"}</span>
                <span className="mono">{options.extremeStream ? "dio" : options.mmapPolicy}</span>
              </label>
              <div className="seg-group">
                {(["auto", "on", "off"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`seg-btn ${!options.extremeStream && options.mmapPolicy === mode ? "active" : ""}`}
                    onClick={() => onOptionsChange({ mmapPolicy: mode, extremeStream: false })}
                  >
                    {mode === "auto" ? (en ? "Auto" : "Авто") : mode === "on" ? "mmap" : "none"}
                  </button>
                ))}
                <button
                  type="button"
                  className={`seg-btn ${options.extremeStream ? "active" : ""}`}
                  onClick={() => onOptionsChange({ extremeStream: true, kvQuant: "q4_0" })}
                >
                  DirectIO
                </button>
              </div>
            </div>

            {/* Smooth Toggle Switches */}
            <div
              className="toggle-row"
              role="switch"
              aria-checked={options.turboMode}
              tabIndex={0}
              onClick={() => onOptionsChange({ turboMode: !options.turboMode })}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onOptionsChange({ turboMode: !options.turboMode });
                }
              }}
            >
              <div>
                <div style={{ fontWeight: 500, display: "flex", alignItems: "center", gap: 6 }}>
                  <Zap size={14} color="var(--tier-vram)" />
                  {en ? "Turbo Inference Mode" : "Режим Turbo-ускорения"}
                </div>
                <div className="mono" style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                  -np 1 --cache-reuse 256 --cont-batching
                </div>
              </div>
              <div className={`switch ${options.turboMode ? "on" : ""}`} />
            </div>

            <div
              className="toggle-row"
              role="switch"
              aria-checked={options.flashAttn}
              tabIndex={0}
              onClick={() => onOptionsChange({ flashAttn: !options.flashAttn })}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onOptionsChange({ flashAttn: !options.flashAttn });
                }
              }}
            >
              <div>
                <div style={{ fontWeight: 500 }}>Flash Attention (-fa on)</div>
                <div style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                  {en ? "Faster prefill & lower KV VRAM footprint" : "Ускоряет prefill и экономит VRAM"}
                </div>
              </div>
              <div className={`switch ${options.flashAttn ? "on" : ""}`} />
            </div>

            <div
              className="toggle-row"
              role="switch"
              aria-checked={options.extremeStream}
              tabIndex={0}
              onClick={() =>
                onOptionsChange({
                  extremeStream: !options.extremeStream,
                  kvQuant: !options.extremeStream ? "q4_0" : options.kvQuant
                })
              }
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onOptionsChange({ extremeStream: !options.extremeStream });
                }
              }}
            >
              <div>
                <div style={{ fontWeight: 500, display: "flex", alignItems: "center", gap: 6 }}>
                  <Flame size={14} color="var(--tier-ssd)" />
                  {en ? "Extreme NVMe DirectIO" : "Экстрим NVMe DirectIO"}
                </div>
                <div style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                  {en
                    ? "Run oversized models (125B–763B) directly off NVMe"
                    : "Запуск гигантских моделей (125B–763B) напрямую с NVMe"}
                </div>
              </div>
              <div className={`switch violet ${options.extremeStream ? "on" : ""}`} />
            </div>

            <div
              className="toggle-row"
              role="switch"
              aria-checked={options.useSpeculative}
              tabIndex={0}
              onClick={() => onOptionsChange({ useSpeculative: !options.useSpeculative })}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onOptionsChange({ useSpeculative: !options.useSpeculative });
                }
              }}
            >
              <div>
                <div style={{ fontWeight: 500 }}>
                  {en ? "Speculative Decoding / MTP" : "Speculative Decoding / MTP"}
                </div>
                <div style={{ fontSize: 11.5, color: "var(--ink-subtle)" }}>
                  {speculative.enabled
                    ? `~${speculative.estimatedSpeedup}x draft boost`
                    : en
                      ? "Draft model token acceleration"
                      : "Ускорение генерации через draft-модель"}
                </div>
              </div>
              <div className={`switch ${options.useSpeculative ? "on" : ""}`} />
            </div>
          </div>
        </div>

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

        {/* Command Output */}
        <div className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">
                {en ? "Generated llama-server Command" : "Сгенерированная команда llama-server"}
              </h2>
              <div className="panel-sub">
                {en
                  ? "Exact tensor override (-ot), load-mode, and cluster RPC arguments."
                  : "Автоматические правила -ot, load-mode и RPC-узлы кластера."}
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn sm" onClick={copyCommand}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {copied ? (en ? "Copied" : "Скопировано") : en ? "Copy" : "Копировать"}
              </button>
              <button type="button" className="btn sm primary" onClick={onLaunch}>
                <Play size={14} />
                {en ? "Launch" : "Запустить"}
              </button>
            </div>
          </div>
          <div className="cmd-block">{plan.llamaServer.commandLine}</div>
        </div>
      </div>
    </div>
  );
}
