import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { TunnelState } from "@simple/shared";

const CLOUDFLARED_WIN_URL =
  "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";

export class TunnelManager {
  private proc: ChildProcess | null = null;
  private binPath: string;
  private state: TunnelState;
  private listeners = new Set<(state: TunnelState) => void>();
  private currentToken = "";

  constructor(private rootDir: string, private port: number) {
    const exe = process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
    this.binPath = path.join(rootDir, "runtime", exe);
    this.state = {
      status: "stopped",
      publicUrl: null,
      pairingCode: null,
      binaryFound: fs.existsSync(this.binPath),
      downloadPct: 0,
      error: null
    };
  }

  onUpdate(cb: (state: TunnelState) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(): void {
    const snap = this.getState();
    for (const cb of this.listeners) cb(snap);
  }

  updateToken(token: string): void {
    this.currentToken = token;
    if (this.state.publicUrl) {
      this.state.pairingCode = `${this.state.publicUrl}#${token}`;
      this.emit();
    }
  }

  getState(): TunnelState {
    return {
      ...this.state,
      binaryFound: fs.existsSync(this.binPath)
    };
  }

  private async ensureBinary(): Promise<string> {
    if (fs.existsSync(this.binPath)) {
      this.state.binaryFound = true;
      return this.binPath;
    }

    if (process.platform !== "win32") {
      throw new Error("Автоскачивание cloudflared настроено для Windows x64. Установите cloudflared вручную.");
    }

    this.state = {
      ...this.state,
      status: "downloading",
      downloadPct: 1,
      error: null
    };
    this.emit();

    await fsp.mkdir(path.dirname(this.binPath), { recursive: true });
    const res = await fetch(CLOUDFLARED_WIN_URL, {
      headers: { "User-Agent": "SiMplE-MoE-Studio" },
      redirect: "follow"
    });
    if (!res.ok || !res.body) {
      throw new Error(`Не удалось скачать cloudflared (HTTP ${res.status})`);
    }

    const total = Number(res.headers.get("content-length") ?? 0);
    let got = 0;
    let lastEmit = Date.now();
    const partPath = `${this.binPath}.part`;

    const nodeReadable = Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream);
    nodeReadable.on("data", (chunk: Buffer) => {
      got += chunk.byteLength;
      const now = Date.now();
      if (now - lastEmit >= 200) {
        lastEmit = now;
        this.state.downloadPct = total > 0 ? Math.min(99, Math.round((got / total) * 100)) : 50;
        this.emit();
      }
    });

    try {
      await pipeline(nodeReadable, fs.createWriteStream(partPath));
      await fsp.rename(partPath, this.binPath);
      this.state.binaryFound = true;
      this.state.downloadPct = 100;
      this.emit();
      return this.binPath;
    } catch (err) {
      await fsp.rm(partPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  start(token: string, logCb?: (level: "info" | "warn" | "error", msg: string) => void): TunnelState {
    if (
      this.state.status === "downloading" ||
      (this.proc && (this.state.status === "running" || this.state.status === "starting"))
    ) {
      this.updateToken(token);
      return this.getState();
    }

    this.currentToken = token;
    this.state = {
      ...this.state,
      status: fs.existsSync(this.binPath) ? "starting" : "downloading",
      publicUrl: null,
      pairingCode: null,
      error: null
    };
    this.emit();

    void (async () => {
      try {
        const bin = await this.ensureBinary();
        if (this.state.status === "stopped") return;

        this.state.status = "starting";
        this.emit();
        logCb?.("info", "Запуск Cloudflare Quick Tunnel (без VPN)...");

        const child = spawn(
          bin,
          [
            "tunnel",
            "--url",
            `http://127.0.0.1:${this.port}`,
            "--no-autoupdate",
            "--protocol",
            "http2"
          ],
          {
            cwd: this.rootDir,
            stdio: ["ignore", "pipe", "pipe"]
          }
        );
        this.proc = child;

        const handleData = (chunk: Buffer) => {
          const text = chunk.toString("utf-8");
          const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(text);
          if (match && !this.state.publicUrl) {
            const url = match[0];
            this.state = {
              ...this.state,
              status: "running",
              publicUrl: url,
              pairingCode: `${url}#${this.currentToken}`,
              error: null
            };
            logCb?.("info", `Интернет-туннель активен: ${url}`);
            this.emit();
          }
        };

        child.stdout?.on("data", handleData);
        child.stderr?.on("data", handleData);

        child.on("exit", (code) => {
          if (this.proc === child) {
            this.proc = null;
            if (this.state.status !== "stopped") {
              this.state = {
                ...this.state,
                status: code === 0 ? "stopped" : "error",
                publicUrl: null,
                pairingCode: null,
                error: code && code !== 0 ? `Туннель завершился (код ${code})` : null
              };
              this.emit();
            }
          }
        });

        child.on("error", (err) => {
          this.state = {
            ...this.state,
            status: "error",
            publicUrl: null,
            pairingCode: null,
            error: err.message
          };
          logCb?.("error", `Ошибка туннеля: ${err.message}`);
          this.emit();
        });
      } catch (err) {
        this.state = {
          ...this.state,
          status: "error",
          publicUrl: null,
          pairingCode: null,
          error: (err as Error).message
        };
        logCb?.("error", `Не удалось запустить интернет-туннель: ${(err as Error).message}`);
        this.emit();
      }
    })();

    return this.getState();
  }

  async stop(): Promise<TunnelState> {
    this.state = {
      ...this.state,
      status: "stopped",
      publicUrl: null,
      pairingCode: null,
      error: null
    };
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 250));
        if (!p.killed) p.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    this.emit();
    return this.getState();
  }
}
