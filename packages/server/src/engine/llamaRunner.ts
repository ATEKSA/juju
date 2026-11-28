import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import {
  parseGgufHeader,
  type EngineRuntimeState,
  type GgufInspectionResult,
  type TierPlan
} from "@simple/shared";

const execFileAsync = promisify(execFile);

export interface LogEntry {
  t: number;
  level: "info" | "warn" | "error" | "llama";
  message: string;
}

export class LlamaRunner {
  private proc: ChildProcess | null = null;
  private logs: LogEntry[] = [];
  private listeners = new Set<(log: LogEntry) => void>();
  private state: EngineRuntimeState;
  private localModelsDir: string;
  private runtimeDir: string;
  private activePlan: TierPlan | null = null;

  constructor(private rootDir: string) {
    this.localModelsDir = path.join(rootDir, "models");
    this.runtimeDir = path.join(rootDir, "runtime", "llama-cpp");
    this.state = {
      status: "stopped",
      mode: "llama-server",
      llamaBinaryPath: null,
      llamaFound: false,
      activeModelId: null,
      activeModelName: null,
      activeModelPath: null,
      upstreamUrl: null,
      pid: null,
      startedAt: null,
      lastError: null,
      lastCommand: null,
      activeRequests: 0,
      totalRequests: 0,
      lastTokPerSec: 0,
      lastPrefillTokPerSec: 0
    };
  }

  async init(): Promise<void> {
    await fsp.mkdir(this.localModelsDir, { recursive: true });
    await fsp.mkdir(this.runtimeDir, { recursive: true });
    await this.detectBinary();
  }

  getModelsDir(): string {
    return this.localModelsDir;
  }

  getRuntimeDir(): string {
    return this.runtimeDir;
  }

  getState(): EngineRuntimeState {
    return { ...this.state };
  }

  getActivePlan(): TierPlan | null {
    return this.activePlan;
  }

  getLogs(): LogEntry[] {
    return this.logs.slice(-150);
  }

  onLog(cb: (entry: LogEntry) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  log(level: LogEntry["level"], message: string): void {
    const entry: LogEntry = { t: Date.now(), level, message };
    this.logs.push(entry);
    if (this.logs.length > 300) this.logs.shift();
    for (const cb of this.listeners) cb(entry);
  }

  recordRequestStart(): void {
    this.state.activeRequests += 1;
    this.state.totalRequests += 1;
  }

  recordRequestEnd(tokPerSec?: number, prefillTokPerSec?: number): void {
    this.state.activeRequests = Math.max(0, this.state.activeRequests - 1);
    if (tokPerSec && tokPerSec > 0) this.state.lastTokPerSec = Math.round(tokPerSec * 10) / 10;
    if (prefillTokPerSec && prefillTokPerSec > 0) {
      this.state.lastPrefillTokPerSec = Math.round(prefillTokPerSec * 10) / 10;
    }
  }

  async detectBinary(customPath?: string): Promise<string | null> {
    const candidates: string[] = [];
    if (customPath) candidates.push(customPath);
    const exeName = process.platform === "win32" ? "llama-server.exe" : "llama-server";
    candidates.push(path.join(this.runtimeDir, exeName));

    // Also inspect subdirectories inside runtime/llama-cpp
    try {
      const entries = await fsp.readdir(this.runtimeDir, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory()) {
          candidates.push(path.join(this.runtimeDir, e.name, exeName));
        }
      }
    } catch {
      // ignore
    }

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        this.state.llamaBinaryPath = candidate;
        this.state.llamaFound = true;
        return candidate;
      }
    }

    // Check PATH
    try {
      const finder = process.platform === "win32" ? "where" : "which";
      const { stdout } = await execFileAsync(finder, [exeName], { timeout: 2000 });
      const resolved = stdout.trim().split(/\r?\n/)[0]?.trim();
      if (resolved && fs.existsSync(resolved)) {
        this.state.llamaBinaryPath = resolved;
        this.state.llamaFound = true;
        return resolved;
      }
    } catch {
      // not in PATH
    }

    this.state.llamaBinaryPath = null;
    this.state.llamaFound = false;
    return null;
  }

  async inspectLocalGguf(filePath: string): Promise<GgufInspectionResult> {
    const resolved = path.resolve(filePath);
    const stat = await fsp.stat(resolved);
    const readLen = Math.min(stat.size, 16 * 1024 * 1024); // First 16 MB covers metadata + tensor table
    const fd = await fsp.open(resolved, "r");
    try {
      const buf = Buffer.alloc(readLen);
      await fd.read(buf, 0, readLen, 0);
      return parseGgufHeader(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), {
        fileName: path.basename(resolved),
        filePath: resolved,
        fileSizeBytes: stat.size
      });
    } finally {
      await fd.close();
    }
  }

  async scanLocalModels(extraDirs: string[] = []): Promise<GgufInspectionResult[]> {
    const dirs = [this.localModelsDir, ...extraDirs].filter((d) => d && fs.existsSync(d));
    const results: GgufInspectionResult[] = [];
    const seen = new Set<string>();

    for (const dir of dirs) {
      try {
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".gguf")) continue;
          // Skip secondary split shards like -00002-of-00005.gguf
          if (/-\d{5}-of-\d{5}\.gguf$/i.test(entry.name) && !/-00001-of-/i.test(entry.name)) {
            continue;
          }
          const full = path.join(dir, entry.name);
          if (seen.has(full)) continue;
          seen.add(full);
          try {
            const inspected = await this.inspectLocalGguf(full);
            results.push(inspected);
          } catch (err) {
            this.log("warn", `Не удалось прочитать GGUF ${entry.name}: ${(err as Error).message}`);
          }
        }
      } catch {
        // ignore unreadable dir
      }
    }
    return results;
  }

  async startWithPlan(plan: TierPlan, binaryOverride?: string): Promise<EngineRuntimeState> {
    await this.stop();
    this.activePlan = plan;

    const binary = await this.detectBinary(binaryOverride);
    let modelPath = plan.options.modelPath || plan.model.localPath;
    if (!modelPath && plan.model.ggufHint) {
      const candidate = path.join(this.localModelsDir, plan.model.ggufHint);
      if (fs.existsSync(candidate)) modelPath = candidate;
    }

    if (!binary) {
      this.state.status = "error";
      this.state.lastError =
        "Движок llama-server не установлен. Нажмите «Установить llama-server (Vulkan)» прямо в SiMplE Studio.";
      this.log("error", this.state.lastError);
      return this.getState();
    }

    if (!modelPath || !fs.existsSync(modelPath)) {
      this.state.status = "error";
      this.state.lastError = `Файл модели .gguf ещё не скачан (${modelPath ?? plan.model.ggufHint ?? "не указан"}). Скачайте модель в один клик во вкладке «Модели» или в мастере запуска.`;
      this.log("error", this.state.lastError);
      return this.getState();
    }

    // Ensure the actual resolved model path is used in launch args
    const launchArgs = [...plan.llamaServer.args];
    const mIdx = launchArgs.indexOf("-m");
    if (mIdx !== -1 && mIdx + 1 < launchArgs.length) {
      launchArgs[mIdx + 1] = modelPath;
    }

    this.state = {
      ...this.state,
      status: "starting",
      mode: "llama-server",
      activeModelId: plan.model.id,
      activeModelName: plan.model.name,
      activeModelPath: modelPath,
      upstreamUrl: `http://${plan.options.host}:${plan.options.port}`,
      lastError: null,
      lastCommand: `${binary} ${launchArgs.join(" ")}`,
      startedAt: Date.now()
    };

    this.log("info", `Запуск llama-server: ${this.state.lastCommand}`);

    const child = spawn(binary, launchArgs, {
      cwd: this.rootDir,
      stdio: ["ignore", "pipe", "pipe"]
    });
    this.proc = child;
    this.state.pid = child.pid ?? null;

    const parseOutput = (chunk: Buffer) => {
      const lines = chunk.toString("utf-8").split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        this.log("llama", line);
        // Extract real llama.cpp throughput metrics from logs
        const evalMatch = /eval time\s*=\s*[\d.]+\s*ms\s*\/\s*\d+\s*runs\s*\([^)]+,\s*([\d.]+)\s*tokens per second\)/i.exec(line);
        if (evalMatch) {
          this.state.lastTokPerSec = Math.round(Number.parseFloat(evalMatch[1]) * 10) / 10;
        }
        const promptMatch = /prompt eval time\s*=\s*[\d.]+\s*ms\s*\/\s*\d+\s*tokens\s*\([^)]+,\s*([\d.]+)\s*tokens per second\)/i.exec(line);
        if (promptMatch) {
          this.state.lastPrefillTokPerSec = Math.round(Number.parseFloat(promptMatch[1]) * 10) / 10;
        }
        if (line.includes("HTTP server listening") || line.includes("server is listening")) {
          this.state.status = "running";
        }
      }
    };

    child.stdout?.on("data", parseOutput);
    child.stderr?.on("data", parseOutput);

    child.on("exit", (code, signal) => {
      this.log("warn", `llama-server завершился (code=${code}, signal=${signal})`);
      if (this.proc === child) {
        this.proc = null;
        this.state.pid = null;
        this.state.status = code === 0 ? "stopped" : "error";
        if (code !== 0 && code !== null) {
          this.state.lastError = `Процесс llama-server завершился с кодом ${code}. Проверьте вкладку Монитор → Логи.`;
        }
      }
    });

    child.on("error", (err) => {
      this.state.status = "error";
      this.state.lastError = err.message;
      this.log("error", `Ошибка запуска llama-server: ${err.message}`);
    });

    // Background readiness poll
    void this.waitUntilHealthy(this.state.upstreamUrl!);
    return this.getState();
  }

  private async waitUntilHealthy(url: string): Promise<void> {
    for (let i = 0; i < 60; i++) {
      if (!this.proc || this.state.status === "running" || this.state.status === "error") return;
      try {
        const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          this.state.status = "running";
          this.log("info", `llama-server готов к запросам на ${url}`);
          return;
        }
      } catch {
        // still loading weights
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  async connectUpstream(upstreamUrl: string, modelName = "External Local Model"): Promise<EngineRuntimeState> {
    await this.stop();
    const cleaned = upstreamUrl.replace(/\/+$/, "");
    this.state = {
      ...this.state,
      status: "running",
      mode: "upstream-proxy",
      activeModelId: modelName,
      activeModelName: modelName,
      activeModelPath: null,
      upstreamUrl: cleaned,
      pid: null,
      startedAt: Date.now(),
      lastError: null,
      lastCommand: `proxy -> ${cleaned}`
    };
    this.log("info", `Подключён внешний OpenAI-совместимый бэкенд: ${cleaned}`);
    return this.getState();
  }

  async stop(): Promise<EngineRuntimeState> {
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 350));
        if (!p.killed) p.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    this.state.pid = null;
    this.state.status = "stopped";
    return this.getState();
  }

  /**
   * Fetches the latest official ggml-org/llama.cpp prebuilt Windows release info
   * and optionally downloads & extracts it into ./runtime/llama-cpp/.
   */
  async fetchLatestLlamaRelease(backend: "cuda" | "vulkan" | "cpu" = "vulkan"): Promise<{
    tag: string;
    assetName: string;
    downloadUrl: string;
    sizeMb: number;
  }> {
    const res = await fetch("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=12", {
      headers: { "User-Agent": "SiMplE-MoE-Orchestrator" }
    });
    if (!res.ok) {
      throw new Error(`GitHub API ответил статусом ${res.status}`);
    }
    const releases = (await res.json()) as Array<{
      tag_name: string;
      assets: Array<{ name: string; browser_download_url: string; size: number }>;
    }>;

    const matchers: Record<typeof backend, RegExp[]> = {
      cuda: [/win-cuda-12.*x64\.zip$/i, /win-cuda-13.*x64\.zip$/i, /win-cuda.*x64\.zip$/i],
      vulkan: [/win-vulkan-x64\.zip$/i],
      cpu: [/win-cpu-x64\.zip$/i, /win-avx2-x64\.zip$/i]
    };

    for (const rel of releases) {
      if (!Array.isArray(rel.assets) || rel.assets.length === 0) continue;
      for (const rx of matchers[backend]) {
        const chosen = rel.assets.find((a) => rx.test(a.name) && !/^cudart-/i.test(a.name));
        if (chosen) {
          return {
            tag: rel.tag_name,
            assetName: chosen.name,
            downloadUrl: chosen.browser_download_url,
            sizeMb: Math.round((chosen.size / (1024 * 1024)) * 10) / 10
          };
        }
      }
    }

    throw new Error(`Не найден подходящий Windows x64 архив для бэкенда ${backend}`);
  }
}
