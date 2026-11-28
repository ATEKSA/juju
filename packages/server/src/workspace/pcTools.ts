import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { openUrlInSystemBrowser } from "./browserTools.js";

const execFileAsync = promisify(execFile);

const DANGEROUS_COMMAND_PATTERNS: RegExp[] = [
  /\bformat\s+[a-z]:/i,
  /\bdiskpart\b/i,
  /\bbcdedit\b/i,
  /\b(rd|rmdir)\s+\/s\s+\/q\s+["']?[a-z]:\\(windows|program files|users)?["']?(\s|$)/i,
  /\bdel\s+.*\/[sfq].*c:\\windows/i,
  /remove-item\s+.*-recurse.*["']?[a-z]:\\(windows|program files)?["']?(\s|$)/i,
  /\brm\s+-rf\s+\/(\s|$)/i,
  /\bshutdown\s+\/[srp]/i
];

let cachedWindowsPath: { value: string; updatedAt: number } | null = null;

/**
 * Reads live Machine + User PATH from Windows Registry and appends common tool directories
 * (Android SDK platform-tools, Git, Node, Python, Cargo, Winget) so commands like `adb`,
 * `git`, `python`, `ffmpeg`, `code` work even when SiMplE.exe was started from a desktop shortcut.
 */
export function getEnrichedProcessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform !== "win32") return env;

  const now = Date.now();
  if (cachedWindowsPath && now - cachedWindowsPath.updatedAt < 60_000) {
    env.Path = cachedWindowsPath.value;
    env.PATH = cachedWindowsPath.value;
    return env;
  }

  const segments: string[] = [];
  const seen = new Set<string>();
  const addSeg = (seg?: string) => {
    if (!seg) return;
    const trimmed = seg.trim().replace(/^"+|"+$/g, "");
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    segments.push(trimmed);
  };

  for (const part of (process.env.Path || process.env.PATH || "").split(";")) {
    addSeg(part);
  }

  try {
    const regOut = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "([Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User'))"
      ],
      { encoding: "utf-8", timeout: 3500 }
    );
    for (const part of regOut.trim().split(";")) {
      addSeg(part);
    }
  } catch {
    // fallback to current process PATH
  }

  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

  const commonToolDirs = [
    path.join(localAppData, "Android", "Sdk", "platform-tools"),
    path.join(localAppData, "Android", "Sdk", "emulator"),
    path.join(localAppData, "Android", "Sdk", "cmdline-tools", "latest", "bin"),
    path.join(home, "AppData", "Local", "Programs", "Microsoft VS Code", "bin"),
    path.join(programFiles, "Git", "cmd"),
    path.join(programFiles, "nodejs"),
    path.join(localAppData, "Microsoft", "WindowsApps"),
    path.join(localAppData, "Microsoft", "WinGet", "Links"),
    path.join(home, ".cargo", "bin"),
    path.join(home, "scoop", "shims"),
    path.join(programFilesX86, "Android", "android-sdk", "platform-tools"),
    "C:\\platform-tools",
    "C:\\adb"
  ];

  for (const dir of commonToolDirs) {
    try {
      if (fs.existsSync(dir)) addSeg(dir);
    } catch {
      // ignore
    }
  }

  const joined = segments.join(";");
  cachedWindowsPath = { value: joined, updatedAt: now };
  env.Path = joined;
  env.PATH = joined;
  return env;
}

/**
 * Resolves a path from an AI tool call: supports workspace-relative paths, ~/,
 * friendly aliases (Desktop, Downloads, Documents), and full Windows paths (C:\..., D:\...).
 */
export function resolvePcPath(inputPath: string, workspaceRoot: string): string {
  const raw = (inputPath || "").trim();
  if (!raw || raw === "." || raw === "./") return path.resolve(workspaceRoot);

  const home = os.homedir();
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.resolve(home, raw.slice(2));
  }

  const lower = raw.toLowerCase();
  const aliases: Array<[string, string]> = [
    ["desktop", path.join(home, "Desktop")],
    ["рабочий стол", path.join(home, "Desktop")],
    ["downloads", path.join(home, "Downloads")],
    ["загрузки", path.join(home, "Downloads")],
    ["documents", path.join(home, "Documents")],
    ["документы", path.join(home, "Documents")]
  ];
  for (const [alias, target] of aliases) {
    if (lower === alias) return target;
    if (lower.startsWith(`${alias}/`) || lower.startsWith(`${alias}\\`)) {
      return path.resolve(target, raw.slice(alias.length + 1));
    }
  }

  if (path.isAbsolute(raw)) {
    return path.resolve(raw);
  }
  return path.resolve(workspaceRoot, raw);
}

export function isPathBlockedForDestructiveOp(absPath: string): boolean {
  const norm = path.resolve(absPath).toLowerCase().replace(/\\+$/, "");
  if (/^[a-z]:$/.test(norm) || norm === "/") return true;
  const protectedRoots = [
    "c:\\windows",
    "c:\\program files",
    "c:\\program files (x86)",
    "c:\\programdata",
    "c:\\users"
  ];
  return protectedRoots.includes(norm);
}

export async function runPcCommand(
  command: string,
  cwd: string,
  timeoutMs = 30_000
): Promise<{ ok: boolean; output: string; exitCode: number }> {
  const trimmed = command.trim();
  if (!trimmed) {
    return { ok: false, output: "Пустая команда.", exitCode: 1 };
  }

  for (const rx of DANGEROUS_COMMAND_PATTERNS) {
    if (rx.test(trimmed)) {
      return {
        ok: false,
        output: "Команда заблокирована защитой от случайного повреждения системы Windows.",
        exitCode: 1
      };
    }
  }

  const safeCwd = fs.existsSync(cwd) ? cwd : os.homedir();
  const env = getEnrichedProcessEnv();

  try {
    if (process.platform === "win32") {
      const psScript = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ${trimmed}`;
      const { stdout, stderr } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
        {
          cwd: safeCwd,
          env,
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024
        }
      );
      const combined = [stdout, stderr].filter((s) => s && s.trim()).join("\n").trim();
      return { ok: true, output: combined || "(команда выполнена успешно, без вывода)", exitCode: 0 };
    }

    const { stdout, stderr } = await execFileAsync("/bin/sh", ["-c", trimmed], {
      cwd: safeCwd,
      env,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024
    });
    const combined = [stdout, stderr].filter((s) => s && s.trim()).join("\n").trim();
    return { ok: true, output: combined || "(command succeeded with empty output)", exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
    const out = [e.stdout, e.stderr].filter((s) => s && s.trim()).join("\n").trim();
    return {
      ok: false,
      output: out || e.message || "Ошибка выполнения команды",
      exitCode: typeof e.code === "number" ? e.code : 1
    };
  }
}

export async function listPcDirectory(dirPath: string, maxEntries = 100): Promise<string> {
  const abs = path.resolve(dirPath);
  const entries = await fsp.readdir(abs, { withFileTypes: true });
  const sorted = [...entries].sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const lines: string[] = [`DIR: ${abs} (${sorted.length} items)`];
  for (const entry of sorted.slice(0, maxEntries)) {
    if (entry.isDirectory()) {
      lines.push(`[DIR]  ${entry.name}/`);
    } else {
      let sizeStr = "";
      try {
        const st = await fsp.stat(path.join(abs, entry.name));
        sizeStr = st.size >= 1024 * 1024
          ? `${(st.size / (1024 * 1024)).toFixed(1)} MB`
          : st.size >= 1024
            ? `${Math.round(st.size / 1024)} KB`
            : `${st.size} B`;
      } catch {
        sizeStr = "?";
      }
      lines.push(`[FILE] ${entry.name} (${sizeStr})`);
    }
  }
  if (sorted.length > maxEntries) {
    lines.push(`... ещё ${sorted.length - maxEntries} элементов`);
  }
  return lines.join("\n");
}

export async function searchPcFiles(
  rootDir: string,
  query: string,
  maxHits = 35
): Promise<string> {
  const absRoot = path.resolve(rootDir);
  const needle = query.trim().toLowerCase();
  if (!needle) return "Укажите непустой запрос query.";

  const skipDirs = new Set(["node_modules", ".git", "dist", ".next", "$recycle.bin", "system volume information"]);
  const hits: string[] = [];

  const walk = async (dir: string, depth: number) => {
    if (depth > 5 || hits.length >= maxHits) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (hits.length >= maxHits) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name.toLowerCase())) continue;
        if (entry.name.toLowerCase().includes(needle)) {
          hits.push(`[DIR]  ${full}`);
        }
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        if (entry.name.toLowerCase().includes(needle)) {
          hits.push(`[NAME] ${full}`);
          continue;
        }
        // Small text file content match
        const ext = path.extname(entry.name).toLowerCase();
        if (
          [".txt", ".md", ".json", ".js", ".ts", ".tsx", ".py", ".html", ".css", ".yml", ".yaml", ".env", ".bat", ".ps1", ".ini", ".cfg", ".log"].includes(
            ext
          )
        ) {
          try {
            const st = await fsp.stat(full);
            if (st.size <= 256 * 1024) {
              const text = await fsp.readFile(full, "utf-8");
              const idx = text.toLowerCase().indexOf(needle);
              if (idx !== -1) {
                const snippet = text.slice(Math.max(0, idx - 30), idx + 80).replace(/\s+/g, " ");
                hits.push(`[TEXT] ${full} -> ...${snippet}...`);
              }
            }
          } catch {
            // skip unreadable
          }
        }
      }
    }
  };

  await walk(absRoot, 0);
  return hits.length > 0
    ? `Найдено совпадений (${hits.length}) в ${absRoot}:\n${hits.join("\n")}`
    : `В ${absRoot} ничего не найдено по запросу "${query}".`;
}

export async function readPcFile(absPath: string): Promise<{ path: string; content: string; size: number }> {
  const st = await fsp.stat(absPath);
  if (st.isDirectory()) {
    throw new Error(`Это папка, а не файл: ${absPath}. Используй list_files.`);
  }
  if (st.size > 2 * 1024 * 1024) {
    throw new Error(`Файл слишком большой (${(st.size / 1024 / 1024).toFixed(1)} МБ > 2 МБ).`);
  }
  const content = await fsp.readFile(absPath, "utf-8");
  return { path: absPath, content, size: st.size };
}

export async function writePcFile(absPath: string, content: string): Promise<{ path: string; size: number }> {
  if (isPathBlockedForDestructiveOp(absPath)) {
    throw new Error("Запись в защищённую системную директорию запрещена.");
  }
  await fsp.mkdir(path.dirname(absPath), { recursive: true });
  await fsp.writeFile(absPath, content, "utf-8");
  return { path: absPath, size: Buffer.byteLength(content, "utf-8") };
}

export async function editPcFile(
  absPath: string,
  target: string,
  replacement: string
): Promise<{ path: string; replacements: number }> {
  if (isPathBlockedForDestructiveOp(absPath)) {
    throw new Error("Редактирование защищённой системной директории запрещено.");
  }
  const existing = await fsp.readFile(absPath, "utf-8");
  if (!target || !existing.includes(target)) {
    throw new Error("Точный фрагмент `target` не найден в файле. Сначала прочитай файл через read_file.");
  }
  const parts = existing.split(target);
  const next = parts.join(replacement);
  await fsp.writeFile(absPath, next, "utf-8");
  return { path: absPath, replacements: parts.length - 1 };
}

export async function deletePcPath(absPath: string): Promise<string> {
  if (isPathBlockedForDestructiveOp(absPath)) {
    throw new Error("Удаление защищённой системной директории запрещено.");
  }
  await fsp.rm(absPath, { recursive: true, force: true });
  return `Удалено: ${absPath}`;
}

export async function movePcPath(fromAbs: string, toAbs: string): Promise<string> {
  if (isPathBlockedForDestructiveOp(fromAbs) || isPathBlockedForDestructiveOp(toAbs)) {
    throw new Error("Операция с защищённой системной директорией запрещена.");
  }
  await fsp.mkdir(path.dirname(toAbs), { recursive: true });
  await fsp.rename(fromAbs, toAbs);
  return `Перемещено: ${fromAbs} -> ${toAbs}`;
}

export function openPcApp(target: string, args?: string): string {
  const cleaned = target.trim();
  if (!cleaned) throw new Error("Укажите программу, файл или папку для запуска.");
  if (/^https?:\/\//i.test(cleaned)) {
    return openUrlInSystemBrowser(cleaned);
  }

  if (process.platform === "win32") {
    const escapedTarget = cleaned.replace(/'/g, "''");
    const cmd = args?.trim()
      ? `Start-Process -FilePath '${escapedTarget}' -ArgumentList '${args.trim().replace(/'/g, "''")}'`
      : `Start-Process -FilePath '${escapedTarget}'`;
    spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], {
      detached: true,
      stdio: "ignore",
      env: getEnrichedProcessEnv()
    }).unref();
    return `Запущено: ${cleaned}${args ? ` ${args}` : ""}`;
  }

  spawn(cleaned, args ? args.split(/\s+/) : [], { detached: true, stdio: "ignore" }).unref();
  return `Launched: ${cleaned}`;
}

export async function getPcSystemInfo(workspaceRoot: string): Promise<string> {
  const home = os.homedir();
  const totalMemGb = (os.totalmem() / 1024 ** 3).toFixed(1);
  const freeMemGb = (os.freemem() / 1024 ** 3).toFixed(1);
  const cpus = os.cpus();
  const lines = [
    `Hostname: ${os.hostname()}`,
    `User: ${os.userInfo().username}`,
    `OS: ${os.type()} ${os.release()} (${os.arch()})`,
    `CPU: ${cpus[0]?.model ?? "Unknown"} (${cpus.length} threads)`,
    `RAM: ${freeMemGb} GB free / ${totalMemGb} GB total`,
    `Home: ${home}`,
    `Desktop: ${path.join(home, "Desktop")}`,
    `Downloads: ${path.join(home, "Downloads")}`,
    `Documents: ${path.join(home, "Documents")}`,
    `Active Workspace: ${workspaceRoot}`
  ];

  if (process.platform === "win32") {
    const diskRes = await runPcCommand(
      "Get-PSDrive -PSProvider FileSystem | Select-Object Name, @{N='FreeGB';E={[math]::Round($_.Free/1GB,1)}}, @{N='UsedGB';E={[math]::Round($_.Used/1GB,1)}} | Format-Table -AutoSize | Out-String",
      workspaceRoot,
      5000
    );
    if (diskRes.ok && diskRes.output) {
      lines.push("Disks:\n" + diskRes.output.trim());
    }
  }

  return lines.join("\n");
}

export async function listPcProcesses(filter?: string): Promise<string> {
  if (process.platform === "win32") {
    const safeFilter = (filter || "").replace(/[^a-zA-Z0-9._-]/g, "");
    const ps = safeFilter
      ? `Get-Process | Where-Object { $_.ProcessName -like '*${safeFilter}*' } | Sort-Object WorkingSet64 -Descending | Select-Object -First 25 Id, ProcessName, @{N='RAM_MB';E={[math]::Round($_.WorkingSet64/1MB,1)}}, MainWindowTitle | Format-Table -AutoSize | Out-String`
      : "Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 25 Id, ProcessName, @{N='RAM_MB';E={[math]::Round($_.WorkingSet64/1MB,1)}}, MainWindowTitle | Format-Table -AutoSize | Out-String";
    const res = await runPcCommand(ps, os.homedir(), 6000);
    return res.output;
  }
  const res = await runPcCommand("ps aux | head -n 25", os.homedir(), 6000);
  return res.output;
}

export async function pcClipboard(action: "get" | "set", text?: string): Promise<string> {
  if (process.platform !== "win32") {
    throw new Error("Буфер обмена поддерживается на Windows.");
  }
  if (action === "get") {
    const res = await runPcCommand("Get-Clipboard -Raw", os.homedir(), 4000);
    return res.output || "(буфер обмена пуст)";
  }
  const b64 = Buffer.from(text ?? "", "utf-8").toString("base64");
  const res = await runPcCommand(
    `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t; 'OK'`,
    os.homedir(),
    4000
  );
  if (!res.ok) throw new Error(res.output);
  return `Скопировано в буфер обмена (${(text ?? "").length} символов).`;
}
