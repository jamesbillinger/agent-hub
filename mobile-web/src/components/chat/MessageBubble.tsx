import { useMemo, useState } from 'react';
import { marked } from 'marked';
import type { Message, TextContent, ToolUseContent } from '../../types';
import { useSessionStore } from '../../stores';
import { artifactMeta } from '../../utils/artifacts';

// Configure marked for safe rendering
marked.setOptions({
  breaks: true,
  gfm: true,
});

interface MessageBubbleProps {
  message: Message;
}

function ImageLightbox({ src, onClose }: { src: string; onClose: () => void }) {
  return (
    <div
      className="fixed inset-0 bg-black/85 flex items-center justify-center z-[10000]"
      onClick={onClose}
      style={{ cursor: 'zoom-out' }}
    >
      <img
        src={src}
        alt="Zoomed"
        className="max-w-[90vw] max-h-[90vh] object-contain rounded-lg shadow-2xl"
      />
    </div>
  );
}

export function MessageBubble({ message }: MessageBubbleProps) {
  if (message.type === 'system' && message.subtype === 'init') {
    return (
      <div className="px-4 py-2 text-center">
        <span className="text-sm text-gray-500">
          Session started • {message.model || 'Claude'}
        </span>
      </div>
    );
  }

  if (message.type === 'user') {
    return <UserMessageContent message={message} />;
  }

  if (message.type === 'system' && message.subtype === 'artifact' && message.artifact) {
    const a = message.artifact;
    return (
      <div className="px-4 py-2">
        <a
          href={a.url}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-3 border border-[#3c3c3c] border-l-[3px] border-l-[#0e9fd8] bg-[#222] rounded-r-lg px-3 py-2"
        >
          <span className="text-lg">📄</span>
          <span className="flex-1 min-w-0">
            <span className="block text-gray-200 font-medium truncate">{a.title}</span>
            <span className="block text-xs text-gray-500">{artifactMeta(a)}</span>
          </span>
          <span className="text-sm text-[#0e9fd8]">Open ›</span>
        </a>
      </div>
    );
  }

  if (message.type === 'system' && message.subtype === 'side_question') {
    return <SideQuestion message={message} />;
  }

  if (message.type === 'assistant' && message.message?.content) {
    const content = message.message.content;
    const blocks = Array.isArray(content) ? content : [];

    // Check if this is a tool use message
    const hasToolUse = blocks.some((b) => b.type === 'tool_use');

    if (hasToolUse) {
      return (
        <div className="px-4 py-2">
          {blocks.map((block, i) => {
            if (block.type === 'tool_use') {
              return <ToolUseBlock key={i} block={block as ToolUseContent} />;
            }
            if (block.type === 'text' && (block as TextContent).text) {
              return (
                <div key={i} className="max-w-[85%] bg-[#2a2a2a] text-gray-200 rounded-2xl rounded-bl px-4 py-2 mb-2">
                  <div className="whitespace-pre-wrap break-words">
                    {(block as TextContent).text}
                  </div>
                </div>
              );
            }
            return null;
          })}
        </div>
      );
    }

    // Regular assistant message
    const textContent = blocks
      .filter((b): b is TextContent => b.type === 'text' && !!(b as TextContent).text)
      .map((b) => b.text)
      .join('\n\n');

    if (!textContent) return null;

    return <AssistantMessageContent text={textContent} />;
  }

  if (message.type === 'result' && message.is_error) {
    return (
      <div className="px-4 py-2 text-center">
        <span className="text-sm text-red-400">Error: {message.result}</span>
      </div>
    );
  }

  // Session notices (resumed, model switch, keepalive ping, compaction).
  // messageAltitude counts these as readable rows, so they must render
  // something: a zero-height first row stops react-virtuoso from laying out
  // the list at all, leaving the whole transcript blank.
  if (message.type === 'system') {
    const text = message.subtype === 'compact_boundary' ? 'Context compacted' : message.result;
    if (text) {
      return (
        <div className="px-4 py-2 text-center">
          <span
            className="text-sm text-gray-500"
            dangerouslySetInnerHTML={{ __html: marked.parseInline(text) as string }}
          />
        </div>
      );
    }
  }

  // Skip other message types
  return null;
}

function SideQuestion({ message }: { message: Message }) {
  const html = useMemo(() => (message.answer ? (marked.parse(message.answer) as string) : ''), [message.answer]);
  return (
    <div className="px-4 py-2">
      <div className="border-l-2 border-[#c586c0] bg-[#2a2433] rounded-r-lg px-3 py-2">
        <div className="text-xs text-[#c586c0] mb-1">/btw · {message.question}</div>
        {message.answer ? (
          <div className="markdown-content text-sm text-gray-200 break-words" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <div className="text-sm text-gray-500 animate-pulse">Thinking…</div>
        )}
      </div>
    </div>
  );
}

// Same match as compactSummaryText in the desktop's src/main.ts
const COMPACT_SUMMARY =
  /^(<artifact-content-authored-by-others\/>[\s\S]{0,500}?)?This session is being continued from a previous conversation/;

function UserMessageContent({ message }: { message: Message }) {
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const uuid = message.uuid;
  const isQueued = useSessionStore((s) => {
    if (!uuid) return false;
    for (const list of s.queued.values()) if (list.some((q) => q.uuid === uuid)) return true;
    return false;
  });
  const text = extractUserText(message);
  const images = message.images || extractUserImages(message);

  if (!text && images.length === 0) return null;

  // The CLI's own summary after a compaction: pages long, and nobody typed it
  if (message.result === undefined && COMPACT_SUMMARY.test(text.trimStart())) {
    return (
      <details className="px-4 py-2 text-sm text-gray-500">
        <summary className="text-center">Compaction summary</summary>
        <div className="mt-2 whitespace-pre-wrap break-words text-gray-300">{text}</div>
      </details>
    );
  }

  return (
    <>
      {lightboxSrc && <ImageLightbox src={lightboxSrc} onClose={() => setLightboxSrc(null)} />}
      <div className="px-4 py-2 flex flex-col items-end">
        <div className={`max-w-[85%] text-white rounded-2xl rounded-br px-4 py-2 ${isQueued ? 'bg-[#0e9fd8]/40 border border-dashed border-[#0e9fd8]' : 'bg-[#0e9fd8]'}`}>
          {images.length > 0 && (
            <div className="flex flex-wrap gap-2 mb-2">
              {images.map((img, i) => {
                const src = `data:${img.mediaType};base64,${img.base64Data}`;
                return (
                  <img
                    key={i}
                    src={src}
                    alt="Attached"
                    className="max-w-[150px] max-h-[100px] rounded object-cover cursor-pointer"
                    onClick={() => setLightboxSrc(src)}
                  />
                );
              })}
            </div>
          )}
          {text && <div className="whitespace-pre-wrap break-words">{text}</div>}
        </div>
        {isQueued && <div className="text-[11px] text-gray-500 mt-0.5">Queued</div>}
      </div>
    </>
  );
}

function AssistantMessageContent({ text }: { text: string }) {
  const html = useMemo(() => {
    return marked.parse(text) as string;
  }, [text]);

  return (
    <div className="px-4 py-2">
      <div className="max-w-[85%] bg-[#2a2a2a] text-gray-200 rounded-2xl rounded-bl px-4 py-2">
        <div
          className="markdown-content break-words"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </div>
    </div>
  );
}

function ToolUseBlock({ block }: { block: ToolUseContent }) {
  return (
    <div className="bg-[#1e3a4c] rounded-lg px-3 py-2 mb-2">
      <div className="text-[#4ec9b0] font-medium text-sm">{block.name}</div>
      {block.input && (
        <pre className="text-xs text-gray-400 mt-1 overflow-x-auto">
          {JSON.stringify(block.input, null, 2).slice(0, 200)}
          {JSON.stringify(block.input).length > 200 && '...'}
        </pre>
      )}
    </div>
  );
}

function extractUserText(message: Message): string {
  if (message.result) return message.result;

  const content = message.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b): b is TextContent => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

function extractUserImages(message: Message): Array<{ mediaType: string; base64Data: string }> {
  const content = message.message?.content;
  if (!Array.isArray(content)) return [];

  return content
    .filter((b) => b.type === 'image' && 'source' in b)
    .map((b) => ({
      mediaType: (b as any).source.media_type,
      base64Data: (b as any).source.data,
    }));
}
