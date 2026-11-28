import test from "node:test";
import assert from "node:assert/strict";
import {
  HARDWARE_PRESETS,
  MODEL_CATALOG,
  parseGgufHeader,
  planModelTiers,
  buildLayerRangeRegex
} from "../index.js";

function buildSyntheticMoEGguf(): Uint8Array {
  const chunks: Uint8Array[] = [];
  const pushU32 = (v: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    chunks.push(b);
  };
  const pushU64 = (v: number) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
    chunks.push(b);
  };
  const pushStr = (s: string) => {
    const enc = new TextEncoder().encode(s);
    pushU64(enc.byteLength);
    chunks.push(enc);
  };
  const pushKvStr = (k: string, v: string) => {
    pushStr(k);
    pushU32(8); // STRING
    pushStr(v);
  };
  const pushKvU32 = (k: string, v: number) => {
    pushStr(k);
    pushU32(4); // UINT32
    pushU32(v);
  };
  const pushTensor = (name: string, dims: number[], ggmlType: number) => {
    pushStr(name);
    pushU32(dims.length);
    for (const d of dims) pushU64(d);
    pushU32(ggmlType);
    pushU64(0);
  };

  // Magic "GGUF"
  chunks.push(new TextEncoder().encode("GGUF"));
  pushU32(3); // version 3
  pushU64(4); // 4 tensors
  pushU64(8); // 8 metadata KVs

  pushKvStr("general.architecture", "qwen3moe");
  pushKvStr("general.name", "Synthetic-Qwen3-MoE-Test");
  pushKvU32("general.file_type", 15); // Q4_K_M
  pushKvU32("qwen3moe.block_count", 24);
  pushKvU32("qwen3moe.expert_count", 64);
  pushKvU32("qwen3moe.expert_used_count", 6);
  pushKvU32("qwen3moe.embedding_length", 2048);
  pushKvU32("qwen3moe.context_length", 65536);

  // Dense/attention, MoE expert layers 0 and 1, and an Engram lookup table
  pushTensor("token_embd.weight", [2048, 151936], 12); // Q4_K
  pushTensor("blk.0.ffn_gate_exps.weight", [2048, 768, 64], 12); // Q4_K MoE
  pushTensor("blk.1.ffn_up_exps.weight", [2048, 768, 64], 12); // Q4_K MoE
  pushTensor("engram.lookup_table.weight", [1024, 65536], 8); // Q8_0 Engram

  const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

test("parseGgufHeader parses binary GGUF v3 MoE metadata and tensor tiers", () => {
  const buf = buildSyntheticMoEGguf();
  const res = parseGgufHeader(buf, {
    fileName: "Synthetic-Qwen3-MoE-Q4_K_M.gguf",
    fileSizeBytes: 2_500_000_000
  });

  assert.equal(res.version, 3);
  assert.equal(res.architecture, "qwen3moe");
  assert.equal(res.modelName, "Synthetic-Qwen3-MoE-Test");
  assert.equal(res.quantLabel, "Q4_K_M");
  assert.equal(res.isMoE, true);
  assert.equal(res.blockCount, 24);
  assert.equal(res.expertCount, 64);
  assert.equal(res.expertUsedCount, 6);
  assert.equal(res.moeLayerCount, 2);
  assert.ok(res.denseSharedBytes > 0);
  assert.ok(res.moeExpertBytes > 0);
  assert.ok(res.engramLookupBytes > 0);
});

test("tierPlanner marks Inkling-2-Mini as good hybrid on ASUS TUF F16 8GB/32GB", () => {
  const hw = HARDWARE_PRESETS.find((h) => h.id === "asus-tuf-f16-5050")!;
  const model = MODEL_CATALOG.find((m) => m.id === "inkling-2-mini-sq10")!;
  const plan = planModelTiers(model, hw, { ctxSize: 32768, kvQuant: "q8_0" });

  assert.equal(plan.fitVerdict, "good");
  assert.ok(plan.tiers.vram.hotExpertLayers > 0);
  assert.ok(plan.tiers.ram.warmExpertLayers > 0);
  assert.equal(plan.tiers.ssd.coldExpertsGb, 0);
  assert.ok(plan.performance.estDecodeTokPerSec > 15);
  assert.match(plan.llamaServer.commandLine, /-ot/);
  assert.match(plan.llamaServer.commandLine, /-fa on/);
});

test("tierPlanner correctly rejects DeepSeek-V4.1-Flash-1017 as OOM on 8GB VRAM + 32GB RAM", () => {
  const hw = HARDWARE_PRESETS.find((h) => h.id === "asus-tuf-f16-5050")!;
  const model = MODEL_CATALOG.find((m) => m.id === "deepseek-v4-1-flash-iq2")!;
  const plan = planModelTiers(model, hw);

  assert.equal(plan.fitVerdict, "oom");
  assert.ok(plan.warnings.length > 0);
  assert.ok(plan.tiers.ssd.engramStreamGb >= 100);
});

test("tierPlanner ignores undefined overrides cleanly without producing NaN", () => {
  const hw = HARDWARE_PRESETS.find((h) => h.id === "asus-tuf-f16-5050")!;
  const model = MODEL_CATALOG.find((m) => m.id === "inkling-2-mini-sq10")!;
  const plan = planModelTiers(model, hw, { ctxSize: undefined, kvQuant: "q8_0" });

  assert.ok(Number.isFinite(plan.options.ctxSize));
  assert.ok(Number.isFinite(plan.tiers.vram.usedGb));
  assert.ok(Number.isFinite(plan.performance.estDecodeTokPerSec));
  assert.equal(plan.fitVerdict, "good");
});

test("tierPlanner unlocks DeepSeek-V4.1-Flash via Extreme DirectIO and stacks Multi-PC RPC Cluster VRAM+RAM", () => {
  const hw = HARDWARE_PRESETS.find((h) => h.id === "asus-tuf-f16-5050")!;
  const model = MODEL_CATALOG.find((m) => m.id === "deepseek-v4-1-flash-iq1")!;

  const extremePlan = planModelTiers(model, hw, { extremeStream: true, lang: "en" });
  assert.equal(extremePlan.fitVerdict, "extreme-stream");
  assert.match(extremePlan.llamaServer.commandLine, /--load-mode dio/);
  assert.match(extremePlan.fitLabel, /Extreme DirectIO/);

  const clusterPlan = planModelTiers(model, hw, {
    extremeStream: true,
    rpcNodes: [
      { id: "n1", name: "Friend 4090", address: "192.168.1.50:50052", vramGb: 24, ramGb: 64, enabled: true }
    ]
  });
  assert.equal(clusterPlan.tiers.vram.totalGb, 32);
  assert.equal(clusterPlan.tiers.ram.totalGb, 96);
  assert.match(clusterPlan.llamaServer.commandLine, /--rpc 192\.168\.1\.50:50052/);
});

test("buildLayerRangeRegex matches exact tail layers", () => {
  const pattern = new RegExp(`^blk\\.${buildLayerRangeRegex(12, 48)}\\.ffn_gate_exps\\.$`);
  assert.equal(pattern.test("blk.0.ffn_gate_exps."), false);
  assert.equal(pattern.test("blk.11.ffn_gate_exps."), false);
  assert.equal(pattern.test("blk.12.ffn_gate_exps."), true);
  assert.equal(pattern.test("blk.47.ffn_gate_exps."), true);
  assert.equal(pattern.test("blk.48.ffn_gate_exps."), false);
});
