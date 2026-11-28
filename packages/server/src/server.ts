import http from "node:http";
import { Readable } from "node:stream";
import fs from "node:fs";
import os from "node:os";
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
  type SavedChatSession,
  type TelemetrySnapshot
} from "@simple/shared";
import { HardwareProbe } from "./engine/hardwareProbe.js";
import { LlamaRunner } from "./engine/llamaRunner.js";
import { DownloadManager } from "./engine/downloader.js";
import { NetworkShareManager, parsePairingInput } from "./engine/networkShare.js";
import { TunnelManager } from "./engine/tunnelManager.js";
import { WorkspaceManager } from "./workspace/workspaceManager.js";
import { ChatStore } from "./workspace/chatStore.js";
import {
  fetchWebPageText,
  openUrlInSystemBrowser,
  searchYouTube,
  watchYouTubeVideo
} from "./workspace/browserTools.js";
import {
  AGENT_TOOLS_OPENAI,
  buildAgentSystemPrompt,
  extractFallbackActions,
  splitToolCalls,
  type ReadOnlyToolCall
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
  fetchImpl?: typeof fetch;
}

const REMOTE_ALLOWED_PATHS = new Set([
  "/health",
  "/api/peer/info",
  "/v1/models",
  "/v1/chat/completions",
  "/v1/messages"
]);

export class SimpleServer {
  public readonly hardware: HardwareProbe;
  public readonly runner: LlamaRunner;
  public readonly downloader: DownloadManager;
  public readonly network: NetworkShareManager;
  public readonly tunnel: TunnelManager;
  public readonly workspace: WorkspaceManager;
  public readonly chats: ChatStore;
  private server: http.Server | null = null;
  private localModels: ModelSpec[] = [];
  private sseClients = new Set<http.ServerResponse>();
  private telemetryTimer: NodeJS.Timeout | null = null;
  private activeModelId = "qwen3-4b-q4";
  private activePlanOptions: Partial<PlanOptions> = { ctxSize: 32768, kvQuant: "q8_0", turboMode: true };
  private fetchFn: typeof fetch;

  constructor(private opts: SimpleServerOptions) {
    this.hardware = new HardwareProbe(opts.rootDir);
    this.runner = new LlamaRunner(opts.rootDir);
    this.downloader = new DownloadManager();
    this.network = new NetworkShareManager(opts.rootDir, opts.port || 11435);
    this.tunnel = new TunnelManager(opts.rootDir, opts.port || 11435);
    this.workspace = new WorkspaceManager(path.join(opts.rootDir, "workspace-sandbox"));
    this.chats = new ChatStore(opts.rootDir);
    this.fetchFn = opts.fetchImpl ?? fetch;
  }

  async init(): Promise<void> {
    await Promise.all([
      this.runner.init(),
      this.workspace.init(),
      this.chats.init(),
      this.network.init()
    ]);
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

    this.tunnel.onUpdate(() => {
      const payload = `event: network\ndata: ${JSON.stringify(this.getNetworkConfigWithTunnel())}\n\n`;
      for (const client of this.sseClients) {
        client.write(payload);
      }
    });
  }

  private getNetworkConfigWithTunnel() {
    return {
      ...this.network.getConfig(),
      tunnel: this.tunnel.getState()
    };
  }

  async refreshLocalModels(extraDirs: string[] = []): Promise<ModelSpec[]> {
    const scanned = await this.runner.scanLocalModels(extraDirs);
    this.localModels = scanned.map((r) => r.spec);
    return this.localModels;
  }

  getAllModels(): ModelSpec[] {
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
    return planModelTiers(model, hw, {
      rpcNodes: this.runner.getClusterNodes(),
      ...this.activePlanOptions,
      ...overrides
    });
  }

  async start(): Promise<{ port: number; host: string }> {
    await this.init();
    const host = this.opts.host ?? "0.0.0.0";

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
    await this.tunnel.stop();
    await this.runner.stopRpcWorker();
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
    remoteAddress?: string;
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
    (reqStream as unknown as { socket: { remoteAddress: string } }).socket = {
      remoteAddress: opts.remoteAddress ?? "127.0.0.1"
    };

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

  private isLoopback(req: http.IncomingMessage): boolean {
    const addr = req.socket?.remoteAddress ?? "127.0.0.1";
    const isLocalIp = addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
    if (!isLocalIp) return false;
    // Traffic arriving via Cloudflare Quick Tunnel or any reverse proxy connects from 127.0.0.1
    // locally, so we MUST treat proxied/external Host headers as remote untrusted traffic!
    if (
      req.headers["cf-connecting-ip"] ||
      req.headers["cf-ray"] ||
      req.headers["x-forwarded-for"] ||
      req.headers["x-forwarded-host"] ||
      req.headers["forwarded"] ||
      req.headers["x-real-ip"]
    ) {
      return false;
    }
    const hostHeader = String(req.headers.host ?? "").toLowerCase().trim();
    if (hostHeader) {
      const hostOnly = hostHeader.startsWith("[")
        ? hostHeader.slice(0, hostHeader.indexOf("]") + 1)
        : hostHeader.split(":")[0];
      if (hostOnly !== "127.0.0.1" && hostOnly !== "localhost" && hostOnly !== "[::1]") {
        return false;
      }
    }
    return true;
  }

  private async buildTelemetrySnapshot(): Promise<TelemetrySnapshot> {
    const engine = this.runner.getState();
    const plan = this.getCurrentPlan(engine.activeModelId ?? undefined);
    const activeVram = engine.status === "running" && engine.mode === "llama-server" ? plan.tiers.vram.usedGb : 0;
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

  private async executeReadOnlyTool(call: ReadOnlyToolCall): Promise<{
    output: string;
    summary: string;
    youtubeEmbedUrl?: string;
  }> {
    if (call.name === "list_files") {
      const tree = await this.workspace.listTree(3);
      return {
        summary: `Файлы воркспейса (${tree.length})`,
        output: JSON.stringify(tree, null, 2).slice(0, 5000)
      };
    }
    if (call.name === "read_file") {
      const p = String(call.args.path ?? "");
      const file = await this.workspace.readFile(p);
      return {
        summary: `Прочитан файл ${file.path} (${file.size} байт)`,
        output: `FILE: ${file.path}\n---\n${file.content.slice(0, 7500)}`
      };
    }
    if (call.name === "youtube_search") {
      const q = String(call.args.query ?? "");
      const items = await searchYouTube(q, 5, this.fetchFn);
      return {
        summary: `YouTube поиск: «${q}» (${items.length} видео)`,
        youtubeEmbedUrl: items[0]?.embedUrl,
        output:
          items.length === 0
            ? `По запросу "${q}" видео не найдены.`
            : items
                .map(
                  (v, i) =>
                    `${i + 1}. ${v.title} (${v.channel}, ${v.duration}, ${v.views})\n   URL: ${v.url}`
                )
                .join("\n")
      };
    }
    if (call.name === "youtube_watch") {
      const u = String(call.args.url ?? "");
      const info = await watchYouTubeVideo(u, this.fetchFn);
      return {
        summary: `YouTube видео: ${info.title}`,
        youtubeEmbedUrl: info.embedUrl,
        output: `TITLE: ${info.title}\nCHANNEL: ${info.channel}\nURL: ${info.url}\nDESCRIPTION:\n${info.description}\n\nTRANSCRIPT:\n${info.transcript}`
      };
    }
    if (call.name === "web_fetch") {
      const u = String(call.args.url ?? "");
      const page = await fetchWebPageText(u, this.fetchFn);
      return {
        summary: `Веб-страница: ${page.title}`,
        output: `TITLE: ${page.title}\nURL: ${page.url}\nCONTENT:\n${page.text}`
      };
    }
    throw new Error(`Неизвестный инструмент: ${call.name}`);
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

    // Strict security boundary for remote LAN / VPN peers:
    // Remote clients can ONLY access inference routes + /api/peer/info with a valid Bearer token.
    // Host PC's local files, workspace, and shell are NEVER accessible from remote IPs.
    if (!this.isLoopback(req)) {
      if (!this.network.isEnabled()) {
        this.sendJson(res, 403, { error: "Удалённый доступ к этому ПК отключён (Host Mode выключен)." });
        return;
      }
      if (!REMOTE_ALLOWED_PATHS.has(pathname)) {
        this.sendJson(res, 403, { error: "Доступ к локальному интерфейсу и файлам хоста запрещён по сети." });
        return;
      }
      const auth = req.headers.authorization;
      const apiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
      if (!this.network.validateAuthHeader(auth, apiKey)) {
        this.sendJson(res, 401, { error: "Неверный токен подключения SiMplE (Bearer token)." });
        return;
      }
    }

    if (method === "GET" && pathname === "/health") {
      this.sendJson(res, 200, { ok: true, service: "SiMplE", engine: this.runner.getState() });
      return;
    }

    // ---- Remote Peer Info Handshake (for Friend PC Remote GPU pairing) ----
    if (method === "GET" && pathname === "/api/peer/info") {
      const engine = this.runner.getState();
      const hw = this.hardware.getActiveProfile();
      this.sendJson(res, 200, {
        hostName: os.hostname(),
        gpuName: hw.gpuName,
        vramGb: hw.vramGb,
        ramGb: hw.ramGb,
        engineStatus: engine.status,
        activeModelId: engine.activeModelId ?? this.activeModelId,
        activeModelName: engine.activeModelName ?? this.findModel().name
      });
      return;
    }

    // ---- Full App State ----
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
        chats: this.chats.list(),
        network: this.getNetworkConfigWithTunnel(),
        cluster: {
          nodes: this.runner.getClusterNodes(),
          worker: this.runner.getRpcWorkerStatus()
        },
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

    // ---- Saved Chat Sessions ----
    if (method === "GET" && pathname === "/api/chats") {
      this.sendJson(res, 200, { chats: this.chats.list() });
      return;
    }

    if (method === "POST" && pathname === "/api/chats") {
      const body = await this.readJson<Partial<SavedChatSession>>(req);
      if (body.id) {
        const saved = await this.chats.upsert({
          id: body.id,
          title: body.title ?? "Новый чат",
          modelId: body.modelId ?? this.activeModelId,
          createdAt: body.createdAt ?? Date.now(),
          updatedAt: Date.now(),
          messages: body.messages ?? []
        });
        this.sendJson(res, 200, { chat: saved, chats: this.chats.list() });
      } else {
        const created = await this.chats.create(body.title, body.modelId ?? this.activeModelId);
        this.sendJson(res, 200, { chat: created, chats: this.chats.list() });
      }
      return;
    }

    const chatRenameMatch = /^\/api\/chats\/([^/]+)\/rename$/.exec(pathname);
    if (method === "POST" && chatRenameMatch) {
      const body = await this.readJson<{ title?: string }>(req);
      const chat = await this.chats.rename(chatRenameMatch[1], body.title ?? "");
      this.sendJson(res, 200, { chat, chats: this.chats.list() });
      return;
    }

    const chatDelMatch = /^\/api\/chats\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && chatDelMatch) {
      await this.chats.remove(chatDelMatch[1]);
      this.sendJson(res, 200, { ok: true, chats: this.chats.list() });
      return;
    }

    // ---- Direct YouTube & Browser Endpoints ----
    if (method === "GET" && pathname === "/api/youtube/search") {
      const q = parsedUrl.searchParams.get("q") ?? "";
      if (!q.trim()) {
        this.sendJson(res, 400, { error: "Укажите поисковый запрос q" });
        return;
      }
      const items = await searchYouTube(q.trim(), 8, this.fetchFn);
      this.sendJson(res, 200, { query: q, items });
      return;
    }

    if (method === "GET" && pathname === "/api/youtube/watch") {
      const u = parsedUrl.searchParams.get("url") ?? "";
      if (!u.trim()) {
        this.sendJson(res, 400, { error: "Укажите url или ID видео" });
        return;
      }
      const info = await watchYouTubeVideo(u.trim(), this.fetchFn);
      this.sendJson(res, 200, info);
      return;
    }

    if (method === "POST" && pathname === "/api/browser/open") {
      const body = await this.readJson<{ url?: string }>(req);
      if (!body.url) {
        this.sendJson(res, 400, { error: "Укажите url" });
        return;
      }
      const msg = openUrlInSystemBrowser(body.url);
      this.sendJson(res, 200, { ok: true, message: msg });
      return;
    }

    // ---- Network Share (Host Mode), Cloudflare Internet Tunnel & Connect Friend PC ----
    if (method === "GET" && pathname === "/api/network/status") {
      this.sendJson(res, 200, this.getNetworkConfigWithTunnel());
      return;
    }

    if (method === "POST" && pathname === "/api/network/share") {
      const body = await this.readJson<{ enabled?: boolean }>(req);
      const cfg = await this.network.setEnabled(Boolean(body.enabled));
      if (!cfg.enabled) {
        await this.tunnel.stop();
      }
      this.runner.log(
        "info",
        cfg.enabled
          ? `Режим раздачи ИИ (Host Mode) ВКЛЮЧЁН на порту ${cfg.port}`
          : "Режим раздачи ИИ (Host Mode) выключен"
      );
      this.sendJson(res, 200, this.getNetworkConfigWithTunnel());
      return;
    }

    if (method === "POST" && pathname === "/api/network/rotate-token") {
      const cfg = await this.network.rotateToken();
      this.tunnel.updateToken(cfg.token);
      this.sendJson(res, 200, this.getNetworkConfigWithTunnel());
      return;
    }

    if (method === "POST" && pathname === "/api/network/tunnel/start") {
      const cfg = await this.network.setEnabled(true);
      this.tunnel.start(cfg.token, (lvl, msg) => this.runner.log(lvl, msg));
      this.sendJson(res, 200, this.getNetworkConfigWithTunnel());
      return;
    }

    if (method === "POST" && pathname === "/api/network/tunnel/stop") {
      await this.tunnel.stop();
      this.sendJson(res, 200, this.getNetworkConfigWithTunnel());
      return;
    }

    if (method === "POST" && pathname === "/api/network/connect-peer") {
      const body = await this.readJson<{ pairingCode?: string; token?: string; modelId?: string }>(req);
      if (!body.pairingCode) {
        this.sendJson(res, 400, { error: "Вставьте код подключения друга (simple://ip:11435#токен)" });
        return;
      }
      const { baseUrl, token } = parsePairingInput(body.pairingCode, body.token);
      const probeHeaders: Record<string, string> = {};
      if (token) probeHeaders.Authorization = `Bearer ${token}`;

      let probe: Response;
      try {
        probe = await this.fetchFn(`${baseUrl}/api/peer/info`, {
          headers: probeHeaders,
          signal: AbortSignal.timeout(15000)
        });
      } catch (err) {
        this.sendJson(res, 502, {
          error: `Не удалось достучаться до ПК друга (${(err as Error).message}). Если интернет-туннель только создан, подождите 5 секунд и нажмите «Подключиться» ещё раз.`
        });
        return;
      }
      if (!probe.ok) {
        const errText = await probe.text();
        this.sendJson(res, probe.status, {
          error: `Не удалось подключиться к ПК друга (${probe.status}): ${errText.slice(0, 200)}`
        });
        return;
      }
      const peerInfo = (await probe.json()) as {
        hostName: string;
        gpuName: string;
        vramGb: number;
        engineStatus: string;
        activeModelId: string;
        activeModelName: string;
      };

      const engine = await this.runner.connectRemotePeer({
        baseUrl,
        token,
        peerName: `${peerInfo.hostName} (${peerInfo.gpuName})`,
        modelId: body.modelId || peerInfo.activeModelId || "remote-model",
        modelName: peerInfo.activeModelName || "Remote Model"
      });
      this.sendJson(res, 200, { engine, peerInfo });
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

    // ---- Hugging Face Browser & Model Downloads ----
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

    // ---- Multi-PC RPC Cluster (combine VRAM + RAM across PCs) ----
    if (method === "POST" && pathname === "/api/cluster/nodes") {
      const body = await this.readJson<{
        id?: string;
        name?: string;
        address?: string;
        vramGb?: number;
        ramGb?: number;
        enabled?: boolean;
      }>(req);
      if (!body.address?.trim()) {
        this.sendJson(res, 400, { error: "Укажите адрес RPC-узла (например 192.168.1.50:50052)" });
        return;
      }
      const nodes = await this.runner.saveClusterNode({
        id: body.id || `rpc_${crypto.randomBytes(4).toString("hex")}`,
        name: body.name?.trim() || body.address.trim(),
        address: body.address.trim(),
        vramGb: Number(body.vramGb) || 8,
        ramGb: Number(body.ramGb) || 32,
        enabled: body.enabled ?? true
      });
      this.sendJson(res, 200, { nodes, plan: this.getCurrentPlan() });
      return;
    }

    const clusterDelMatch = /^\/api\/cluster\/nodes\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && clusterDelMatch) {
      const nodes = await this.runner.removeClusterNode(clusterDelMatch[1]);
      this.sendJson(res, 200, { nodes, plan: this.getCurrentPlan() });
      return;
    }

    if (method === "POST" && pathname === "/api/cluster/worker/start") {
      const body = await this.readJson<{ port?: number }>(req);
      const worker = await this.runner.startRpcWorker(body.port ?? 50052);
      this.sendJson(res, 200, { worker });
      return;
    }

    if (method === "POST" && pathname === "/api/cluster/worker/stop") {
      const worker = await this.runner.stopRpcWorker();
      this.sendJson(res, 200, { worker });
      return;
    }

    if (method === "POST" && pathname === "/api/engine/connect") {
      const body = await this.readJson<{ upstreamUrl?: string; modelName?: string; apiKey?: string }>(req);
      if (!body.upstreamUrl) {
        this.sendJson(res, 400, { error: "Укажите upstreamUrl (например http://127.0.0.1:11434 или https://api.deepseek.com)" });
        return;
      }
      const state = await this.runner.connectUpstream(
        body.upstreamUrl,
        body.modelName || "External Model",
        body.apiKey
      );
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
        toolName: "write_file" | "run_command" | "delete_file" | "open_browser";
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
      // Remote clients must NEVER trigger host-side agent tools!
      if (!this.isLoopback(req)) {
        body.agent_mode = false;
      }
      await this.handleOpenAIChat(body, res);
      return;
    }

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

  private buildUpstreamHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = this.runner.getRemoteAuthToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  private async handleOpenAIChat(body: Record<string, unknown>, res: http.ServerResponse): Promise<void> {
    const engine = this.runner.getState();
    if (engine.status !== "running" || !engine.upstreamUrl) {
      this.sendJson(res, 503, {
        error:
          engine.status === "starting"
            ? "Модель ещё загружается в память (llama-server запускается). Подождите несколько секунд."
            : "Локальный движок не запущен. Запустите модель в Studio или подключитесь к ПК друга во вкладке «Сеть / API»."
      });
      return;
    }

    const stream = Boolean(body.stream);
    const agentMode = Boolean(body.agent_mode);
    const fastMode = Boolean(body.fast_mode);
    const lang = body.ui_lang === "en" ? "en" : "ru";
    const started = Date.now();
    this.runner.recordRequestStart();

    try {
      const incomingMessages = Array.isArray(body.messages)
        ? ([...body.messages] as Array<Record<string, unknown>>)
        : [];
      const lastUser = [...incomingMessages].reverse().find((m) => m.role === "user");
      const userPrompt = typeof lastUser?.content === "string" ? lastUser.content : "";

      const baseBody: Record<string, unknown> = { ...body };
      delete baseBody.agent_mode;
      delete baseBody.fast_mode;
      delete baseBody.ui_lang;

      if ((engine.mode === "upstream-proxy" || engine.mode === "remote-peer") && engine.activeModelId) {
        baseBody.model = engine.activeModelId;
      }

      if (fastMode) {
        baseBody.chat_template_kwargs = { enable_thinking: false };
      }

      let conversation = incomingMessages;
      if (agentMode) {
        const tree = await this.workspace.listTree(3);
        const sysPrompt = buildAgentSystemPrompt(tree, this.workspace.getRoot(), lang);
        const hasSystem = incomingMessages.some((m) => m.role === "system");
        conversation = hasSystem
          ? incomingMessages
          : [{ role: "system", content: sysPrompt }, ...incomingMessages];
        if (!baseBody.tools) {
          baseBody.tools = AGENT_TOOLS_OPENAI;
          baseBody.tool_choice = "auto";
        }
      }

      const upstreamHeaders = this.buildUpstreamHeaders();

      // Multi-step local agent loop: executes read-only tools (list_files, read_file, youtube_search,
      // youtube_watch, web_fetch) on THIS PC even when the AI model itself runs on a friend's Remote GPU!
      if (stream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          "Access-Control-Allow-Origin": "*"
        });

        let tokenChunks = 0;
        const maxAgentTurns = agentMode ? 3 : 1;

        for (let turn = 0; turn < maxAgentTurns; turn++) {
          const turnBody = { ...baseBody, messages: conversation, stream: true };
          const upstreamRes = await this.fetchFn(`${engine.upstreamUrl}/v1/chat/completions`, {
            method: "POST",
            headers: upstreamHeaders,
            body: JSON.stringify(turnBody)
          });

          if (!upstreamRes.ok || !upstreamRes.body) {
            const errText = await upstreamRes.text().catch(() => "");
            const errChunk = {
              id: `err_${crypto.randomBytes(4).toString("hex")}`,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: String(baseBody.model ?? "local"),
              choices: [
                {
                  index: 0,
                  delta: { content: `\n\n**Ошибка бэкенда (${upstreamRes.status}):** ${errText.slice(0, 300)}` },
                  finish_reason: "stop"
                }
              ]
            };
            res.write(`data: ${JSON.stringify(errChunk)}\n\n`);
            break;
          }

          let fullText = "";
          const toolCallAcc = new Map<number, { id: string; name: string; arguments: string }>();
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
              if (!trimmed || trimmed === "data: [DONE]") continue;
              if (trimmed.startsWith("data:")) {
                tokenChunks += 1;
                const jsonStr = trimmed.slice(5).trim();
                try {
                  const parsed = JSON.parse(jsonStr) as {
                    choices?: Array<{
                      delta?: {
                        content?: string;
                        tool_calls?: Array<{
                          index?: number;
                          id?: string;
                          function?: { name?: string; arguments?: string };
                        }>;
                      };
                    }>;
                  };
                  const delta = parsed.choices?.[0]?.delta;
                  if (typeof delta?.content === "string") fullText += delta.content;
                  if (Array.isArray(delta?.tool_calls)) {
                    for (const tc of delta.tool_calls) {
                      const idx = tc.index ?? 0;
                      const prev = toolCallAcc.get(idx) ?? {
                        id: tc.id || `call_${crypto.randomBytes(4).toString("hex")}`,
                        name: "",
                        arguments: ""
                      };
                      if (tc.id) prev.id = tc.id;
                      if (tc.function?.name) prev.name += tc.function.name;
                      if (tc.function?.arguments) prev.arguments += tc.function.arguments;
                      toolCallAcc.set(idx, prev);
                    }
                  }
                } catch {
                  // pass through
                }
              }
              res.write(`${rawLine}\n\n`);
            }
          }

          if (!agentMode) break;

          const { readOnly, mutating } = splitToolCalls(Array.from(toolCallAcc.values()));

          // Execute safe read-only tools locally and continue loop so the remote/local AI sees the real result!
          if (readOnly.length > 0 && turn < maxAgentTurns - 1) {
            const assistantToolMsg = {
              role: "assistant",
              content: fullText || null,
              tool_calls: readOnly.map((tc) => ({
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: JSON.stringify(tc.args) }
              }))
            };
            conversation = [...conversation, assistantToolMsg];

            for (const call of readOnly) {
              try {
                const resTool = await this.executeReadOnlyTool(call);
                conversation.push({
                  role: "tool",
                  tool_call_id: call.id,
                  content: resTool.output
                });
                res.write(
                  `data: ${JSON.stringify({
                    choices: [{ index: 0, delta: {}, finish_reason: null }],
                    simple_tool_event: { tool: call.name, summary: resTool.summary, ok: true },
                    simple_youtube_embed: resTool.youtubeEmbedUrl
                  })}\n\n`
                );
              } catch (toolErr) {
                const msg = (toolErr as Error).message;
                conversation.push({
                  role: "tool",
                  tool_call_id: call.id,
                  content: `ERROR: ${msg}`
                });
                res.write(
                  `data: ${JSON.stringify({
                    choices: [{ index: 0, delta: {}, finish_reason: null }],
                    simple_tool_event: { tool: call.name, summary: `Ошибка: ${msg}`, ok: false }
                  })}\n\n`
                );
              }
            }
            continue;
          }

          const allMutating =
            mutating.length > 0 ? mutating : extractFallbackActions(fullText, userPrompt);
          for (const act of allMutating) {
            const approval = this.workspace.createApproval(act.toolName, act.summary, act.args);
            res.write(
              `data: ${JSON.stringify({
                choices: [{ index: 0, delta: {}, finish_reason: null }],
                simple_approval: approval
              })}\n\n`
            );
          }
          break;
        }

        res.write("data: [DONE]\n\n");
        res.end();
        const sec = Math.max(0.1, (Date.now() - started) / 1000);
        this.runner.recordRequestEnd(tokenChunks / sec);
        return;
      }

      // Non-streaming OpenAI request
      const upstreamRes = await this.fetchFn(`${engine.upstreamUrl}/v1/chat/completions`, {
        method: "POST",
        headers: upstreamHeaders,
        body: JSON.stringify({ ...baseBody, messages: conversation, stream: false })
      });

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text();
        this.sendJson(res, upstreamRes.status, {
          error: `Бэкенд вернул ошибку (${upstreamRes.status}): ${errText.slice(0, 400)}`
        });
        this.runner.recordRequestEnd();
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
          ? (choiceMsg.tool_calls as Array<{ id?: string; function?: { name?: string; arguments?: string } }>).map(
              (tc, i) => ({
                id: tc.id ?? `call_${i}`,
                name: tc.function?.name ?? "",
                arguments: tc.function?.arguments ?? "{}"
              })
            )
          : [];
        const { mutating } = splitToolCalls(rawTcs);
        const actions = mutating.length > 0 ? mutating : extractFallbackActions(fullText, userPrompt);
        if (actions.length > 0) {
          json.simple_approval = this.workspace.createApproval(
            actions[0].toolName,
            actions[0].summary,
            actions[0].args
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
            "SiMplE local engine is not running. Start a local model or connect a Remote GPU peer in SiMplE Studio."
        }
      });
      return;
    }

    const fallbackModel = engine.activeModelId ?? this.activeModelId;
    const openaiReq = anthropicToOpenAI(body, fallbackModel);
    if ((engine.mode === "upstream-proxy" || engine.mode === "remote-peer") && engine.activeModelId) {
      openaiReq.model = engine.activeModelId;
    }
    const stream = Boolean(body.stream);
    const started = Date.now();
    this.runner.recordRequestStart();

    try {
      const upstreamRes = await this.fetchFn(`${engine.upstreamUrl}/v1/chat/completions`, {
        method: "POST",
        headers: this.buildUpstreamHeaders(),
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
