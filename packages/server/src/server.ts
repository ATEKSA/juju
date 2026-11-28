import http from "node:http";
import { Readable } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  HARDWARE_PRESETS,
  MODEL_CATALOG,
  parseGgufHeader,
  planModelTiers,
  type DownloadTaskState,
  type ModelSpec,
  type PlanOptions,
  type TelemetrySnapshot
} from "@simple/shared";
import { HardwareProbe } from "./engine/hardwareProbe.js";
import { LlamaRunner } from "./engine/llamaRunner.js";
import { DownloadManager } from "./engine/downloader.js";
import { WorkspaceManager } from "./workspace/workspaceManager.js";
import {
  AGENT_TOOLS_OPENAI,
  buildAgentSystemPrompt,
  extractAgentActions
} from "./workspace/agentTools.js";
import {
  anthropicToOpenAI,
  formatAnthropicSse,
  openAIToAnthropicResponse,
  type AnthropicRequest
} from "./api/anthropicTranslator.js";

export interface SimpleServerOptions {
  rootDir: string;
  port: number;
  host?: string;
  webDistDir?: string;
  /** Optional custom fetch implementation for deterministic testing */
  fetchImpl?: typeof fetch;
}

export class SimpleServer {
  public readonly hardware: HardwareProbe;
  public readonly runner: LlamaRunner;
  public readonly downloader: DownloadManager;
  public readonly workspace: WorkspaceManager;
  private server: http.Server | null = null;
  private localModels: ModelSpec[] = [];
  private sseClients = new Set<http.ServerResponse>();
  private telemetryTimer: NodeJS.Timeout | null = null;
  private activeModelId = "qwen3-4b-q4";
  private activePlanOptions: Partial<PlanOptions> = { ctxSize: 32768, kvQuant: "q8_0" };
  private fetchFn: typeof fetch;

  constructor(private opts: SimpleServerOptions) {
    this.hardware = new HardwareProbe(opts.rootDir);
    this.runner = new LlamaRunner(opts.rootDir);
    this.downloader = new DownloadManager();
    this.workspace = new WorkspaceManager(path.join(opts.rootDir, "workspace-sandbox"));
    this.fetchFn = opts.fetchImpl ?? fetch;
  }

  async init(): Promise<void> {
    await Promise.all([this.runner.init(), this.workspace.init()]);
    await this.hardware.probeGpuLive();
    const detected = this.hardware.getDetectedProfile();
    if (detected.gpuName.includes("Определяется")) {
      this.hardware.setOverrideProfile("asus-tuf-f16-5050");
    }
    await this.refreshLocalModels();
    if (this.localModels.length > 0) {
      this.activeModelId = this.localModels[0].id;
    }

    this.downloader.onUpdate((task: DownloadTaskState) => {
      const payload = `event: download\ndata: ${JSON.stringify(task)}\n\n`;
      for (const client of this.sseClients) {
        client.write(payload);
      }
    });
  }

  async refreshLocalModels(extraDirs: string[] = []): Promise<ModelSpec[]> {
    const scanned = await this.runner.scanLocalModels(extraDirs);
    this.localModels = scanned.map((r) => r.spec);
    return this.localModels;
  }

  getAllModels(): ModelSpec[] {
    // Annotate catalog items if matching .gguf already exists locally in models/
    const modelsDir = this.runner.getModelsDir();
    const localPaths = new Set(this.localModels.map((m) => path.basename(m.localPath ?? "").toLowerCase()));
    const enrichedCatalog = MODEL_CATALOG.map((m) => {
      if (m.ggufHint && localPaths.has(m.ggufHint.toLowerCase())) {
        return { ...m, localPath: path.join(modelsDir, m.ggufHint) };
      }
      return m;
    });
    return [...this.localModels, ...enrichedCatalog];
  }

  findModel(idOrName?: string): ModelSpec {
    const all = this.getAllModels();
    if (idOrName) {
      const found = all.find((m) => m.id === idOrName || m.name === idOrName);
      if (found) return found;
    }
    return all.find((m) => m.id === this.activeModelId) ?? all[0];
  }

  getCurrentPlan(modelId?: string, overrides?: Partial<PlanOptions>) {
    const model = this.findModel(modelId);
    const hw = this.hardware.getActiveProfile();
    return planModelTiers(model, hw, { ...this.activePlanOptions, ...overrides });
  }

  async start(): Promise<{ port: number; host: string }> {
    await this.init();
    const host = this.opts.host ?? "127.0.0.1";

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          this.sendJson(res, 500, { error: (err as Error).message || "Internal server error" });
        }
      });
    });

    this.runner.onLog((entry) => {
      const payload = `event: log\ndata: ${JSON.stringify(entry)}\n\n`;
      for (const client of this.sseClients) {
        client.write(payload);
      }
    });

    this.telemetryTimer = setInterval(() => {
      if (this.sseClients.size === 0) return;
      void this.buildTelemetrySnapshot().then((snap) => {
        const payload = `event: telemetry\ndata: ${JSON.stringify(snap)}\n\n`;
        for (const client of this.sseClients) {
          client.write(payload);
        }
      });
    }, 1500);

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.opts.port, host, () => resolve());
    });

    const address = this.server.address();
    const boundPort = typeof address === "object" && address ? address.port : this.opts.port;
    return { port: boundPort, host };
  }

  async close(): Promise<void> {
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);
    for (const c of this.sseClients) {
      try {
        c.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    await this.runner.stop();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }

  async inject(opts: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: string | Buffer | Record<string, unknown>;
  }): Promise<{ status: number; headers: Record<string, string>; text: string; json: <T = unknown>() => T }> {
    const rawBody =
      opts.body === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(opts.body)
          ? opts.body
          : typeof opts.body === "string"
            ? Buffer.from(opts.body, "utf-8")
            : Buffer.from(JSON.stringify(opts.body), "utf-8");

    const reqStream = Readable.from(rawBody.byteLength > 0 ? [rawBody] : []) as unknown as http.IncomingMessage;
    reqStream.method = opts.method.toUpperCase();
    reqStream.url = opts.url;
    reqStream.headers = Object.fromEntries(
      Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
    );

    let statusCode = 200;
    const resHeaders: Record<string, string> = {};
    const chunks: Buffer[] = [];

    const done = new Promise<void>((resolve) => {
      let headersSent = false;
      const fakeRes = {
        get headersSent() {
          return headersSent;
        },
        writeHead(status: number, hdrs?: Record<string, string>) {
          statusCode = status;
          headersSent = true;
          if (hdrs) {
            for (const [k, v] of Object.entries(hdrs)) {
              resHeaders[k.toLowerCase()] = String(v);
            }
          }
          return fakeRes;
        },
        write(chunk: string | Buffer) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf-8"));
          return true;
        },
        end(chunk?: string | Buffer) {
          if (chunk !== undefined) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf-8"));
          }
          resolve();
        }
      } as unknown as http.ServerResponse;

      void this.handleRequest(reqStream, fakeRes).catch((err) => {
        statusCode = 500;
        chunks.push(Buffer.from(JSON.stringify({ error: (err as Error).message }), "utf-8"));
        resolve();
      });
    });

    await done;
    const text = Buffer.concat(chunks).toString("utf-8");
    return {
      status: statusCode,
      headers: resHeaders,
      text,
      json: <T = unknown>() => JSON.parse(text) as T
    };
  }

  private async buildTelemetrySnapshot(): Promise<TelemetrySnapshot> {
    const engine = this.runner.getState();
    const plan = this.getCurrentPlan(engine.activeModelId ?? undefined);
    const activeVram = engine.status === "running" ? plan.tiers.vram.usedGb : 0;
    const sampled = await this.hardware.sample(engine.lastTokPerSec, activeVram);
    return {
      timestamp: Date.now(),
      gpu: sampled.gpu,
      ramUsedGb: sampled.ramUsedGb,
      ramTotalGb: sampled.ramTotalGb,
      cpuLoadPct: sampled.cpuLoadPct,
      freeDiskGb: sampled.freeDiskGb,
      engine,
      history: sampled.history
    };
  }

  private sendJson(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key, anthropic-version",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS"
    });
    res.end(body);
  }

  private async readBodyBuffer(req: http.IncomingMessage, maxBytes = 20 * 1024 * 1024): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        throw new Error(`Превышен лимит размера запроса (${Math.round(maxBytes / 1024 / 1024)} МБ)`);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  private async readJson<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
    const buf = await this.readBodyBuffer(req, 4 * 1024 * 1024);
    if (buf.byteLength === 0) return {} as T;
    return JSON.parse(buf.toString("utf-8")) as T;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = parsedUrl.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key, anthropic-version",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS"
      });
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/health") {
      this.sendJson(res, 200, { ok: true, service: "SiMplE", engine: this.runner.getState() });
      return;
    }

    if (method === "GET" && pathname === "/api/state") {
      const telemetry = await this.buildTelemetrySnapshot();
      this.sendJson(res, 200, {
        hardware: {
          active: this.hardware.getActiveProfile(),
          detected: this.hardware.getDetectedProfile(),
          presets: HARDWARE_PRESETS
        },
        models: this.getAllModels(),
        localModelCount: this.localModels.length,
        modelDirs: this.runner.getModelDirs(),
        activeModelId: this.activeModelId,
        activePlan: this.getCurrentPlan(),
        engine: this.runner.getState(),
        telemetry,
        logs: this.runner.getLogs(),
        downloads: this.downloader.listTasks(),
        modelsDir: this.runner.getModelsDir(),
        runtimeDir: this.runner.getRuntimeDir(),
        workspaceDir: this.workspace.getRoot()
      });
      return;
    }

    if (method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*"
      });
      this.sseClients.add(res);
      const snap = await this.buildTelemetrySnapshot();
      res.write(`event: telemetry\ndata: ${JSON.stringify(snap)}\n\n`);
      for (const task of this.downloader.listTasks()) {
        res.write(`event: download\ndata: ${JSON.stringify(task)}\n\n`);
      }
      req.on("close", () => {
        this.sseClients.delete(res);
      });
      return;
    }

    // ---- Hardware Select ----
    if (method === "POST" && pathname === "/api/hardware/select") {
      const body = await this.readJson<{ presetId?: string | null; custom?: Record<string, unknown> }>(req);
      let active;
      if (body.custom) {
        active = this.hardware.setOverrideProfile({
          ...this.hardware.getActiveProfile(),
          ...(body.custom as Record<string, never>),
          id: "custom-rig",
          name: String(body.custom.name || "Своя конфигурация")
        });
      } else {
        active = this.hardware.setOverrideProfile(body.presetId ?? null);
      }
      this.sendJson(res, 200, { active, plan: this.getCurrentPlan() });
      return;
    }

    // ---- MoE 4-Tier Planner ----
    if (method === "POST" && pathname === "/api/plan") {
      const body = await this.readJson<{ modelId?: string; options?: Partial<PlanOptions> }>(req);
      if (body.modelId) this.activeModelId = body.modelId;
      if (body.options) this.activePlanOptions = { ...this.activePlanOptions, ...body.options };
      const plan = this.getCurrentPlan(body.modelId, body.options);
      this.sendJson(res, 200, plan);
      return;
    }

    // ---- Runtime 1-Click Install & Release Lookup ----
    if (method === "GET" && pathname === "/api/runtime/release") {
      const backend = (parsedUrl.searchParams.get("backend") ?? "vulkan") as "cuda" | "vulkan" | "cpu";
      const release = await this.runner.fetchLatestLlamaRelease(backend);
      this.sendJson(res, 200, release);
      return;
    }

    if (method === "POST" && pathname === "/api/runtime/install") {
      const body = await this.readJson<{ backend?: "vulkan" | "cuda" | "cpu" }>(req);
      const backend = body.backend ?? "vulkan";
      this.runner.log("info", `Начинаю скачивание и установку llama.cpp (${backend})...`);
      const task = this.downloader.startInstallLlamaRuntime(
        this.runner.getRuntimeDir(),
        backend,
        async () => {
          const bin = await this.runner.detectBinary();
          this.runner.log("info", bin ? `Установлен llama-server: ${bin}` : "Архив llama.cpp распакован.");
        }
      );
      this.sendJson(res, 200, { task });
      return;
    }

    // ---- Hugging Face File Browser & 1-Click Model Download ----
    if (method === "GET" && pathname === "/api/hf/files") {
      const repo = parsedUrl.searchParams.get("repo") ?? "";
      if (!repo) {
        this.sendJson(res, 400, { error: "Укажите параметр repo (например unsloth/Qwen3-4B-GGUF)" });
        return;
      }
      const files = await this.downloader.listHfGgufFiles(repo);
      this.sendJson(res, 200, { repo, files });
      return;
    }

    if (method === "POST" && pathname === "/api/models/download") {
      const body = await this.readJson<{
        modelId?: string;
        hfRepo?: string;
        ggufHint?: string;
        directUrl?: string;
        label?: string;
      }>(req);

      let hfRepo = body.hfRepo;
      let ggufHint = body.ggufHint;
      let label = body.label;

      if (body.modelId) {
        const m = this.findModel(body.modelId);
        hfRepo = hfRepo ?? m.hfRepo;
        ggufHint = ggufHint ?? m.ggufHint;
        label = label ?? m.name;
      }

      if (!hfRepo && !body.directUrl) {
        this.sendJson(res, 400, { error: "Укажите modelId, hfRepo или directUrl для скачивания .gguf" });
        return;
      }

      this.runner.log("info", `Запущено скачивание модели: ${label || hfRepo || body.directUrl}`);
      const task = this.downloader.startDownloadModel({
        modelsDir: this.runner.getModelsDir(),
        hfRepo,
        ggufHint,
        directUrl: body.directUrl,
        label,
        onFinished: async (filePath) => {
          await this.refreshLocalModels();
          const matchingLocal = this.localModels.find(
            (m) => path.resolve(m.localPath ?? "") === path.resolve(filePath)
          );
          if (matchingLocal) {
            this.activeModelId = matchingLocal.id;
          }
          this.runner.log("info", `Модель скачана и готова к запуску: ${path.basename(filePath)}`);
        }
      });
      this.sendJson(res, 200, { task });
      return;
    }

    if (method === "GET" && pathname === "/api/downloads") {
      this.sendJson(res, 200, { downloads: this.downloader.listTasks() });
      return;
    }

    const cancelMatch = /^\/api\/downloads\/([^/]+)\/cancel$/.exec(pathname);
    if (method === "POST" && cancelMatch) {
      const ok = this.downloader.cancel(cancelMatch[1]);
      this.sendJson(res, 200, { ok });
      return;
    }

    // ---- Scan, Custom Model Dirs & Inspect Local GGUF ----
    if (method === "POST" && pathname === "/api/models/scan") {
      const body = await this.readJson<{ extraDirs?: string[] }>(req);
      const local = await this.refreshLocalModels(body.extraDirs ?? []);
      this.sendJson(res, 200, { local, all: this.getAllModels(), modelDirs: this.runner.getModelDirs() });
      return;
    }

    if (method === "POST" && pathname === "/api/models/dirs") {
      const body = await this.readJson<{ path?: string }>(req);
      if (!body.path) {
        this.sendJson(res, 400, { error: "Укажите путь к папке с .gguf моделями" });
        return;
      }
      const modelDirs = await this.runner.addCustomModelDir(body.path);
      const local = await this.refreshLocalModels();
      this.sendJson(res, 200, { modelDirs, local, all: this.getAllModels() });
      return;
    }

    if (method === "POST" && pathname === "/api/models/dirs/remove") {
      const body = await this.readJson<{ path?: string }>(req);
      if (!body.path) {
        this.sendJson(res, 400, { error: "Не указан путь папки" });
        return;
      }
      const modelDirs = await this.runner.removeCustomModelDir(body.path);
      const local = await this.refreshLocalModels();
      this.sendJson(res, 200, { modelDirs, local, all: this.getAllModels() });
      return;
    }

    if (method === "POST" && pathname === "/api/models/inspect-buffer") {
      const fileName = decodeURIComponent(String(req.headers["x-file-name"] ?? "uploaded.gguf"));
      const fileSizeBytes = Number(req.headers["x-file-size"] ?? 0);
      const buf = await this.readBodyBuffer(req, 18 * 1024 * 1024);
      const result = parseGgufHeader(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), {
        fileName,
        fileSizeBytes: fileSizeBytes > 0 ? fileSizeBytes : buf.byteLength
      });
      this.localModels = [result.spec, ...this.localModels.filter((m) => m.id !== result.spec.id)];
      this.activeModelId = result.spec.id;
      const plan = this.getCurrentPlan(result.spec.id);
      this.sendJson(res, 200, { inspection: result, plan });
      return;
    }

    // ---- Engine Lifecycle ----
    if (method === "POST" && pathname === "/api/engine/start") {
      const body = await this.readJson<{
        modelId?: string;
        options?: Partial<PlanOptions>;
        binaryPath?: string;
      }>(req);
      if (body.modelId) this.activeModelId = body.modelId;
      const plan = this.getCurrentPlan(body.modelId, body.options);
      const state = await this.runner.startWithPlan(plan, body.binaryPath);
      this.sendJson(res, 200, { engine: state, plan });
      return;
    }

    if (method === "POST" && pathname === "/api/engine/connect") {
      const body = await this.readJson<{ upstreamUrl?: string; modelName?: string }>(req);
      if (!body.upstreamUrl) {
        this.sendJson(res, 400, { error: "Укажите upstreamUrl (например http://127.0.0.1:11434)" });
        return;
      }
      const state = await this.runner.connectUpstream(body.upstreamUrl, body.modelName || "Local Upstream");
      this.sendJson(res, 200, { engine: state });
      return;
    }

    if (method === "POST" && pathname === "/api/engine/stop") {
      const state = await this.runner.stop();
      this.sendJson(res, 200, { engine: state });
      return;
    }

    if (method === "GET" && pathname === "/api/engine/logs") {
      this.sendJson(res, 200, { logs: this.runner.getLogs() });
      return;
    }

    // ---- Workspace & Agent Approvals ----
    if (method === "GET" && pathname === "/api/workspace/tree") {
      const tree = await this.workspace.listTree();
      this.sendJson(res, 200, { root: this.workspace.getRoot(), tree });
      return;
    }

    if (method === "POST" && pathname === "/api/workspace/root") {
      const body = await this.readJson<{ path?: string }>(req);
      if (!body.path) {
        this.sendJson(res, 400, { error: "Укажите путь к папке" });
        return;
      }
      const root = await this.workspace.setRoot(body.path);
      const tree = await this.workspace.listTree();
      this.sendJson(res, 200, { root, tree });
      return;
    }

    if (method === "GET" && pathname === "/api/workspace/file") {
      const rel = parsedUrl.searchParams.get("path") ?? "";
      const file = await this.workspace.readFile(rel);
      this.sendJson(res, 200, file);
      return;
    }

    if (method === "POST" && pathname === "/api/workspace/file") {
      const body = await this.readJson<{ path?: string; content?: string }>(req);
      if (!body.path) {
        this.sendJson(res, 400, { error: "Не указан путь файла" });
        return;
      }
      const saved = await this.workspace.writeFile(body.path, body.content ?? "");
      this.sendJson(res, 200, saved);
      return;
    }

    if (method === "GET" && pathname === "/api/workspace/approvals") {
      this.sendJson(res, 200, { approvals: this.workspace.listApprovals() });
      return;
    }

    if (method === "POST" && pathname === "/api/workspace/approvals") {
      const body = await this.readJson<{
        toolName: "write_file" | "run_command" | "delete_file";
        summary: string;
        args: Record<string, unknown>;
      }>(req);
      const item = this.workspace.createApproval(body.toolName, body.summary, body.args ?? {});
      this.sendJson(res, 200, item);
      return;
    }

    const approveMatch = /^\/api\/workspace\/approvals\/([^/]+)\/(approve|deny)$/.exec(pathname);
    if (method === "POST" && approveMatch) {
      const [, id, action] = approveMatch;
      const item =
        action === "approve"
          ? await this.workspace.approveAction(id)
          : this.workspace.denyAction(id);
      this.sendJson(res, 200, item);
      return;
    }

    if (method === "GET" && pathname.startsWith("/api/workspace/preview")) {
      const rel = decodeURIComponent(pathname.replace(/^\/api\/workspace\/preview\/?/, ""));
      const raw = this.workspace.readRawFile(rel);
      if (!raw) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Файл не найден в воркспейсе");
        return;
      }
      res.writeHead(200, {
        "Content-Type": raw.mime,
        "Cache-Control": "no-store"
      });
      res.end(raw.buffer);
      return;
    }

    // ---- OpenAI Compatible API ----
    if (method === "GET" && pathname === "/v1/models") {
      const engine = this.runner.getState();
      const models = this.getAllModels().map((m) => ({
        id: m.id,
        object: "model",
        created: Math.floor(Date.now() / 1000),
        owned_by: m.provider,
        downloaded: Boolean(m.localPath),
        active: m.id === engine.activeModelId
      }));
      this.sendJson(res, 200, { object: "list", data: models });
      return;
    }

    if (method === "POST" && pathname === "/v1/chat/completions") {
      const body = await this.readJson<Record<string, unknown>>(req);
      await this.handleOpenAIChat(body, res);
      return;
    }

    // ---- Anthropic Compatible Messages API ----
    if (method === "POST" && pathname === "/v1/messages") {
      const body = await this.readJson<AnthropicRequest>(req);
      await this.handleAnthropicMessages(body, res);
      return;
    }

    if (this.opts.webDistDir && fs.existsSync(this.opts.webDistDir)) {
      this.serveStatic(pathname, res, this.opts.webDistDir);
      return;
    }

    this.sendJson(res, 404, { error: `Маршрут не найден: ${method} ${pathname}` });
  }

  private async handleOpenAIChat(body: Record<string, unknown>, res: http.ServerResponse): Promise<void> {
    const engine = this.runner.getState();
    if (engine.status !== "running" || !engine.upstreamUrl) {
      this.sendJson(res, 503, {
        error:
          engine.status === "starting"
            ? "Модель ещё загружается в память (llama-server запускается). Подождите несколько секунд."
            : "Локальный движок не запущен. Скачайте llama-server и любую .gguf-модель прямо в Studio, затем нажмите «Запустить» (или подключите Ollama во вкладке API)."
      });
      return;
    }

    const stream = Boolean(body.stream);
    const agentMode = Boolean(body.agent_mode);
    const started = Date.now();
    this.runner.recordRequestStart();

    try {
      const incomingMessages = Array.isArray(body.messages)
        ? ([...body.messages] as Array<Record<string, unknown>>)
        : [];
      const lastUser = [...incomingMessages].reverse().find((m) => m.role === "user");
      const userPrompt = typeof lastUser?.content === "string" ? lastUser.content : "";

      const upstreamBody: Record<string, unknown> = { ...body };
      delete upstreamBody.agent_mode;
      if (engine.mode === "upstream-proxy" && engine.activeModelId) {
        upstreamBody.model = engine.activeModelId;
      }

      if (agentMode) {
        const tree = await this.workspace.listTree(2);
        const sysPrompt = buildAgentSystemPrompt(tree);
        const hasSystem = incomingMessages.some((m) => m.role === "system");
        upstreamBody.messages = hasSystem
          ? incomingMessages
          : [{ role: "system", content: sysPrompt }, ...incomingMessages];
        if (!upstreamBody.tools) {
          upstreamBody.tools = AGENT_TOOLS_OPENAI;
          upstreamBody.tool_choice = "auto";
        }
      }

      const upstreamRes = await this.fetchFn(`${engine.upstreamUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(upstreamBody)
      });

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text();
        this.sendJson(res, upstreamRes.status, {
          error: `Бэкенд вернул ошибку (${upstreamRes.status}): ${errText.slice(0, 400)}`
        });
        this.runner.recordRequestEnd();
        return;
      }

      if (stream && upstreamRes.body) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          "Access-Control-Allow-Origin": "*"
        });

        let tokenChunks = 0;
        let fullText = "";
        const toolCallAcc = new Map<number, { name: string; arguments: string }>();
        const decoder = new TextDecoder("utf-8");
        let sseBuf = "";

        const reader = upstreamRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const lines = sseBuf.split("\n");
          sseBuf = lines.pop() ?? "";

          for (const rawLine of lines) {
            const trimmed = rawLine.trim();
            if (!trimmed) continue;
            if (trimmed === "data: [DONE]") continue;
            if (trimmed.startsWith("data:")) {
              tokenChunks += 1;
              const jsonStr = trimmed.slice(5).trim();
              try {
                const parsed = JSON.parse(jsonStr) as {
                  choices?: Array<{
                    delta?: {
                      content?: string;
                      tool_calls?: Array<{ index?: number; function?: { name?: string; arguments?: string } }>;
                    };
                  }>;
                };
                const delta = parsed.choices?.[0]?.delta;
                if (typeof delta?.content === "string") {
                  fullText += delta.content;
                }
                if (Array.isArray(delta?.tool_calls)) {
                  for (const tc of delta.tool_calls) {
                    const idx = tc.index ?? 0;
                    const prev = toolCallAcc.get(idx) ?? { name: "", arguments: "" };
                    if (tc.function?.name) prev.name += tc.function.name;
                    if (tc.function?.arguments) prev.arguments += tc.function.arguments;
                    toolCallAcc.set(idx, prev);
                  }
                }
              } catch {
                // pass through raw SSE line
              }
            }
            res.write(`${rawLine}\n\n`);
          }
        }

        // If agent mode is active, extract any real tool_calls or <write_file>/HTML outputs into confirmation cards!
        if (agentMode) {
          const extracted = extractAgentActions({
            toolCalls: Array.from(toolCallAcc.values()),
            fullText,
            userPrompt
          });
          for (const act of extracted) {
            const approval = this.workspace.createApproval(act.toolName, act.summary, act.args);
            const syntheticChunk = {
              id: `chatcmpl_${crypto.randomBytes(6).toString("hex")}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: String(upstreamBody.model ?? engine.activeModelId ?? "local"),
              choices: [{ index: 0, delta: {}, finish_reason: null }],
              simple_approval: approval
            };
            res.write(`data: ${JSON.stringify(syntheticChunk)}\n\n`);
          }
        }

        res.write("data: [DONE]\n\n");
        res.end();
        const sec = Math.max(0.1, (Date.now() - started) / 1000);
        this.runner.recordRequestEnd(tokenChunks / sec);
        return;
      }

      const json = (await upstreamRes.json()) as Record<string, unknown>;
      const sec = Math.max(0.1, (Date.now() - started) / 1000);
      const outTok = Number((json.usage as Record<string, number> | undefined)?.completion_tokens ?? 30);
      this.runner.recordRequestEnd(outTok / sec);

      if (agentMode) {
        const choiceMsg = ((json.choices as Array<Record<string, unknown>> | undefined)?.[0]?.message ??
          {}) as Record<string, unknown>;
        const fullText = typeof choiceMsg.content === "string" ? choiceMsg.content : "";
        const rawTcs = Array.isArray(choiceMsg.tool_calls)
          ? (choiceMsg.tool_calls as Array<{ function?: { name?: string; arguments?: string } }>).map((tc) => ({
              name: tc.function?.name ?? "",
              arguments: tc.function?.arguments ?? "{}"
            }))
          : [];
        const extracted = extractAgentActions({ toolCalls: rawTcs, fullText, userPrompt });
        if (extracted.length > 0) {
          json.simple_approval = this.workspace.createApproval(
            extracted[0].toolName,
            extracted[0].summary,
            extracted[0].args
          );
        }
      }

      this.sendJson(res, 200, json);
    } catch (err) {
      this.runner.recordRequestEnd();
      throw err;
    }
  }

  private async handleAnthropicMessages(body: AnthropicRequest, res: http.ServerResponse): Promise<void> {
    const engine = this.runner.getState();
    if (engine.status !== "running" || !engine.upstreamUrl) {
      this.sendJson(res, 503, {
        type: "error",
        error: {
          type: "overloaded_error",
          message:
            "SiMplE local engine is not running. Install llama-server and download/start a model in SiMplE Studio."
        }
      });
      return;
    }

    const fallbackModel = engine.activeModelId ?? this.activeModelId;
    const openaiReq = anthropicToOpenAI(body, fallbackModel);
    if (engine.mode === "upstream-proxy" && engine.activeModelId) {
      openaiReq.model = engine.activeModelId;
    }
    const stream = Boolean(body.stream);
    const started = Date.now();
    this.runner.recordRequestStart();

    try {
      const upstreamRes = await this.fetchFn(`${engine.upstreamUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...openaiReq, stream: false })
      });

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text();
        this.sendJson(res, upstreamRes.status, {
          type: "error",
          error: { type: "api_error", message: errText }
        });
        this.runner.recordRequestEnd();
        return;
      }

      const openaiResponse = (await upstreamRes.json()) as Record<string, unknown>;
      const anthropicRes = openAIToAnthropicResponse(openaiResponse, fallbackModel);
      const sec = Math.max(0.1, (Date.now() - started) / 1000);
      const outTok = Number((anthropicRes.usage as Record<string, number>).output_tokens || 24);
      this.runner.recordRequestEnd(outTok / sec);

      if (!stream) {
        this.sendJson(res, 200, anthropicRes);
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        "Access-Control-Allow-Origin": "*"
      });

      res.write(
        formatAnthropicSse("message_start", {
          type: "message_start",
          message: { ...anthropicRes, content: [], stop_reason: null }
        })
      );

      const blocks = anthropicRes.content as Array<Record<string, unknown>>;
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        if (block.type === "text") {
          res.write(
            formatAnthropicSse("content_block_start", {
              type: "content_block_start",
              index: i,
              content_block: { type: "text", text: "" }
            })
          );
          res.write(
            formatAnthropicSse("content_block_delta", {
              type: "content_block_delta",
              index: i,
              delta: { type: "text_delta", text: block.text }
            })
          );
          res.write(formatAnthropicSse("content_block_stop", { type: "content_block_stop", index: i }));
        } else if (block.type === "thinking") {
          res.write(
            formatAnthropicSse("content_block_start", {
              type: "content_block_start",
              index: i,
              content_block: { type: "thinking", thinking: "" }
            })
          );
          res.write(
            formatAnthropicSse("content_block_delta", {
              type: "content_block_delta",
              index: i,
              delta: { type: "thinking_delta", thinking: block.thinking }
            })
          );
          res.write(formatAnthropicSse("content_block_stop", { type: "content_block_stop", index: i }));
        }
      }

      res.write(
        formatAnthropicSse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: anthropicRes.stop_reason, stop_sequence: null },
          usage: { output_tokens: outTok }
        })
      );
      res.write(formatAnthropicSse("message_stop", { type: "message_stop" }));
      res.end();
    } catch (err) {
      this.runner.recordRequestEnd();
      throw err;
    }
  }

  private serveStatic(pathname: string, res: http.ServerResponse, distDir: string): void {
    const target = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    let abs = path.resolve(distDir, target);
    if (!abs.startsWith(path.resolve(distDir)) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      abs = path.join(distDir, "index.html");
    }
    if (!fs.existsSync(abs)) {
      this.sendJson(res, 404, { error: "Web build not found" });
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    const mimes: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".ico": "image/x-icon",
      ".json": "application/json; charset=utf-8"
    };
    res.writeHead(200, { "Content-Type": mimes[ext] ?? "application/octet-stream" });
    fs.createReadStream(abs).pipe(res);
  }
}
