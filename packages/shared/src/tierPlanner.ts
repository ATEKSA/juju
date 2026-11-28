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

/**
 * Generates a compact regex matching layer indices [startLayer .. totalLayers - 1]
 * for llama-server --override-tensor (-ot) flags.
 */
export function buildLayerRangeRegex(startLayer: number, totalLayers: number): string {
  if (startLayer <= 0) return "\\d+";
  if (startLayer >= totalLayers) return "(?!)";
  const indices: number[] = [];
  for (let i = startLayer; i < totalLayers; i++) indices.push(i);
  if (indices.length <= 14) {
    return `(${indices.join("|")})`;
  }
  // Compact tens grouping for readability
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

/**
 * Computes the complete 4-tier (VRAM -> RAM -> NVMe SSD + Speculative) MoE allocation plan,
 * physics-based throughput estimate, fit verdict, and ready-to-run llama-server launch arguments.
 */
export function planModelTiers(
  model: ModelSpec,
  hardware: HardwareProfile,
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

  // Clamp context to model maximum
  const ctxSize = Math.max(2048, Math.min(model.maxCtx, options.ctxSize));
  options.ctxSize = ctxSize;

  // 1. Compute KV Cache size in GB
  // DeepSeek CED/MLA native compressed KV scales modestly with kvQuant
  const kvMult = model.kvCompression === "ced" ? Math.min(1, kvQuantMultiplier(options.kvQuant) + 0.35) : kvQuantMultiplier(options.kvQuant);
  const kvCacheGb = round2((model.kvBytesPerTokenBase * ctxSize * kvMult) / 1e9);

  // 2. Hardware budgets
  const vramBudgetGb = Math.max(0, hardware.vramGb - options.vramReserveGb);
  const ramBudgetGb = Math.max(0, hardware.ramGb - options.ramReserveGb);
  const diskEnough = hardware.freeDiskGb >= model.fileSizeGb + 12;

  const totalMoELayers = model.isMoE ? Math.max(1, model.blockCount) : 0;
  const gbPerMoELayer = totalMoELayers > 0 ? model.routedExpertsGb / totalMoELayers : 0;

  let vramDenseSharedGb = 0;
  let spilledDenseGb = 0;
  let hotExpertLayers = 0;
  let hotExpertsGb = 0;
  let nGpuLayers = 999;

  // Dense/attention + KV cache get highest priority in VRAM
  const baseNeededVram = model.denseAndSharedGb + kvCacheGb;

  if (hardware.vramGb <= 0.5) {
    // Pure CPU mode
    vramDenseSharedGb = 0;
    spilledDenseGb = model.denseAndSharedGb + kvCacheGb;
    hotExpertLayers = 0;
    nGpuLayers = 0;
  } else if (baseNeededVram <= vramBudgetGb) {
    // All dense/attention/shared layers + KV fit cleanly in VRAM!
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
    // Even dense/attention + KV exceeds VRAM -> partial GPU layer offload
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

  // 3. Tier 2 (System RAM) & Tier 3 (NVMe SSD Cold Streaming)
  const remainingExpertLayers = Math.max(0, totalMoELayers - hotExpertLayers);
  const remainingExpertsGb = round2(Math.max(0, model.routedExpertsGb - hotExpertsGb));

  // Engram tables ALWAYS stream from NVMe SSD via mmap by design (unless huge RAM allows caching)
  const ramNeededForSpill = spilledDenseGb + (vramDenseSharedGb === 0 ? kvCacheGb : 0);
  const ramAvailableForExperts = Math.max(0, ramBudgetGb - ramNeededForSpill);

  let warmExpertLayers = 0;
  let warmExpertsGb = 0;
  let coldExpertLayers = 0;
  let coldExpertsGb = 0;

  if (remainingExpertsGb <= ramAvailableForExperts) {
    warmExpertLayers = remainingExpertLayers;
    warmExpertsGb = remainingExpertsGb;
    coldExpertLayers = 0;
    coldExpertsGb = 0;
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
    options.mmapPolicy === "on"
      ? true
      : options.mmapPolicy === "off"
        ? false
        : needsSsdStreaming;

  // 4. Speculative decoding
  const specSpeedup = options.useSpeculative ? 1.45 : 1.0;

  // 5. Physics-based throughput model (tok/s)
  const bytesPerParam = model.fileSizeGb / Math.max(0.5, model.totalParamsB);
  const activeTotalGb = Math.min(model.fileSizeGb, model.activeParamsB * bytesPerParam);
  const activeDenseGb = Math.min(model.denseAndSharedGb, activeTotalGb * (model.isMoE ? 0.35 : 1.0));
  const activeRoutedGb = model.isMoE ? Math.max(0, activeTotalGb - activeDenseGb) : 0;

  const hotRatio = totalMoELayers > 0 ? hotExpertLayers / totalMoELayers : 1;
  const warmRatio = totalMoELayers > 0 ? warmExpertLayers / totalMoELayers : 0;
  const coldRatio = totalMoELayers > 0 ? coldExpertLayers / totalMoELayers : 0;

  // Hot expert cache hit boost: top-frequency experts in VRAM hit ~1.25x better than uniform
  const effectiveHotHit = Math.min(1, hotRatio * (hotRatio > 0 && hotRatio < 1 ? 1.25 : 1));
  const remAfterHot = Math.max(0, 1 - effectiveHotHit);
  const effectiveWarmFrac = warmRatio + coldRatio > 0 ? remAfterHot * (warmRatio / (warmRatio + coldRatio)) : 0;
  const effectiveColdFrac = Math.max(0, remAfterHot - effectiveWarmFrac);

  const vramDenseFrac = model.denseAndSharedGb > 0 ? vramDenseSharedGb / model.denseAndSharedGb : 1;
  const activeReadVramGb = activeDenseGb * vramDenseFrac + activeRoutedGb * effectiveHotHit + kvCacheGb * 0.25;
  const activeReadRamGb = activeDenseGb * (1 - vramDenseFrac) + activeRoutedGb * effectiveWarmFrac;
  // Random-access NVMe read for cold MoE experts is much slower (~18% of seq bandwidth); Engram row lookups are tiny (~4MB/tok)
  const activeReadSsdGb = activeRoutedGb * effectiveColdFrac + (engramStreamGb > 0 ? 0.008 : 0);

  const tVram = activeReadVramGb / Math.max(20, hardware.vramBandwidthGbps * 0.78);
  const tRam = activeReadRamGb / Math.max(12, hardware.ramBandwidthGbps * 0.72);
  // Cold MoE expert random paging penalty
  const effectiveSsdBw = coldExpertsGb > 0 ? hardware.diskReadGbps * 0.16 : hardware.diskReadGbps * 0.55;
  const tSsd = activeReadSsdGb / Math.max(0.25, effectiveSsdBw);

  // GPU and CPU overlap partially (~20% overlap in hybrid pipeline)
  const overlappedComputeTime = Math.max(tVram, tRam) + Math.min(tVram, tRam) * 0.78 + tSsd;
  let estDecodeTokPerSec = overlappedComputeTime > 0 ? (1 / overlappedComputeTime) * specSpeedup : 0;
  estDecodeTokPerSec = Math.min(350, round1(estDecodeTokPerSec));

  // Prefill is compute/bandwidth bound and faster per token due to batching
  const prefillActiveGb = (model.activePrefillParamsB ?? model.activeParamsB) * bytesPerParam;
  const prefillMultiplier = coldExpertsGb > 0 ? 1.6 : activeReadRamGb > 0.2 ? 6.5 : 14.0;
  const estPrefillTokPerSec = round1(
    Math.min(4500, Math.max(estDecodeTokPerSec * 1.4, (estDecodeTokPerSec * prefillMultiplier * activeTotalGb) / Math.max(0.4, prefillActiveGb)))
  );

  // 6. Fit Verdict, Warnings & Recommendations
  const warnings: string[] = [];
  const recommendations: string[] = [];
  let fitVerdict: FitVerdict = "good";
  let fitLabel = "Хорошо подходит";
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

  if (severeOom) {
    fitVerdict = "oom";
    fitLabel = "Не помещается (OOM / своп)";
    bottleneck = "oom";
    estDecodeTokPerSec = Math.min(estDecodeTokPerSec, 0.4);
    fitSummary = `Модель требует ~${round1(model.denseAndSharedGb + model.routedExpertsGb)} ГБ под веса (плюс ${engramStreamGb} ГБ таблиц), но свободно только ${round1(vramBudgetGb)} ГБ VRAM и ${round1(ramBudgetGb)} ГБ RAM.`;
  } else if (coldExpertsGb > 0.5) {
    fitVerdict = "ssd-stream";
    fitLabel = "SSD-стриминг (медленно)";
    fitSummary = `${coldExpertsGb} ГБ холодных MoE-экспертов не влезают в RAM и будут подгружаться с NVMe через --mmap.`;
  } else if (spilledDenseGb > 0.2 || ramUtilPct > 86 || vramUtilPct > 94) {
    fitVerdict = "tight";
    fitLabel = "Впритык по памяти";
    fitSummary = `Помещается с минимальным запасом: VRAM ${vramUtilPct}%, RAM ${ramUtilPct}%.`;
  } else if (hotRatio >= 0.99 && spilledDenseGb === 0 && engramStreamGb === 0) {
    fitVerdict = "optimal";
    fitLabel = "Полностью в VRAM";
    fitSummary = `Вся модель и KV-кэш (${ctxSize} токенов) помещаются в видеопамять без офлоуда в RAM.`;
  } else {
    fitVerdict = "good";
    fitLabel = "Оптимальный гибрид";
    fitSummary = `Плотные слои, attention и ${hotExpertLayers}/${totalMoELayers} слоёв горячих экспертов в VRAM; ${warmExpertLayers} слоёв в быстрой RAM.`;
  }

  if (!diskEnough) {
    warnings.push(
      `На диске свободно ${hardware.freeDiskGb} ГБ, а модели нужно ${model.fileSizeGb} ГБ (+ минимум 12 ГБ запаса для ОС и SLC-кэша NVMe).`
    );
  }
  if (spilledDenseGb > 0) {
    warnings.push(
      `${spilledDenseGb} ГБ плотных/attention слоёв не влезли в ${hardware.vramGb} ГБ VRAM и вынесены в RAM — скорость заметно снизится.`
    );
    recommendations.push("Снизьте контекст или переключите KV-кэш на q4_0, чтобы вернуть attention-слои в VRAM.");
  }
  if (coldExpertsGb > 0) {
    warnings.push(
      `${coldExpertsGb} ГБ MoE-экспертов вытеснены на NVMe SSD. Генерация упрётся в скорость случайного чтения диска и будет изнашивать SSD.`
    );
    recommendations.push(
      `Для работы полностью из VRAM+RAM без свопа нужно минимум ${Math.ceil(model.denseAndSharedGb + model.routedExpertsGb + kvCacheGb + options.ramReserveGb - vramBudgetGb)} ГБ системной RAM.`
    );
  }
  if (options.kvQuant === "f16" && kvCacheGb > 1.5 && hardware.vramGb <= 12) {
    recommendations.push("Переключите KV-кэш на q8_0 — это освободит до 47% видеопамяти под дополнительные горячие MoE-эксперты.");
  }
  if (model.isMoE && !options.useSpeculative && fitVerdict !== "oom") {
    recommendations.push("Подключение draft-модели (Speculative Decoding / MTP) ускорит генерацию ещё в ~1.4x.");
  }

  // 7. Construct exact llama-server command line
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

  if (options.flashAttn) {
    args.push("-fa", "on");
  }

  if (options.kvQuant !== "f16") {
    args.push("-ctk", options.kvQuant, "-ctv", options.kvQuant);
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

  // Threading: physical cores for decode, higher thread count for batched prefill
  const decodeThreads = Math.max(2, Math.min(hardware.cpuCores, Math.ceil(hardware.cpuCores * 0.75)));
  const prefillThreads = Math.max(decodeThreads, Math.min(hardware.cpuThreads, hardware.cpuCores + 4));
  args.push("-t", String(decodeThreads), "-tb", String(prefillThreads));

  // Chunked prefill batch sizing & Turbo speed optimizations (single slot + prompt cache reuse)
  args.push("-b", String(options.batchSize), "-ub", String(options.ubatchSize));

  if (options.turboMode) {
    args.push("-np", "1", "--cache-reuse", "256", "--cont-batching");
  }

  if (options.mmapPolicy === "off") {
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
        reserveGb: options.vramReserveGb,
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
        reserveGb: options.ramReserveGb,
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
