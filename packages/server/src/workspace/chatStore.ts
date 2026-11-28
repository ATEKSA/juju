import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { SavedChatSession } from "@simple/shared";

export class ChatStore {
  private filePath: string;
  private sessions: SavedChatSession[] = [];

  constructor(rootDir: string) {
    this.filePath = path.join(rootDir, "chats.json");
  }

  async init(): Promise<void> {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = JSON.parse(await fsp.readFile(this.filePath, "utf-8")) as unknown;
        if (Array.isArray(raw)) {
          this.sessions = raw as SavedChatSession[];
        }
      }
    } catch {
      this.sessions = [];
    }
  }

  private async persist(): Promise<void> {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    await fsp.writeFile(this.filePath, JSON.stringify(this.sessions, null, 2), "utf-8");
  }

  list(): SavedChatSession[] {
    return [...this.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): SavedChatSession | undefined {
    return this.sessions.find((s) => s.id === id);
  }

  async create(title = "Новый чат", modelId = "qwen3-4b-q4"): Promise<SavedChatSession> {
    const now = Date.now();
    const session: SavedChatSession = {
      id: `chat_${crypto.randomBytes(6).toString("hex")}`,
      title,
      modelId,
      createdAt: now,
      updatedAt: now,
      messages: []
    };
    this.sessions.unshift(session);
    if (this.sessions.length > 100) {
      this.sessions = this.sessions.slice(0, 100);
    }
    await this.persist();
    return session;
  }

  async upsert(session: SavedChatSession): Promise<SavedChatSession> {
    const now = Date.now();
    const cleaned: SavedChatSession = {
      ...session,
      updatedAt: now,
      title: session.title?.trim() || "Новый чат",
      messages: Array.isArray(session.messages) ? session.messages.slice(-120) : []
    };
    const idx = this.sessions.findIndex((s) => s.id === cleaned.id);
    if (idx === -1) {
      this.sessions.unshift(cleaned);
    } else {
      this.sessions[idx] = cleaned;
    }
    await this.persist();
    return cleaned;
  }

  async rename(id: string, title: string): Promise<SavedChatSession> {
    const found = this.sessions.find((s) => s.id === id);
    if (!found) throw new Error("Чат не найден");
    found.title = title.trim() || found.title;
    found.updatedAt = Date.now();
    await this.persist();
    return found;
  }

  async remove(id: string): Promise<boolean> {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((s) => s.id !== id);
    if (this.sessions.length !== before) {
      await this.persist();
      return true;
    }
    return false;
  }
}
