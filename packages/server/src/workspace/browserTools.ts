import { spawn } from "node:child_process";

export interface YouTubeSearchItem {
  videoId: string;
  title: string;
  channel: string;
  duration: string;
  views: string;
  url: string;
  embedUrl: string;
}

export interface YouTubeVideoInfo {
  videoId: string;
  title: string;
  channel: string;
  description: string;
  transcript: string;
  url: string;
  embedUrl: string;
}

export function extractYouTubeId(input: string): string | null {
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed);
    if (u.hostname.includes("youtu.be")) {
      const id = u.pathname.replace(/^\/+/, "").split("/")[0];
      return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    const v = u.searchParams.get("v");
    if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
    const parts = u.pathname.split("/").filter(Boolean);
    const idx = parts.findIndex((p) => p === "shorts" || p === "embed" || p === "live");
    if (idx !== -1 && parts[idx + 1] && /^[a-zA-Z0-9_-]{11}$/.test(parts[idx + 1])) {
      return parts[idx + 1];
    }
  } catch {
    // not a URL
  }
  return null;
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)));
}

export async function searchYouTube(
  query: string,
  maxResults = 6,
  fetchFn: typeof fetch = fetch
): Promise<YouTubeSearchItem[]> {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en`;
  const res = await fetchFn(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9,ru;q=0.8"
    },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) {
    throw new Error(`YouTube search HTTP ${res.status}`);
  }
  const html = await res.text();
  const marker = "var ytInitialData = ";
  const start = html.indexOf(marker);
  if (start === -1) return [];

  const after = html.slice(start + marker.length);
  const end = after.indexOf(";</script>");
  if (end === -1) return [];

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(after.slice(0, end)) as Record<string, unknown>;
  } catch {
    return [];
  }

  const results: YouTubeSearchItem[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object" || results.length >= maxResults) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj.videoRenderer && typeof obj.videoRenderer === "object") {
      const vr = obj.videoRenderer as Record<string, unknown>;
      const videoId = typeof vr.videoId === "string" ? vr.videoId : "";
      if (videoId && !results.some((r) => r.videoId === videoId)) {
        const titleRuns = (vr.title as { runs?: Array<{ text?: string }> } | undefined)?.runs;
        const title = titleRuns?.map((r) => r.text ?? "").join("") || "Untitled";
        const ownerRuns = (vr.ownerText as { runs?: Array<{ text?: string }> } | undefined)?.runs;
        const channel = ownerRuns?.map((r) => r.text ?? "").join("") || "YouTube";
        const duration =
          (vr.lengthText as { simpleText?: string } | undefined)?.simpleText ?? "LIVE";
        const views =
          (vr.shortViewCountText as { simpleText?: string } | undefined)?.simpleText ?? "";

        results.push({
          videoId,
          title,
          channel,
          duration,
          views,
          url: `https://www.youtube.com/watch?v=${videoId}`,
          embedUrl: `https://www.youtube.com/embed/${videoId}`
        });
      }
    }
    for (const val of Object.values(obj)) walk(val);
  };

  walk(data);
  return results;
}

export async function watchYouTubeVideo(
  urlOrId: string,
  fetchFn: typeof fetch = fetch
): Promise<YouTubeVideoInfo> {
  const videoId = extractYouTubeId(urlOrId);
  if (!videoId) {
    throw new Error(`Некорректная ссылка или ID YouTube: ${urlOrId}`);
  }
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const res = await fetchFn(watchUrl, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "ru,en-US;q=0.9,en;q=0.8"
    },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) {
    throw new Error(`YouTube watch HTTP ${res.status}`);
  }
  const html = await res.text();

  let title = `YouTube Video (${videoId})`;
  let channel = "YouTube";
  let description = "";
  let transcript = "";

  const playerMarker = "var ytInitialPlayerResponse = ";
  const pStart = html.indexOf(playerMarker);
  if (pStart !== -1) {
    const rest = html.slice(pStart + playerMarker.length);
    const pEnd = rest.indexOf(";</script>");
    if (pEnd !== -1) {
      try {
        const player = JSON.parse(rest.slice(0, pEnd)) as {
          videoDetails?: { title?: string; author?: string; shortDescription?: string };
          captions?: {
            playerCaptionsTracklistRenderer?: {
              captionTracks?: Array<{ baseUrl?: string; languageCode?: string }>;
            };
          };
        };
        if (player.videoDetails?.title) title = player.videoDetails.title;
        if (player.videoDetails?.author) channel = player.videoDetails.author;
        if (player.videoDetails?.shortDescription) {
          description = player.videoDetails.shortDescription.slice(0, 1200);
        }

        const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
        const preferred =
          tracks.find((t) => t.languageCode?.startsWith("ru")) ??
          tracks.find((t) => t.languageCode?.startsWith("en")) ??
          tracks[0];
        if (preferred?.baseUrl) {
          const capRes = await fetchFn(preferred.baseUrl, { signal: AbortSignal.timeout(8000) });
          if (capRes.ok) {
            const xml = await capRes.text();
            const parts: string[] = [];
            const rx = /<text[^>]*>([\s\S]*?)<\/text>/g;
            let m: RegExpExecArray | null;
            while ((m = rx.exec(xml)) !== null) {
              const cleaned = decodeHtmlEntities(m[1]).replace(/\s+/g, " ").trim();
              if (cleaned) parts.push(cleaned);
            }
            transcript = parts.join(" ").slice(0, 6000);
          }
        }
      } catch {
        // fallback to basic HTML title below
      }
    }
  }

  if (title.startsWith("YouTube Video")) {
    const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(html);
    if (titleMatch) title = decodeHtmlEntities(titleMatch[1].replace(/\s*-\s*YouTube\s*$/i, "").trim());
  }

  return {
    videoId,
    title,
    channel,
    description,
    transcript: transcript || "(Субтитры для этого видео недоступны — используйте описание и заголовок)",
    url: watchUrl,
    embedUrl: `https://www.youtube.com/embed/${videoId}`
  };
}

export async function fetchWebPageText(
  rawUrl: string,
  fetchFn: typeof fetch = fetch
): Promise<{ url: string; title: string; text: string }> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Разрешены только http:// и https:// адреса");
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    throw new Error("Локальные адреса запрещены для web_fetch");
  }

  const res = await fetchFn(parsed.toString(), {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
    },
    redirect: "follow",
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} при чтении ${rawUrl}`);
  const html = await res.text();
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].trim()) : parsed.hostname;

  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return {
    url: parsed.toString(),
    title,
    text: decodeHtmlEntities(stripped).slice(0, 6000)
  };
}

export function openUrlInSystemBrowser(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Можно открывать только http:// или https:// ссылки");
  }
  const safeUrl = parsed.toString();
  if (process.platform === "win32") {
    const child = spawn("cmd.exe", ["/c", "start", "", safeUrl], {
      detached: true,
      stdio: "ignore"
    });
    child.unref();
  } else if (process.platform === "darwin") {
    const child = spawn("open", [safeUrl], { detached: true, stdio: "ignore" });
    child.unref();
  } else {
    const child = spawn("xdg-open", [safeUrl], { detached: true, stdio: "ignore" });
    child.unref();
  }
  return `Открыто в браузере: ${safeUrl}`;
}
