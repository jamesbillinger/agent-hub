import { useAuthStore } from '../stores/authStore';
import { useGlobalStore } from '../stores/globalStore';
import { useSessionStore } from '../stores/sessionStore';
import type { Message } from '../types/message';
import type { ClientMessage, ControlResponse, ServerMessage } from '../types/websocket';

interface PendingControl {
  resolve: (r: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function newId(): string {
  // crypto.randomUUID needs a secure context; the LAN URL is plain http
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto && window.isSecureContext) {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

class WebSocketService {
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;
  private reconnectDelay = 1000;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private isAuthenticated = false;
  private pendingMessages: ClientMessage[] = [];
  // Control requests: by our ref until the server names the request_id, then by that
  private controlByRef = new Map<string, PendingControl>();
  private controlById = new Map<string, PendingControl>();
  private earlyResponses = new Map<string, ControlResponse>();
  private contextInFlight = new Set<string>();

  connect() {
    const token = useAuthStore.getState().authToken;
    if (!token && !this.isFirstTimeSetup()) {
      console.log('No auth token, not connecting WebSocket');
      return;
    }

    if (this.ws?.readyState === WebSocket.OPEN) {
      console.log('WebSocket already connected');
      return;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/api/ws/mobile`;

    console.log('Connecting to WebSocket:', wsUrl);
    this.ws = new WebSocket(wsUrl);

    this.ws.onopen = () => {
      console.log('WebSocket connected');
      this.reconnectAttempts = 0;
      useGlobalStore.getState().setConnected(true);

      // Authenticate
      this.send({ type: 'auth', token: token || '' });

      // Start ping interval
      this.pingInterval = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          // WebSocket ping is handled by the server, but we could send a custom ping if needed
        }
      }, 30000);
    };

    this.ws.onclose = (event) => {
      console.log('WebSocket closed:', event.code, event.reason);
      this.isAuthenticated = false;
      useGlobalStore.getState().setConnected(false);
      this.cleanup();

      // Reconnect if not intentionally closed
      if (event.code !== 1000 && this.reconnectAttempts < this.maxReconnectAttempts) {
        this.reconnectAttempts++;
        const delay = this.reconnectDelay * Math.pow(2, this.reconnectAttempts - 1);
        console.log(`Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
        setTimeout(() => this.connect(), delay);
      }
    };

    this.ws.onerror = (error) => {
      console.error('WebSocket error:', error);
    };

    this.ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data) as ServerMessage;
        this.handleMessage(message);
      } catch (e) {
        console.error('Failed to parse WebSocket message:', e);
      }
    };
  }

  private isFirstTimeSetup(): boolean {
    // Check if there are no paired devices (first-time setup allows unauthenticated access)
    // This would need to be checked via API first, but for now we'll just try to connect
    return false;
  }

  private handleMessage(message: ServerMessage) {
    const globalStore = useGlobalStore.getState();
    const sessionStore = useSessionStore.getState();

    switch (message.type) {
      case 'auth_success':
        console.log('WebSocket authenticated');
        this.isAuthenticated = true;
        // Flush any pending messages that were queued before auth
        this.flushPendingMessages();
        break;

      case 'auth_error':
        console.error('WebSocket auth error:', message.message);
        useAuthStore.getState().logout();
        break;

      case 'session_list':
        // Update the sessions in global store
        globalStore.setSessions(message.sessions);
        if (message.folders) {
          globalStore.setFolders(message.folders);
        }
        if (message.settings?.show_active_sessions_group !== undefined) {
          globalStore.setShowActiveSessionsGroup(message.settings.show_active_sessions_group);
        }
        break;

      case 'session_status': {
        // Update session status (running, isProcessing)
        const wasRunning = globalStore.sessionStatus.get(message.sessionId)?.running;
        globalStore.updateSessionStatus(message.sessionId, message.status);
        if (message.status.running === false) this.returnQueuedToInput(message.sessionId);
        else if (message.status.running && !wasRunning) void this.refreshContextUsage(message.sessionId);
        break;
      }

      case 'command_lifecycle':
        if (message.command_uuid && message.state) {
          this.handleLifecycle(message.sessionId, message.command_uuid, message.state);
        }
        break;

      case 'prompt_suggestion':
        if (message.suggestion && !globalStore.sessionStatus.get(message.sessionId)?.isProcessing) {
          sessionStore.setSuggestion(message.sessionId, message.suggestion);
        }
        break;

      case 'control_request_sent': {
        const pending = this.controlByRef.get(message.ref);
        if (!pending) break;
        this.controlByRef.delete(message.ref);
        const early = this.earlyResponses.get(message.requestId);
        if (early) {
          this.earlyResponses.delete(message.requestId);
          this.settleControl(pending, early);
        } else {
          this.controlById.set(message.requestId, pending);
        }
        break;
      }

      case 'control_request_failed': {
        const pending = this.controlByRef.get(message.ref);
        if (!pending) break;
        this.controlByRef.delete(message.ref);
        clearTimeout(pending.timer);
        pending.reject(new Error(message.error));
        break;
      }

      case 'control_response': {
        const id = message.response?.request_id;
        if (!id) break;
        const pending = this.controlById.get(id);
        if (pending) {
          this.controlById.delete(id);
          this.settleControl(pending, message.response!);
        } else {
          // Every subscriber hears every reply; keep only briefly, in case ours is in flight
          this.earlyResponses.set(id, message.response!);
          setTimeout(() => this.earlyResponses.delete(id), 5000);
        }
        break;
      }

      case 'user_replayed':
        break;

      case 'session_created':
        globalStore.addSession(message.session);
        break;

      case 'session_updated':
        globalStore.updateSession(message.session);
        break;

      case 'session_deleted':
        globalStore.removeSession(message.sessionId);
        break;

      case 'chat_message':
        // Add message to session's message list
        this.handleChatMessage(message.sessionId, message.message);
        break;

      case 'chat_history':
        // Set the chat history for a session
        sessionStore.setMessages(message.sessionId, message.messages);
        break;

      case 'error':
        console.error('Server error:', message.message);
        break;

      default:
        console.warn('Unknown message type:', message);
    }
  }

  private handleChatMessage(sessionId: string, messageData: Message | string) {
    const sessionStore = useSessionStore.getState();

    // The message might be a raw JSON string from the Claude process
    let message: Message;
    if (typeof messageData === 'string') {
      try {
        message = JSON.parse(messageData) as Message;
      } catch {
        // If it can't be parsed, it's probably raw output - wrap it as system message
        message = {
          type: 'system',
          result: messageData,
        };
      }
    } else {
      message = messageData;
    }

    sessionStore.addMessage(sessionId, message);

    // A finished turn: suggestions from before it are stale, and the CLI
    // can now say exactly how full the context is
    const m = message as Message & { num_turns?: number; duration_ms?: number };
    if (m.type === 'result' && (m.num_turns !== undefined || m.duration_ms !== undefined)) {
      setTimeout(() => void this.refreshContextUsage(sessionId), 300);
    } else if (m.type === 'assistant') {
      sessionStore.setSuggestion(sessionId, null);
    }
  }

  /** Send a stream-json control request to the session's CLI and await its reply */
  controlRequest<T = Record<string, unknown>>(sessionId: string, request: Record<string, unknown>, timeoutMs = 30000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const ref = newId();
      const timer = setTimeout(() => {
        this.controlByRef.delete(ref);
        for (const [id, p] of this.controlById) if (p.timer === timer) this.controlById.delete(id);
        reject(new Error(`${String(request.subtype)} timed out`));
      }, timeoutMs);
      this.controlByRef.set(ref, { resolve: resolve as (r: unknown) => void, reject, timer });
      this.send({ type: 'control_request', sessionId, ref, request });
    });
  }

  private settleControl(pending: PendingControl, response: ControlResponse) {
    clearTimeout(pending.timer);
    if (response.subtype === 'error') pending.reject(new Error(response.error || 'Request failed'));
    else pending.resolve(response.response ?? {});
  }

  async refreshContextUsage(sessionId: string) {
    if (this.contextInFlight.has(sessionId)) return;
    if (!useGlobalStore.getState().sessionStatus.get(sessionId)?.running) return;
    this.contextInFlight.add(sessionId);
    try {
      const r = await this.controlRequest<{
        totalTokens?: number; maxTokens?: number; percentage?: number; autoCompactThreshold?: number;
        model?: string; categories?: Array<{ name: string; tokens: number; isDeferred?: boolean }>;
      }>(sessionId, { subtype: 'get_context_usage' }, 15000);
      if (typeof r.totalTokens === 'number' && typeof r.maxTokens === 'number') {
        useSessionStore.getState().setContextUsage(sessionId, {
          totalTokens: r.totalTokens,
          maxTokens: r.maxTokens,
          percentage: r.percentage,
          autoCompactThreshold: r.autoCompactThreshold,
          model: r.model,
          categories: r.categories,
          fetchedAt: Date.now(),
        });
      }
    } catch (err) {
      console.warn('get_context_usage failed:', err);
    } finally {
      this.contextInFlight.delete(sessionId);
    }
  }

  /** The CLI reported progress of a message we queued mid-turn */
  private handleLifecycle(sessionId: string, uuid: string, state: string) {
    const store = useSessionStore.getState();
    if (state === 'started' || state === 'completed') {
      store.removeQueued(sessionId, uuid);
    } else if (state === 'cancelled') {
      if (store.removeQueued(sessionId, uuid)) store.removeMessage(sessionId, uuid);
    }
  }

  /** The process went away with messages still queued: put their text back in the input */
  private returnQueuedToInput(sessionId: string) {
    const store = useSessionStore.getState();
    const items = store.clearQueued(sessionId);
    if (items.length === 0) return;
    for (const q of items) store.removeMessage(sessionId, q.uuid);
    const draft = (store.inputText.get(sessionId) ?? '').trim();
    store.setInputText(sessionId, [...items.map((q) => q.text), ...(draft ? [draft] : [])].join('\n\n'));
    store.addMessage(sessionId, {
      type: 'system',
      result: `${items.length} queued message${items.length === 1 ? ' was' : 's were'} never delivered - the text is back in the message box.`,
    });
  }

  /** Withdraw a queued message. Resolves false if the CLI had already taken it in. */
  async cancelQueued(sessionId: string, uuid: string): Promise<boolean> {
    try {
      const r = await this.controlRequest<{ cancelled?: boolean }>(sessionId, { subtype: 'cancel_async_message', message_uuid: uuid }, 10000);
      if (!r.cancelled) return false;
      const store = useSessionStore.getState();
      // The lifecycle event normally gets here first; this covers its absence
      if (store.removeQueued(sessionId, uuid)) store.removeMessage(sessionId, uuid);
      return true;
    } catch (err) {
      console.warn('cancel_async_message failed:', err);
      return false;
    }
  }

  subscribe(sessionId: string) {
    this.send({ type: 'subscribe', sessionId });
  }

  unsubscribe(sessionId: string) {
    this.send({ type: 'unsubscribe', sessionId });
  }

  /**
   * Format the message the same way desktop does:
   * {"type":"user","uuid":"...","message":{"role":"user","content":"..."}}
   * The uuid is how the CLI's command_lifecycle events name it.
   */
  sendMessage(sessionId: string, content: unknown, uuid: string = newId()): string {
    const formattedMessage = JSON.stringify({
      type: 'user',
      uuid,
      message: {
        role: 'user',
        content,
      },
    }) + '\n';
    this.send({ type: 'send_message', sessionId, content: formattedMessage });
    return uuid;
  }

  newId(): string {
    return newId();
  }

  interrupt(sessionId: string) {
    this.send({ type: 'interrupt', sessionId });
  }

  private send(message: ClientMessage) {
    // Auth messages should always go through immediately
    if (message.type === 'auth') {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(message));
      }
      return;
    }

    // Queue other messages if not authenticated yet
    if (!this.isAuthenticated) {
      console.log('Queueing message until authenticated:', message.type);
      this.pendingMessages.push(message);
      return;
    }

    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    } else {
      console.warn('WebSocket not connected, cannot send:', message);
    }
  }

  private flushPendingMessages() {
    if (this.pendingMessages.length > 0) {
      console.log(`Flushing ${this.pendingMessages.length} pending messages`);
      for (const msg of this.pendingMessages) {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify(msg));
        }
      }
      this.pendingMessages = [];
    }
  }

  private cleanup() {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  disconnect() {
    this.cleanup();
    this.isAuthenticated = false;
    if (this.ws) {
      this.ws.close(1000, 'Client disconnecting');
      this.ws = null;
    }
    this.reconnectAttempts = this.maxReconnectAttempts; // Prevent auto-reconnect
  }

  // Force reconnect - used when tab becomes visible to resync state
  reconnect() {
    this.cleanup();
    this.isAuthenticated = false;
    useGlobalStore.getState().setConnected(false);
    if (this.ws) {
      this.ws.close(1000, 'Reconnecting');
      this.ws = null;
    }
    this.reconnectAttempts = 0; // Reset attempts for fresh connect
    this.connect();
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }
}

// Singleton instance
export const websocketService = new WebSocketService();
