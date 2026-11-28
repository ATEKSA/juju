import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type { NetworkShareConfig } from "@simple/shared";

interface PersistedShare {
  enabled: boolean;
  token: string;
}

export class NetworkShareManager {
  private filePath: string;
  private state: PersistedShare;

  constructor(rootDir: string, private port: number) {
    this.filePath = path.join(rootDir, "network-share.json");
    this.state = {
      enabled: false,
      token: `smpl_${crypto.randomBytes(12).toString("hex")}`
    };
  }

  async init(): Promise<void> {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = JSON.parse(await fsp.readFile(this.filePath, "utf-8")) as Partial<PersistedShare>;
        if (typeof raw.token === "string" && raw.token.length >= 8) {
          this.state.token = raw.token;
        }
        if (typeof raw.enabled === "boolean") {
          this.state.enabled = raw.enabled;
        }
      } else {
        await this.persist();
      }
    } catch {
      // keep generated defaults
    }
  }

  private async persist(): Promise<void> {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    await fsp.writeFile(this.filePath, JSON.stringify(this.state, null, 2), "utf-8");
  }

  isEnabled(): boolean {
    return this.state.enabled;
  }

  getToken(): string {
    return this.state.token;
  }

  async setEnabled(enabled: boolean): Promise<NetworkShareConfig> {
    this.state.enabled = enabled;
    await this.persist();
    return this.getConfig();
  }

  async rotateToken(): Promise<NetworkShareConfig> {
    this.state.token = `smpl_${crypto.randomBytes(12).toString("hex")}`;
    await this.persist();
    return this.getConfig();
  }

  validateAuthHeader(authHeader?: string, apiKeyHeader?: string): boolean {
    if (!this.state.enabled) return false;
    const expected = this.state.token;
    if (apiKeyHeader && apiKeyHeader.trim() === expected) return true;
    if (authHeader) {
      const cleaned = authHeader.replace(/^Bearer\s+/i, "").trim();
      if (cleaned === expected) return true;
    }
    return false;
  }

  getConfig(): NetworkShareConfig {
    const nets = os.networkInterfaces();
    const addresses: Array<{ iface: string; ip: string; pairingCode: string }> = [];
    for (const [iface, infos] of Object.entries(nets)) {
      if (!infos) continue;
      for (const info of infos) {
        if (info.family === "IPv4" && !info.internal) {
          addresses.push({
            iface,
            ip: info.address,
            pairingCode: `simple://${info.address}:${this.port}#${this.state.token}`
          });
        }
      }
    }
    return {
      enabled: this.state.enabled,
      port: this.port,
      token: this.state.token,
      addresses
    };
  }
}

export function parsePairingInput(input: string, explicitToken?: string): {
  baseUrl: string;
  token: string;
} {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Укажите код подключения (simple://ip:11435#токен) или URL");

  if (trimmed.toLowerCase().startsWith("simple://")) {
    const withoutScheme = trimmed.slice("simple://".length);
    const [hostPort, hashToken] = withoutScheme.split("#");
    const baseUrl = `http://${hostPort.replace(/\/+$/, "")}`;
    return {
      baseUrl,
      token: (explicitToken || hashToken || "").trim()
    };
  }

  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = new URL(normalized);
  const tokenFromHash = parsed.hash ? parsed.hash.replace(/^#/, "") : "";
  parsed.hash = "";
  return {
    baseUrl: parsed.toString().replace(/\/+$/, ""),
    token: (explicitToken || tokenFromHash).trim()
  };
}
