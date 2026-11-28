import type {
  BottleneckType,
  FitVerdict,
  HardwareProfile,
  KvQuant,
  ModelSpec,
  PlanOptions,
  TierPlan
} from "./types.js";

export const DEFAULT_PLAN_OPTIONS: PlanOptions = {
  ctxSize: 32768,
  kvQuant: "q8_0",
  vramReserveGb: 1.0,
  ramReserveGb: 6.0,
  hotExpertLayersOverride: "auto",
  useSpeculative: false,
  mmapPolicy: "auto",
  flashAttn: true,
  turboMode: true,
  extremeStream: false,
  rpcNodes: [],
  lang: "ru",
  batchSize: 2048,
  ubatchSize: 1024,
  host: "127.0.0.1",
  port: 11436
};

function kvQuantMultiplier(kvQuant: KvQuant): number {
  switch (kvQuant) {
    case "f16":
      return 1.0;
    case "q8_0":
      return 0.53;
    case "q4_0":
      return 0.28;
  }
}

export function buildLayerRangeRegex(startLayer: number, totalLayers: number): string {
  if (startLayer <= 0) return "\\d+";
  if (startLayer >= totalLayers) return "(?!)";
  const indices: number[] = [];
  for (let i = startLayer; i < totalLayers; i++) indices.push(i);
  if (indices.length <= 14) {
    return `(${indices.join("|")})`;
  }
  const groups: string[] = [];
  let i = startLayer;
  while (i < totalLayers) {
    const tens = Math.floor(i / 10);
    const ones = i % 10;
    const endOfDecade = Math.min(totalLayers - 1, tens * 10 + 9);
    if (ones === 0 && endOfDecade === tens * 10 + 9) {
      groups.push(tens === 0 ? "[0-9]" : `${tens}[0-9]`);
      i = endOfDecade + 1;
    } else if (endOfDecade - i >= 2) {
      const endOnes = endOfDecade % 10;
      groups.push(tens === 0 ? `[${ones}-${endOnes}]` : `${tens}[${ones}-${endOnes}]`);
      i = endOfDecade + 1;
    } else {
      groups.push(String(i));
      i += 1;
    }
  }
  return `(${groups.join("|")})`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function planModelTiers(
  model: ModelSpec,
  baseHardware: HardwareProfile,
  partialOptions?: Partial<PlanOptions>
): TierPlan {
  const cleanedOptions: Partial<PlanOptions> = {};
  if (partialOptions) {
    for (const [key, value] of Object.entries(partialOptions)) {
      if (value !== undefined) {
        (cleanedOptions as Record<string, unknown>)[key] = value;
      }
    }
  }

  const options: PlanOptions = {
    ...DEFAULT_PLAN_OPTIONS,
    ...cleanedOptions,
    ctxSize: Math.min(
      model.maxCtx,
      typeof cleanedOptions.ctxSize === "number" && Number.isFinite(cleanedOptions.ctxSize)
        ? cleanedOptions.ctxSize
        : model.defaultCtx
    )
  };

  const en = options.lang === "en";
  const extreme = Boolean(options.extremeStream);

  // Merge active Multi-PC RPC Cluster nodes into effective hardware pool!
  const activeRpcNodes = (options.rpcNodes ?? []).filter((n) => n.enabled && n.address.trim().length > 0);
  const extraVram = activeRpcNodes.reduce((acc, n) => acc + Math.max(0, n.vramGb), 0);
  const extraRam = activeRpcNodes.reduce((acc, n) => acc + Math.max(0, n.ramGb), 0);

  const hardware: HardwareProfile =
    activeRpcNodes.length > 0
      ? {
          ...baseHardware,
          name: `${baseHardware.name} + ${activeRpcNodes.length} RPC`,
          vramGb: round1(baseHardware.vramGb + extraVram),
          ramGb: round1(baseHardware.ramGb + extraRam)
        }
      : baseHardware;

  const effectiveKvQuant: KvQuant = extreme ? "q4_0" : options.kvQuant;
  const ctxSize = Math.max(2048, Math.min(model.maxCtx, extreme ? Math.min(options.ctxSize, 16384) : options.ctxSize));
  options.ctxSize = ctxSize;
  options.kvQuant = effectiveKvQuant;

  const vramReserveGb = extreme ? Math.min(options.vramReserveGb, 0.55) : options.vramReserveGb;
  const ramReserveGb = extreme ? Math.min(options.ramReserveGb, 4.2) : options.ramReserveGb;

  // 1. KV Cache
  const kvMult =
    model.kvCompression === "ced"
      ? Math.min(1, kvQuantMultiplier(effectiveKvQuant) + 0.35)
      : kvQuantMultiplier(effectiveKvQuant);
  const kvCacheGb = round2((model.kvBytesPerTokenBase * ctxSize * kvMult) / 1e9);

  // 2. Budgets
  const vramBudgetGb = Math.max(0, hardware.vramGb - vramReserveGb);
  const ramBudgetGb = Math.max(0, hardware.ramGb - ramReserveGb);
  const diskEnough = hardware.freeDiskGb >= model.fileSizeGb + (extreme ? 6 : 12);

  const totalMoELayers = model.isMoE ? Math.max(1, model.blockCount) : 0;
  const gbPerMoELayer = totalMoELayers > 0 ? model.routedExpertsGb / totalMoELayers : 0;

  let vramDenseSharedGb = 0;
  let spilledDenseGb = 0;
  let hotExpertLayers = 0;
  let hotExpertsGb = 0;
  let nGpuLayers = 999;

  const baseNeededVram = model.denseAndSharedGb + kvCacheGb;

  if (hardware.vramGb <= 0.5) {
    vramDenseSharedGb = 0;
    spilledDenseGb = model.denseAndSharedGb + kvCacheGb;
    hotExpertLayers = 0;
    nGpuLayers = 0;
  } else if (baseNeededVram <= vramBudgetGb) {
    vramDenseSharedGb = model.denseAndSharedGb;
    const remainingVramForExperts = Math.max(0, vramBudgetGb - baseNeededVram);
    if (model.isMoE && gbPerMoELayer > 0) {
      const maxFitLayers = Math.min(totalMoELayers, Math.floor(remainingVramForExperts / gbPerMoELayer));
      hotExpertLayers =
        options.hotExpertLayersOverride === "auto"
          ? maxFitLayers
          : Math.max(0, Math.min(totalMoELayers, options.hotExpertLayersOverride));
      hotExpertsGb = round2(hotExpertLayers * gbPerMoELayer);
    }
    nGpuLayers = 999;
  } else {
    const availableForDense = Math.max(0, vramBudgetGb - kvCacheGb * 0.6);
    const fitFraction = Math.max(0, Math.min(1, availableForDense / Math.max(0.1, model.denseAndSharedGb)));
    nGpuLayers = Math.floor(model.blockCount * fitFraction);
    vramDenseSharedGb = round2(model.denseAndSharedGb * fitFraction);
    spilledDenseGb = round2(model.denseAndSharedGb - vramDenseSharedGb);
    hotExpertLayers = 0;
    hotExpertsGb = 0;
  }

  const vramUsedGb = round2(vramDenseSharedGb + kvCacheGb + hotExpertsGb);
  const vramUtilPct = hardware.vramGb > 0 ? Math.min(100, round1((vramUsedGb / hardware.vramGb) * 100)) : 0;

  // 3. Tier 2 (RAM) & Tier 3 (NVMe)
  const remainingExpertLayers = Math.max(0, totalMoELayers - hotExpertLayers);
  const remainingExpertsGb = round2(Math.max(0, model.routedExpertsGb - hotExpertsGb));

  const ramNeededForSpill = spilledDenseGb + (vramDenseSharedGb === 0 ? kvCacheGb : 0);
  const ramAvailableForExperts = Math.max(0, ramBudgetGb - ramNeededForSpill);

  let warmExpertLayers = 0;
  let warmExpertsGb = 0;
  let coldExpertLayers = 0;
  let coldExpertsGb = 0;

  if (remainingExpertsGb <= ramAvailableForExperts) {
    warmExpertLayers = remainingExpertLayers;
    warmExpertsGb = remainingExpertsGb;
  } else if (gbPerMoELayer > 0) {
    warmExpertLayers = Math.min(remainingExpertLayers, Math.floor(ramAvailableForExperts / gbPerMoELayer));
    warmExpertsGb = round2(warmExpertLayers * gbPerMoELayer);
    coldExpertLayers = Math.max(0, remainingExpertLayers - warmExpertLayers);
    coldExpertsGb = round2(Math.max(0, remainingExpertsGb - warmExpertsGb));
  }

  const engramStreamGb = round2(model.engramTableGb);
  const ramUsedGb = round2(ramNeededForSpill + warmExpertsGb);
  const ramUtilPct = hardware.ramGb > 0 ? Math.min(100, round1((ramUsedGb / hardware.ramGb) * 100)) : 0;

  const needsSsdStreaming = coldExpertsGb > 0.2 || engramStreamGb > 0;
  const mmapEnabled =
    extreme
      ? true
      : options.mmapPolicy === "on"
        ? true
        : options.mmapPolicy === "off"
          ? false
          : needsSsdStreaming;

  // 4. Speculative
  const specSpeedup = options.useSpeculative ? 1.45 : 1.0;

  // 5. Physics Throughput Model
  const bytesPerParam = model.fileSizeGb / Math.max(0.5, model.totalParamsB);
  const activeTotalGb = Math.min(model.fileSizeGb, model.activeParamsB * bytesPerParam);
  const activeDenseGb = Math.min(model.denseAndSharedGb, activeTotalGb * (model.isMoE ? 0.35 : 1.0));
  const activeRoutedGb = model.isMoE ? Math.max(0, activeTotalGb - activeDenseGb) : 0;

  const hotRatio = totalMoELayers > 0 ? hotExpertLayers / totalMoELayers : 1;
  const warmRatio = totalMoELayers > 0 ? warmExpertLayers / totalMoELayers : 0;
  const coldRatio = totalMoELayers > 0 ? coldExpertLayers / totalMoELayers : 0;

  const effectiveHotHit = Math.min(1, hotRatio * (hotRatio > 0 && hotRatio < 1 ? 1.25 : 1));
  const remAfterHot = Math.max(0, 1 - effectiveHotHit);
  const effectiveWarmFrac = warmRatio + coldRatio > 0 ? remAfterHot * (warmRatio / (warmRatio + coldRatio)) : 0;
  const effectiveColdFrac = Math.max(0, remAfterHot - effectiveWarmFrac);

  const vramDenseFrac = model.denseAndSharedGb > 0 ? vramDenseSharedGb / model.denseAndSharedGb : 1;
  const activeReadVramGb = activeDenseGb * vramDenseFrac + activeRoutedGb * effectiveHotHit + kvCacheGb * 0.25;
  const activeReadRamGb = activeDenseGb * (1 - vramDenseFrac) + activeRoutedGb * effectiveWarmFrac;
  const activeReadSsdGb = activeRoutedGb * effectiveColdFrac + (engramStreamGb > 0 ? 0.008 : 0);

  const tVram = activeReadVramGb / Math.max(20, hardware.vramBandwidthGbps * 0.78);
  const tRam = activeReadRamGb / Math.max(12, hardware.ramBandwidthGbps * 0.72);
  // DirectIO bypasses OS double-buffering & page-cache thrashing (~1.7x better sustained random NVMe throughput!)
  const dioBoost = extreme ? 1.65 : 1.0;
  const effectiveSsdBw =
    coldExpertsGb > 0 ? hardware.diskReadGbps * 0.16 * dioBoost : hardware.diskReadGbps * 0.55;
  const tSsd = activeReadSsdGb / Math.max(0.25, effectiveSsdBw);

  // Small network latency penalty when RPC cluster is active
  const rpcPenalty = activeRpcNodes.length > 0 ? 0.82 : 1.0;
  const overlappedComputeTime = Math.max(tVram, tRam) + Math.min(tVram, tRam) * 0.78 + tSsd;
  let estDecodeTokPerSec =
    overlappedComputeTime > 0 ? (1 / overlappedComputeTime) * specSpeedup * rpcPenalty : 0;
  estDecodeTokPerSec = Math.min(350, round1(estDecodeTokPerSec));

  const prefillActiveGb = (model.activePrefillParamsB ?? model.activeParamsB) * bytesPerParam;
  const prefillMultiplier = coldExpertsGb > 0 ? 1.8 : activeReadRamGb > 0.2 ? 6.5 : 14.0;
  const estPrefillTokPerSec = round1(
    Math.min(
      4500,
      Math.max(
        estDecodeTokPerSec * 1.4,
        (estDecodeTokPerSec * prefillMultiplier * activeTotalGb) / Math.max(0.4, prefillActiveGb)
      )
    )
  );

  // 6. Bilingual Fit Verdict, Warnings & Recommendations
  const warnings: string[] = [];
  const recommendations: string[] = [];
  let fitVerdict: FitVerdict = "good";
  let fitLabel = en ? "Optimal Hybrid" : "Оптимальный гибрид";
  let fitSummary = "";
  let bottleneck: BottleneckType = "vram-bandwidth";

  if (tSsd > tRam && tSsd > tVram) bottleneck = "ssd-io";
  else if (tRam > tVram) bottleneck = "ram-bandwidth";
  else bottleneck = "vram-bandwidth";

  const severeOom =
    !diskEnough ||
    spilledDenseGb > ramBudgetGb ||
    (coldExpertsGb > 0 && coldExpertsGb > Math.max(ramBudgetGb * 0.8, 12)) ||
    (vramUsedGb > hardware.vramGb * 1.02 && hardware.vramGb > 0);

  if (severeOom && extreme && diskEnough && spilledDenseGb <= ramBudgetGb) {
    fitVerdict = "extreme-stream";
    fitLabel = en ? "Extreme DirectIO Stream" : "Экстрим NVMe DirectIO";
    bottleneck = "ssd-io";
    estDecodeTokPerSec = Math.max(0.6, estDecodeTokPerSec);
    fitSummary = en
      ? `Unlocked via DirectIO (--load-mode dio) + Q4 KV: ${coldExpertsGb} GB of cold experts stream directly from NVMe without OS pagefile crashes.`
      : `Разблокировано через DirectIO (--load-mode dio) + KV Q4: ${coldExpertsGb} ГБ холодных экспертов стримятся напрямую с NVMe без вылета OOM.`;
  } else if (severeOom) {
    fitVerdict = "oom";
    fitLabel = en ? "Won't Fit (OOM / Swap)" : "Не помещается (OOM / своп)";
    bottleneck = "oom";
    estDecodeTokPerSec = Math.min(estDecodeTokPerSec, 0.4);
    fitSummary = en
      ? `Model needs ~${round1(model.denseAndSharedGb + model.routedExpertsGb)} GB for weights (+ ${engramStreamGb} GB tables), but only ${round1(vramBudgetGb)} GB VRAM & ${round1(ramBudgetGb)} GB RAM are free.`
      : `Модель требует ~${round1(model.denseAndSharedGb + model.routedExpertsGb)} ГБ под веса (плюс ${engramStreamGb} ГБ таблиц), но свободно только ${round1(vramBudgetGb)} ГБ VRAM и ${round1(ramBudgetGb)} ГБ RAM.`;
  } else if (coldExpertsGb > 0.5) {
    fitVerdict = "ssd-stream";
    fitLabel = en ? "NVMe SSD Stream" : "SSD-стриминг (медленно)";
    fitSummary = en
      ? `${coldExpertsGb} GB of cold MoE experts overflow RAM and stream from NVMe via mmap.`
      : `${coldExpertsGb} ГБ холодных MoE-экспертов не влезают в RAM и подгружаются с NVMe.`;
  } else if (spilledDenseGb > 0.2 || ramUtilPct > 86 || vramUtilPct > 94) {
    fitVerdict = "tight";
    fitLabel = en ? "Tight Memory Fit" : "Впритык по памяти";
    fitSummary = en
      ? `Fits with minimal headroom: VRAM ${vramUtilPct}%, RAM ${ramUtilPct}%.`
      : `Помещается с минимальным запасом: VRAM ${vramUtilPct}%, RAM ${ramUtilPct}%.`;
  } else if (hotRatio >= 0.99 && spilledDenseGb === 0 && engramStreamGb === 0) {
    fitVerdict = "optimal";
    fitLabel = en ? "Full VRAM" : "Полностью в VRAM";
    fitSummary = en
      ? `Entire model and KV cache (${ctxSize.toLocaleString("en-US")} tokens) fit cleanly in GPU VRAM.`
      : `Вся модель и KV-кэш (${ctxSize.toLocaleString("ru-RU")} токенов) полностью помещаются в VRAM.`;
  } else {
    fitVerdict = "good";
    fitLabel = en ? "Optimal Hybrid" : "Оптимальный гибрид";
    fitSummary = en
      ? `Dense/attention + ${hotExpertLayers}/${totalMoELayers} hot MoE layers in GPU VRAM; ${warmExpertLayers} warm layers in DDR RAM.`
      : `Плотные слои, attention и ${hotExpertLayers}/${totalMoELayers} горячих MoE-слоёв в VRAM; ${warmExpertLayers} слоёв в быстрой RAM.`;
  }

  if (!diskEnough) {
    warnings.push(
      en
        ? `Only ${hardware.freeDiskGb} GB free on disk, while model requires ${model.fileSizeGb} GB.`
        : `На диске свободно ${hardware.freeDiskGb} ГБ, а модели нужно ${model.fileSizeGb} ГБ.`
    );
  }
  if (spilledDenseGb > 0) {
    warnings.push(
      en
        ? `${spilledDenseGb} GB of attention/dense layers overflowed ${hardware.vramGb} GB VRAM into RAM.`
        : `${spilledDenseGb} ГБ плотных/attention слоёв не влезли в ${hardware.vramGb} ГБ VRAM и вынесены в RAM.`
    );
  }
  if (coldExpertsGb > 0) {
    warnings.push(
      en
        ? `${coldExpertsGb} GB of MoE experts stream from NVMe SSD. Generation is bounded by random NVMe read speed.`
        : `${coldExpertsGb} ГБ MoE-экспертов стримятся с NVMe SSD. Скорость упрётся в случайное чтение диска.`
    );
    if (!extreme && diskEnough) {
      recommendations.push(
        en
          ? "Enable Extreme DirectIO Mode below (--load-mode dio) or add a Friend's PC in Multi-PC RPC Cluster to unlock running this model."
          : "Включи «Экстрим NVMe DirectIO» ниже (--load-mode dio) или добавь ПК друга в RPC-кластер, чтобы запустить эту модель."
      );
    }
  }
  if (effectiveKvQuant === "f16" && kvCacheGb > 1.5 && hardware.vramGb <= 12) {
    recommendations.push(
      en
        ? "Switch KV cache to Q8_0 or Q4_0 to free GPU VRAM for more hot MoE experts."
        : "Переключи KV-кэш на Q8_0 или Q4_0 — освободишь VRAM под дополнительные горячие MoE-эксперты."
    );
  }

  // 7. Build exact llama-server command line
  const modelArg = options.modelPath || model.localPath || `models/${model.ggufHint ?? `${model.id}.gguf`}`;
  const tensorOverrides: string[] = [];
  const nCpuMoeLayers = Math.max(0, totalMoELayers - hotExpertLayers);

  const args: string[] = [
    "-m",
    modelArg,
    "--host",
    options.host,
    "--port",
    String(options.port),
    "-c",
    String(ctxSize),
    "-ngl",
    String(nGpuLayers)
  ];

  if (activeRpcNodes.length > 0) {
    args.push("--rpc", activeRpcNodes.map((n) => n.address.trim()).join(","));
  }

  if (options.flashAttn) {
    args.push("-fa", "on");
  }

  if (effectiveKvQuant !== "f16") {
    args.push("-ctk", effectiveKvQuant, "-ctv", effectiveKvQuant);
  }

  if (model.isMoE && nCpuMoeLayers > 0 && nGpuLayers > 0) {
    if (hotExpertLayers === 0) {
      const expr = "\\.ffn_(gate|up|down)_exps\\.=CPU";
      tensorOverrides.push(expr);
      args.push("-ot", expr);
    } else {
      const range = buildLayerRangeRegex(hotExpertLayers, totalMoELayers);
      const expr = `blk\\.${range}\\.ffn_(gate|up|down)_exps\\.=CPU`;
      tensorOverrides.push(expr);
      args.push("-ot", expr);
    }
  }

  const decodeThreads = Math.max(2, Math.min(hardware.cpuCores, Math.ceil(hardware.cpuCores * 0.75)));
  const prefillThreads = Math.max(decodeThreads, Math.min(hardware.cpuThreads, hardware.cpuCores + 4));
  args.push("-t", String(decodeThreads), "-tb", String(prefillThreads));

  const ubatch = extreme ? Math.min(options.ubatchSize, 512) : options.ubatchSize;
  args.push("-b", String(options.batchSize), "-ub", String(ubatch));

  if (options.turboMode) {
    args.push("-np", "1", "--cache-reuse", "256", "--cont-batching");
  }

  if (extreme) {
    args.push("--load-mode", "dio");
  } else if (options.mmapPolicy === "off") {
    args.push("--load-mode", "none");
  } else if (options.mmapPolicy === "on") {
    args.push("--load-mode", "mmap");
  }

  if (options.useSpeculative && options.draftModelPath) {
    args.push("-md", options.draftModelPath, "--draft-max", "8", "--draft-min", "1", "--draft-p-min", "0.6");
  }

  args.push("--metrics", "--jinja");

  const binary = "llama-server";
  const quoteIfNeeded = (a: string) => (/[\s()\\|]/.test(a) ? `"${a}"` : a);
  const commandLine = [binary, ...args.map(quoteIfNeeded)].join(" ");

  return {
    model,
    hardware,
    options,
    tiers: {
      vram: {
        totalGb: hardware.vramGb,
        reserveGb: vramReserveGb,
        budgetGb: round2(vramBudgetGb),
        denseSharedGb: round2(vramDenseSharedGb),
        kvCacheGb,
        hotExpertsGb,
        hotExpertLayers,
        totalMoELayers,
        usedGb: vramUsedGb,
        utilizationPct: vramUtilPct
      },
      ram: {
        totalGb: hardware.ramGb,
        reserveGb: ramReserveGb,
        budgetGb: round2(ramBudgetGb),
        spilledDenseGb,
        warmExpertsGb,
        warmExpertLayers,
        usedGb: ramUsedGb,
        utilizationPct: ramUtilPct
      },
      ssd: {
        freeDiskGb: hardware.freeDiskGb,
        modelDiskGb: model.fileSizeGb,
        coldExpertsGb,
        engramStreamGb,
        coldExpertLayers,
        mmapEnabled,
        diskEnough
      },
      speculative: {
        enabled: options.useSpeculative,
        draftHint: options.draftModelPath ?? model.draftModelId,
        estimatedSpeedup: specSpeedup
      }
    },
    fitVerdict,
    fitLabel,
    fitSummary,
    warnings,
    recommendations,
    performance: {
      estDecodeTokPerSec,
      estPrefillTokPerSec,
      hotExpertRatioPct: round1(hotRatio * 100),
      activeReadVramMb: Math.round(activeReadVramGb * 1024),
      activeReadRamMb: Math.round(activeReadRamGb * 1024),
      activeReadSsdMb: Math.round(activeReadSsdGb * 1024),
      bottleneck
    },
    llamaServer: {
      binary,
      args,
      commandLine,
      tensorOverrides,
      nGpuLayers,
      nCpuMoeLayers
    }
  };
}
