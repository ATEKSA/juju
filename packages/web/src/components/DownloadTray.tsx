import { CheckCircle2, Download, Loader2, X, AlertCircle } from "lucide-react";
import type { DownloadTaskState } from "@simple/shared";

interface Props {
  tasks: DownloadTaskState[];
  onCancel: (id: string) => void;
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} ГБ`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} МБ`;
  if (bytes > 0) return `${Math.round(bytes / 1024)} КБ`;
  return "0 МБ";
}

export function DownloadTray({ tasks, onCancel }: Props) {
  const visible = tasks.filter(
    (t) => t.status === "downloading" || t.status === "extracting" || t.status === "error" || t.status === "done"
  ).slice(0, 3);

  if (visible.length === 0) return null;

  return (
    <div className="download-tray">
      {visible.map((t) => {
        const active = t.status === "downloading" || t.status === "extracting";
        return (
          <div key={t.id} className={`dl-item ${t.status}`}>
            <div className="dl-head">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 500 }}>
                {active && <Loader2 size={14} className="spin" color="var(--tier-vram)" />}
                {t.status === "done" && <CheckCircle2 size={14} color="var(--status-ok)" />}
                {t.status === "error" && <AlertCircle size={14} color="var(--status-err)" />}
                {t.kind === "runtime" ? "Движок:" : "Модель:"} {t.label}
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span className="mono" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                  {t.status === "extracting" && "Распаковка архива..."}
                  {t.status === "downloading" &&
                    `${t.percent}% · ${fmtBytes(t.downloadedBytes)}${t.totalBytes > 0 ? ` / ${fmtBytes(t.totalBytes)}` : ""} · ${t.speedMbps} МБ/с`}
                  {t.status === "done" && "Готово к запуску"}
                  {t.status === "error" && (t.error || "Ошибка скачивания")}
                </span>
                {active && (
                  <button
                    type="button"
                    className="btn sm danger"
                    onClick={() => onCancel(t.id)}
                    title="Отменить загрузку"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>
            {active && (
              <div className="dl-track">
                <div className="dl-fill" style={{ width: `${Math.max(3, t.percent)}%` }} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function DownloadBadgeIcon() {
  return <Download size={13} />;
}
