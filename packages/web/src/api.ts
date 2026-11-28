import type {
  ClusterNode,
  DownloadTaskState,
  EngineRuntimeState,
  GgufInspectionResult,
  HardwareProfile,
  MessageTokenStats,
  ModelSpec,
  NetworkShareConfig,
  PendingToolApproval,
  PlanOptions,
  RemotePeerModel,
  SavedChatSession,
  TelemetrySnapshot,
  TierPlan,
  WorkspaceNode
} from "@simple/shared";

export interface RpcWorkerStatus {
  running: boolean;
  port: number;
  pid: number | null;
  binaryFound: boolean;
}

export interface ModelDirEntry {
  path: string;
  source: "SiMplE" | "LM Studio" | "Пользовательская";
  exists: boolean;
  removable: boolean;
}

export interface YouTubeSearchItem {
  videoId: string;
  title: string;
  channel: string;
  duration: string;
  views: string;
  url: string;
  embedUrl: string;
}

export interface AppStateResponse {
  hardware: {
    active: HardwareProfile;
    detected: HardwareProfile;
    presets: HardwareProfile[];
  };
  models: ModelSpec[];
  localModelCount: number;
  modelDirs: ModelDirEntry[];
  activeModelId: string;
  activePlan: TierPlan;
  engine: EngineRuntimeState;
  telemetry: TelemetrySnapshot;
  logs: Array<{ t: number; level: string; message: string }>;
  downloads: DownloadTaskState[];
  chats: SavedChatSession[];
  network: NetworkShareConfig;
  cluster: {
    nodes: ClusterNode[];
    worker: RpcWorkerStatus;
  };
  modelsDir: string;
  runtimeDir: string;
  workspaceDir: string;
}

export interface HfRepoFile {
  path: string;
  size: number;
  downloadUrl: string;
}

export interface HfModelSearchItem {
  id: string;
  downloads: number;
  likes: number;
  lastModified?: string;
  tags: string[];
  uncensored: boolean;
}

async function reqJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  getState: () => reqJson<AppStateResponse>("/api/state"),

  selectHardware: (presetId: string | null, custom?: Partial<HardwareProfile>) =>
    reqJson<{ active: HardwareProfile; plan: TierPlan }>("/api/hardware/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(custom ? { custom } : { presetId })
    }),

  computePlan: (modelId: string, options: Partial<PlanOptions>) =>
    reqJson<TierPlan>("/api/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modelId, options })
    }),

  scanModels: (extraDirs?: string[]) =>
    reqJson<{ local: ModelSpec[]; all: ModelSpec[]; modelDirs: ModelDirEntry[] }>("/api/models/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ extraDirs })
    }),

  addModelDir: (dirPath: string) =>
    reqJson<{ modelDirs: ModelDirEntry[]; local: ModelSpec[]; all: ModelSpec[] }>("/api/models/dirs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: dirPath })
    }),

  removeModelDir: (dirPath: string) =>
    reqJson<{ modelDirs: ModelDirEntry[]; local: ModelSpec[]; all: ModelSpec[] }>("/api/models/dirs/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: dirPath })
    }),

  inspectGgufFile: async (file: File): Promise<{ inspection: GgufInspectionResult; plan: TierPlan }> => {
    const slice = file.slice(0, Math.min(file.size, 16 * 1024 * 1024));
    const buf = await slice.arrayBuffer();
    const res = await fetch("/api/models/inspect-buffer", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-file-name": encodeURIComponent(file.name),
        "x-file-size": String(file.size)
      },
      body: buf
    });
    const data = (await res.json()) as { inspection: GgufInspectionResult; plan: TierPlan; error?: string };
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  },

  installRuntime: (backend: "vulkan" | "cuda" | "cpu") =>
    reqJson<{ task: DownloadTaskState }>("/api/runtime/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ backend })
    }),

  searchHfModels: (q: string, limit = 24) =>
    reqJson<{ query: string; items: HfModelSearchItem[] }>(
      `/api/hf/search?q=${encodeURIComponent(q)}&limit=${limit}`
    ),

  listHfFiles: (repo: string) =>
    reqJson<{ repo: string; files: HfRepoFile[] }>(`/api/hf/files?repo=${encodeURIComponent(repo)}`),

  downloadModel: (params: {
    modelId?: string;
    hfRepo?: string;
    ggufHint?: string;
    directUrl?: string;
    label?: string;
  }) =>
    reqJson<{ task: DownloadTaskState }>("/api/models/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params)
    }),

  cancelDownload: (id: string) =>
    reqJson<{ ok: boolean }>(`/api/downloads/${id}/cancel`, { method: "POST" }),

  startEngine: (modelId: string, options: Partial<PlanOptions>, binaryPath?: string) =>
    reqJson<{ engine: EngineRuntimeState; plan: TierPlan }>("/api/engine/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modelId, options, binaryPath })
    }),

  connectUpstream: (upstreamUrl: string, modelName: string, apiKey?: string) =>
    reqJson<{ engine: EngineRuntimeState }>("/api/engine/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ upstreamUrl, modelName, apiKey })
    }),

  saveClusterNode: (node: Partial<ClusterNode>) =>
    reqJson<{ nodes: ClusterNode[]; plan: TierPlan }>("/api/cluster/nodes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(node)
    }),

  removeClusterNode: (id: string) =>
    reqJson<{ nodes: ClusterNode[]; plan: TierPlan }>(`/api/cluster/nodes/${id}`, {
      method: "DELETE"
    }),

  startRpcWorker: (port = 50052) =>
    reqJson<{ worker: RpcWorkerStatus }>("/api/cluster/worker/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ port })
    }),

  stopRpcWorker: () =>
    reqJson<{ worker: RpcWorkerStatus }>("/api/cluster/worker/stop", { method: "POST" }),

  stopEngine: () =>
    reqJson<{ engine: EngineRuntimeState }>("/api/engine/stop", { method: "POST" }),

  // Saved Chats
  listChats: () => reqJson<{ chats: SavedChatSession[] }>("/api/chats"),

  saveChat: (session: Partial<SavedChatSession>) =>
    reqJson<{ chat: SavedChatSession; chats: SavedChatSession[] }>("/api/chats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(session)
    }),

  deleteChat: (id: string) =>
    reqJson<{ ok: boolean; chats: SavedChatSession[] }>(`/api/chats/${id}`, { method: "DELETE" }),

  // YouTube & Browser
  youtubeSearch: (q: string) =>
    reqJson<{ query: string; items: YouTubeSearchItem[] }>(`/api/youtube/search?q=${encodeURIComponent(q)}`),

  openBrowser: (url: string) =>
    reqJson<{ ok: boolean; message: string }>("/api/browser/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url })
    }),

  // Network Share & Remote Friend PC
  setNetworkShare: (enabled: boolean) =>
    reqJson<NetworkShareConfig>("/api/network/share", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled })
    }),

  rotateNetworkToken: () =>
    reqJson<NetworkShareConfig>("/api/network/rotate-token", { method: "POST" }),

  startTunnel: () =>
    reqJson<NetworkShareConfig>("/api/network/tunnel/start", { method: "POST" }),

  stopTunnel: () =>
    reqJson<NetworkShareConfig>("/api/network/tunnel/stop", { method: "POST" }),

  connectPeer: (pairingCode: string, token?: string) =>
    reqJson<{
      engine: EngineRuntimeState;
      peerInfo: {
        hostName: string;
        gpuName: string;
        vramGb: number;
        activeModelName: string;
        models?: RemotePeerModel[];
      };
    }>("/api/network/connect-peer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairingCode, token })
    }),

  refreshPeerModels: () =>
    reqJson<{ engine: EngineRuntimeState; models: RemotePeerModel[] }>("/api/network/peer/models"),

  selectPeerModel: (modelId: string) =>
    reqJson<{ engine: EngineRuntimeState; models: RemotePeerModel[] }>("/api/network/peer/select-model", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modelId })
    }),

  // Workspace
  getWorkspaceTree: () => reqJson<{ root: string; tree: WorkspaceNode[] }>("/api/workspace/tree"),

  setWorkspaceRoot: (dirPath: string) =>
    reqJson<{ root: string; tree: WorkspaceNode[] }>("/api/workspace/root", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: dirPath })
    }),

  readWorkspaceFile: (filePath: string) =>
    reqJson<{ path: string; content: string; size: number }>(
      `/api/workspace/file?path=${encodeURIComponent(filePath)}`
    ),

  writeWorkspaceFile: (filePath: string, content: string) =>
    reqJson<{ path: string; size: number }>("/api/workspace/file", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: filePath, content })
    }),

  getApprovals: () => reqJson<{ approvals: PendingToolApproval[] }>("/api/workspace/approvals"),

  approveAction: (id: string) =>
    reqJson<PendingToolApproval>(`/api/workspace/approvals/${id}/approve`, { method: "POST" }),

  denyAction: (id: string) =>
    reqJson<PendingToolApproval>(`/api/workspace/approvals/${id}/deny`, { method: "POST" })
};

export async function streamChatCompletion(params: {
  model: string;
  messages: Array<{ role: "user" | "assistant" | "system"; content: string }>;
  agentMode: boolean;
  autoPcAgent: boolean;
  fastMode: boolean;
  uiLang: "ru" | "en";
  signal?: AbortSignal;
  onDelta: (delta: {
    content?: string;
    thinking?: string;
    stats?: MessageTokenStats;
    approval?: PendingToolApproval;
    toolEvent?: { tool: string; summary: string; ok: boolean; output?: string };
    youtubeEmbedUrl?: string;
  }) => void;
}): Promise<void> {
  const res = await fetch("/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: params.signal,
    body: JSON.stringify({
      model: params.model,
      messages: params.messages,
      stream: true,
      agent_mode: params.agentMode,
      auto_pc_agent: params.autoPcAgent,
      fast_mode: params.fastMode,
      ui_lang: params.uiLang
    })
  });

  if (!res.ok || !res.body) {
    let msg = `API error (${res.status})`;
    try {
      const errJson = (await res.json()) as { error?: string };
      if (errJson.error) msg = errJson.error;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith("data:")) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") continue;
      try {
        const parsed = JSON.parse(dataStr) as {
          choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>;
          simple_stats?: MessageTokenStats;
          simple_approval?: PendingToolApproval;
          simple_tool_event?: { tool: string; summary: string; ok: boolean; output?: string };
          simple_youtube_embed?: string;
        };
        const delta = parsed.choices?.[0]?.delta;
        if (
          delta?.content ||
          delta?.reasoning_content ||
          parsed.simple_stats ||
          parsed.simple_approval ||
          parsed.simple_tool_event ||
          parsed.simple_youtube_embed
        ) {
          params.onDelta({
            content: delta?.content,
            thinking: delta?.reasoning_content,
            stats: parsed.simple_stats,
            approval: parsed.simple_approval,
            toolEvent: parsed.simple_tool_event,
            youtubeEmbedUrl: parsed.simple_youtube_embed
          });
        }
      } catch {
        // ignore partial json
      }
    }
  }
}
