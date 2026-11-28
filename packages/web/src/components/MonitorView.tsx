import { Activity, Terminal } from "lucide-react";
import type { TelemetrySnapshot } from "@simple/shared";
import type { Lang } from "../i18n";

interface Props {
  lang: Lang;
  telemetry: TelemetrySnapshot;
  logs: Array<{ t: number; level: string; message: string }>;
}

function Sparkline({
  values,
  color,
  maxValue
}: {
  values: number[];
  color: string;
  maxValue: number;
}) {
  const w = 240;
  const h = 54;
  if (values.length < 2) {
    return (
      <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`}>
        <line x1="0" y1={h - 6} x2={w} y2={h - 6} stroke="rgba(255,255,255,0.08)" strokeWidth="1" />
      </svg>
    );
  }
  const safeMax = Math.max(1, maxValue, ...values);
  const pts = values
    .map((v, idx) => {
      const x = (idx / (values.length - 1)) * w;
      const y = h - 4 - (v / safeMax) * (h - 10);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      <polyline fill="none" stroke={color} strokeWidth="2" points={pts} strokeLinecap="round" />
    </svg>
  );
}

export function MonitorView({ lang, telemetry, logs }: Props) {
  const en = lang === "en";
  const vramPct =
    telemetry.gpu.vramTotalMb > 0
      ? Math.round((telemetry.gpu.vramUsedMb / telemetry.gpu.vramTotalMb) * 100)
      : 0;
  const ramPct =
    telemetry.ramTotalGb > 0 ? Math.round((telemetry.ramUsedGb / telemetry.ramTotalGb) * 100) : 0;

  return (
    <div className="page-scroll">
      <div className="page-inner">
        <div className="page-header">
          <div>
            <h1 className="page-title">
              {en ? "Live Hardware Telemetry & Engine Console" : "Телеметрия железа и логи движка"}
            </h1>
            <p className="page-desc">
              {en
                ? "Real-time SSE metrics for GPU VRAM, system RAM, token generation speed, and llama-server output."
                : "Живой поток SSE: нагрузка GPU, занятость VRAM/RAM, скорость генерации и вывод llama-server."}
            </p>
          </div>
          <span className="pill">
            {en ? "GPU source:" : "Источник GPU:"}{" "}
            {telemetry.gpu.liveSource === "nvidia-smi"
              ? en
                ? "nvidia-smi (live)"
                : "nvidia-smi (живой)"
              : en
                ? "profile estimate"
                : "оценка профиля"}
          </span>
        </div>

        <div className="metrics-grid">
          <div className="metric-box">
            <div className="metric-label">{en ? "Generation Speed" : "Генерация (последний запрос)"}</div>
            <div className="metric-val mono" style={{ color: "var(--tier-vram)" }}>
              {telemetry.engine.lastTokPerSec} tok/s
            </div>
            <div className="metric-sub mono">
              {en ? "Requests:" : "Запросов:"} {telemetry.engine.totalRequests} ·{" "}
              {en ? "active:" : "активных:"} {telemetry.engine.activeRequests}
            </div>
            <div style={{ marginTop: 8 }}>
              <Sparkline
                values={telemetry.history.map((h) => h.tokPerSec)}
                color="var(--tier-vram)"
                maxValue={60}
              />
            </div>
          </div>

          <div className="metric-box">
            <div className="metric-label">VRAM · {telemetry.gpu.name}</div>
            <div className="metric-val mono">
              {(telemetry.gpu.vramUsedMb / 1024).toFixed(1)} / {(telemetry.gpu.vramTotalMb / 1024).toFixed(1)}{" "}
              {en ? "GB" : "ГБ"}
            </div>
            <div className="metric-sub mono">
              {vramPct}%{telemetry.gpu.temperatureC !== null ? ` · ${telemetry.gpu.temperatureC}°C` : ""}
              {telemetry.gpu.powerWatts !== null ? ` · ${telemetry.gpu.powerWatts}W` : ""}
            </div>
            <div style={{ marginTop: 8 }}>
              <Sparkline
                values={telemetry.history.map((h) => h.vramPct)}
                color="var(--tier-vram)"
                maxValue={100}
              />
            </div>
          </div>

          <div className="metric-box">
            <div className="metric-label">{en ? "System RAM" : "Системная RAM"}</div>
            <div className="metric-val mono" style={{ color: "var(--tier-ram)" }}>
              {telemetry.ramUsedGb} / {telemetry.ramTotalGb} {en ? "GB" : "ГБ"}
            </div>
            <div className="metric-sub mono">
              {ramPct}% · CPU {telemetry.cpuLoadPct}%
            </div>
            <div style={{ marginTop: 8 }}>
              <Sparkline
                values={telemetry.history.map((h) => h.ramPct)}
                color="var(--tier-ram)"
                maxValue={100}
              />
            </div>
          </div>

          <div className="metric-box">
            <div className="metric-label">{en ? "GPU Load / Free NVMe" : "Нагрузка GPU / Свободный диск"}</div>
            <div className="metric-val mono">{telemetry.gpu.utilizationPct}%</div>
            <div className="metric-sub mono">
              {en ? "Free NVMe:" : "Свободно NVMe:"} {telemetry.freeDiskGb} {en ? "GB" : "ГБ"}
            </div>
            <div style={{ marginTop: 8 }}>
              <Sparkline
                values={telemetry.history.map((h) => h.gpuPct)}
                color="var(--tier-ssd)"
                maxValue={100}
              />
            </div>
          </div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <h2 className="panel-title" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <Terminal size={15} color="var(--tier-vram)" />
              {en ? "Engine & Server Console" : "Консоль движка и сервера"}
            </h2>
            <span className="panel-sub mono">
              <Activity size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
              PID: {telemetry.engine.pid ?? "—"} · mode: {telemetry.engine.mode}
            </span>
          </div>

          {telemetry.engine.lastError && (
            <div className="alert-item err" style={{ marginBottom: 10 }}>
              {telemetry.engine.lastError}
            </div>
          )}

          <div className="log-box">
            {logs.length === 0 ? (
              <div className="log-line">
                {en
                  ? "No logs yet. Launch a model or send an API request."
                  : "Логи пусты. Запустите модель или отправьте запрос в API."}
              </div>
            ) : (
              logs.map((entry, i) => (
                <div key={`${entry.t}-${i}`} className={`log-line ${entry.level}`}>
                  [{new Date(entry.t).toLocaleTimeString(en ? "en-US" : "ru-RU")}] [{entry.level}] {entry.message}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
