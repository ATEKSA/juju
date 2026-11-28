import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import {
  parseGgufHeader,
  type ClusterNode,
  type EngineRuntimeState,
  type GgufInspectionResult,
  type RemotePeerModel,
  type TierPlan
} from "@simple/shared";

const execFileAsync = promisify(execFile);

export interface LogEntry {
  t: number;
  level: "info" | "warn" | "error" | "llama";
  message: string;
}

export interface ModelDirEntry {
  path: string;
  source: "SiMplE" | "LM Studio" | "Пользовательская";
  exists: boolean;
  removable: boolean;
}

export class LlamaRunner {
  private proc: ChildProcess | null = null;
  private logs: LogEntry[] = [];
  private listeners = new Set<(log: LogEntry) => void>();
  private state: EngineRuntimeState;
  private localModelsDir: string;
  private runtimeDir: string;
  private customDirsFile: string;
  private customDirs: string[] = [];
  private clusterNodesFile: string;
  private clusterNodes: ClusterNode[] = [];
  private rpcProc: ChildProcess | null = null;
  private rpcPort = 50052;
  private activePlan: TierPlan | null = null;
  private remoteAuthToken: string | null = null;

  constructor(private rootDir: string) {
    this.localModelsDir = path.join(rootDir, "models");
    this.runtimeDir = path.join(rootDir, "runtime", "llama-cpp");
    this.customDirsFile = path.join(rootDir, "model-dirs.json");
    this.clusterNodesFile = path.join(rootDir, "cluster-nodes.json");
    this.state = {
      status: "stopped",
      mode: "llama-server",
      llamaBinaryPath: null,
      llamaFound: false,
      activeModelId: null,
      activeModelName: null,
      activeModelPath: null,
      upstreamUrl: null,
      remotePeerName: null,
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

  getRemoteAuthToken(): string | null {
    return this.remoteAuthToken;
  }

  async init(): Promise<void> {
    await fsp.mkdir(this.localModelsDir, { recursive: true });
    await fsp.mkdir(this.runtimeDir, { recursive: true });
    await this.loadCustomDirs();
    await this.loadClusterNodes();
    await this.detectBinary();
  }

  private async loadClusterNodes(): Promise<void> {
    try {
      if (fs.existsSync(this.clusterNodesFile)) {
        const raw = JSON.parse(await fsp.readFile(this.clusterNodesFile, "utf-8")) as unknown;
        if (Array.isArray(raw)) this.clusterNodes = raw as ClusterNode[];
      }
    } catch {
      this.clusterNodes = [];
    }
  }

  private async saveClusterNodes(): Promise<void> {
    await fsp.writeFile(this.clusterNodesFile, JSON.stringify(this.clusterNodes, null, 2), "utf-8");
  }

  getClusterNodes(): ClusterNode[] {
    return [...this.clusterNodes];
  }

  async saveClusterNode(node: ClusterNode): Promise<ClusterNode[]> {
    const idx = this.clusterNodes.findIndex((n) => n.id === node.id);
    if (idx === -1) this.clusterNodes.push(node);
    else this.clusterNodes[idx] = node;
    await this.saveClusterNodes();
    return this.getClusterNodes();
  }

  async removeClusterNode(id: string): Promise<ClusterNode[]> {
    this.clusterNodes = this.clusterNodes.filter((n) => n.id !== id);
    await this.saveClusterNodes();
    return this.getClusterNodes();
  }

  getRpcWorkerStatus(): { running: boolean; port: number; pid: number | null; binaryFound: boolean } {
    const bin = this.findSiblingBinary(process.platform === "win32" ? "rpc-server.exe" : "rpc-server");
    return {
      running: Boolean(this.rpcProc && !this.rpcProc.killed),
      port: this.rpcPort,
      pid: this.rpcProc?.pid ?? null,
      binaryFound: Boolean(bin)
    };
  }

  private findSiblingBinary(exeName: string): string | null {
    const candidates: string[] = [];
    if (this.state.llamaBinaryPath) {
      candidates.push(path.join(path.dirname(this.state.llamaBinaryPath), exeName));
    }
    candidates.push(path.join(this.runtimeDir, exeName));
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  async startRpcWorker(port = 50052): Promise<{ running: boolean; port: number; pid: number | null; binaryFound: boolean }> {
    await this.stopRpcWorker();
    const bin = this.findSiblingBinary(process.platform === "win32" ? "rpc-server.exe" : "rpc-server");
    if (!bin) {
      throw new Error(
        "rpc-server не найден в runtime/llama-cpp/. Установите llama-server с поддержкой RPC (или скачайте сборку llama.cpp с rpc-server)."
      );
    }
    this.rpcPort = port;
    const child = spawn(bin, ["--host", "0.0.0.0", "--port", String(port), "-c"], {
      cwd: this.rootDir,
      stdio: ["ignore", "pipe", "pipe"]
    });
    this.rpcProc = child;
    this.log("info", `Запущен RPC Cluster Worker на 0.0.0.0:${port} (PID ${child.pid ?? "?"})`);
    child.stdout?.on("data", (d: Buffer) => this.log("llama", `[rpc] ${d.toString("utf-8").trim()}`));
    child.stderr?.on("data", (d: Buffer) => this.log("llama", `[rpc] ${d.toString("utf-8").trim()}`));
    child.on("exit", (code) => {
      if (this.rpcProc === child) this.rpcProc = null;
      this.log("warn", `RPC Cluster Worker остановлен (code=${code})`);
    });
    return this.getRpcWorkerStatus();
  }

  async stopRpcWorker(): Promise<{ running: boolean; port: number; pid: number | null; binaryFound: boolean }> {
    if (this.rpcProc) {
      const p = this.rpcProc;
      this.rpcProc = null;
      try {
        p.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    return this.getRpcWorkerStatus();
  }

  private async loadCustomDirs(): Promise<void> {
    try {
      if (fs.existsSync(this.customDirsFile)) {
        const raw = JSON.parse(await fsp.readFile(this.customDirsFile, "utf-8")) as unknown;
        if (Array.isArray(raw)) {
          this.customDirs = raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
        }
      }
    } catch {
      this.customDirs = [];
    }
  }

  private async saveCustomDirs(): Promise<void> {
    await fsp.writeFile(this.customDirsFile, JSON.stringify(this.customDirs, null, 2), "utf-8");
  }

  async addCustomModelDir(dirPath: string): Promise<ModelDirEntry[]> {
    const resolved = path.resolve(dirPath.trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Папка не найдена: ${resolved}`);
    }
    const norm = resolved.toLowerCase();
    if (!this.customDirs.some((d) => path.resolve(d).toLowerCase() === norm)) {
      this.customDirs.push(resolved);
      await this.saveCustomDirs();
    }
    return this.getModelDirs();
  }

  async removeCustomModelDir(dirPath: string): Promise<ModelDirEntry[]> {
    const norm = path.resolve(dirPath).toLowerCase();
    this.customDirs = this.customDirs.filter((d) => path.resolve(d).toLowerCase() !== norm);
    await this.saveCustomDirs();
    return this.getModelDirs();
  }

  private readLmStudioCustomPath(): string[] {
    const found: string[] = [];
    const home = os.homedir();
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const candidates = [
      path.join(home, ".lmstudio", "settings.json"),
      path.join(appData, "LM Studio", "settings.json"),
      path.join(home, ".cache", "lm-studio", "settings.json")
    ];
    for (const cfg of candidates) {
      try {
        if (!fs.existsSync(cfg)) continue;
        const json = JSON.parse(fs.readFileSync(cfg, "utf-8")) as Record<string, unknown>;
        for (const key of ["downloadsFolder", "modelsDirectory", "modelDirectory"]) {
          const v = json[key];
          if (typeof v === "string" && v.trim().length > 0) {
            found.push(path.resolve(v.trim()));
          }
        }
      } catch {
        // ignore unreadable LM Studio config
      }
    }
    return found;
  }

  getModelDirs(extraDirs: string[] = []): ModelDirEntry[] {
    const entries: ModelDirEntry[] = [];
    const seen = new Set<string>();
    const add = (dir: string, source: ModelDirEntry["source"], removable: boolean) => {
      const resolved = path.resolve(dir);
      const key = resolved.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      let exists = false;
      try {
        exists = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
      } catch {
        exists = false;
      }
      entries.push({ path: resolved, source, exists, removable });
    };

    add(this.localModelsDir, "SiMplE", false);

    // LM Studio default and configured model directories
    const home = os.homedir();
    for (const cfgDir of this.readLmStudioCustomPath()) {
      add(cfgDir, "LM Studio", false);
    }
    add(path.join(home, ".lmstudio", "models"), "LM Studio", false);
    add(path.join(home, ".cache", "lm-studio", "models"), "LM Studio", false);

    for (const custom of this.customDirs) {
      add(custom, "Пользовательская", true);
    }
    for (const extra of extraDirs) {
      if (extra) add(extra, "Пользовательская", false);
    }
    return entries;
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

  async inspectLocalGguf(
    filePath: string,
    overrideTotalBytes?: number,
    sourceLabel?: ModelDirEntry["source"]
  ): Promise<GgufInspectionResult> {
    const resolved = path.resolve(filePath);
    const stat = await fsp.stat(resolved);
    const totalSizeBytes = overrideTotalBytes && overrideTotalBytes > stat.size ? overrideTotalBytes : stat.size;
    const readLen = Math.min(stat.size, 16 * 1024 * 1024);
    const fd = await fsp.open(resolved, "r");
    try {
      const buf = Buffer.alloc(readLen);
      await fd.read(buf, 0, readLen, 0);
      const inspected = parseGgufHeader(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), {
        fileName: path.basename(resolved),
        filePath: resolved,
        fileSizeBytes: totalSizeBytes
      });
      if (sourceLabel === "LM Studio") {
        inspected.spec.provider = "LM Studio";
        const parentFolder = path.basename(path.dirname(resolved));
        const safeParent = parentFolder.toLowerCase().replace(/[^a-z0-9]+/g, "-");
        inspected.spec.id = `lmstudio-${safeParent}-${path.basename(resolved).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
        inspected.spec.notes = `Найдено в LM Studio (${parentFolder}). ${inspected.spec.notes}`;
      } else if (sourceLabel === "Пользовательская") {
        inspected.spec.provider = "Локальная папка";
      }
      return inspected;
    } finally {
      await fd.close();
    }
  }

  private async collectGgufFilesRecursive(dir: string, maxDepth = 5, depth = 0): Promise<string[]> {
    if (depth > maxDepth) return [];
    const found: string[] = [];
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") && depth > 0) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        found.push(...(await this.collectGgufFilesRecursive(full, maxDepth, depth + 1)));
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".gguf")) {
        found.push(full);
      }
    }
    return found;
  }

  async scanLocalModels(extraDirs: string[] = []): Promise<GgufInspectionResult[]> {
    const dirs = this.getModelDirs(extraDirs).filter((d) => d.exists);
    const results: GgufInspectionResult[] = [];
    const seen = new Set<string>();

    for (const dirEntry of dirs) {
      const files = await this.collectGgufFilesRecursive(dirEntry.path, 5);
      // Group multi-part split shards (e.g. model-00001-of-00004.gguf) to compute combined disk size
      const shardGroups = new Map<string, string[]>();
      for (const full of files) {
        const base = path.basename(full);
        const m = /^(.+)-(\d{5})-of-(\d{5})\.gguf$/i.exec(base);
        if (m) {
          const key = `${path.dirname(full).toLowerCase()}|${m[1].toLowerCase()}`;
          const list = shardGroups.get(key) ?? [];
          list.push(full);
          shardGroups.set(key, list);
        }
      }

      for (const full of files) {
        const base = path.basename(full);
        // Skip vision mmproj / projector / imatrix helper GGUFs
        if (/(^|[-_.])(mmproj|projector|imatrix)([-_.]|$)/i.test(base)) continue;
        // For split GGUF shards, only index shard 00001 and sum all shards' sizes
        const splitMatch = /^(.+)-(\d{5})-of-(\d{5})\.gguf$/i.exec(base);
        if (splitMatch && splitMatch[2] !== "00001") continue;

        const key = path.resolve(full).toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);

        let combinedBytes: number | undefined;
        if (splitMatch) {
          const groupKey = `${path.dirname(full).toLowerCase()}|${splitMatch[1].toLowerCase()}`;
          const shards = shardGroups.get(groupKey) ?? [full];
          let sum = 0;
          for (const s of shards) {
            try {
              sum += (await fsp.stat(s)).size;
            } catch {
              // ignore
            }
          }
          if (sum > 0) combinedBytes = sum;
        }

        try {
          const inspected = await this.inspectLocalGguf(full, combinedBytes, dirEntry.source);
          results.push(inspected);
        } catch (err) {
          this.log("warn", `Не удалось прочитать GGUF ${base}: ${(err as Error).message}`);
        }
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

  async connectUpstream(
    upstreamUrl: string,
    modelName = "External Local Model",
    apiKey?: string
  ): Promise<EngineRuntimeState> {
    await this.stop();
    this.remoteAuthToken = apiKey?.trim() || null;
    const cleaned = upstreamUrl.replace(/\/+$/, "");
    this.state = {
      ...this.state,
      status: "running",
      mode: "upstream-proxy",
      activeModelId: modelName,
      activeModelName: modelName,
      activeModelPath: null,
      upstreamUrl: cleaned,
      remotePeerName: null,
      pid: null,
      startedAt: Date.now(),
      lastError: null,
      lastCommand: `proxy -> ${cleaned}`
    };
    this.log("info", `Подключён внешний OpenAI-совместимый бэкенд: ${cleaned} (${modelName})`);
    return this.getState();
  }

  async connectRemotePeer(params: {
    baseUrl: string;
    token: string;
    peerName: string;
    modelId: string;
    modelName: string;
    remoteModels?: RemotePeerModel[];
    remoteEngineStatus?: EngineRuntimeState["status"];
  }): Promise<EngineRuntimeState> {
    await this.stop();
    this.remoteAuthToken = params.token || null;
    const cleaned = params.baseUrl.replace(/\/+$/, "");
    const remoteStatus = params.remoteEngineStatus ?? "running";
    this.state = {
      ...this.state,
      status: remoteStatus === "starting" ? "starting" : "running",
      mode: "remote-peer",
      activeModelId: params.modelId,
      activeModelName: `${params.modelName} @ ${params.peerName}`,
      activeModelPath: null,
      upstreamUrl: cleaned,
      remotePeerName: params.peerName,
      remoteModels: params.remoteModels ?? [],
      remoteEngineStatus: remoteStatus,
      pid: null,
      startedAt: Date.now(),
      lastError: null,
      lastCommand: `remote-peer -> ${cleaned}`
    };
    this.log("info", `Подключён удалённый ПК (Remote GPU): ${params.peerName} (${cleaned})`);
    return this.getState();
  }

  updateRemotePeerState(patch: {
    activeModelId?: string;
    activeModelName?: string;
    remoteModels?: RemotePeerModel[];
    remoteEngineStatus?: EngineRuntimeState["status"];
    status?: EngineRuntimeState["status"];
    lastError?: string | null;
  }): EngineRuntimeState {
    if (this.state.mode !== "remote-peer") return this.getState();
    const peerSuffix = this.state.remotePeerName ? ` @ ${this.state.remotePeerName}` : "";
    const nextModelName = patch.activeModelName
      ? patch.activeModelName.includes(" @ ")
        ? patch.activeModelName
        : `${patch.activeModelName}${peerSuffix}`
      : this.state.activeModelName;

    this.state = {
      ...this.state,
      ...(patch.activeModelId !== undefined ? { activeModelId: patch.activeModelId } : {}),
      activeModelName: nextModelName,
      ...(patch.remoteModels !== undefined ? { remoteModels: patch.remoteModels } : {}),
      ...(patch.remoteEngineStatus !== undefined ? { remoteEngineStatus: patch.remoteEngineStatus } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {})
    };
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
    if (this.state.mode === "remote-peer") {
      this.state.mode = "llama-server";
      this.state.remotePeerName = null;
      this.state.remoteModels = [];
      this.state.remoteEngineStatus = undefined;
      this.state.upstreamUrl = null;
      this.remoteAuthToken = null;
    }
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
