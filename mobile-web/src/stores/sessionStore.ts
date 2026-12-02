import { create } from 'zustand';
import type { Message, PendingImage } from '../types';

/** A message sent mid-turn that the CLI hasn't taken in yet */
export interface QueuedMessage {
  uuid: string;
  text: string;
}

/** Subset of the CLI's get_context_usage reply that the UI reads */
export interface ContextUsage {
  totalTokens: number;
  maxTokens: number;
  percentage?: number;
  autoCompactThreshold?: number;
  model?: string;
  categories?: Array<{ name: string; tokens: number; isDeferred?: boolean }>;
  fetchedAt: number;
}

interface ScrollPosition {
  isAtBottom: boolean;
}

interface SessionState {
  // Messages by session
  messages: Map<string, Message[]>;

  // Input state by session
  inputText: Map<string, string>;
  pendingImages: Map<string, PendingImage[]>;

  // Scroll state by session
  scrollPosition: Map<string, ScrollPosition>;

  // Message deduplication
  seenMessageKeys: Map<string, Set<string>>;

  // Actions
  setMessages: (sessionId: string, messages: Message[]) => void;
  addMessage: (sessionId: string, message: Message) => boolean; // returns false if duplicate
  clearMessages: (sessionId: string) => void;

  setInputText: (sessionId: string, text: string) => void;
  addPendingImage: (sessionId: string, image: PendingImage) => void;
  removePendingImage: (sessionId: string, index: number) => void;
  clearPendingImages: (sessionId: string) => void;

  // Replace a message in place (matched by localId), e.g. a /btw answer
  updateMessage: (sessionId: string, localId: string, patch: Partial<Message>) => void;
  // Drop a never-delivered user message (matched by uuid)
  removeMessage: (sessionId: string, uuid: string) => void;

  queued: Map<string, QueuedMessage[]>;
  addQueued: (sessionId: string, item: QueuedMessage) => void;
  removeQueued: (sessionId: string, uuid: string) => QueuedMessage | undefined;
  clearQueued: (sessionId: string) => QueuedMessage[];

  suggestion: Map<string, string>;
  setSuggestion: (sessionId: string, text: string | null) => void;

  contextUsage: Map<string, ContextUsage>;
  setContextUsage: (sessionId: string, usage: ContextUsage) => void;

  setScrollPosition: (sessionId: string, isAtBottom: boolean) => void;
  getScrollPosition: (sessionId: string) => ScrollPosition;

  // Activity rollup: "show all activity" per session, and explicit open/closed
  // overrides per group (keyed by the group's first message).
  activityExpanded: Map<string, boolean>;
  setActivityExpanded: (sessionId: string, expanded: boolean) => void;
  groupOpen: Map<string, Map<string, boolean>>;
  setGroupOpen: (sessionId: string, groupKey: string, open: boolean) => void;
}

// Generate a key for deduplication
function getMessageKey(message: Message): string | null {
  if (message.type === 'user') {
    const content = message.result ||
      (typeof message.message?.content === 'string'
        ? message.message.content
        : JSON.stringify(message.message?.content));
    return `user:${content?.slice(0, 100)}`;
  }
  if (message.type === 'assistant' && message.message?.id) {
    return `assistant:${message.message.id}`;
  }
  if (message.type === 'system' && message.subtype === 'init') {
    return `init:${message.session_id}`;
  }
  if (message.type === 'result') {
    return `result:${message.result?.slice(0, 50)}:${message.is_error}`;
  }
  return null; // Don't dedupe messages without a key
}

export const useSessionStore = create<SessionState>((set, get) => ({
  messages: new Map(),
  inputText: new Map(),
  pendingImages: new Map(),
  scrollPosition: new Map(),
  seenMessageKeys: new Map(),
  activityExpanded: new Map(),
  groupOpen: new Map(),
  queued: new Map(),
  suggestion: new Map(),
  contextUsage: new Map(),

  updateMessage: (sessionId, localId, patch) => {
    const list = get().messages.get(sessionId);
    if (!list) return;
    const messagesMap = new Map(get().messages);
    messagesMap.set(sessionId, list.map((m) => (m.localId === localId ? { ...m, ...patch } : m)));
    set({ messages: messagesMap });
  },

  removeMessage: (sessionId, uuid) => {
    const list = get().messages.get(sessionId);
    if (!list) return;
    const gone = list.filter((m) => m.uuid === uuid);
    if (gone.length === 0) return;
    const messagesMap = new Map(get().messages);
    messagesMap.set(sessionId, list.filter((m) => m.uuid !== uuid));
    // Forget its dedupe key too, so the same text can be sent again
    const seenMap = new Map(get().seenMessageKeys);
    const seen = new Set(seenMap.get(sessionId) ?? []);
    for (const m of gone) {
      const key = getMessageKey(m);
      if (key) seen.delete(key);
    }
    seenMap.set(sessionId, seen);
    set({ messages: messagesMap, seenMessageKeys: seenMap });
  },

  addQueued: (sessionId, item) => {
    const queued = new Map(get().queued);
    queued.set(sessionId, [...(queued.get(sessionId) ?? []), item]);
    set({ queued });
  },

  removeQueued: (sessionId, uuid) => {
    const list = get().queued.get(sessionId) ?? [];
    const item = list.find((q) => q.uuid === uuid);
    if (!item) return undefined;
    const queued = new Map(get().queued);
    queued.set(sessionId, list.filter((q) => q.uuid !== uuid));
    set({ queued });
    return item;
  },

  clearQueued: (sessionId) => {
    const list = get().queued.get(sessionId) ?? [];
    if (list.length === 0) return [];
    const queued = new Map(get().queued);
    queued.delete(sessionId);
    set({ queued });
    return list;
  },

  setSuggestion: (sessionId, text) => {
    const cur = get().suggestion.get(sessionId);
    if ((cur ?? null) === (text ?? null)) return;
    const suggestion = new Map(get().suggestion);
    if (text) suggestion.set(sessionId, text);
    else suggestion.delete(sessionId);
    set({ suggestion });
  },

  setContextUsage: (sessionId, usage) => {
    const contextUsage = new Map(get().contextUsage);
    contextUsage.set(sessionId, usage);
    set({ contextUsage });
  },

  setActivityExpanded: (sessionId, expanded) => {
    const next = new Map(get().activityExpanded);
    next.set(sessionId, expanded);
    // Turning it off folds everything back except the live tail
    const groupOpen = new Map(get().groupOpen);
    groupOpen.delete(sessionId);
    set({ activityExpanded: next, groupOpen });
  },

  setGroupOpen: (sessionId, groupKey, open) => {
    const groupOpen = new Map(get().groupOpen);
    const perSession = new Map(groupOpen.get(sessionId) ?? []);
    perSession.set(groupKey, open);
    groupOpen.set(sessionId, perSession);
    set({ groupOpen });
  },

  setMessages: (sessionId, messages) => {
    const messagesMap = new Map(get().messages);
    const existingMessages = messagesMap.get(sessionId) || [];
    const existingSeenKeys = get().seenMessageKeys.get(sessionId) || new Set();

    // Build seen keys from incoming messages
    const incomingKeys = new Set<string>();
    for (const msg of messages) {
      const key = getMessageKey(msg);
      if (key) incomingKeys.add(key);
    }

    // Find locally-added messages not in the incoming history
    // These are messages we added locally that the server hasn't echoed back yet
    const pendingLocalMessages: Message[] = [];
    for (const msg of existingMessages) {
      const key = getMessageKey(msg);
      if (key && existingSeenKeys.has(key) && !incomingKeys.has(key)) {
        // This message was added locally but isn't in server history yet
        pendingLocalMessages.push(msg);
      }
    }

    // Merge: server history + pending local messages
    const mergedMessages = [...messages, ...pendingLocalMessages];

    // Update seen keys to include both
    const seenKeys = new Set<string>();
    for (const msg of mergedMessages) {
      const key = getMessageKey(msg);
      if (key) seenKeys.add(key);
    }

    messagesMap.set(sessionId, mergedMessages);
    const seenMap = new Map(get().seenMessageKeys);
    seenMap.set(sessionId, seenKeys);

    set({ messages: messagesMap, seenMessageKeys: seenMap });
  },

  addMessage: (sessionId, message) => {
    const key = getMessageKey(message);

    // Check for duplicate
    if (key) {
      const seenMap = new Map(get().seenMessageKeys);
      const seen = seenMap.get(sessionId) || new Set();
      if (seen.has(key)) {
        return false; // Duplicate
      }
      seen.add(key);
      seenMap.set(sessionId, seen);
      set({ seenMessageKeys: seenMap });
    }

    const messagesMap = new Map(get().messages);
    const sessionMessages = messagesMap.get(sessionId) || [];
    messagesMap.set(sessionId, [...sessionMessages, message]);
    set({ messages: messagesMap });
    return true;
  },

  clearMessages: (sessionId) => {
    const messagesMap = new Map(get().messages);
    messagesMap.delete(sessionId);
    const seenMap = new Map(get().seenMessageKeys);
    seenMap.delete(sessionId);
    set({ messages: messagesMap, seenMessageKeys: seenMap });
  },

  setInputText: (sessionId, text) => {
    const inputMap = new Map(get().inputText);
    inputMap.set(sessionId, text);
    set({ inputText: inputMap });
  },

  addPendingImage: (sessionId, image) => {
    const imagesMap = new Map(get().pendingImages);
    const images = imagesMap.get(sessionId) || [];
    imagesMap.set(sessionId, [...images, image]);
    set({ pendingImages: imagesMap });
  },

  removePendingImage: (sessionId, index) => {
    const imagesMap = new Map(get().pendingImages);
    const images = imagesMap.get(sessionId) || [];
    imagesMap.set(sessionId, images.filter((_, i) => i !== index));
    set({ pendingImages: imagesMap });
  },

  clearPendingImages: (sessionId) => {
    const imagesMap = new Map(get().pendingImages);
    imagesMap.delete(sessionId);
    set({ pendingImages: imagesMap });
  },

  setScrollPosition: (sessionId, isAtBottom) => {
    const scrollMap = new Map(get().scrollPosition);
    scrollMap.set(sessionId, { isAtBottom });
    set({ scrollPosition: scrollMap });
  },

  getScrollPosition: (sessionId) => {
    return get().scrollPosition.get(sessionId) || { isAtBottom: true };
  },
}));
