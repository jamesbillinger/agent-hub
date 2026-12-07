import { useEffect, useMemo, useState } from 'react';
import { artifactMeta, withArtifactCards } from '../../utils/artifacts';
import { useGlobalStore, useSessionStore } from '../../stores';
import { websocketService } from '../../services/websocket';
import { MessageList } from './MessageList';
import { ChatInput } from './ChatInput';

interface ChatViewProps {
  sessionId: string;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function ChatView({ sessionId }: ChatViewProps) {
  const { sessions, sessionStatus, setActiveSession, isConnected } = useGlobalStore();
  const cameFromSearch = useGlobalStore((s) => s.cameFromSearch);
  const lastSearchQuery = useGlobalStore((s) => s.lastSearchQuery);
  const triggerBackToSearch = useGlobalStore((s) => s.triggerBackToSearch);
  const { messages } = useSessionStore();
  const activityExpanded = useSessionStore((s) => s.activityExpanded.get(sessionId) ?? false);
  const setActivityExpanded = useSessionStore((s) => s.setActivityExpanded);

  const session = sessions.get(sessionId);
  const status = sessionStatus.get(sessionId);
  const rawMessages = messages.get(sessionId);
  // Artifact cards are spliced into the transcript; the list feeds the header chip
  const { messages: sessionMessages, artifacts } = useMemo(() => withArtifactCards(rawMessages ?? []), [rawMessages]);
  const [showArtifacts, setShowArtifacts] = useState(false);
  const contextUsage = useSessionStore((s) => s.contextUsage.get(sessionId));
  const [showContext, setShowContext] = useState(false);
  // Measured against where auto-compact kicks in, like the desktop footer
  const contextLimit = contextUsage ? contextUsage.autoCompactThreshold || contextUsage.maxTokens : 0;
  const contextPct = contextUsage && contextLimit ? Math.round((contextUsage.totalTokens / contextLimit) * 100) : 0;

  // Subscribe to session on mount and on reconnect, unsubscribe on unmount
  useEffect(() => {
    if (isConnected) {
      websocketService.subscribe(sessionId);
    }
    return () => {
      websocketService.unsubscribe(sessionId);
    };
  }, [sessionId, isConnected]);

  // Opening a running session: ask the CLI how full its context is
  const isRunning = status?.running ?? false;
  useEffect(() => {
    if (isConnected && isRunning) void websocketService.refreshContextUsage(sessionId);
  }, [sessionId, isConnected, isRunning]);

  const handleBack = () => {
    setActiveSession(null);
  };

  if (!session) {
    return (
      <div className="h-full flex items-center justify-center text-gray-500">
        Session not found
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-[#1a1a1a]">
      {/* Header */}
      <div className="flex items-center gap-3 px-4 py-3 border-b border-[#3c3c3c] pt-[env(safe-area-inset-top)]">
        <button
          onClick={handleBack}
          className="text-[#0e9fd8] font-medium"
        >
          ‹ Back
        </button>
        <div className="flex-1 min-w-0">
          <div className="text-white font-medium truncate">{session.name}</div>
        </div>
        {status?.isProcessing && (
          <div className="w-2.5 h-2.5 rounded-full bg-blue-500 animate-pulse" />
        )}
        {artifacts.length > 0 && (
          <button
            type="button"
            onClick={() => setShowArtifacts((v) => !v)}
            title="Artifacts published in this session"
            className="text-xs px-2 py-1 rounded border border-[#3c3c3c] text-gray-400"
          >
            📄 {artifacts.length}
          </button>
        )}
        {contextUsage && (
          <button
            type="button"
            onClick={() => setShowContext((v) => !v)}
            title="Context used, as of the last turn"
            className={`text-xs px-2 py-1 rounded border border-[#3c3c3c] tabular-nums ${contextPct >= 90 ? 'text-red-400' : contextPct >= 70 ? 'text-yellow-400' : 'text-gray-400'}`}
          >
            {formatTokens(contextUsage.totalTokens)} · {contextPct}%
          </button>
        )}
        <button
          type="button"
          onClick={() => setActivityExpanded(sessionId, !activityExpanded)}
          title={activityExpanded ? 'Roll up tool calls' : 'Show all tool calls and subagent output'}
          aria-pressed={activityExpanded}
          className={`text-sm px-2 py-1 rounded border ${activityExpanded ? 'border-[#0e9fd8] text-[#0e9fd8]' : 'border-[#3c3c3c] text-gray-400'}`}
        >
          {activityExpanded ? '⊟' : '⊞'}
        </button>
      </div>

      {showArtifacts && artifacts.length > 0 && (
        <div className="mx-3 mt-2 p-2 rounded-lg bg-[#222] border border-[#3c3c3c] text-sm text-gray-300">
          <div className="flex justify-between px-1 mb-1">
            <span className="text-xs text-gray-500">Artifacts in this session</span>
            <button onClick={() => setShowArtifacts(false)} className="text-gray-500" aria-label="Close">✕</button>
          </div>
          {artifacts.map((a) => (
            <a
              key={a.url}
              href={a.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setShowArtifacts(false)}
              className="block px-1 py-1.5 rounded hover:bg-[#2a2a2a]"
            >
              <div className="text-gray-200 truncate">{a.title}</div>
              <div className="text-xs text-gray-500">{artifactMeta(a) || 'linked'}</div>
            </a>
          ))}
        </div>
      )}

      {showContext && contextUsage && (
        <div className="mx-3 mt-2 p-3 rounded-lg bg-[#222] border border-[#3c3c3c] text-sm text-gray-300">
          <div className="flex justify-between mb-2">
            <span>
              {formatTokens(contextUsage.totalTokens)} of {formatTokens(contextLimit)}
              {contextUsage.autoCompactThreshold ? ' before auto-compact' : ''}
            </span>
            <button onClick={() => setShowContext(false)} className="text-gray-500" aria-label="Close">✕</button>
          </div>
          {(contextUsage.categories ?? [])
            .filter((c) => c.tokens > 0)
            .sort((a, b) => b.tokens - a.tokens)
            .map((c) => (
              <div key={c.name} className={`flex justify-between py-0.5 ${c.isDeferred ? 'text-gray-600' : ''}`}>
                <span className="truncate">{c.name}{c.isDeferred ? ' (not loaded)' : ''}</span>
                <span className="tabular-nums">{formatTokens(c.tokens)}</span>
              </div>
            ))}
          <div className="text-xs text-gray-500 mt-2">
            {contextUsage.model ? `${contextUsage.model} · ` : ''}as of {new Date(contextUsage.fetchedAt).toLocaleTimeString()}
          </div>
        </div>
      )}

      {/* Back-to-search pill: visible when the user landed here via a
          search hit. Tap returns to the SearchPanel pre-filled with the
          original query, with the same hit list cached. */}
      {cameFromSearch && lastSearchQuery && (
        <button
          onClick={triggerBackToSearch}
          className="mx-3 mt-2 px-3 py-1.5 self-start inline-flex items-center gap-2 text-xs rounded-full bg-[#222] border border-[#3c3c3c] text-gray-200 hover:border-[#0e9fd8]"
        >
          <span className="text-[#0e9fd8]">←</span>
          <span>Back to search results</span>
          <span className="text-gray-500 truncate max-w-[200px]">"{lastSearchQuery}"</span>
        </button>
      )}

      {/* Messages */}
      <div className="flex-1 overflow-hidden">
        <MessageList key={sessionId} sessionId={sessionId} messages={sessionMessages} />
      </div>

      {/* Input */}
      <ChatInput sessionId={sessionId} />
    </div>
  );
}
