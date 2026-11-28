#!/usr/bin/env node
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  HARDWARE_PRESETS,
  MODEL_CATALOG,
  parseGgufHeader,
  planModelTiers,
  type HardwareProfile,
  type KvQuant,
  type TierPlan
} from "@simple/shared";

const execFileAsync = promisify(execFile);

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  green: "\x1b[32m",
  red: "\x1b[31m"
};

function printBar(used: number, total: number, color: string, width = 28): string {
  const ratio = total > 0 ? Math.max(0, Math.min(1, used / total)) : 0;
  const filled = Math.round(ratio * width);
  return `${color}${"█".repeat(filled)}${c.dim}${"░".repeat(width - filled)}${c.reset}`;
}

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function resolveHardware(args: string[]): Promise<HardwareProfile> {
  const presetId = getFlag(args, "--preset");
  const base =
    (presetId && HARDWARE_PRESETS.find((p) => p.id === presetId)) ||
    HARDWARE_PRESETS[0];

  const vram = getFlag(args, "--vram");
  const ram = getFlag(args, "--ram");
  const disk = getFlag(args, "--disk");

  if (vram || ram || disk) {
    return {
      ...base,
      id: "cli-custom",
      name: `CLI профиль (${vram ?? base.vramGb} ГБ VRAM · ${ram ?? base.ramGb} ГБ RAM)`,
      vramGb: vram ? Number(vram) : base.vramGb,
      ramGb: ram ? Number(ram) : base.ramGb,
      freeDiskGb: disk ? Number(disk) : base.freeDiskGb
    };
  }
  return base;
}

function printPlan(plan: TierPlan): void {
  const verdictColor =
    plan.fitVerdict === "optimal"
      ? c.green
      : plan.fitVerdict === "good"
        ? c.cyan
        : plan.fitVerdict === "oom"
          ? c.red
          : c.yellow;

  console.log(`\n${c.bold}SiMplE · 4-Tier MoE Plan${c.reset}`);
  console.log(`Модель:  ${c.bold}${plan.model.name}${c.reset} (${plan.model.totalParamsB}B total / ${plan.model.activeParamsB}B active)`);
  console.log(`Железо:  ${plan.hardware.name}`);
  console.log(`Вердикт: ${verdictColor}${c.bold}${plan.fitLabel}${c.reset} — ${plan.fitSummary}`);
  console.log(
    `Скорость: ${c.cyan}~${plan.performance.estDecodeTokPerSec} tok/s${c.reset} decode · ~${plan.performance.estPrefillTokPerSec} tok/s prefill\n`
  );

  const { vram, ram, ssd } = plan.tiers;
  console.log(
    `  VRAM  ${printBar(vram.usedGb, vram.totalGb, c.cyan)}  ${vram.usedGb}/${vram.totalGb} ГБ (${vram.hotExpertLayers}/${vram.totalMoELayers} MoE слоёв + Attn + KV ${vram.kvCacheGb} ГБ)`
  );
  console.log(
    `  RAM   ${printBar(ram.usedGb, ram.totalGb, c.yellow)}  ${ram.usedGb}/${ram.totalGb} ГБ (${ram.warmExpertLayers} тёплых MoE слоёв)`
  );
  console.log(
    `  NVMe  ${printBar(ssd.modelDiskGb, Math.max(ssd.freeDiskGb, ssd.modelDiskGb), c.magenta)}  файл ${ssd.modelDiskGb} ГБ / свободно ${ssd.freeDiskGb} ГБ (${ssd.mmapEnabled ? "--load-mode mmap" : "--load-mode auto"})`
  );

  if (plan.warnings.length > 0) {
    console.log(`\n${c.yellow}Предупреждения:${c.reset}`);
    for (const w of plan.warnings) console.log(`  ! ${w}`);
  }
  if (plan.recommendations.length > 0) {
    console.log(`\n${c.cyan}Рекомендации:${c.reset}`);
    for (const r of plan.recommendations) console.log(`  • ${r}`);
  }

  console.log(`\n${c.bold}Команда llama-server:${c.reset}`);
  console.log(`${c.dim}${plan.llamaServer.commandLine}${c.reset}\n`);
}

async function cmdInspect(args: string[]): Promise<void> {
  const filePath = args[0];
  if (!filePath) {
    console.error("Использование: pnpm simple inspect <путь-к-файлу.gguf> [--vram 8 --ram 32 --ctx 32768]");
    process.exit(1);
  }
  const resolved = path.resolve(filePath);
  const stat = await fsp.stat(resolved);
  const readLen = Math.min(stat.size, 16 * 1024 * 1024);
  const fd = await fsp.open(resolved, "r");
  let buf: Buffer;
  try {
    buf = Buffer.alloc(readLen);
    await fd.read(buf, 0, readLen, 0);
  } finally {
    await fd.close();
  }

  const inspected = parseGgufHeader(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), {
    fileName: path.basename(resolved),
    filePath: resolved,
    fileSizeBytes: stat.size
  });

  console.log(`${c.bold}GGUF Inspection:${c.reset} ${inspected.fileName}`);
  console.log(
    `  Версия: v${inspected.version} | Архитектура: ${inspected.architecture} | Квант: ${inspected.quantLabel}`
  );
  console.log(
    `  Слои: ${inspected.blockCount} | MoE: ${inspected.isMoE ? `да (${inspected.expertCount} экспертов, ${inspected.expertUsedCount} активных)` : "нет (Dense)"}`
  );

  const hw = await resolveHardware(args);
  const ctx = getFlag(args, "--ctx");
  const kv = (getFlag(args, "--kv") as KvQuant | undefined) ?? "q8_0";
  const plan = planModelTiers(inspected.spec, hw, {
    ctxSize: ctx ? Number(ctx) : undefined,
    kvQuant: kv,
    modelPath: resolved
  });
  printPlan(plan);
}

async function cmdPlan(args: string[]): Promise<void> {
  const modelQuery = args[0] ?? "inkling-2-mini-sq10";
  const model =
    MODEL_CATALOG.find(
      (m) =>
        m.id === modelQuery ||
        m.id.includes(modelQuery.toLowerCase()) ||
        m.name.toLowerCase().includes(modelQuery.toLowerCase())
    ) ?? MODEL_CATALOG[0];
  const hw = await resolveHardware(args);
  const ctx = getFlag(args, "--ctx");
  const kv = (getFlag(args, "--kv") as KvQuant | undefined) ?? "q8_0";
  const plan = planModelTiers(model, hw, {
    ctxSize: ctx ? Number(ctx) : undefined,
    kvQuant: kv
  });
  printPlan(plan);
}

async function cmdStatus(): Promise<void> {
  const ramGb = Math.round((os.totalmem() / 1e9) * 10) / 10;
  console.log(`\n${c.bold}SiMplE — Local MoE Orchestrator${c.reset}`);
  console.log(`  CPU: ${os.cpus()[0]?.model?.trim() ?? "Unknown"} (${os.cpus().length} потоков)`);
  console.log(`  RAM: ${ramGb} ГБ`);
  console.log(`  Каталог моделей (${MODEL_CATALOG.length}):`);
  for (const m of MODEL_CATALOG) {
    console.log(`    - ${c.cyan}${m.id}${c.reset} · ${m.name} (${m.fileSizeGb} ГБ)`);
  }
  console.log(`\n  Запуск Studio + API: ${c.bold}pnpm dev${c.reset} (или ${c.bold}pnpm build && pnpm start${c.reset})\n`);
}

function cmdConnect(): void {
  const base = `http://127.0.0.1:${process.env.SIMPLE_PORT ?? 11435}`;
  console.log(`\n${c.bold}SiMplE Local API Endpoints${c.reset}`);
  console.log(`  OpenAI API:    ${c.cyan}${base}/v1/chat/completions${c.reset}`);
  console.log(`  Anthropic API: ${c.cyan}${base}/v1/messages${c.reset}\n`);
  console.log(`${c.bold}Claude Code (PowerShell):${c.reset}`);
  console.log(`  $env:ANTHROPIC_BASE_URL="${base}"`);
  console.log(`  $env:ANTHROPIC_API_KEY="simple-local"`);
  console.log(`  claude --model inkling-2-mini-sq10\n`);
  console.log(`${c.bold}OpenCode / Aider (PowerShell):${c.reset}`);
  console.log(`  $env:OPENAI_BASE_URL="${base}/v1"`);
  console.log(`  $env:OPENAI_API_KEY="simple-local"\n`);
}

async function cmdSetup(args: string[]): Promise<void> {
  const backend = (getFlag(args, "--backend") ?? "vulkan") as "cuda" | "vulkan" | "cpu";
  const runtimeDir = path.resolve(process.cwd(), "runtime", "llama-cpp");
  await fsp.mkdir(runtimeDir, { recursive: true });

  console.log(`${c.cyan}[SiMplE setup]${c.reset} Ищу свежий бинарный релиз ggml-org/llama.cpp (${backend})...`);
  const res = await fetch("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=12", {
    headers: { "User-Agent": "SiMplE-CLI" }
  });
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
  const releases = (await res.json()) as Array<{
    tag_name: string;
    assets: Array<{ name: string; browser_download_url: string; size: number }>;
  }>;

  const rx =
    backend === "cuda"
      ? /win-cuda-12.*x64\.zip$/i
      : backend === "cpu"
        ? /win-cpu-x64\.zip$/i
        : /win-vulkan-x64\.zip$/i;
  let data = releases[0];
  let asset: { name: string; browser_download_url: string; size: number } | undefined;
  for (const rel of releases) {
    const found = rel.assets?.find((a) => rx.test(a.name) && !/^cudart-/i.test(a.name));
    if (found) {
      data = rel;
      asset = found;
      break;
    }
  }
  if (!asset) throw new Error(`Подходящий архив для ${backend} не найден в последних релизах`);

  const zipPath = path.join(runtimeDir, asset.name);
  console.log(`  Релиз: ${data.tag_name} · ${asset.name} (${(asset.size / 1024 / 1024).toFixed(1)} МБ)`);
  console.log(`  Скачиваю в ${zipPath}...`);

  const dl = await fetch(asset.browser_download_url);
  if (!dl.ok || !dl.body) throw new Error(`Ошибка скачивания: HTTP ${dl.status}`);
  const arr = Buffer.from(await dl.arrayBuffer());
  await fsp.writeFile(zipPath, arr);

  if (process.platform === "win32") {
    console.log(`  Распаковываю в ${runtimeDir}...`);
    await execFileAsync("powershell", [
      "-NoProfile",
      "-Command",
      `Expand-Archive -Path "${zipPath}" -DestinationPath "${runtimeDir}" -Force`
    ]);
    await fsp.rm(zipPath, { force: true });
  }
  const exePath = path.join(runtimeDir, "llama-server.exe");
  console.log(
    fs.existsSync(exePath)
      ? `${c.green}Готово!${c.reset} llama-server.exe установлен в ${runtimeDir}`
      : `${c.green}Архив распакован${c.reset} в ${runtimeDir}.`
  );
}

function printHelp(): void {
  console.log(`
${c.bold}SiMplE CLI${c.reset} — локальный MoE-оркестратор, планировщик памяти и Studio (аналог Strata)

Команды:
  pnpm simple status                                  Показать систему и каталог моделей
  pnpm simple plan <model-id> [--vram 8 --ram 32]     Построить 4-уровневый план VRAM/RAM/NVMe
  pnpm simple inspect <file.gguf> [--vram 8 --ram 32] Разобрать реальный GGUF и выдать флаги llama-server
  pnpm simple connect                                 Показать команды для Claude Code / OpenCode / API
  pnpm simple setup [--backend cuda|vulkan|cpu]       Скачать и распаковать llama-server в runtime/llama-cpp/

Пресеты железа (--preset):
${HARDWARE_PRESETS.map((p) => `  - ${p.id.padEnd(24)} ${p.name}`).join("\n")}
`);
}

const [, , cmd, ...rest] = process.argv;

switch (cmd) {
  case "status":
    await cmdStatus();
    break;
  case "plan":
    await cmdPlan(rest);
    break;
  case "inspect":
    await cmdInspect(rest);
    break;
  case "connect":
    cmdConnect();
    break;
  case "setup":
    await cmdSetup(rest);
    break;
  default:
    printHelp();
    break;
}
