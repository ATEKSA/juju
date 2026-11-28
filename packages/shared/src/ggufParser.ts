import type { GgufInspectionResult, GgufTensorSummary, ModelSpec } from "./types.js";

const GGUF_MAGIC = 0x46554747; // "GGUF" little-endian

const GGUF_TYPE = {
  UINT8: 0,
  INT8: 1,
  UINT16: 2,
  INT16: 3,
  UINT32: 4,
  INT32: 5,
  FLOAT32: 6,
  BOOL: 7,
  STRING: 8,
  ARRAY: 9,
  UINT64: 10,
  INT64: 11,
  FLOAT64: 12
} as const;

interface GgmlTypeInfo {
  name: string;
  blockSize: number;
  typeSize: number;
}

const GGML_TYPES: Record<number, GgmlTypeInfo> = {
  0: { name: "F32", blockSize: 1, typeSize: 4 },
  1: { name: "F16", blockSize: 1, typeSize: 2 },
  2: { name: "Q4_0", blockSize: 32, typeSize: 18 },
  3: { name: "Q4_1", blockSize: 32, typeSize: 20 },
  6: { name: "Q5_0", blockSize: 32, typeSize: 22 },
  7: { name: "Q5_1", blockSize: 32, typeSize: 24 },
  8: { name: "Q8_0", blockSize: 32, typeSize: 34 },
  9: { name: "Q8_1", blockSize: 32, typeSize: 36 },
  10: { name: "Q2_K", blockSize: 256, typeSize: 84 },
  11: { name: "Q3_K", blockSize: 256, typeSize: 110 },
  12: { name: "Q4_K", blockSize: 256, typeSize: 144 },
  13: { name: "Q5_K", blockSize: 256, typeSize: 176 },
  14: { name: "Q6_K", blockSize: 256, typeSize: 210 },
  15: { name: "Q8_K", blockSize: 256, typeSize: 292 },
  16: { name: "IQ2_XXS", blockSize: 256, typeSize: 66 },
  17: { name: "IQ2_XS", blockSize: 256, typeSize: 74 },
  18: { name: "IQ3_XXS", blockSize: 256, typeSize: 98 },
  19: { name: "IQ1_S", blockSize: 256, typeSize: 50 },
  20: { name: "IQ4_NL", blockSize: 32, typeSize: 18 },
  21: { name: "IQ3_S", blockSize: 256, typeSize: 110 },
  22: { name: "IQ2_S", blockSize: 256, typeSize: 82 },
  23: { name: "IQ4_XS", blockSize: 256, typeSize: 136 },
  24: { name: "I8", blockSize: 1, typeSize: 1 },
  25: { name: "I16", blockSize: 1, typeSize: 2 },
  26: { name: "I32", blockSize: 1, typeSize: 4 },
  27: { name: "I64", blockSize: 1, typeSize: 8 },
  28: { name: "F64", blockSize: 1, typeSize: 8 },
  29: { name: "IQ1_M", blockSize: 256, typeSize: 56 },
  30: { name: "BF16", blockSize: 1, typeSize: 2 },
  34: { name: "TQ1_0", blockSize: 256, typeSize: 54 },
  35: { name: "TQ2_0", blockSize: 256, typeSize: 66 },
  39: { name: "MXFP4", blockSize: 32, typeSize: 17 }
};

const FILE_TYPE_LABELS: Record<number, string> = {
  0: "F32",
  1: "F16",
  2: "Q4_0",
  3: "Q4_1",
  7: "Q8_0",
  8: "Q5_0",
  9: "Q5_1",
  10: "Q2_K",
  11: "Q3_K_S",
  12: "Q3_K_M",
  13: "Q3_K_L",
  14: "Q4_K_S",
  15: "Q4_K_M",
  16: "Q5_K_S",
  17: "Q5_K_M",
  18: "Q6_K",
  19: "IQ2_XXS",
  20: "IQ2_XS",
  21: "Q2_K_S",
  22: "IQ3_XS",
  23: "IQ3_XXS",
  24: "IQ1_S",
  25: "IQ4_NL",
  26: "IQ3_S",
  27: "IQ3_M",
  28: "IQ2_S",
  29: "IQ2_M",
  30: "IQ4_XS",
  31: "IQ1_M",
  32: "BF16"
};

class BinaryReader {
  private view: DataView;
  private bytes: Uint8Array;
  private decoder = new TextDecoder("utf-8");
  public offset = 0;

  constructor(buffer: Uint8Array) {
    this.bytes = buffer;
    this.view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }

  get remaining(): number {
    return this.bytes.byteLength - this.offset;
  }

  ensure(n: number): void {
    if (this.offset + n > this.bytes.byteLength) {
      throw new Error(`Unexpected EOF while reading GGUF header (need ${n} bytes at offset ${this.offset})`);
    }
  }

  u8(): number {
    this.ensure(1);
    const v = this.view.getUint8(this.offset);
    this.offset += 1;
    return v;
  }

  i8(): number {
    this.ensure(1);
    const v = this.view.getInt8(this.offset);
    this.offset += 1;
    return v;
  }

  u16(): number {
    this.ensure(2);
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  i16(): number {
    this.ensure(2);
    const v = this.view.getInt16(this.offset, true);
    this.offset += 2;
    return v;
  }

  u32(): number {
    this.ensure(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  i32(): number {
    this.ensure(4);
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  u64(): number {
    this.ensure(8);
    const v = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return Number(v);
  }

  i64(): number {
    this.ensure(8);
    const v = this.view.getBigInt64(this.offset, true);
    this.offset += 8;
    return Number(v);
  }

  f32(): number {
    this.ensure(4);
    const v = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    return v;
  }

  f64(): number {
    this.ensure(8);
    const v = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return v;
  }

  string(): string {
    const len = this.u64();
    if (len > 32 * 1024 * 1024) {
      throw new Error(`Implausible GGUF string length: ${len}`);
    }
    this.ensure(len);
    const slice = this.bytes.subarray(this.offset, this.offset + len);
    this.offset += len;
    return this.decoder.decode(slice);
  }

  skipString(): void {
    const len = this.u64();
    this.ensure(len);
    this.offset += len;
  }

  readScalar(type: number): unknown {
    switch (type) {
      case GGUF_TYPE.UINT8: return this.u8();
      case GGUF_TYPE.INT8: return this.i8();
      case GGUF_TYPE.UINT16: return this.u16();
      case GGUF_TYPE.INT16: return this.i16();
      case GGUF_TYPE.UINT32: return this.u32();
      case GGUF_TYPE.INT32: return this.i32();
      case GGUF_TYPE.FLOAT32: return this.f32();
      case GGUF_TYPE.BOOL: return this.u8() !== 0;
      case GGUF_TYPE.STRING: return this.string();
      case GGUF_TYPE.UINT64: return this.u64();
      case GGUF_TYPE.INT64: return this.i64();
      case GGUF_TYPE.FLOAT64: return this.f64();
      case GGUF_TYPE.ARRAY: {
        const elemType = this.u32();
        const count = this.u64();
        const fixedSizes: Record<number, number> = {
          [GGUF_TYPE.UINT8]: 1,
          [GGUF_TYPE.INT8]: 1,
          [GGUF_TYPE.BOOL]: 1,
          [GGUF_TYPE.UINT16]: 2,
          [GGUF_TYPE.INT16]: 2,
          [GGUF_TYPE.UINT32]: 4,
          [GGUF_TYPE.INT32]: 4,
          [GGUF_TYPE.FLOAT32]: 4,
          [GGUF_TYPE.UINT64]: 8,
          [GGUF_TYPE.INT64]: 8,
          [GGUF_TYPE.FLOAT64]: 8
        };
        // Skip large arrays like tokenizer vocabularies without allocating millions of JS strings!
        if (count > 64) {
          if (elemType in fixedSizes) {
            const skip = count * fixedSizes[elemType];
            this.ensure(skip);
            this.offset += skip;
            return `[Array(${count})]`;
          }
          if (elemType === GGUF_TYPE.STRING) {
            for (let i = 0; i < count; i++) this.skipString();
            return `[StringArray(${count})]`;
          }
        }
        const arr: unknown[] = [];
        for (let i = 0; i < count; i++) {
          arr.push(this.readScalar(elemType));
        }
        return arr;
      }
      default:
        throw new Error(`Unsupported GGUF metadata value type: ${type}`);
    }
  }
}

export function computeTensorBytes(dims: number[], ggmlType: number): number {
  const numElements = dims.reduce((acc, d) => acc * d, 1);
  const info = GGML_TYPES[ggmlType];
  if (!info) {
    // Fallback conservative estimate (~4.5 bits/weight)
    return Math.ceil((numElements * 9) / 16);
  }
  const blocks = Math.ceil(numElements / info.blockSize);
  return blocks * info.typeSize;
}

const MOE_EXPERT_REGEX = /^blk\.(\d+)\.ffn_(gate|up|down|gate_up)_exps/;
const ENGRAM_REGEX = /(engram|ngram|lookup_table|cond_mem)/i;

function classifyTensor(name: string): {
  category: GgufTensorSummary["category"];
  layerIndex?: number;
} {
  if (ENGRAM_REGEX.test(name)) {
    return { category: "engram_lookup" };
  }
  const moeMatch = MOE_EXPERT_REGEX.exec(name);
  if (moeMatch) {
    return {
      category: "moe_expert",
      layerIndex: Number.parseInt(moeMatch[1], 10)
    };
  }
  // Older per-expert naming like blk.0.ffn_gate.3.weight
  const splitExpert = /^blk\.(\d+)\.ffn_(gate|up|down)\.(\d+)\./.exec(name);
  if (splitExpert) {
    return {
      category: "moe_expert",
      layerIndex: Number.parseInt(splitExpert[1], 10)
    };
  }
  return { category: "dense_shared" };
}

function numMeta(meta: Record<string, unknown>, keys: string[], fallback: number): number {
  for (const key of keys) {
    const val = meta[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
  }
  return fallback;
}

/**
 * Parses a binary GGUF v2/v3 header buffer (typically the first 8-32 MB of a .gguf file)
 * and extracts full MoE architecture, tensor tier sizes, and a ready-to-plan ModelSpec.
 */
export function parseGgufHeader(
  buffer: Uint8Array,
  options: { fileName: string; fileSizeBytes: number; filePath?: string }
): GgufInspectionResult {
  const reader = new BinaryReader(buffer);
  const magic = reader.u32();
  if (magic !== GGUF_MAGIC) {
    throw new Error(`Файл не является валидным GGUF (magic=0x${magic.toString(16)})`);
  }

  const version = reader.u32();
  if (version < 2 || version > 3) {
    throw new Error(`Неподдерживаемая версия GGUF: ${version}`);
  }

  const tensorCount = reader.u64();
  const metadataCount = reader.u64();

  const meta: Record<string, unknown> = {};
  for (let i = 0; i < metadataCount; i++) {
    const key = reader.string();
    const valueType = reader.u32();
    const val = reader.readScalar(valueType);
    // Keep compact metadata keys, discard huge tokenizer blobs
    if (!key.startsWith("tokenizer.ggml.tokens") && !key.startsWith("tokenizer.ggml.merges") && !key.startsWith("tokenizer.ggml.scores")) {
      meta[key] = val;
    }
  }

  const arch = typeof meta["general.architecture"] === "string" ? meta["general.architecture"] : "llama";
  const modelName =
    typeof meta["general.name"] === "string" && meta["general.name"].trim().length > 0
      ? meta["general.name"].trim()
      : options.fileName.replace(/\.gguf$/i, "");

  const fileType = typeof meta["general.file_type"] === "number" ? meta["general.file_type"] : undefined;
  const quantLabel =
    (fileType !== undefined && FILE_TYPE_LABELS[fileType]) ||
    inferQuantFromFileName(options.fileName) ||
    "GGUF";

  const blockCount = numMeta(meta, [`${arch}.block_count`], 32);
  const expertCount = numMeta(meta, [`${arch}.expert_count`], 0);
  const expertUsedCount = numMeta(meta, [`${arch}.expert_used_count`], expertCount > 0 ? 2 : 0);
  const embeddingLength = numMeta(meta, [`${arch}.embedding_length`], 4096);
  const contextLength = numMeta(meta, [`${arch}.context_length`], 32768);
  const headCount = numMeta(meta, [`${arch}.attention.head_count`], 32);
  const headCountKv = numMeta(meta, [`${arch}.attention.head_count_kv`], headCount);
  const keyLength = numMeta(
    meta,
    [`${arch}.attention.key_length`],
    Math.max(64, Math.floor(embeddingLength / Math.max(1, headCount)))
  );
  const valueLength = numMeta(meta, [`${arch}.attention.value_length`], keyLength);

  let denseSharedBytes = 0;
  let moeExpertBytes = 0;
  let engramLookupBytes = 0;
  let totalParams = 0;
  const moeLayers = new Set<number>();
  const sampleTensors: GgufTensorSummary[] = [];

  for (let i = 0; i < tensorCount; i++) {
    // Stop gracefully if buffer was truncated before the end of tensor table
    if (reader.remaining < 16) break;
    const name = reader.string();
    const nDims = reader.u32();
    const dims: number[] = [];
    for (let d = 0; d < nDims; d++) {
      dims.push(reader.u64());
    }
    const ggmlType = reader.u32();
    reader.u64(); // tensor offset

    const bytes = computeTensorBytes(dims, ggmlType);
    const elems = dims.reduce((a, b) => a * b, 1);
    totalParams += elems;

    const { category, layerIndex } = classifyTensor(name);
    if (category === "moe_expert") {
      moeExpertBytes += bytes;
      if (layerIndex !== undefined) moeLayers.add(layerIndex);
    } else if (category === "engram_lookup") {
      engramLookupBytes += bytes;
    } else {
      denseSharedBytes += bytes;
    }

    if (sampleTensors.length < 24 || (category !== "dense_shared" && sampleTensors.length < 40)) {
      sampleTensors.push({
        name,
        ggmlType,
        ggmlTypeName: GGML_TYPES[ggmlType]?.name ?? `T${ggmlType}`,
        dims,
        bytes,
        category,
        layerIndex
      });
    }
  }

  const totalTensorBytes = denseSharedBytes + moeExpertBytes + engramLookupBytes;
  const effectiveFileBytes = Math.max(options.fileSizeBytes, totalTensorBytes);
  const scaleRatio = totalTensorBytes > 0 ? effectiveFileBytes / totalTensorBytes : 1;

  const isMoE = expertCount > 1 || moeExpertBytes > 0;
  const denseSharedGb = Number(((denseSharedBytes * scaleRatio) / 1e9).toFixed(2));
  const routedExpertsGb = Number(((moeExpertBytes * scaleRatio) / 1e9).toFixed(2));
  const engramTableGb = Number(((engramLookupBytes * scaleRatio) / 1e9).toFixed(2));
  const fileSizeGb = Number((effectiveFileBytes / 1e9).toFixed(2));

  const totalParamsB = Number((totalParams / 1e9).toFixed(2));
  const activeRatio =
    isMoE && expertCount > 0
      ? (denseSharedBytes + (moeExpertBytes * Math.max(1, expertUsedCount)) / expertCount) /
        Math.max(1, totalTensorBytes)
      : 1;
  const activeParamsB = Number(Math.max(0.5, totalParamsB * activeRatio).toFixed(2));

  const isDeepSeekMla = arch.includes("deepseek");
  const kvBytesPerTokenBase = isDeepSeekMla
    ? Math.max(890, blockCount * 576 * 2) // MLA compressed latent KV
    : blockCount * headCountKv * (keyLength + valueLength) * 2; // F16 K+V

  const id = `local-${options.fileName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  const spec: ModelSpec = {
    id,
    name: `${modelName} (${quantLabel})`,
    family: arch,
    provider: "Локальный GGUF",
    architecture: arch,
    isMoE,
    totalParamsB,
    activeParamsB,
    blockCount,
    expertCount,
    expertUsedCount,
    headCount,
    headCountKv,
    headDim: keyLength,
    kvCompression: isDeepSeekMla ? "mla" : "gqa",
    kvBytesPerTokenBase,
    defaultCtx: Math.min(32768, contextLength),
    maxCtx: contextLength,
    quant: quantLabel,
    fileSizeGb,
    denseAndSharedGb: denseSharedGb > 0 ? denseSharedGb : fileSizeGb,
    routedExpertsGb,
    engramTableGb,
    supportsVision: arch.includes("vl") || arch.includes("vision") || arch.includes("gemma3"),
    supportsThinking: arch.includes("qwen3") || arch.includes("deepseek") || arch.includes("r1"),
    notes: isMoE
      ? `Разобрано из GGUF v${version}: ${blockCount} слоёв, ${expertCount} экспертов (${expertUsedCount} активных), ${moeLayers.size} MoE-слоёв.`
      : `Разобрано из GGUF v${version}: плотная архитектура (${arch}), ${blockCount} слоёв.`,
    source: "local-gguf",
    localPath: options.filePath
  };

  return {
    fileName: options.fileName,
    filePath: options.filePath,
    fileSizeBytes: options.fileSizeBytes,
    version,
    tensorCount,
    metadataCount,
    architecture: arch,
    modelName,
    fileType,
    quantLabel,
    blockCount,
    expertCount,
    expertUsedCount,
    embeddingLength,
    contextLength,
    headCount,
    headCountKv,
    headDim: keyLength,
    isMoE,
    denseSharedBytes,
    moeExpertBytes,
    engramLookupBytes,
    totalTensorBytes,
    moeLayerCount: moeLayers.size,
    sampleTensors,
    spec
  };
}

function inferQuantFromFileName(name: string): string | null {
  const m = /(UD-)?(IQ[1-4]_[A-Z0-9]+|Q[2-8]_[0-9A-Z_]+|BF16|F16|MXFP4)/i.exec(name);
  return m ? m[0].toUpperCase() : null;
}
