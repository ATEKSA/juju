import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { PendingToolApproval, WorkspaceNode } from "@simple/shared";
import { openUrlInSystemBrowser } from "./browserTools.js";

const execAsync = promisify(exec);

const STARTER_HTML = `<!doctype html>
<html lang="ru">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>SiMplE Workspace Preview</title>
    <style>
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        background: #101318;
        color: #e6eaf0;
        font-family: "IBM Plex Sans", "Segoe UI", sans-serif;
      }
      .card {
        width: min(460px, 92vw);
        border: 1px solid #28303d;
        background: #171b22;
        border-radius: 8px;
        padding: 24px;
      }
      h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
      p { margin: 0 0 18px; font-size: 14px; color: #95a0b3; line-height: 1.5; }
      .meter {
        display: flex;
        gap: 6px;
        height: 10px;
        margin-bottom: 16px;
      }
      .bar { border-radius: 3px; }
      button {
        background: #38bdf8;
        color: #0b1016;
        border: 0;
        border-radius: 6px;
        padding: 8px 14px;
        font-weight: 600;
        font-size: 13px;
        cursor: pointer;
      }
      .out {
        margin-top: 12px;
        font-family: "JetBrains Mono", Consolas, monospace;
        font-size: 12px;
        color: #93c5fd;
      }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>SiMplE Live Preview</h1>
      <p>Измени этот файл вручную или попроси локального агента в чате слева — превью обновится сразу после подтверждения.</p>
      <div class="meter">
        <div class="bar" style="flex: 32; background: #38bdf8" title="VRAM"></div>
        <div class="bar" style="flex: 56; background: #e5a038" title="RAM"></div>
        <div class="bar" style="flex: 12; background: #8b7cf6" title="NVMe"></div>
      </div>
      <button id="ping">Проверить интерактивность</button>
      <div class="out" id="out">Готово к работе.</div>
    </div>
    <script>
      let clicks = 0;
      document.getElementById("ping").addEventListener("click", () => {
        clicks += 1;
        document.getElementById("out").textContent = "Клик #" + clicks + " · Live Preview активен";
      });
    </script>
  </body>
</html>
`;

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", ".next", "runtime", "models"]);

export class WorkspaceManager {
  private workspaceRoot: string;
  private approvals = new Map<string, PendingToolApproval>();

  constructor(defaultRoot: string) {
    this.workspaceRoot = path.resolve(defaultRoot);
  }

  async init(): Promise<void> {
    await fsp.mkdir(this.workspaceRoot, { recursive: true });
    const entries = await fsp.readdir(this.workspaceRoot);
    if (entries.length === 0) {
      await fsp.writeFile(path.join(this.workspaceRoot, "index.html"), STARTER_HTML, "utf-8");
      await fsp.writeFile(
        path.join(this.workspaceRoot, "notes.md"),
        "# SiMplE Workspace\n\nПесочница для локального кодинг-агента и Live Preview.\n",
        "utf-8"
      );
    }
  }

  getRoot(): string {
    return this.workspaceRoot;
  }

  async setRoot(newRoot: string): Promise<string> {
    const resolved = path.resolve(newRoot);
    const stat = await fsp.stat(resolved);
    if (!stat.isDirectory()) {
      throw new Error("Указанный путь не является папкой");
    }
    this.workspaceRoot = resolved;
    return this.workspaceRoot;
  }

  resolveSafePath(relPath: string): string {
    const cleaned = relPath.replace(/^[/\\]+/, "");
    const resolved = path.resolve(this.workspaceRoot, cleaned);
    const rootWithSep = this.workspaceRoot.endsWith(path.sep)
      ? this.workspaceRoot
      : this.workspaceRoot + path.sep;
    if (resolved !== this.workspaceRoot && !resolved.startsWith(rootWithSep)) {
      throw new Error("Доступ за пределы активной папки воркспейса запрещён");
    }
    return resolved;
  }

  async listTree(maxDepth = 3): Promise<WorkspaceNode[]> {
    const walk = async (dir: string, depth: number): Promise<WorkspaceNode[]> => {
      if (depth > maxDepth) return [];
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const nodes: WorkspaceNode[] = [];
      for (const entry of entries) {
        if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
        if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
        const abs = path.join(dir, entry.name);
        const rel = path.relative(this.workspaceRoot, abs).replace(/\\/g, "/");
        if (entry.isDirectory()) {
          nodes.push({
            name: entry.name,
            path: rel,
            kind: "dir",
            children: await walk(abs, depth + 1)
          });
        } else if (entry.isFile()) {
          let size = 0;
          try {
            size = (await fsp.stat(abs)).size;
          } catch {
            size = 0;
          }
          nodes.push({ name: entry.name, path: rel, kind: "file", size });
        }
      }
      nodes.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return nodes;
    };
    return walk(this.workspaceRoot, 0);
  }

  async readFile(relPath: string): Promise<{ path: string; content: string; size: number }> {
    const abs = this.resolveSafePath(relPath);
    const stat = await fsp.stat(abs);
    if (stat.size > 2 * 1024 * 1024) {
      throw new Error("Файл больше 2 МБ — откройте его во внешнем редакторе");
    }
    const content = await fsp.readFile(abs, "utf-8");
    return { path: relPath.replace(/\\/g, "/"), content, size: stat.size };
  }

  async writeFile(relPath: string, content: string): Promise<{ path: string; size: number }> {
    const abs = this.resolveSafePath(relPath);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, "utf-8");
    return { path: relPath.replace(/\\/g, "/"), size: Buffer.byteLength(content, "utf-8") };
  }

  async deleteFile(relPath: string): Promise<void> {
    const abs = this.resolveSafePath(relPath);
    if (abs === this.workspaceRoot) throw new Error("Нельзя удалить корень воркспейса");
    await fsp.rm(abs, { force: true });
  }

  createApproval(
    toolName: PendingToolApproval["toolName"],
    summary: string,
    args: Record<string, unknown>
  ): PendingToolApproval {
    const item: PendingToolApproval = {
      id: crypto.randomUUID(),
      toolName,
      summary,
      args,
      createdAt: Date.now(),
      status: "pending"
    };
    this.approvals.set(item.id, item);
    return item;
  }

  listApprovals(): PendingToolApproval[] {
    return Array.from(this.approvals.values()).sort((a, b) => b.createdAt - a.createdAt).slice(0, 30);
  }

  async approveAction(id: string): Promise<PendingToolApproval> {
    const item = this.approvals.get(id);
    if (!item) throw new Error("Запрос подтверждения не найден");
    if (item.status !== "pending") return item;

    try {
      if (item.toolName === "write_file") {
        const relPath = String(item.args.path ?? "");
        const content = String(item.args.content ?? "");
        const res = await this.writeFile(relPath, content);
        item.status = "executed";
        item.result = `Записан файл ${res.path} (${res.size} байт)`;
      } else if (item.toolName === "delete_file") {
        const relPath = String(item.args.path ?? "");
        await this.deleteFile(relPath);
        item.status = "executed";
        item.result = `Удалён файл ${relPath}`;
      } else if (item.toolName === "open_browser") {
        const url = String(item.args.url ?? "").trim();
        if (!url) throw new Error("Пустая ссылка");
        item.status = "executed";
        item.result = openUrlInSystemBrowser(url);
      } else if (item.toolName === "run_command") {
        const command = String(item.args.command ?? "").trim();
        if (!command) throw new Error("Пустая команда");
        const { stdout, stderr } = await execAsync(command, {
          cwd: this.workspaceRoot,
          timeout: 15000,
          maxBuffer: 512 * 1024
        });
        item.status = "executed";
        item.result = [stdout, stderr].filter(Boolean).join("\n").trim() || "(команда выполнена без вывода)";
      }
    } catch (err) {
      item.status = "executed";
      item.result = `Ошибка выполнения: ${(err as Error).message}`;
    }
    return item;
  }

  denyAction(id: string): PendingToolApproval {
    const item = this.approvals.get(id);
    if (!item) throw new Error("Запрос подтверждения не найден");
    if (item.status === "pending") {
      item.status = "denied";
      item.result = "Отклонено пользователем";
    }
    return item;
  }

  readRawFile(relPath: string): { buffer: Buffer; mime: string } | null {
    try {
      const target = relPath === "" ? "index.html" : relPath;
      const abs = this.resolveSafePath(target);
      if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) return null;
      const ext = path.extname(abs).toLowerCase();
      const mimeMap: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".htm": "text/html; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".mjs": "application/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".md": "text/plain; charset=utf-8",
        ".txt": "text/plain; charset=utf-8"
      };
      return {
        buffer: fs.readFileSync(abs),
        mime: mimeMap[ext] ?? "application/octet-stream"
      };
    } catch {
      return null;
    }
  }
}
