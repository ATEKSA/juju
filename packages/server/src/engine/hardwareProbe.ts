import os from "node:os";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  HARDWARE_PRESETS,
  type GpuLiveMetrics,
  type HardwareProfile
} from "@simple/shared";

const execFileAsync = promisify(execFile);

export interface TelemetryPoint {
  t: number;
  tokPerSec: number;
  vramPct: number;
  ramPct: number;
  gpuPct: number;
}

export class HardwareProbe {
  private detectedProfile: HardwareProfile;
  private overrideProfile: HardwareProfile | null = null;
  private lastCpuSample = os.cpus();
  private history: TelemetryPoint[] = [];
  private lastGpu: GpuLiveMetrics;

  constructor(private workspaceDir: string) {
    const cpus = os.cpus();
    const totalRamGb = Math.max(4, Math.round((os.totalmem() / 1e9) * 10) / 10);
    const freeDiskGb = this.readFreeDiskGb();

    // Start with detected OS values; nvidia-smi will enrich GPU fields asynchronously.
    this.detectedProfile = {
      id: "detected-local",
      name: `Текущий ПК · ${cpus[0]?.model?.trim() || "CPU"}`,
      gpuName: "Определяется (или не найден nvidia-smi)",
      gpuVendor: "nvidia",
      vramGb: 8,
      vramBandwidthGbps: 384,
      ramGb: totalRamGb,
      ramBandwidthGbps: totalRamGb >= 32 ? 76 : 52,
      freeDiskGb,
      diskReadGbps: 5.0,
      cpuName: cpus[0]?.model?.trim() || "Unknown CPU",
      cpuCores: Math.max(2, Math.floor(cpus.length / 2)),
      cpuThreads: cpus.length,
      isDetected: true
    };

    this.lastGpu = {
      name: this.detectedProfile.gpuName,
      vendor: this.detectedProfile.gpuVendor,
      vramUsedMb: 512,
      vramTotalMb: this.detectedProfile.vramGb * 1024,
      utilizationPct: 0,
      temperatureC: null,
      powerWatts: null,
      liveSource: "estimated"
    };
  }

  private readFreeDiskGb(): number {
    try {
      const stats = fs.statfsSync(this.workspaceDir);
      return Math.round(((stats.bavail * stats.bsize) / 1e9) * 10) / 10;
    } catch {
      return 250;
    }
  }

  private sampleCpuPct(): number {
    const current = os.cpus();
    let idleDiff = 0;
    let totalDiff = 0;
    for (let i = 0; i < current.length; i++) {
      const prev = this.lastCpuSample[i]?.times;
      const cur = current[i].times;
      if (!prev) continue;
      const prevTotal = prev.user + prev.nice + prev.sys + prev.irq + prev.idle;
      const curTotal = cur.user + cur.nice + cur.sys + cur.irq + cur.idle;
      idleDiff += cur.idle - prev.idle;
      totalDiff += curTotal - prevTotal;
    }
    this.lastCpuSample = current;
    if (totalDiff <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((1 - idleDiff / totalDiff) * 100)));
  }

  async probeGpuLive(): Promise<GpuLiveMetrics> {
    try {
      const { stdout } = await execFileAsync(
        "nvidia-smi",
        [
          "--query-gpu=name,memory.total,memory.used,utilization.gpu,temperature.gpu,power.draw",
          "--format=csv,noheader,nounits"
        ],
        { timeout: 2000 }
      );
      const firstLine = stdout.trim().split(/\r?\n/)[0];
      if (firstLine) {
        const parts = firstLine.split(",").map((s) => s.trim());
        const name = parts[0] || "NVIDIA GPU";
        const totalMb = Number.parseFloat(parts[1]) || 8192;
        const usedMb = Number.parseFloat(parts[2]) || 0;
        const util = Number.parseFloat(parts[3]) || 0;
        const temp = Number.isFinite(Number.parseFloat(parts[4])) ? Number.parseFloat(parts[4]) : null;
        const power = Number.isFinite(Number.parseFloat(parts[5])) ? Number.parseFloat(parts[5]) : null;

        const vramGb = Math.round((totalMb / 1024) * 10) / 10;
        this.detectedProfile = {
          ...this.detectedProfile,
          name: `Текущий ПК · ${name} (${vramGb} ГБ)`,
          gpuName: name,
          gpuVendor: "nvidia",
          vramGb,
          vramBandwidthGbps: estimateGpuBandwidth(name, vramGb),
          freeDiskGb: this.readFreeDiskGb()
        };

        this.lastGpu = {
          name,
          vendor: "nvidia",
          vramUsedMb: Math.round(usedMb),
          vramTotalMb: Math.round(totalMb),
          utilizationPct: Math.round(util),
          temperatureC: temp,
          powerWatts: power !== null ? Math.round(power * 10) / 10 : null,
          liveSource: "nvidia-smi"
        };
        return this.lastGpu;
      }
    } catch {
      // nvidia-smi unavailable (non-NVIDIA or sandboxed)
    }

    const active = this.getActiveProfile();
    this.lastGpu = {
      name: active.gpuName,
      vendor: active.gpuVendor,
      vramUsedMb: this.lastGpu.vramUsedMb,
      vramTotalMb: Math.round(active.vramGb * 1024),
      utilizationPct: this.lastGpu.utilizationPct,
      temperatureC: null,
      powerWatts: null,
      liveSource: "estimated"
    };
    return this.lastGpu;
  }

  getDetectedProfile(): HardwareProfile {
    this.detectedProfile.freeDiskGb = this.readFreeDiskGb();
    return this.detectedProfile;
  }

  getActiveProfile(): HardwareProfile {
    return this.overrideProfile ?? this.getDetectedProfile();
  }

  setOverrideProfile(profileOrId: HardwareProfile | string | null): HardwareProfile {
    if (profileOrId === null || profileOrId === "detected-local") {
      this.overrideProfile = null;
      return this.getActiveProfile();
    }
    if (typeof profileOrId === "string") {
      const preset = HARDWARE_PRESETS.find((p) => p.id === profileOrId);
      if (preset) {
        this.overrideProfile = { ...preset, isDetected: false };
      }
      return this.getActiveProfile();
    }
    this.overrideProfile = { ...profileOrId, isDetected: false };
    return this.getActiveProfile();
  }

  async sample(engineTokPerSec: number, simulatedVramGb = 0): Promise<{
    gpu: GpuLiveMetrics;
    ramUsedGb: number;
    ramTotalGb: number;
    cpuLoadPct: number;
    freeDiskGb: number;
    history: TelemetryPoint[];
  }> {
    const gpu = await this.probeGpuLive();
    const ramTotalGb = Math.round((os.totalmem() / 1e9) * 10) / 10;
    const ramUsedGb = Math.round(((os.totalmem() - os.freemem()) / 1e9) * 10) / 10;
    const cpuLoadPct = this.sampleCpuPct();
    const freeDiskGb = this.readFreeDiskGb();

    if (gpu.liveSource === "estimated") {
      const totalMb = Math.max(1024, Math.round(this.getActiveProfile().vramGb * 1024));
      gpu.vramTotalMb = totalMb;
      gpu.vramUsedMb = Math.min(totalMb, Math.round((simulatedVramGb + 0.45) * 1024));
      gpu.utilizationPct = engineTokPerSec > 0 ? Math.min(96, Math.round(35 + engineTokPerSec * 0.9)) : 4;
    }

    const vramPct = gpu.vramTotalMb > 0 ? Math.round((gpu.vramUsedMb / gpu.vramTotalMb) * 100) : 0;
    const ramPct = ramTotalGb > 0 ? Math.round((ramUsedGb / ramTotalGb) * 100) : 0;

    this.history.push({
      t: Date.now(),
      tokPerSec: engineTokPerSec,
      vramPct,
      ramPct,
      gpuPct: gpu.utilizationPct
    });
    if (this.history.length > 60) {
      this.history.shift();
    }

    return {
      gpu,
      ramUsedGb,
      ramTotalGb,
      cpuLoadPct,
      freeDiskGb,
      history: this.history
    };
  }
}

function estimateGpuBandwidth(name: string, vramGb: number): number {
  const lower = name.toLowerCase();
  if (lower.includes("5090")) return 1792;
  if (lower.includes("5080")) return 960;
  if (lower.includes("5070 ti")) return 896;
  if (lower.includes("5070")) return 672;
  if (lower.includes("5060")) return 448;
  if (lower.includes("5050")) return 384;
  if (lower.includes("4090")) return 1008;
  if (lower.includes("4080")) return 717;
  if (lower.includes("4070")) return 504;
  if (lower.includes("4060")) return 272;
  if (lower.includes("3090")) return 936;
  if (vramGb >= 24) return 900;
  if (vramGb >= 12) return 500;
  return 320;
}
