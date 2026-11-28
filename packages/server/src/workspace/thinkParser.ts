/**
 * Streaming parser that separates inline <think>...</think> (and <thought>...</thought>)
 * blocks from visible assistant content even when tags are split across SSE chunks.
 */
const OPEN_TAGS = ["<think>", "<thought>", "<|thought|>"];
const CLOSE_TAGS = ["</think>", "</thought>", "</|thought|>"];

function findPartialSuffix(buf: string, tags: string[]): number {
  const lower = buf.toLowerCase();
  let maxKeep = 0;
  for (const tag of tags) {
    const maxCheck = Math.min(lower.length, tag.length - 1);
    for (let len = maxCheck; len >= 1; len--) {
      if (lower.endsWith(tag.slice(0, len))) {
        if (len > maxKeep) maxKeep = len;
        break;
      }
    }
  }
  return maxKeep;
}

function findFirstTag(buf: string, tags: string[]): { index: number; length: number } | null {
  const lower = buf.toLowerCase();
  let bestIdx = -1;
  let bestLen = 0;
  for (const tag of tags) {
    const idx = lower.indexOf(tag);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
      bestLen = tag.length;
    }
  }
  return bestIdx === -1 ? null : { index: bestIdx, length: bestLen };
}

export class ThinkStreamParser {
  private inThink = false;
  private buffer = "";

  push(chunk: string): { content: string; thinking: string } {
    if (!chunk) return { content: "", thinking: "" };
    this.buffer += chunk;

    let content = "";
    let thinking = "";

    while (this.buffer.length > 0) {
      if (!this.inThink) {
        const hit = findFirstTag(this.buffer, OPEN_TAGS);
        if (hit) {
          content += this.buffer.slice(0, hit.index);
          this.buffer = this.buffer.slice(hit.index + hit.length);
          this.inThink = true;
          continue;
        }
        const keep = findPartialSuffix(this.buffer, OPEN_TAGS);
        const safeLen = this.buffer.length - keep;
        if (safeLen > 0) {
          content += this.buffer.slice(0, safeLen);
          this.buffer = this.buffer.slice(safeLen);
        }
        break;
      } else {
        const hit = findFirstTag(this.buffer, CLOSE_TAGS);
        if (hit) {
          thinking += this.buffer.slice(0, hit.index);
          this.buffer = this.buffer.slice(hit.index + hit.length);
          this.inThink = false;
          continue;
        }
        const keep = findPartialSuffix(this.buffer, CLOSE_TAGS);
        const safeLen = this.buffer.length - keep;
        if (safeLen > 0) {
          thinking += this.buffer.slice(0, safeLen);
          this.buffer = this.buffer.slice(safeLen);
        }
        break;
      }
    }

    return { content, thinking };
  }

  flush(): { content: string; thinking: string } {
    if (!this.buffer) return { content: "", thinking: "" };
    const rem = this.buffer;
    this.buffer = "";
    return this.inThink ? { content: "", thinking: rem } : { content: rem, thinking: "" };
  }
}

/**
 * Estimates token count from a streamed text delta (works for both Cyrillic & Latin).
 * Used for smooth real-time counting before llama-server sends exact final `usage`/`timings`.
 */
export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  // Most SSE chunks from llama-server are 1 token each; longer batched chunks average ~3.2 chars/tok
  if (text.length <= 5) return 1;
  return Math.max(1, Math.round(text.length / 3.2));
}
