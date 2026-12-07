import type { Message } from '../types';
import { messageAltitude, messageAt } from './activity';

/**
 * claude.ai artifacts a session published through the claude-artifacts MCP
 * server. Mirrors the desktop (src/main.ts, trackArtifacts): claude.ai can't
 * be framed, so an artifact opens in the browser; the app's job is finding
 * it again - a card at each artifact's newest version, and a per-session list.
 */

export interface ArtifactInfo {
  url: string;
  slug?: string;
  title: string;
  seq?: number;
  read?: string;
  updatedAt?: number;
  /** Seen only as a link in Claude's text, not from a publish result */
  mentionedOnly?: boolean;
}

const ARTIFACT_TOOLS = new Set([
  'mcp__claude-artifacts__create_from_type',
  'mcp__claude-artifacts__publish_version',
  'mcp__claude-artifacts__publish_files',
  'mcp__claude-artifacts__edit_version',
]);
const ARTIFACT_URL_RE = /https:\/\/claude\.ai\/artifact\/[A-Za-z0-9_-]+/g;

type Block = { type?: string; id?: string; name?: string; input?: unknown; text?: string; tool_use_id?: string; content?: unknown; is_error?: boolean };

function parseResultJson(content: unknown): Record<string, unknown> | null {
  // Results can carry several text blocks (the JSON, then a note), so each
  // is tried on its own
  const texts = typeof content === 'string'
    ? [content]
    : Array.isArray(content)
      ? content.map((c: Block) => (c?.type === 'text' ? c.text ?? '' : ''))
      : [];
  for (const text of texts) {
    const start = text.indexOf('{');
    if (start < 0) continue;
    try {
      const v = JSON.parse(text.slice(start));
      if (v && typeof v === 'object') return v;
    } catch {
      // not this block
    }
  }
  return null;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Collect a session's artifacts, and return its messages with a synthetic
 * card message (system/artifact) for each one. A card goes in before the next
 * readable message after a publish - so it doesn't split a run of tool calls -
 * and only the newest version's card is kept.
 */
export function withArtifactCards(messages: Message[]): { messages: Message[]; artifacts: ArtifactInfo[] } {
  const artifacts = new Map<string, ArtifactInfo>();
  const calls = new Map<string, Record<string, unknown>>();
  const pending = new Set<string>();
  const out: (Message | null)[] = [];
  const cardAt = new Map<string, number>();

  const placeCards = () => {
    for (const url of pending) {
      const prev = cardAt.get(url);
      if (prev !== undefined) out[prev] = null;
      cardAt.set(url, out.length);
      out.push({ type: 'system', subtype: 'artifact', uuid: `artifact:${url}`, artifact: { ...artifacts.get(url)! } });
    }
    pending.clear();
  };

  for (const message of messages) {
    const content = message.message?.content;
    if (Array.isArray(content)) {
      for (const block of content as Block[]) {
        if (message.type === 'assistant' && block.type === 'tool_use' && block.name && ARTIFACT_TOOLS.has(block.name) && block.id) {
          calls.set(block.id, (block.input ?? {}) as Record<string, unknown>);
        } else if (message.type === 'assistant' && block.type === 'text' && block.text?.includes('claude.ai/artifact/')) {
          for (const m of block.text.matchAll(ARTIFACT_URL_RE)) {
            const url = m[0];
            if (artifacts.has(url)) continue;
            const linked = block.text.match(new RegExp(`\\[([^\\]]+)\\]\\(${escapeRe(url)}\\)`));
            artifacts.set(url, { url, title: linked?.[1] ?? 'Artifact', updatedAt: messageAt(message) ?? undefined, mentionedOnly: true });
          }
        } else if (message.type === 'user' && block.type === 'tool_result' && block.tool_use_id && calls.has(block.tool_use_id)) {
          const input = calls.get(block.tool_use_id)!;
          calls.delete(block.tool_use_id);
          if (block.is_error) continue;
          const r = parseResultJson(block.content);
          const url = typeof r?.url === 'string' ? r.url : null;
          if (!r || !url) continue;
          const slug = typeof r.slug === 'string' ? r.slug : undefined;
          const known = artifacts.get(url) ?? [...artifacts.values()].find((a) => slug && a.slug === slug);
          const updated = typeof r.updated_at === 'string' ? Date.parse(r.updated_at) : NaN;
          artifacts.set(url, {
            url,
            slug,
            title: (typeof r.title === 'string' && r.title)
              || (typeof input.title === 'string' && input.title)
              || (known && !known.mentionedOnly ? known.title : '')
              || 'Untitled artifact',
            seq: typeof r.seq === 'number' ? r.seq : known?.seq,
            read: typeof r.read === 'string' ? r.read : known?.read,
            updatedAt: isNaN(updated) ? messageAt(message) ?? undefined : updated,
          });
          pending.add(url);
        }
      }
    }
    if (pending.size && messageAltitude(message) === 'readable') placeCards();
    out.push(message);
    // Turn over: nothing readable may follow
    if (pending.size && message.type === 'result') placeCards();
  }
  placeCards();

  if (artifacts.size === 0) return { messages, artifacts: [] };
  return {
    messages: out.filter((m): m is Message => m !== null),
    artifacts: [...artifacts.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
  };
}

export function artifactMeta(a: ArtifactInfo): string {
  const parts: string[] = [];
  if (a.seq) parts.push(`v${a.seq}`);
  const audience = { owner: 'private', users: 'shared', org: 'shared with org', public: 'public link' }[a.read ?? ''];
  if (audience) parts.push(audience);
  if (a.updatedAt) {
    const d = new Date(a.updatedAt);
    parts.push(d.toDateString() === new Date().toDateString()
      ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' }));
  }
  return parts.join(' · ');
}
