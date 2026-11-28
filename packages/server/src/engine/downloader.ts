import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DownloadTaskState } from "@simple/shared";

const execFileAsync = promisify(execFile);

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

export class DownloadManager {
  private tasks = new Map<string, DownloadTaskState>();
  private controllers = new Map<string, AbortController>();
  private listeners = new Set<(task: DownloadTaskState) => void>();

  onUpdate(cb: (task: DownloadTaskState) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(task: DownloadTaskState): void {
    this.tasks.set(task.id, { ...task });
    for (const cb of this.listeners) cb({ ...task });
  }

  listTasks(): DownloadTaskState[] {
    return Array.from(this.tasks.values()).reverse().slice(0, 20);
  }

  cancel(id: string): boolean {
    const ctrl = this.controllers.get(id);
    if (!ctrl) return false;
    ctrl.abort();
    const task = this.tasks.get(id);
    if (task) {
      task.status = "cancelled";
      this.emit(task);
    }
    this.controllers.delete(id);
    return true;
  }

  private async downloadFileWithProgress(
    url: string,
    destPath: string,
    task: DownloadTaskState,
    signal: AbortSignal,
    baseDownloaded = 0,
    overrideTotal?: number
  ): Promise<number> {
    const res = await fetch(url, {
      headers: { "User-Agent": "SiMplE-MoE-Studio" },
      redirect: "follow",
      signal
    });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} при скачивании ${path.basename(destPath)}`);
    }

    const contentLength = Number(res.headers.get("content-length") ?? 0);
    if (overrideTotal && overrideTotal > 0) {
      task.totalBytes = overrideTotal;
    } else if (contentLength > 0) {
      task.totalBytes = baseDownloaded + contentLength;
    }

    const partPath = `${destPath}.part`;
    await fsp.mkdir(path.dirname(destPath), { recursive: true });

    let receivedThisFile = 0;
    let lastEmit = Date.now();
    let lastBytes = 0;

    const webStream = res.body;
    const nodeReadable = Readable.fromWeb(webStream as unknown as import("node:stream/web").ReadableStream);

    nodeReadable.on("data", (chunk: Buffer) => {
      receivedThisFile += chunk.byteLength;
      const now = Date.now();
      if (now - lastEmit >= 250) {
        const dt = Math.max(0.05, (now - lastEmit) / 1000);
        const speedBytes = (receivedThisFile - lastBytes) / dt;
        lastEmit = now;
        lastBytes = receivedThisFile;
        task.downloadedBytes = baseDownloaded + receivedThisFile;
        task.speedMbps = Math.round((speedBytes / (1024 * 1024)) * 10) / 10;
        task.percent =
          task.totalBytes > 0
            ? Math.min(99, Math.round((task.downloadedBytes / task.totalBytes) * 100))
            : 0;
        this.emit(task);
      }
    });

    const out = fs.createWriteStream(partPath);
    try {
      await pipeline(nodeReadable, out, { signal });
      await fsp.rename(partPath, destPath);
      task.downloadedBytes = baseDownloaded + receivedThisFile;
      if (task.totalBytes > 0) {
        task.percent = Math.min(99, Math.round((task.downloadedBytes / task.totalBytes) * 100));
      }
      this.emit(task);
      return receivedThisFile;
    } catch (err) {
      await fsp.rm(partPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async searchHfGgufModels(query: string, limit = 24): Promise<HfModelSearchItem[]> {
    const q = query.trim();
    const url = new URL("https://huggingface.co/api/models");
    if (q) url.searchParams.set("search", q);
    url.searchParams.set("filter", "gguf");
    url.searchParams.set("sort", "downloads");
    url.searchParams.set("direction", "-1");
    url.searchParams.set("limit", String(Math.min(40, Math.max(5, limit))));

    const res = await fetch(url.toString(), {
      headers: { "User-Agent": "SiMplE-MoE-Studio" },
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      throw new Error(`Hugging Face API ответил статусом ${res.status}`);
    }
    const items = (await res.json()) as Array<{
      id: string;
      downloads?: number;
      likes?: number;
      lastModified?: string;
      tags?: string[];
    }>;

    return items
      .filter((m) => typeof m.id === "string" && m.id.includes("/"))
      .map((m) => {
        const hay = `${m.id} ${(m.tags ?? []).join(" ")}`.toLowerCase();
        return {
          id: m.id,
          downloads: Number(m.downloads ?? 0),
          likes: Number(m.likes ?? 0),
          lastModified: m.lastModified,
          tags: (m.tags ?? []).slice(0, 8),
          uncensored: /uncensored|abliterated|dolphin|heretic|venice|obliterated|josiefied/i.test(hay)
        };
      });
  }

  async listHfGgufFiles(hfRepo: string): Promise<HfRepoFile[]> {
    const cleanRepo = hfRepo.trim().replace(/^https?:\/\/huggingface\.co\//i, "").replace(/\/+$/, "");
    const res = await fetch(`https://huggingface.co/api/models/${cleanRepo}/tree/main?recursive=true`, {
      headers: { "User-Agent": "SiMplE-MoE-Studio" },
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      throw new Error(`Hugging Face API ответил статусом ${res.status} для ${cleanRepo}`);
    }
    const items = (await res.json()) as Array<{
      type: string;
      path: string;
      size?: number;
      lfs?: { size?: number };
    }>;

    return items
      .filter((i) => i.type === "file" && i.path.toLowerCase().endsWith(".gguf"))
      .filter((i) => !/mmproj/i.test(i.path))
      .map((i) => ({
        path: i.path,
        size: i.lfs?.size ?? i.size ?? 0,
        downloadUrl: `https://huggingface.co/${cleanRepo}/resolve/main/${encodeURIComponent(i.path).replace(/%2F/g, "/")}`
      }))
      .sort((a, b) => a.size - b.size);
  }

  startInstallLlamaRuntime(
    runtimeDir: string,
    backend: "vulkan" | "cuda" | "cpu",
    onFinished: () => Promise<void>
  ): DownloadTaskState {
    const id = `rt-${crypto.randomBytes(5).toString("hex")}`;
    const ctrl = new AbortController();
    this.controllers.set(id, ctrl);

    const task: DownloadTaskState = {
      id,
      kind: "runtime",
      label: `llama.cpp (${backend.toUpperCase()})`,
      status: "downloading",
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedMbps: 0
    };
    this.emit(task);

    void (async () => {
      try {
        const res = await fetch("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=12", {
          headers: { "User-Agent": "SiMplE-MoE-Studio" },
          signal: ctrl.signal
        });
        if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
        const releases = (await res.json()) as Array<{
          tag_name: string;
          assets: Array<{ name: string; browser_download_url: string; size: number }>;
        }>;

        const mainMatchers: Record<typeof backend, RegExp[]> = {
          vulkan: [/win-vulkan-x64\.zip$/i],
          cuda: [/win-cuda-12.*x64\.zip$/i, /win-cuda-13.*x64\.zip$/i, /win-cuda.*x64\.zip$/i],
          cpu: [/win-cpu-x64\.zip$/i, /win-avx2-x64\.zip$/i]
        };

        let chosenRelease: (typeof releases)[number] | null = null;
        let mainAsset: { name: string; browser_download_url: string; size: number } | null = null;

        for (const rel of releases) {
          if (!Array.isArray(rel.assets) || rel.assets.length === 0) continue;
          for (const rx of mainMatchers[backend]) {
            const found = rel.assets.find((a) => rx.test(a.name) && !/^cudart-/i.test(a.name));
            if (found) {
              chosenRelease = rel;
              mainAsset = found;
              break;
            }
          }
          if (mainAsset) break;
        }

        if (!chosenRelease || !mainAsset) {
          throw new Error(`Не найден Windows x64 архив llama.cpp для ${backend} в последних 12 релизах`);
        }

        const assetsToDownload = [mainAsset];
        if (backend === "cuda") {
          const verMatch = /cuda-([\d.]+)/i.exec(mainAsset.name);
          const cudart = chosenRelease.assets.find(
            (a) =>
              /^cudart-llama-bin-win-cuda/i.test(a.name) &&
              /x64\.zip$/i.test(a.name) &&
              (!verMatch || a.name.includes(verMatch[1]))
          );
          if (cudart) assetsToDownload.push(cudart);
        }

        const totalSize = assetsToDownload.reduce((acc, a) => acc + a.size, 0);
        task.label = `llama.cpp ${chosenRelease.tag_name} (${backend.toUpperCase()})`;
        task.totalBytes = totalSize;
        this.emit(task);

        await fsp.mkdir(runtimeDir, { recursive: true });
        let downloadedSoFar = 0;
        const zipPaths: string[] = [];

        for (const asset of assetsToDownload) {
          const zp = path.join(runtimeDir, asset.name);
          zipPaths.push(zp);
          const got = await this.downloadFileWithProgress(
            asset.browser_download_url,
            zp,
            task,
            ctrl.signal,
            downloadedSoFar,
            totalSize
          );
          downloadedSoFar += got;
        }

        task.status = "extracting";
        task.percent = 99;
        this.emit(task);

        for (const zp of zipPaths) {
          if (process.platform === "win32") {
            try {
              await execFileAsync("tar", ["-xf", zp, "-C", runtimeDir], { timeout: 120000 });
            } catch {
              await execFileAsync(
                "powershell",
                [
                  "-NoProfile",
                  "-Command",
                  `Expand-Archive -Path "${zp}" -DestinationPath "${runtimeDir}" -Force`
                ],
                { timeout: 120000 }
              );
            }
          } else {
            await execFileAsync("unzip", ["-o", zp, "-d", runtimeDir], { timeout: 120000 });
          }
          await fsp.rm(zp, { force: true });
        }

        await onFinished();
        task.status = "done";
        task.percent = 100;
        task.targetPath = runtimeDir;
        this.emit(task);
      } catch (err) {
        if (!ctrl.signal.aborted) {
          task.status = "error";
          task.error = (err as Error).message;
          this.emit(task);
        }
      } finally {
        this.controllers.delete(id);
      }
    })();

    return { ...task };
  }

  startDownloadModel(params: {
    modelsDir: string;
    hfRepo?: string;
    ggufHint?: string;
    directUrl?: string;
    label?: string;
    onFinished: (filePath: string) => Promise<void>;
  }): DownloadTaskState {
    const id = `mdl-${crypto.randomBytes(5).toString("hex")}`;
    const ctrl = new AbortController();
    this.controllers.set(id, ctrl);

    const task: DownloadTaskState = {
      id,
      kind: "model",
      label: params.label || params.ggufHint || params.hfRepo || "GGUF модель",
      status: "downloading",
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedMbps: 0
    };
    this.emit(task);

    void (async () => {
      try {
        let downloadUrl = params.directUrl;
        let fileName = params.ggufHint;

        if (!downloadUrl) {
          if (!params.hfRepo) {
            throw new Error("Не указан репозиторий Hugging Face или прямая ссылка на .gguf");
          }
          const files = await this.listHfGgufFiles(params.hfRepo);
          if (files.length === 0) {
            throw new Error(`В репозитории ${params.hfRepo} не найдено .gguf файлов`);
          }

          let chosen =
            (params.ggufHint &&
              files.find((f) => f.path.toLowerCase() === params.ggufHint!.toLowerCase())) ||
            (params.ggufHint &&
              files.find((f) =>
                f.path.toLowerCase().includes(params.ggufHint!.toLowerCase().replace(/\.gguf$/i, ""))
              )) ||
            files.find((f) => /UD-Q4_K_XL|Q4_K_M/i.test(f.path)) ||
            files.find((f) => /Q4_0|IQ4_XS/i.test(f.path)) ||
            files[0];

          downloadUrl = chosen.downloadUrl;
          fileName = path.basename(chosen.path);
          if (chosen.size > 0) task.totalBytes = chosen.size;
        } else {
          const urlPath = new URL(downloadUrl).pathname;
          fileName = fileName || path.basename(decodeURIComponent(urlPath)) || "model.gguf";
        }

        if (!fileName.toLowerCase().endsWith(".gguf")) {
          fileName += ".gguf";
        }
        task.label = fileName;
        this.emit(task);

        const destPath = path.join(params.modelsDir, fileName);
        await this.downloadFileWithProgress(downloadUrl, destPath, task, ctrl.signal, 0, task.totalBytes);

        await params.onFinished(destPath);
        task.status = "done";
        task.percent = 100;
        task.targetPath = destPath;
        this.emit(task);
      } catch (err) {
        if (!ctrl.signal.aborted) {
          task.status = "error";
          task.error = (err as Error).message;
          this.emit(task);
        }
      } finally {
        this.controllers.delete(id);
      }
    })();

    return { ...task };
  }
}
