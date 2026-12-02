import { useRef, useEffect, useCallback, useState } from 'react';
import { useSessionStore, useGlobalStore } from '../../stores';
import { api } from '../../services/api';
import { websocketService } from '../../services/websocket';
import type { Message } from '../../types';

interface ChatInputProps {
  sessionId: string;
}

const EMPTY: never[] = [];

/** Resolve once the session's turn has ended (or after timeoutMs) */
function waitForTurnEnd(sessionId: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const idle = () => !useGlobalStore.getState().sessionStatus.get(sessionId)?.isProcessing;
    if (idle()) return resolve();
    const timer = setTimeout(done, timeoutMs);
    const unsub = useGlobalStore.subscribe(() => { if (idle()) done(); });
    function done() {
      clearTimeout(timer);
      unsub();
      resolve();
    }
  });
}

/** /btw: a quick question answered from the conversation so far, without interrupting it */
async function askSideQuestion(sessionId: string, question: string) {
  const store = useSessionStore.getState();
  const localId = websocketService.newId();
  store.addMessage(sessionId, { type: 'system', subtype: 'side_question', question, localId, received_at: Date.now() });
  if (!useGlobalStore.getState().sessionStatus.get(sessionId)?.running) {
    store.updateMessage(sessionId, localId, { answer: '_The session isn\'t running - send a normal message to start it first._' });
    return;
  }
  try {
    const r = await websocketService.controlRequest<{ response?: string | null }>(sessionId, { subtype: 'side_question', question }, 180000);
    store.updateMessage(sessionId, localId, { answer: r.response || '(no answer)' });
  } catch (err) {
    store.updateMessage(sessionId, localId, { answer: `Failed: ${err instanceof Error ? err.message : String(err)}` });
  }
}

export function ChatInput({ sessionId }: ChatInputProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const { inputText, pendingImages, setInputText, clearPendingImages, removePendingImage, addPendingImage, addMessage, addQueued, setSuggestion } = useSessionStore();
  const { sessionStatus, updateSessionStatus } = useGlobalStore();
  const queued = useSessionStore((s) => s.queued.get(sessionId) ?? EMPTY);
  const suggestion = useSessionStore((s) => s.suggestion.get(sessionId));
  const [busyUuid, setBusyUuid] = useState<string | null>(null);

  const text = inputText.get(sessionId) || '';
  const images = pendingImages.get(sessionId) || [];
  const status = sessionStatus.get(sessionId);
  const isProcessing = status?.isProcessing ?? false;

  const hasContent = text.trim() || images.length > 0;

  // Auto-resize textarea
  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.style.height = 'auto';
      textarea.style.height = Math.min(textarea.scrollHeight, 120) + 'px';
    }
  }, [text]);

  const handleSend = useCallback(async () => {
    if (!hasContent) return;

    const btw = images.length === 0 && text.trim().match(/^\/btw\s+([\s\S]+)/);
    if (btw) {
      setInputText(sessionId, '');
      void askSideQuestion(sessionId, btw[1].trim());
      return;
    }

    // Build message content
    let content: unknown;
    if (images.length > 0) {
      content = [
        ...images.map((img) => ({
          type: 'image',
          source: {
            type: 'base64',
            media_type: img.mediaType,
            data: img.base64Data,
          },
        })),
        ...(text.trim() ? [{ type: 'text', text: text.trim() }] : []),
      ];
    } else {
      content = text.trim();
    }

    // Mid-turn the CLI queues the message until its next tool-call boundary;
    // the uuid is how its command_lifecycle events name it
    const uuid = websocketService.newId();
    const currentStatusBefore = sessionStatus.get(sessionId);
    const wasBusy = !!(currentStatusBefore?.running && currentStatusBefore?.isProcessing);

    // Add user message to local state immediately (like desktop does)
    const userMessage: Message = {
      type: 'user',
      uuid,
      received_at: Date.now(),
      result: text.trim() || undefined,
      images: images.length > 0 ? images.map(img => ({
        mediaType: img.mediaType,
        base64Data: img.base64Data,
      })) : undefined,
    };
    addMessage(sessionId, userMessage);
    if (wasBusy) addQueued(sessionId, { uuid, text: text.trim() });
    setSuggestion(sessionId, null);

    // Clear input
    setInputText(sessionId, '');
    clearPendingImages(sessionId);

    // Start session if not running
    const currentStatus = sessionStatus.get(sessionId);
    if (!currentStatus?.running) {
      try {
        await api.startSession(sessionId);
        updateSessionStatus(sessionId, { running: true });
      } catch (err) {
        console.error('Failed to start session:', err);
        return;
      }
    }

    // Send via WebSocket
    websocketService.sendMessage(sessionId, content, uuid);
    updateSessionStatus(sessionId, { isProcessing: true });
  }, [sessionId, text, images, hasContent, sessionStatus, setInputText, clearPendingImages, updateSessionStatus, addMessage, addQueued, setSuggestion]);

  // Ends the turn but keeps the process and the conversation; the status
  // flips back when the CLI reports the turn over
  const handleInterrupt = useCallback(() => {
    websocketService.interrupt(sessionId);
  }, [sessionId]);

  /** Stop the current turn, then send `message` as the next one */
  const interruptAndSend = useCallback(async (message: string) => {
    websocketService.interrupt(sessionId);
    await waitForTurnEnd(sessionId, 15000);
    const uuid = websocketService.newId();
    addMessage(sessionId, { type: 'user', uuid, result: message, received_at: Date.now() });
    websocketService.sendMessage(sessionId, message, uuid);
    updateSessionStatus(sessionId, { isProcessing: true });
  }, [sessionId, addMessage, updateSessionStatus]);

  const queueAction = useCallback(async (uuid: string, action: 'now' | 'edit' | 'cancel') => {
    const item = queued.find((q) => q.uuid === uuid);
    if (!item) return;
    setBusyUuid(uuid);
    try {
      // Cancelling fails if the CLI already took the message in: then it's
      // part of the conversation and there's nothing to withdraw
      if (!(await websocketService.cancelQueued(sessionId, uuid))) return;
      if (action === 'edit') {
        const draft = (useSessionStore.getState().inputText.get(sessionId) ?? '').trim();
        setInputText(sessionId, draft ? `${item.text}\n\n${draft}` : item.text);
        textareaRef.current?.focus();
      } else if (action === 'now') {
        await interruptAndSend(item.text);
      }
    } finally {
      setBusyUuid(null);
    }
  }, [queued, sessionId, setInputText, interruptAndSend]);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        const file = item.getAsFile();
        if (!file) continue;

        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = reader.result as string;
          const matches = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
          if (matches) {
            addPendingImage(sessionId, {
              mediaType: matches[1],
              base64Data: matches[2],
              previewUrl: dataUrl,
            });
          }
        };
        reader.readAsDataURL(file);
        return;
      }
    }
  }, [sessionId, addPendingImage]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Cmd/Ctrl+Enter (hardware keyboard): interrupt and send
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && isProcessing && text.trim() && images.length === 0) {
      e.preventDefault();
      const message = text.trim();
      setInputText(sessionId, '');
      void interruptAndSend(message);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div className="border-t border-[#3c3c3c] bg-[#252526] pb-[env(safe-area-inset-bottom)]">
      {/* Messages the CLI hasn't taken in yet */}
      {queued.length > 0 && (
        <div className="px-3 pt-2">
          <div className="text-xs text-gray-400 mb-1">
            Queued · Claude reads {queued.length === 1 ? 'this' : 'these'} after its current step
          </div>
          {queued.map((q) => (
            <div key={q.uuid} className="flex items-center gap-2 py-1 border-b border-dashed border-[#3c3c3c] last:border-0">
              <div className="flex-1 min-w-0 text-sm text-gray-200 truncate">{q.text}</div>
              <button
                disabled={busyUuid === q.uuid}
                onClick={() => queueAction(q.uuid, 'now')}
                className="text-xs px-2 py-1 rounded border border-[#0e9fd8] text-[#0e9fd8] disabled:opacity-40"
                title="Stop the current turn and send this now"
              >
                Send now
              </button>
              <button
                disabled={busyUuid === q.uuid}
                onClick={() => queueAction(q.uuid, 'edit')}
                className="text-xs px-2 py-1 rounded border border-[#3c3c3c] text-gray-300 disabled:opacity-40"
              >
                Edit
              </button>
              <button
                disabled={busyUuid === q.uuid}
                onClick={() => queueAction(q.uuid, 'cancel')}
                className="text-xs px-2 py-1 rounded border border-[#3c3c3c] text-gray-400 disabled:opacity-40"
                aria-label="Cancel queued message"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Claude's guess at the next prompt: tap to use */}
      {suggestion && !text && !isProcessing && (
        <div className="px-3 pt-2">
          <button
            onClick={() => {
              setInputText(sessionId, suggestion);
              setSuggestion(sessionId, null);
              textareaRef.current?.focus();
            }}
            className="max-w-full truncate text-left text-sm px-3 py-1.5 rounded-full bg-[#1a1a1a] border border-[#3c3c3c] text-gray-300"
            title="Suggested next prompt - tap to use"
          >
            <span className="text-[#0e9fd8] mr-1">↳</span>{suggestion}
          </button>
        </div>
      )}
      {/* Image previews */}
      {images.length > 0 && (
        <div className="flex gap-2 px-3 pt-3">
          {images.map((img, i) => (
            <div key={i} className="relative">
              <img
                src={img.previewUrl}
                alt="Pending"
                className="w-16 h-16 rounded-lg object-cover"
              />
              <button
                onClick={() => removePendingImage(sessionId, i)}
                className="absolute -top-2 -right-2 w-5 h-5 bg-red-500 text-white rounded-full text-xs flex items-center justify-center"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Input row */}
      <div className="flex items-end gap-2 p-3">
        <textarea
          ref={textareaRef}
          value={text}
          onChange={(e) => setInputText(sessionId, e.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={isProcessing ? 'Queue a message · /btw to ask aside' : 'Type a message...'}
          rows={1}
          className="flex-1 px-4 py-2.5 bg-[#1a1a1a] border border-[#3c3c3c] rounded-full text-white resize-none min-h-[40px] max-h-[120px] focus:outline-none focus:border-[#0e9fd8]"
        />

        {isProcessing && (
          <button
            onClick={handleInterrupt}
            className="px-4 py-2.5 bg-red-500 text-white rounded-full font-medium"
          >
            Stop
          </button>
        )}

        <button
          onClick={handleSend}
          disabled={!hasContent}
          className="px-4 py-2.5 bg-[#0e9fd8] text-white rounded-full font-medium disabled:opacity-50 disabled:bg-gray-600"
        >
          Send
        </button>
      </div>
    </div>
  );
}
