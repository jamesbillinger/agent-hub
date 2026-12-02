import type { Session, SessionStatus, Folder } from './session';
import type { Message } from './message';

// Client -> Server messages
export type ClientMessage =
  | { type: 'auth'; token: string }
  | { type: 'subscribe'; sessionId: string }
  | { type: 'unsubscribe'; sessionId: string }
  | { type: 'send_message'; sessionId: string; content: unknown }
  | { type: 'interrupt'; sessionId: string }
  | { type: 'control_request'; sessionId: string; ref: string; request: Record<string, unknown> };

/** The CLI's reply to a control request (stream-json protocol) */
export interface ControlResponse {
  subtype?: string;
  request_id?: string;
  error?: string;
  response?: Record<string, unknown> | null;
}

// Server -> Client messages
export type ServerMessage =
  | { type: 'auth_success' }
  | { type: 'auth_error'; message: string }
  | { type: 'session_list'; sessions: Session[]; folders?: Folder[]; settings?: { show_active_sessions_group?: boolean } }
  | { type: 'session_status'; sessionId: string; status: SessionStatus }
  | { type: 'session_created'; session: Session }
  | { type: 'session_updated'; session: Session }
  | { type: 'session_deleted'; sessionId: string }
  | { type: 'chat_message'; sessionId: string; message: Message }
  | { type: 'chat_history'; sessionId: string; messages: Message[] }
  | { type: 'error'; message: string }
  | { type: 'command_lifecycle'; sessionId: string; command_uuid: string | null; state: string | null }
  | { type: 'prompt_suggestion'; sessionId: string; suggestion: string | null }
  | { type: 'control_response'; sessionId: string; response: ControlResponse | null }
  | { type: 'control_request_sent'; sessionId: string; ref: string; requestId: string }
  | { type: 'control_request_failed'; sessionId: string; ref: string; error: string }
  | { type: 'user_replayed'; sessionId: string; uuid: string | null };
