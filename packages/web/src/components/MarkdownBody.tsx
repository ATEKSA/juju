import { Fragment, useState, type ReactNode } from "react";
import { Check, Copy, FileCode } from "lucide-react";

interface Props {
  text: string;
  onApplyHtml?: (html: string) => void;
}

function renderInline(line: string): ReactNode[] {
  const tokens: ReactNode[] = [];
  const rx = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let idx = 0;

  while ((m = rx.exec(line)) !== null) {
    if (m.index > last) {
      tokens.push(line.slice(last, m.index));
    }
    const raw = m[0];
    if (raw.startsWith("**") && raw.endsWith("**")) {
      tokens.push(<strong key={`b-${idx++}`}>{raw.slice(2, -2)}</strong>);
    } else if (raw.startsWith("`") && raw.endsWith("`")) {
      tokens.push(
        <code key={`c-${idx++}`} className="md-inline-code">
          {raw.slice(1, -1)}
        </code>
      );
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      tokens.push(<em key={`i-${idx++}`}>{raw.slice(1, -1)}</em>);
    }
    last = m.index + raw.length;
  }

  if (last < line.length) {
    tokens.push(line.slice(last));
  }
  return tokens;
}

function CodeBlock({
  lang,
  code,
  onApplyHtml
}: {
  lang: string;
  code: string;
  onApplyHtml?: (html: string) => void;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div className="md-code-wrap">
      <div className="md-code-head">
        <span className="mono">{lang || "code"}</span>
        <div style={{ display: "flex", gap: 6 }}>
          {lang.toLowerCase() === "html" && onApplyHtml && (
            <button type="button" className="btn sm" onClick={() => onApplyHtml(code)}>
              <FileCode size={12} />
              В index.html
            </button>
          )}
          <button type="button" className="btn sm" onClick={() => void handleCopy()}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? "Скопировано" : "Копировать"}
          </button>
        </div>
      </div>
      <pre className="md-code-pre mono">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MarkdownBody({ text, onApplyHtml }: Props) {
  if (!text) return null;

  // Split out fenced code blocks first
  const segments: Array<{ kind: "text" | "code"; lang?: string; content: string }> = [];
  const fenceRx = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRx.exec(text)) !== null) {
    if (match.index > last) {
      segments.push({ kind: "text", content: text.slice(last, match.index) });
    }
    segments.push({ kind: "code", lang: match[1] ?? "", content: match[2].replace(/\n$/, "") });
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    segments.push({ kind: "text", content: text.slice(last) });
  }

  return (
    <div className="md-root">
      {segments.map((seg, sIdx) => {
        if (seg.kind === "code") {
          return (
            <CodeBlock
              key={`seg-${sIdx}`}
              lang={seg.lang ?? ""}
              code={seg.content}
              onApplyHtml={onApplyHtml}
            />
          );
        }

        const lines = seg.content.split("\n");
        const nodes: ReactNode[] = [];
        let listItems: string[] = [];

        const flushList = (keySuffix: number) => {
          if (listItems.length === 0) return;
          nodes.push(
            <ul key={`ul-${sIdx}-${keySuffix}`} className="md-list">
              {listItems.map((item, i) => (
                <li key={i}>{renderInline(item)}</li>
              ))}
            </ul>
          );
          listItems = [];
        };

        lines.forEach((rawLine, lIdx) => {
          const line = rawLine.trimEnd();
          const bullet = /^[-*•]\s+(.+)$/.exec(line.trim());
          if (bullet) {
            listItems.push(bullet[1]);
            return;
          }
          flushList(lIdx);

          if (!line.trim()) return;

          const heading = /^(#{1,3})\s+(.+)$/.exec(line.trim());
          if (heading) {
            const level = heading[1].length;
            const cls = level === 1 ? "md-h1" : level === 2 ? "md-h2" : "md-h3";
            nodes.push(
              <div key={`h-${sIdx}-${lIdx}`} className={cls}>
                {renderInline(heading[2])}
              </div>
            );
            return;
          }

          if (line.trim().startsWith("> ")) {
            nodes.push(
              <blockquote key={`q-${sIdx}-${lIdx}`} className="md-quote">
                {renderInline(line.trim().slice(2))}
              </blockquote>
            );
            return;
          }

          nodes.push(
            <p key={`p-${sIdx}-${lIdx}`} className="md-p">
              {renderInline(line)}
            </p>
          );
        });

        flushList(lines.length);
        return <Fragment key={`t-${sIdx}`}>{nodes}</Fragment>;
      })}
    </div>
  );
}
