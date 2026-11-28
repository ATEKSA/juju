export type GpuVendor = "nvidia" | "amd" | "intel" | "apple" | "cpu";
export type KvQuant = "f16" | "q8_0" | "q4_0";
export type KvCompression = "gqa" | "mla" | "ced";
export type FitVerdict = "optimal" | "good" | "tight" | "ssd-stream" | "extreme-stream" | "oom";
export type BottleneckType = "vram-bandwidth" | "ram-bandwidth" | "ssd-io" | "oom";

export interface ClusterNode {
  id: string;
  name: string;
  address: string; // e.g. 192.168.1.50:50052
  vramGb: number;
  ramGb: number;
  enabled: boolean;
}

export interface HardwareProfile {
  id: string;
  name: string;
  gpuName: string;
  gpuVendor: GpuVendor;
  vramGb: number;
  vramBandwidthGbps: number;
  ramGb: number;
  ramBandwidthGbps: number;
  freeDiskGb: number;
  diskReadGbps: number;
  cpuName: string;
  cpuCores: number;
  cpuThreads: number;
  isDetected?: boolean;
  notes?: string;
}

export interface ModelSpec {
  id: string;
  name: string;
  family: string;
  provider: string;
  architecture: string;
  isMoE: boolean;
  totalParamsB: number;
  activeParamsB: number;
  activePrefillParamsB?: number;
  blockCount: number;
  expertCount: number;
  expertUsedCount: number;
  headCount: number;
  headCountKv: number;
  headDim: number;
  kvCompression: KvCompression;
  /** Bytes per token at F16 (or native compressed KV for CED/MLA) */
  kvBytesPerTokenBase: number;
  defaultCtx: number;
  maxCtx: number;
  quant: string;
  fileSizeGb: number;
  denseAndSharedGb: number;
  routedExpertsGb: number;
  engramTableGb: number;
  hfRepo?: string;
  ggufHint?: string;
  supportsVision: boolean;
  supportsThinking: boolean;
  uncensored?: boolean;
  draftModelId?: string;
  notes: string;
  source: "catalog" | "local-gguf";
  localPath?: string;
}

export interface PlanOptions {
  ctxSize: number;
  kvQuant: KvQuant;
  vramReserveGb: number;
  ramReserveGb: number;
  hotExpertLayersOverride: number | "auto";
  useSpeculative: boolean;
  draftModelPath?: string;
  mmapPolicy: "auto" | "on" | "off";
  flashAttn: boolean;
  turboMode: boolean;
  extremeStream: boolean;
  rpcNodes?: ClusterNode[];
  lang?: "ru" | "en";
  batchSize: number;
  ubatchSize: number;
  host: string;
  port: number;
  modelPath?: string;
}

export interface TierAllocation {
  vram: {
    totalGb: number;
    reserveGb: number;
    budgetGb: number;
    denseSharedGb: number;
    kvCacheGb: number;
    hotExpertsGb: number;
    hotExpertLayers: number;
    totalMoELayers: number;
    usedGb: number;
    utilizationPct: number;
  };
  ram: {
    totalGb: number;
    reserveGb: number;
    budgetGb: number;
    spilledDenseGb: number;
    warmExpertsGb: number;
    warmExpertLayers: number;
    usedGb: number;
    utilizationPct: number;
  };
  ssd: {
    freeDiskGb: number;
    modelDiskGb: number;
    coldExpertsGb: number;
    engramStreamGb: number;
    coldExpertLayers: number;
    mmapEnabled: boolean;
    diskEnough: boolean;
  };
  speculative: {
    enabled: boolean;
    draftHint?: string;
    estimatedSpeedup: number;
  };
}

export interface TierPlan {
  model: ModelSpec;
  hardware: HardwareProfile;
  options: PlanOptions;
  tiers: TierAllocation;
  fitVerdict: FitVerdict;
  fitLabel: string;
  fitSummary: string;
  warnings: string[];
  recommendations: string[];
  performance: {
    estDecodeTokPerSec: number;
    estPrefillTokPerSec: number;
    hotExpertRatioPct: number;
    activeReadVramMb: number;
    activeReadRamMb: number;
    activeReadSsdMb: number;
    bottleneck: BottleneckType;
  };
  llamaServer: {
    binary: string;
    args: string[];
    commandLine: string;
    tensorOverrides: string[];
    nGpuLayers: number;
    nCpuMoeLayers: number;
  };
}

export interface GgufTensorSummary {
  name: string;
  ggmlType: number;
  ggmlTypeName: string;
  dims: number[];
  bytes: number;
  category: "dense_shared" | "moe_expert" | "engram_lookup";
  layerIndex?: number;
}

export interface GgufInspectionResult {
  fileName: string;
  filePath?: string;
  fileSizeBytes: number;
  version: number;
  tensorCount: number;
  metadataCount: number;
  architecture: string;
  modelName: string;
  fileType?: number;
  quantLabel: string;
  blockCount: number;
  expertCount: number;
  expertUsedCount: number;
  embeddingLength: number;
  contextLength: number;
  headCount: number;
  headCountKv: number;
  headDim: number;
  isMoE: boolean;
  denseSharedBytes: number;
  moeExpertBytes: number;
  engramLookupBytes: number;
  totalTensorBytes: number;
  moeLayerCount: number;
  sampleTensors: GgufTensorSummary[];
  spec: ModelSpec;
}

export interface GpuLiveMetrics {
  name: string;
  vendor: GpuVendor;
  vramUsedMb: number;
  vramTotalMb: number;
  utilizationPct: number;
  temperatureC: number | null;
  powerWatts: number | null;
  liveSource: "nvidia-smi" | "estimated";
}

export interface DownloadTaskState {
  id: string;
  kind: "runtime" | "model";
  label: string;
  status: "downloading" | "extracting" | "done" | "error" | "cancelled";
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedMbps: number;
  targetPath?: string;
  error?: string;
}

export interface RemotePeerModel {
  id: string;
  name: string;
  provider: string;
  quant: string;
  fileSizeGb: number;
  isMoE: boolean;
  active: boolean;
  supportsThinking: boolean;
}

export interface MessageTokenStats {
  totalTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  promptTokens?: number;
  tokPerSec: number;
  elapsedSec: number;
  done?: boolean;
}

export interface EngineRuntimeState {
  status: "stopped" | "starting" | "running" | "error";
  mode: "llama-server" | "upstream-proxy" | "remote-peer";
  llamaBinaryPath: string | null;
  llamaFound: boolean;
  activeModelId: string | null;
  activeModelName: string | null;
  activeModelPath: string | null;
  upstreamUrl: string | null;
  remotePeerName: string | null;
  remoteModels?: RemotePeerModel[];
  remoteEngineStatus?: "stopped" | "starting" | "running" | "error";
  pid: number | null;
  startedAt: number | null;
  lastError: string | null;
  lastCommand: string | null;
  activeRequests: number;
  totalRequests: number;
  lastTokPerSec: number;
  lastPrefillTokPerSec: number;
}

export interface TunnelState {
  status: "stopped" | "downloading" | "starting" | "running" | "error";
  publicUrl: string | null;
  pairingCode: string | null;
  binaryFound: boolean;
  downloadPct: number;
  error: string | null;
}

export interface NetworkShareConfig {
  enabled: boolean;
  port: number;
  token: string;
  addresses: Array<{ iface: string; ip: string; pairingCode: string }>;
  tunnel?: TunnelState;
}

export interface SavedChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  stats?: MessageTokenStats;
  approvalId?: string;
  approvalIds?: string[];
  toolLog?: Array<{ tool: string; summary: string; ok: boolean; output?: string }>;
  youtubeEmbedUrl?: string;
  createdAt: number;
}

export interface SavedChatSession {
  id: string;
  title: string;
  modelId: string;
  createdAt: number;
  updatedAt: number;
  messages: SavedChatMessage[];
}

export interface PendingToolApproval {
  id: string;
  toolName:
    | "write_file"
    | "edit_file"
    | "run_command"
    | "delete_file"
    | "move_file"
    | "open_browser"
    | "open_app"
    | "clipboard";
  summary: string;
  args: Record<string, unknown>;
  createdAt: number;
  status: "pending" | "approved" | "denied" | "executed" | "failed";
  result?: string;
}

export interface TelemetrySnapshot {
  timestamp: number;
  gpu: GpuLiveMetrics;
  ramUsedGb: number;
  ramTotalGb: number;
  cpuLoadPct: number;
  freeDiskGb: number;
  engine: EngineRuntimeState;
  history: Array<{
    t: number;
    tokPerSec: number;
    vramPct: number;
    ramPct: number;
    gpuPct: number;
  }>;
}

export interface WorkspaceNode {
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number;
  children?: WorkspaceNode[];
}
