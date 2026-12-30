import { invoke } from "@tauri-apps/api/core";
import { listen, emit } from "@tauri-apps/api/event";
import { availableMonitors, getCurrentWindow, LogicalPosition, LogicalSize, type Theme } from "@tauri-apps/api/window";

// ---- Pop-out windows -------------------------------------------------------
//
// A session can be shown in its own window (label `session-<id>`) so it can
// live on another monitor. Pop-outs load this same frontend and render one
// session with the sidebar hidden. The backend is shared, and Rust broadcasts
// process events to every window, so a pop-out just renders what it receives.
// The main window stays the owner of everything with side effects that must
// happen once - notifications, persisting lifecycle notices, MCP, pairing.
const windowLabel = getCurrentWindow().label;
const popoutSessionId: string | null = windowLabel.startsWith("session-") ? windowLabel.slice("session-".length) : null;
// The PR Reviews window (src/pr-window.ts) is a pop-out too: no sidebar, and
// the main window keeps every once-only side effect. It shows whichever PR
// session its active tab belongs to.
const isPrWindow = windowLabel === "pr-reviews";
const isPopout = popoutSessionId !== null || isPrWindow;
// Sessions the main window has open in pop-out windows (badge in the list)
const poppedOutSessions = new Set<string>();

/**
 * Run `fn` on the next animation frame, or after a short timeout if no frame
 * comes first. WebKit stops delivering frames to a window that is minimized
 * or fully covered by another - with pop-outs that is a normal state, and a
 * transcript that only renders on frames would sit frozen until uncovered.
 */
function nextFrame(fn: () => void): void {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    fn();
  };
  requestAnimationFrame(run);
  window.setTimeout(run, 120);
}
import { getVersion } from "@tauri-apps/api/app";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { check } from "@tauri-apps/plugin-updater";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Terminal } from "@xterm/xterm";
import { enterPrWindow } from "./pr-window";
import { compareLater, dayLabel, isDue, localDay, parseLater, showLaterPopup, type Later } from "./later";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { marked, Tokens } from "marked";
import "@xterm/xterm/css/xterm.css";

// Performance profiling - enable at runtime with: window.PERF_DEBUG = true
let PERF_DEBUG = false;
const perfTimers: Map<string, number> = new Map();

// Allow toggling at runtime from console
Object.defineProperty(window, 'PERF_DEBUG', {
  get: () => PERF_DEBUG,
  set: (v: boolean) => {
    PERF_DEBUG = v;
    console.log(`[PERF] Profiling ${v ? 'enabled' : 'disabled'}`);
  }
});

function perfStart(label: string) {
  if (PERF_DEBUG) perfTimers.set(label, performance.now());
}

function perfEnd(label: string, warnThreshold = 16) {
  if (!PERF_DEBUG) return;
  const start = perfTimers.get(label);
  if (start) {
    const duration = performance.now() - start;
    const style = duration > warnThreshold ? 'color: red; font-weight: bold' : 'color: gray';
    console.log(`%c[PERF] ${label}: ${duration.toFixed(2)}ms`, style);
    perfTimers.delete(label);
  }
}

// Input lag debugging - measures time between native input event and next paint
let INPUT_DEBUG = false;
let pendingInputTimestamps: number[] = [];
let rafId: number | null = null;

Object.defineProperty(window, 'INPUT_DEBUG', {
  get: () => INPUT_DEBUG,
  set: (v: boolean) => {
    INPUT_DEBUG = v;
    console.log(`[INPUT] Input lag debugging ${v ? 'enabled' : 'disabled'}`);
    if (v) {
      // Add global input listener
      document.addEventListener('input', inputDebugHandler, true);
      console.log('[INPUT] Listening for input events. Type in any text field to measure lag.');
    } else {
      document.removeEventListener('input', inputDebugHandler, true);
      pendingInputTimestamps = [];
      if (rafId) cancelAnimationFrame(rafId);
    }
  }
});

function inputDebugHandler(e: Event) {
  if (!INPUT_DEBUG) return;
  const now = performance.now();
  pendingInputTimestamps.push(now);

  // Schedule measurement after paint
  if (rafId === null) {
    rafId = requestAnimationFrame(() => {
      rafId = null;
      const paintTime = performance.now();
      for (const inputTime of pendingInputTimestamps) {
        const lag = paintTime - inputTime;
        const style = lag > 50 ? 'color: red; font-weight: bold' : lag > 16 ? 'color: orange' : 'color: green';
        console.log(`%c[INPUT] Event -> Paint: ${lag.toFixed(2)}ms`, style);
      }
      pendingInputTimestamps = [];
    });
  }
}

// Deep event debugging - logs every keystroke event to find where delay happens
let KEY_DEBUG = false;
let keyTimings: Map<string, number> = new Map();

Object.defineProperty(window, 'KEY_DEBUG', {
  get: () => KEY_DEBUG,
  set: (v: boolean) => {
    KEY_DEBUG = v;
    console.log(`[KEY] Keystroke event debugging ${v ? 'enabled' : 'disabled'}`);
    if (v) {
      document.addEventListener('keydown', keyDebugDown, true);
      document.addEventListener('keypress', keyDebugPress, true);
      document.addEventListener('keyup', keyDebugUp, true);
      document.addEventListener('input', keyDebugInput, true);
      console.log('[KEY] Monitoring keydown -> keypress -> input -> keyup sequence');
    } else {
      document.removeEventListener('keydown', keyDebugDown, true);
      document.removeEventListener('keypress', keyDebugPress, true);
      document.removeEventListener('keyup', keyDebugUp, true);
      document.removeEventListener('input', keyDebugInput, true);
      keyTimings.clear();
    }
  }
});

function keyDebugDown(e: KeyboardEvent) {
  if (!KEY_DEBUG || e.key.length > 1) return; // Skip modifier keys
  const now = performance.now();
  keyTimings.set(e.key, now);
  console.log(`[KEY] keydown "${e.key}" @ ${now.toFixed(2)}`);
}

function keyDebugPress(e: KeyboardEvent) {
  if (!KEY_DEBUG) return;
  const now = performance.now();
  const downTime = keyTimings.get(e.key);
  const delta = downTime ? now - downTime : 0;
  console.log(`[KEY] keypress "${e.key}" @ ${now.toFixed(2)} (${delta.toFixed(2)}ms after keydown)`);
}

function keyDebugInput(e: Event) {
  if (!KEY_DEBUG) return;
  const now = performance.now();
  const input = e.target as HTMLInputElement | HTMLTextAreaElement;
  const lastChar = input.value.slice(-1);
  const downTime = keyTimings.get(lastChar);
  const delta = downTime ? now - downTime : 0;
  const style = delta > 100 ? 'color: red; font-weight: bold' : delta > 50 ? 'color: orange' : 'color: green';
  console.log(`%c[KEY] input event @ ${now.toFixed(2)} (${delta.toFixed(2)}ms after keydown)`, style);
}

function keyDebugUp(e: KeyboardEvent) {
  if (!KEY_DEBUG || e.key.length > 1) return;
  const now = performance.now();
  const downTime = keyTimings.get(e.key);
  const delta = downTime ? now - downTime : 0;
  console.log(`[KEY] keyup "${e.key}" @ ${now.toFixed(2)} (${delta.toFixed(2)}ms total)`);
  keyTimings.delete(e.key);
}

// Configure marked for safe rendering with copy buttons on code blocks
const renderer = new marked.Renderer();
const originalCodeRenderer = renderer.code.bind(renderer);
renderer.code = function(code: Tokens.Code) {
  const originalHtml = originalCodeRenderer(code);
  // Wrap code block with container that includes copy button
  const langLabel = code.lang ? `<span class="code-lang">${code.lang}</span>` : '';
  return `<div class="code-block-wrapper">
    <div class="code-block-header">
      ${langLabel}
      <button class="code-copy-btn" title="Copy code">Copy</button>
    </div>
    ${originalHtml}
  </div>`;
};

// The working directory of the session whose markdown is being rendered, so a
// relative path in it resolves against where the agent ran. Set around each
// marked.parse call by renderAgentMarkdown.
let markdownCwd = "";

/** Same as marked.parse, with relative local paths resolved against cwd. */
function renderAgentMarkdown(text: string, cwd: string): string {
  markdownCwd = cwd;
  try {
    return marked.parse(text) as string;
  } finally {
    markdownCwd = "";
  }
}

// A URL with a scheme (https:, data:, vscode:...) as opposed to a local path.
// file: is a local path for our purposes, so it's excluded.
const URL_SCHEME_RE = /^(?!file:)[a-z][a-z0-9+.-]*:/i;

/** Make a local path absolute (or ~-relative) against markdownCwd. */
function resolveLocalPath(path: string): string {
  if (/^file:\/\//i.test(path)) path = decodeURI(path.slice(7));
  if (path.startsWith("/") || path.startsWith("~/") || !markdownCwd) return path;
  const parts = markdownCwd.split("/");
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

// A markdown image of a local file. The webview would resolve
// <img src="/tmp/x.png"> against tauri://localhost and show a broken image, so
// read it from disk the same way as an [Image: source: ...] reference.
renderer.image = function(image: Tokens.Image) {
  if (URL_SCHEME_RE.test(image.href)) return marked.Renderer.prototype.image.call(this, image);
  return createImagePlaceholder(resolveLocalPath(image.href));
};

// A markdown link to a local file ([notes](./docs/x.md)) opens it like
// `open` would, instead of being blocked as in-app navigation
renderer.link = function(link: Tokens.Link) {
  if (URL_SCHEME_RE.test(link.href) || link.href.startsWith("#")) {
    return marked.Renderer.prototype.link.call(this, link);
  }
  const { path, line } = splitPathLine(resolveLocalPath(link.href));
  const lineAttr = line ? ` data-local-line="${line}"` : "";
  return `<a href="#" class="local-path" data-local-path="${escapeHtml(path)}"${lineAttr} title="${escapeHtml(path)}">${this.parser.parseInline(link.tokens)}</a>`;
};

// A code span that looks like a file path (`/tmp/x.png`, `~/dev/y`,
// `src/main.ts:42`) is tagged as a candidate. It only becomes clickable once
// the file is confirmed to exist - see checkLocalPathCandidates - so routes
// like `/fast-start` and slugs like `owner/repo` stay plain code.
const PATH_LIKE_RE = /^(?:(?:~|\.{1,2})?\/[^\s]*[^\s/.,:]|[\w.@-]+(?:\/[\w.@-]+)+)(?::\d+(?::\d+)?)?$/;
renderer.codespan = function(codespan: Tokens.Codespan) {
  const text = codespan.text;
  if (text.includes("//") || !PATH_LIKE_RE.test(text)) {
    return marked.Renderer.prototype.codespan.call(this, codespan);
  }
  const { path, line } = splitPathLine(resolveLocalPath(text));
  const lineAttr = line ? ` data-local-line="${line}"` : "";
  return `<code data-local-path="${escapeHtml(path)}"${lineAttr}>${escapeHtml(text)}</code>`;
};

/** Split a trailing :line or :line:col off a path. */
function splitPathLine(path: string): { path: string; line?: string } {
  const m = path.match(/^(.*?):(\d+)(?::\d+)?$/);
  return m ? { path: m[1], line: m[2] } : { path };
}

marked.setOptions({
  breaks: true, // Convert \n to <br>
  gfm: true,    // GitHub Flavored Markdown
  renderer: renderer,
});

// Types
/**
 * The per-TTL split of a cache write. The flat cache_creation_input_tokens is
 * the sum and doesn't say how long the entry lives; this is the only place the
 * CLI states the TTL, so it decides whether a parked session is still warm.
 */
interface CacheCreationDetail {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
}

interface Session {
  id: string;
  name: string;
  agentType: "claude" | "claude-json" | "codex" | "aider" | "shell" | "custom";
  command: string;
  workingDir: string;
  createdAt: Date;
  isRunning: boolean;
  claudeSessionId?: string;
  hasBeenStarted?: boolean; // Tracks if this session has been started at least once
  terminal?: Terminal;
  fitAddon?: FitAddon;
  serializeAddon?: SerializeAddon;
  webglAddon?: WebglAddon;
  sortOrder: number;
  outputByteCount?: number; // Track bytes for periodic texture atlas clearing
  folderId?: string;
  envVars?: string; // JSON string of env var key-value pairs
  aiTitle?: string;   // Haiku-written one-liner of what the session is working on
  // Cache state, persisted so the list can show it without opening the session
  contextTokens?: number;   // context on the last top-level assistant turn
  cacheExpiresAt?: string;  // RFC3339; when the prompt cache goes cold
  cacheTtlSecs?: number;    // 300 or 3600, whichever the CLI asked for
  keepaliveUntil?: string;  // RFC3339; keep the cache warm until this instant
  later?: Later;            // set aside in the Later bar; undefined when it isn't
}

interface SessionData {
  id: string;
  name: string;
  agent_type: string;
  command: string;
  working_dir: string;
  created_at: string;
  claude_session_id: string | null;
  sort_order: number;
  folder_id: string | null;
  env_vars: string | null;
  context_tokens?: number | null;
  cache_expires_at?: string | null;
  cache_ttl_secs?: number | null;
  keepalive_until?: string | null;
  ai_title?: string | null;
  later?: string | null;
}

interface Folder {
  id: string;
  name: string;
  sortOrder: number;
  collapsed: boolean;
}

interface FolderData {
  id: string;
  name: string;
  sort_order: number;
  collapsed: boolean;
}

type SortOption = "custom" | "name" | "date" | "agent";

interface PtyOutput {
  session_id: string;
  data: string;
}

// One model's entry in a result event's modelUsage map
interface ModelUsageEntry {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  webSearchRequests?: number;
  costUSD?: number;
  contextWindow?: number;
}

// JSON streaming message types from Claude
interface ClaudeJsonMessage {
  type: "system" | "user" | "assistant" | "result";
  subtype?: "init" | "success" | "error" | "resumed" | "stopped" | "interrupted" | "api_retry" | "status" | "compact_boundary" | "local_command";
  // Top-level text on system messages. Slash commands arrive here wrapped as
  // <command-name>/clear</command-name>, which is the only signal that the
  // conversation was cleared - there is no compact_boundary for it.
  content?: string;
  session_id?: string;
  // JSONL line uuid (present when messages come from on-disk history;
  // may be absent on fresh stream-json envelopes from the CLI).
  uuid?: string;
  // Set on messages emitted from inside a subagent (Task tool)
  parent_tool_use_id?: string | null;
  message?: {
    id: string;
    type: string;
    role: string;
    /** Model that actually produced this turn. Present on assistant messages -
     *  the only authoritative model signal on a --resume run, which emits no init. */
    model?: string;
    /** `fallback` blocks mark a server-side refusal fallback: `from.model`
     *  declined the turn and `to.model` produced the rest of it. */
    content: Array<{ type: string; id?: string; text?: string; name?: string; input?: unknown; source?: { type: string; media_type: string; data: string; url?: string }; from?: { model: string }; to?: { model: string } }>;
    stop_reason?: string | null;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation?: CacheCreationDetail;
    };
  };
  result?: string;
  // User message images (for display in chat)
  images?: Array<{ base64Data: string; mediaType: string }>;
  is_error?: boolean;
  /** Epoch millis when the line was read off the stream. Stamped in Rust;
   *  absent on messages persisted before this existed. */
  received_at?: number;
  duration_ms?: number;
  duration_api_ms?: number;
  total_cost_usd?: number;
  total_input_tokens?: number;
  total_output_tokens?: number;
  // Init message fields
  cwd?: string;
  tools?: string[];
  model?: string;
  claude_code_version?: string;
  permissionMode?: string;
  // system/api_retry
  attempt?: number;
  max_retries?: number;
  retry_delay_ms?: number;
  error_status?: number | null;
  error?: unknown;
  // Result message fields
  num_turns?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation?: CacheCreationDetail;
  };
  // Per-model usage on result messages; cumulative within one process run
  modelUsage?: Record<string, ModelUsageEntry>;
  // Status/compaction fields
  status?: string;
  compact_metadata?: {
    trigger?: string;
    pre_tokens?: number;
  };
  isSynthetic?: boolean;
}

// Pending image attachment
interface PendingImage {
  mediaType: string;
  base64Data: string;
  previewEl?: HTMLElement;
}

// Pending pasted text block
interface PastedTextBlock {
  id: number;
  text: string;
  lineCount: number;
}

// Chat UI state for JSON sessions
interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  activeForm: string;
}

interface ChatSession {
  messagesEl: HTMLElement;
  inputEl: HTMLTextAreaElement;
  sendBtn: HTMLButtonElement;
  statusEl: HTMLElement;
  contextEl: HTMLElement; // Context percentage indicator
  containerEl: HTMLElement;
  attachmentsEl: HTMLElement; // Preview area for pending images
  todosEl: HTMLElement; // Todo panel for TodoWrite tracking
  messages: ClaudeJsonMessage[];
  todos: TodoItem[]; // Current todo list state
  isProcessing: boolean;
  inputBuffer: string; // Buffer for partial JSON lines
  pendingImages: PendingImage[]; // Images waiting to be sent
  pastedTextBlocks: PastedTextBlock[]; // Pasted text blocks (like CC)
  pasteBlockCounter: number; // Counter for paste block IDs
  cwd: string; // Working directory from init message
  model?: string; // Active model ID resolved by the CLI (from init message)
  // Streaming stats
  toolUseCount: number;
  streamingTokens: number;
  startTime: number | null;
  // Context tracking
  totalInputTokens: number; // Current context size (latest top-level API call)
  totalOutputTokens: number;
  contextWindow?: number; // Real context window reported by the CLI's modelUsage
  dirty: boolean; // Track if messages changed since last save
  // Work launched with run_in_background, keyed by the launching tool_use id.
  // Its tool_result returns immediately ("running in background..."), so nothing
  // else in the UI reflects that the work is still outstanding.
  backgroundTasks: Map<string, BackgroundTask>;
  // The activity group still accepting messages (the live tail), if any.
  activityGroup: ActivityGroup | null;
  activityGroups: ActivityGroup[];
  // "Show all activity" toggle for this session: groups render open and stay open.
  activityExpanded: boolean;
  // Oldest top-level transcript items, detached to keep the live DOM small
  // (see trimTranscript). Oldest first; "Show earlier" puts them back.
  earlierEls: HTMLElement[];
  earlierBtn: HTMLButtonElement | null;
  // Messages sent mid-turn that the CLI hasn't taken in yet, by uuid. They
  // are persisted only once delivered, so a cancelled one leaves no trace.
  queued?: Map<string, QueuedMessage>;
  // Exact breakdown from the CLI's get_context_usage, refreshed after turns
  contextUsage?: ContextUsage;
  // The CLI's guess at the next prompt (--prompt-suggestions); Tab accepts
  suggestion?: string;
  // claude.ai artifacts this session published, keyed by URL (see trackArtifacts)
  artifacts?: Map<string, ArtifactInfo>;
  // Artifact tool calls awaiting their result, by tool_use id
  artifactCalls?: Map<string, Record<string, unknown>>;
  // Artifacts published since the last card was placed: their cards go in
  // before the next readable message, so they don't split a run of tool calls
  artifactsPending?: Set<string>;
}

interface ArtifactInfo {
  url: string;
  slug?: string;
  title: string;
  seq?: number;
  read?: string;
  updatedAt?: number;
  // Seen only as a link in Claude's text, not from a publish result
  mentionedOnly?: boolean;
}

interface QueuedMessage {
  uuid: string;
  text: string;
  message: ClaudeJsonMessage;
  /** Sent from mobile web: the backend persists it, not this window */
  remote?: boolean;
}

/** Subset of the CLI's get_context_usage response that the UI reads */
interface ContextUsage {
  totalTokens: number;
  maxTokens: number;
  percentage?: number;
  autoCompactThreshold?: number;
  isAutoCompactEnabled?: boolean;
  categories?: { id?: string; name: string; tokens: number; kind?: string; isDeferred?: boolean }[];
  memoryFiles?: { path: string; type: string; tokens: number }[];
  mcpTools?: { name: string; serverName: string; tokens: number; isLoaded?: boolean }[];
  skills?: { totalSkills: number; tokens: number };
  messageBreakdown?: {
    toolCallTokens: number;
    toolResultTokens: number;
    attachmentTokens: number;
    assistantMessageTokens: number;
    userMessageTokens: number;
    toolCallsByType?: { name: string; callTokens: number; resultTokens: number }[];
  };
  fetchedAt?: number;
}

/**
 * A run of low-altitude messages - tool calls, subagent output, thinking-only
 * turns - between two things the user actually reads. Rolls up to one line
 * once something readable lands after it; the newest group stays open so the
 * live tail is always visible.
 */
interface ActivityGroup {
  el: HTMLElement;
  headerEl: HTMLElement;
  bodyEl: HTMLElement;
  open: boolean;
  // History behind a collapsed group isn't built into DOM until expanded -
  // most of a long session's nodes were tool calls nobody scrolls back to.
  pending: ClaudeJsonMessage[];
  count: number;
  toolCounts: Map<string, number>;
  subagents: Set<string>;
  edits: Set<string>;
  errors: number;
  firstAt: number | null;
  lastAt: number | null;
}

interface BackgroundTask {
  toolUseId: string;
  taskId?: string;       // the short id the result hands back
  description: string;
  startedAt: number;
  status?: string;       // set once a task-notification arrives
  summary?: string;
}

interface WindowState {
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  logical?: boolean; // geometry is in logical pixels; older files hold physical ones
  sidebar_width?: number;
  active_session_id?: string | null;
  open_session_ids?: string[];
}

interface AppSettings {
  font_size: number;
  font_family: string;
  theme: string;
  default_working_dir: string;
  default_agent_type: string;
  notifications_enabled: boolean;
  bell_notifications_enabled: boolean;
  bounce_dock_on_bell: boolean;
  read_aloud_enabled: boolean;
  renderer: "webgl" | "dom";
  remote_pin?: string | null;
  webhook_secret?: string | null;
  teams_reply_url?: string | null;
  show_active_sessions_group: boolean;
  ai_titles_enabled?: boolean;
  prompt_suggestions_enabled?: boolean;
  keep_sessions_enabled?: boolean;
  idle_compact_enabled?: boolean;
  idle_compact_min_tokens?: number;
  grid_view?: boolean;
  default_model?: string | null;
  webhook_model?: string | null;
  claude_config_dir?: string | null;
  claude_search_dirs?: string[];
}

// Recently closed session for undo functionality
interface RecentlyClosedSession {
  id: string;
  name: string;
  agentType: "claude" | "claude-json" | "codex" | "aider" | "shell" | "custom";
  command: string;
  workingDir: string;
  claudeSessionId?: string;
  closedAt: Date;
}

// State
const sessions: Map<string, Session> = new Map();
const folders: Map<string, Folder> = new Map();
// Dev builds: let test tooling (HTTP execute, MCP) inspect app state
if ((import.meta as any).env?.DEV) (window as any).__hub = { sessions, folders };
const chatSessions: Map<string, ChatSession> = new Map();
let activeSessionId: string | null = null;
let searchQuery = "";
let currentSort: SortOption = "custom";
let draggedSessionId: string | null = null;
let draggedFolderId: string | null = null;
let isDragging = false;
let dragStartY = 0;
let appSettings: AppSettings = {
  font_size: 13,
  font_family: "Menlo, Monaco, 'Courier New', monospace",
  theme: "system",
  default_working_dir: "~/dev/pplsi",
  default_agent_type: "claude",
  notifications_enabled: false,
  bell_notifications_enabled: true,
  bounce_dock_on_bell: true,
  read_aloud_enabled: false,
  renderer: "webgl",
  show_active_sessions_group: true,
  ai_titles_enabled: true,
  prompt_suggestions_enabled: true,
  keep_sessions_enabled: true,
  idle_compact_enabled: true,
  idle_compact_min_tokens: 150000,
  default_model: "claude-opus-5-6",
  webhook_model: null,
  claude_config_dir: null,
  claude_search_dirs: ["~/.claude"],
};
let sidebarResizeHandle: HTMLElement;
let sidebarEl: HTMLElement;
let isResizingSidebar = false;

// Mobile state
type MobileView = "list" | "session";
let currentMobileView: MobileView = "list";
let isMobileLayout = false;

// Grid view state - shows all active sessions as cards instead of one chat at a time
let gridViewActive = false;
const gridDismissed: Set<string> = new Set(); // Cards closed by the user for this grid session
const gridPinned: Set<string> = new Set(); // Sessions opened while in grid - stay as cards even when idle/stopped
let gridTicker: number | null = null; // 1s interval refreshing elapsed times on cards
let gridZoomedSessionId: string | null = null; // Card currently popped out as an overlay

// Render coalescing - prevents redundant re-renders when multiple state changes occur
let renderSessionListPending = false;

// Recently closed sessions (for undo close) - loaded from database
let recentlyClosed: RecentlyClosedSession[] = [];

// Agent commands
const AGENT_COMMANDS: Record<string, string> = {
  claude: "claude --dangerously-skip-permissions",
  "claude-json": "claude --print --verbose --input-format stream-json --output-format stream-json --dangerously-skip-permissions",
  codex: "codex --full-auto",
  aider: "aider",
  shell: "$SHELL",
  custom: "",
};

// Parse "KEY=value" lines into JSON string, or return undefined if empty
function envVarsToJson(text: string): string | undefined {
  const lines = text.split("\n").filter(l => l.trim() && l.includes("="));
  if (lines.length === 0) return undefined;
  const obj: Record<string, string> = {};
  for (const line of lines) {
    const idx = line.indexOf("=");
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key) obj[key] = value;
  }
  return JSON.stringify(obj);
}

// Convert JSON env vars string to "KEY=value" lines for the textarea
function envVarsToText(json: string | undefined): string {
  if (!json) return "";
  try {
    const obj = JSON.parse(json) as Record<string, string>;
    return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join("\n");
  } catch {
    return "";
  }
}

// Apply default model to a claude command if configured
function applyDefaultModel(command: string): string {
  if (!appSettings.default_model) return command;
  // Only apply to claude commands, and only if no --model flag already present
  if (!command.includes("claude ") || command.includes("--model ")) return command;
  // Quote the model ID to prevent shell glob interpretation (e.g. [1m] suffix)
  return command.replace("claude ", `claude --model '${appSettings.default_model}' `);
}

// Default working directory
const DEFAULT_WORKING_DIR = "~/dev/pplsi";

// Read-aloud state (per session)
interface ReadAloudState {
  textBuffer: string;
  lastOutputTime: number;
  silenceTimer: number | null;
  isSpeaking: boolean;
}
const readAloudState: Map<string, ReadAloudState> = new Map();

// Activity tracking (per session) - tracks if session is actively outputting
interface ActivityState {
  lastOutputTime: number;
  lastInputTime: number;  // Track input to filter out echo
  isActive: boolean;
}
const activityState: Map<string, ActivityState> = new Map();

// Silence threshold for read-aloud (ms) - wait this long after output stops before speaking
const READ_ALOUD_SILENCE_THRESHOLD = 1500;

// Track sessions with detected errors (to avoid repeated notifications)
const sessionErrorsDetected: Set<string> = new Set();

// Activity threshold (ms) - consider session "active" if output within this window
const ACTIVITY_THRESHOLD = 1000;

// Echo filter (ms) - ignore output that comes shortly after input (likely echo)
const ECHO_FILTER_MS = 150;

/**
 * Strip ANSI escape codes from text for TTS.
 */
function stripAnsi(text: string): string {
  // Remove ANSI escape sequences
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    // Remove other control characters
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    // Normalize whitespace
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

/**
 * Speak text using Web Speech API.
 */
function speakText(text: string): void {
  if (!text.trim()) return;

  // Cancel any ongoing speech
  speechSynthesis.cancel();

  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 1.0;
  utterance.pitch = 1.0;

  speechSynthesis.speak(utterance);
}

/**
 * Process new output for read-aloud functionality.
 */
function processReadAloudOutput(sessionId: string, rawData: string): void {
  if (!appSettings.read_aloud_enabled) return;

  let state = readAloudState.get(sessionId);
  if (!state) {
    state = {
      textBuffer: "",
      lastOutputTime: 0,
      silenceTimer: null,
      isSpeaking: false,
    };
    readAloudState.set(sessionId, state);
  }

  // Strip ANSI codes and add to buffer
  const cleanText = stripAnsi(rawData);
  state.textBuffer += cleanText;
  state.lastOutputTime = Date.now();

  // Clear existing silence timer
  if (state.silenceTimer) {
    clearTimeout(state.silenceTimer);
  }

  // Set new silence timer - when silence is detected, speak the buffer
  state.silenceTimer = window.setTimeout(() => {
    if (state && state.textBuffer.trim()) {
      speakText(state.textBuffer.trim());
      state.textBuffer = "";
    }
  }, READ_ALOUD_SILENCE_THRESHOLD);
}

/**
 * Update activity state for a session (called on output).
 */
function updateActivityState(sessionId: string): void {
  let state = activityState.get(sessionId);
  if (!state) {
    state = { lastOutputTime: 0, lastInputTime: 0, isActive: false };
    activityState.set(sessionId, state);
  }

  const now = Date.now();

  // Filter out echo: if output comes shortly after input, it's likely echo
  if (now - state.lastInputTime < ECHO_FILTER_MS) {
    return; // Ignore this output, it's probably echo
  }

  const wasActive = state.isActive;
  state.lastOutputTime = now;
  state.isActive = true;

  // Update UI if state changed
  if (!wasActive) {
    updateSessionActivityIndicator(sessionId, true);
  }

  // Schedule activity check
  setTimeout(() => {
    const currentState = activityState.get(sessionId);
    if (currentState && Date.now() - currentState.lastOutputTime >= ACTIVITY_THRESHOLD) {
      currentState.isActive = false;
      updateSessionActivityIndicator(sessionId, false);
    }
  }, ACTIVITY_THRESHOLD + 50);
}

/**
 * Record that input was sent to a session (for echo filtering).
 */
function recordSessionInput(sessionId: string): void {
  let state = activityState.get(sessionId);
  if (!state) {
    state = { lastOutputTime: 0, lastInputTime: 0, isActive: false };
    activityState.set(sessionId, state);
  }
  state.lastInputTime = Date.now();
}

/**
 * Update the activity indicator in the session list.
 * For JSON sessions, also updates the status dot to show processing state.
 */
function updateSessionActivityIndicator(sessionId: string, isActive: boolean): void {
  if (gridViewActive) updateGridCardStatus(sessionId);
  if (sessions.get(sessionId)?.later) renderLaterBar();
  const sessionItem = document.querySelector(`.session-item[data-session-id="${sessionId}"]`);
  if (sessionItem) {
    if (isActive) {
      sessionItem.classList.add("session-active");
    } else {
      sessionItem.classList.remove("session-active");
    }

    // For JSON sessions, update the status dot to show processing state
    const session = sessions.get(sessionId);
    const chatSession = chatSessions.get(sessionId);
    if (session && isJsonAgent(session.agentType)) {
      const statusEl = sessionItem.querySelector(".status");
      if (statusEl) {
        statusEl.classList.remove("running", "processing");
        if (chatSession?.isProcessing) {
          statusEl.classList.add("processing");
        } else if (session.isRunning) {
          statusEl.classList.add("running");
        }
      }
    }
  }
}

/**
 * Re-mark a session as processing when stream activity arrives while it's
 * flagged idle. Turns aren't only started by the user: background Task
 * agents re-invoke the model via task notifications (and hooks/auto-compact
 * can too), each preceded by a genuine `result` event that flips
 * isProcessing off — so without this the sidebar dot sits solid while
 * messages stream by.
 */
function markSessionProcessingFromStream(sessionId: string, chatSession: ChatSession, message: ClaudeJsonMessage): void {
  if (chatSession.isProcessing) return;

  const isWork =
    message.type === "assistant" ||
    message.type === "user" ||
    (message.type === "system" &&
      ["task_started", "task_progress", "task_updated", "task_notification"].includes(message.subtype as string));
  if (!isWork) return;

  chatSession.isProcessing = true;
  chatSession.startTime = chatSession.startTime ?? Date.now();
  updateSessionActivityIndicator(sessionId, true);
  const thinkingEl = chatSession.containerEl.querySelector(".chat-thinking") as HTMLElement;
  if (thinkingEl) thinkingEl.style.display = "flex";
  chatSession.statusEl.textContent = "Working...";
  chatSession.statusEl.className = "chat-status";
}

// Buffer for accumulating output to detect multi-line error messages
const errorDetectionBuffer: Map<string, string> = new Map();

/**
 * Detect Claude session errors like "No conversation found".
 * This can happen when:
 * - The session was created but never used
 * - Claude Code internally reset/moved the session
 * - The session data was cleaned up
 *
 * When detected, automatically reset and restart with a fresh session.
 */
function detectClaudeSessionError(sessionId: string, data: string): void {
  const session = sessions.get(sessionId);
  if (!session || (session.agentType !== "claude" && session.agentType !== "claude-json")) return;

  // Accumulate output for error detection (keep last 500 chars)
  const currentBuffer = errorDetectionBuffer.get(sessionId) || "";
  const newBuffer = (currentBuffer + data).slice(-500);
  errorDetectionBuffer.set(sessionId, newBuffer);

  // Check for session-not-found or auth errors that indicate resume failure
  if (!sessionErrorsDetected.has(sessionId)) {
    if (newBuffer.includes("No conversation found with session ID:")) {
      sessionErrorsDetected.add(sessionId);
      if (session.agentType === "claude") {
        session.terminal?.write("\r\n\x1b[33m[Session not found - starting fresh...]\x1b[0m\r\n");
      } else {
        addChatMessage(sessionId, { type: "system", result: "Session not found in current config — starting fresh..." });
      }
      autoRecoverClaudeSession(sessionId);
    } else if (newBuffer.includes("Not logged in")) {
      sessionErrorsDetected.add(sessionId);
      if (session.agentType === "claude") {
        session.terminal?.write("\r\n\x1b[33m[Auth error with current config - starting fresh...]\x1b[0m\r\n");
      } else {
        addChatMessage(sessionId, { type: "system", result: "Auth error with current config — starting fresh..." });
      }
      autoRecoverClaudeSession(sessionId);
    }
  }
}

/**
 * Automatically recover from a Claude session error by resetting and restarting.
 */
async function autoRecoverClaudeSession(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session || (session.agentType !== "claude" && session.agentType !== "claude-json")) return;

  // Generate new Claude session ID
  session.claudeSessionId = crypto.randomUUID();
  session.hasBeenStarted = false;

  // Clear error detection state
  sessionErrorsDetected.delete(sessionId);
  errorDetectionBuffer.delete(sessionId);

  // Save to database
  await saveSessionToDb(session);

  // Kill the process if still running (for JSON sessions, stderr error may arrive before exit)
  if (session.isRunning) {
    try {
      if (session.agentType === "claude-json") {
        await killJsonProcessIntentionally(sessionId);
      } else {
        await invoke("kill_pty", { sessionId });
      }
    } catch {
      // May already be dead
    }
  }

  // Wait a moment for the failed process to exit, then restart
  setTimeout(async () => {
    if (!session.isRunning) {
      if (session.agentType === "claude") {
        session.terminal?.write("\x1b[32m[Restarting with new session...]\x1b[0m\r\n\r\n");
      }
      await startSessionProcess(session);
    }
  }, 500);
}

/**
 * Reset a Claude session ID to start fresh.
 * Kills the running process first if needed.
 */
async function resetClaudeSessionId(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session) return;

  // Only for Claude sessions
  if (session.agentType !== "claude" && session.agentType !== "claude-json") return;

  // Kill the current process if running
  if (session.isRunning) {
    await killJsonProcessIntentionally(sessionId);
    session.isRunning = false;
  }

  // Generate new Claude session ID
  const oldSessionId = session.claudeSessionId;
  session.claudeSessionId = crypto.randomUUID();
  session.hasBeenStarted = false;

  // Clear error detection state
  sessionErrorsDetected.delete(sessionId);
  errorDetectionBuffer.delete(sessionId);

  // Reset token tracking for context indicator
  const chatSession = chatSessions.get(sessionId);
  if (chatSession) {
    chatSession.totalInputTokens = 0;
    chatSession.totalOutputTokens = 0;
    updateContextIndicator(chatSession);

    // Update status
    chatSession.statusEl.textContent = "Context reset - ready";
    chatSession.statusEl.className = "chat-status";

    // Add visual indicator
    addChatMessage(sessionId, {
      type: "system",
      subtype: "stopped",
      result: contextResetNotice(oldSessionId, session.claudeSessionId),
    });
  }

  // This path was missing the cache-state clear the /reset command does, so a
  // reset from here left the sidebar chip advertising the pre-reset size.
  await clearSessionCacheState(session);

  // Save to database
  await saveSessionToDb(session);

  // Update UI
  renderSessionList();
  updateStartBanner();

  // For terminal-based Claude sessions
  session.terminal?.write("\r\n\x1b[32m[Session ID reset - ready to start fresh]\x1b[0m\r\n");
}

/**
 * Calculate PTY dimensions with a buffer zone.
 * WKWebView has rendering bugs when escape sequences target exact terminal edges.
 * Testing with Safari showed it's primarily a WIDTH issue - output formatted for
 * wider terminals causes artifacts, narrower is fine.
 */
function getPtyDimensions(terminalCols: number, terminalRows: number): { cols: number; rows: number } {
  return {
    cols: Math.max(40, terminalCols - 2),
    rows: terminalRows,  // No row reduction needed - it's a width issue
  };
}

// DOM Elements
let activeSessionsEl: HTMLElement;
let sessionListEl: HTMLElement;
let terminalContainerEl: HTMLElement;
let chatContainerEl: HTMLElement;
let gridContainerEl: HTMLElement;
let gridToggleBtn: HTMLButtonElement;
let emptyStateEl: HTMLElement;
let newSessionModal: HTMLElement;
let sessionNameInput: HTMLInputElement;
let agentTypeSelect: HTMLSelectElement;
let customCommandInput: HTMLInputElement;
let customCommandGroup: HTMLElement;
let workingDirInput: HTMLInputElement;
let envVarsInput: HTMLTextAreaElement;
let sessionSearchInput: HTMLInputElement;
let sortSelect: HTMLSelectElement;
let settingsModal: HTMLElement;
let aboutModal: HTMLElement;
let settingsFontSizeInput: HTMLInputElement;
let settingsFontFamilySelect: HTMLSelectElement;
let settingsThemeSelect: HTMLSelectElement;
let settingsDefaultWorkingDirInput: HTMLInputElement;
let settingsDefaultAgentSelect: HTMLSelectElement;
let settingsDefaultModelSelect: HTMLSelectElement;
let settingsWebhookModelSelect: HTMLSelectElement;
let settingsNotificationsCheckbox: HTMLInputElement;
let settingsBellNotificationsCheckbox: HTMLInputElement;
let settingsBounceDockCheckbox: HTMLInputElement;
let settingsReadAloudCheckbox: HTMLInputElement;
let settingsActiveSessionsGroupCheckbox: HTMLInputElement;
let settingsAiTitlesCheckbox: HTMLInputElement;
let settingsPromptSuggestionsCheckbox: HTMLInputElement;
let settingsKeepSessionsCheckbox: HTMLInputElement;
let settingsRendererSelect: HTMLSelectElement;
let settingsRemotePinInput: HTMLInputElement;
let settingsWebhookSecretInput: HTMLInputElement;
let settingsTeamsReplyUrlInput: HTMLInputElement;

// Initialize app
document.addEventListener("DOMContentLoaded", async () => {
  // Get DOM elements
  activeSessionsEl = document.getElementById("active-sessions")!;
  sessionListEl = document.getElementById("session-list")!;
  terminalContainerEl = document.getElementById("terminal-container")!;
  chatContainerEl = document.getElementById("chat-container")!;
  gridContainerEl = document.getElementById("grid-container")!;
  // Window, sidebar and Later bar changes all resize the pane
  new ResizeObserver(() => layoutGrid()).observe(gridContainerEl);
  gridToggleBtn = document.getElementById("grid-toggle-btn") as HTMLButtonElement;
  gridToggleBtn.addEventListener("click", () => setGridView(!gridViewActive));
  // Clicking the dimmed backdrop closes a zoomed card
  gridContainerEl.addEventListener("click", (e) => {
    if (gridZoomedSessionId && e.target === gridContainerEl) unzoomGridCard();
  });
  emptyStateEl = document.getElementById("empty-state")!;
  newSessionModal = document.getElementById("new-session-modal")!;
  sessionNameInput = document.getElementById("session-name") as HTMLInputElement;
  agentTypeSelect = document.getElementById("agent-type") as HTMLSelectElement;
  customCommandInput = document.getElementById("custom-command") as HTMLInputElement;
  customCommandGroup = document.getElementById("custom-command-group")!;
  workingDirInput = document.getElementById("working-dir") as HTMLInputElement;
  envVarsInput = document.getElementById("env-vars") as HTMLTextAreaElement;
  sessionSearchInput = document.getElementById("session-search") as HTMLInputElement;
  sortSelect = document.getElementById("sort-select") as HTMLSelectElement;
  sidebarEl = document.getElementById("sidebar")!;
  sidebarResizeHandle = document.getElementById("sidebar-resize-handle")!;
  settingsModal = document.getElementById("settings-modal")!;
  aboutModal = document.getElementById("about-modal")!;
  settingsFontSizeInput = document.getElementById("settings-font-size") as HTMLInputElement;
  settingsFontFamilySelect = document.getElementById("settings-font-family") as HTMLSelectElement;
  settingsThemeSelect = document.getElementById("settings-theme") as HTMLSelectElement;
  settingsDefaultWorkingDirInput = document.getElementById("settings-default-working-dir") as HTMLInputElement;
  settingsDefaultAgentSelect = document.getElementById("settings-default-agent") as HTMLSelectElement;
  settingsDefaultModelSelect = document.getElementById("settings-default-model") as HTMLSelectElement;
  settingsWebhookModelSelect = document.getElementById("settings-webhook-model") as HTMLSelectElement;
  settingsNotificationsCheckbox = document.getElementById("settings-notifications") as HTMLInputElement;
  settingsBellNotificationsCheckbox = document.getElementById("settings-bell-notifications") as HTMLInputElement;
  settingsBounceDockCheckbox = document.getElementById("settings-bounce-dock") as HTMLInputElement;
  settingsReadAloudCheckbox = document.getElementById("settings-read-aloud") as HTMLInputElement;
  settingsActiveSessionsGroupCheckbox = document.getElementById("settings-active-sessions-group") as HTMLInputElement;
  settingsAiTitlesCheckbox = document.getElementById("settings-ai-titles") as HTMLInputElement;
  settingsPromptSuggestionsCheckbox = document.getElementById("settings-prompt-suggestions") as HTMLInputElement;
  settingsKeepSessionsCheckbox = document.getElementById("settings-keep-sessions") as HTMLInputElement;
  settingsRendererSelect = document.getElementById("settings-renderer") as HTMLSelectElement;
  settingsRemotePinInput = document.getElementById("settings-remote-pin") as HTMLInputElement;
  settingsWebhookSecretInput = document.getElementById("settings-webhook-secret") as HTMLInputElement;
  settingsTeamsReplyUrlInput = document.getElementById("settings-teams-reply-url") as HTMLInputElement;

  if (isPopout) document.body.classList.add("popout");
  else initLaterBar();

  // Load window state and app settings. A pop-out has its own geometry,
  // managed in enterPopoutMode(); applying the main window's here would
  // stack it exactly on top.
  if (!isPopout) await loadWindowState();
  await loadAppSettings();

  // Restore grid view if it was active last time (desktop only). A pop-out
  // shows one session and never the grid - in grid mode it would collect a
  // card for every running session, which is exactly what popping out is
  // meant to avoid.
  if (appSettings.grid_view && !isPopout && !checkMobileLayout()) {
    setGridView(true, false);
  }

  // Set up sidebar resize
  setupSidebarResize();

  // Mobile layout initialization
  isMobileLayout = checkMobileLayout();
  window.addEventListener("resize", updateMobileLayout);
  initMobileMenuInfo();
  initScheduleUI();

  // Mobile header event listeners
  document.getElementById("mobile-back-btn")?.addEventListener("click", navigateBackToList);
  document.getElementById("mobile-menu-btn")?.addEventListener("click", toggleMobileMenu);
  document.getElementById("mobile-settings-btn")?.addEventListener("click", () => {
    hideMobileMenu();
    showSettingsModal();
  });
  document.getElementById("mobile-logout-btn")?.addEventListener("click", () => {
    hideMobileMenu();
    window.location.reload();
  });

  // Close mobile menu when clicking outside
  document.addEventListener("click", (e) => {
    const menu = document.getElementById("mobile-user-menu");
    const menuBtn = document.getElementById("mobile-menu-btn");
    if (menu?.classList.contains("visible") &&
        !menu.contains(e.target as Node) &&
        !menuBtn?.contains(e.target as Node)) {
      hideMobileMenu();
    }
  });

  // Handle code block copy buttons (delegated)
  document.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    if (target.classList.contains("code-copy-btn")) {
      const wrapper = target.closest(".code-block-wrapper");
      const codeEl = wrapper?.querySelector("pre code") || wrapper?.querySelector("pre");
      if (codeEl) {
        try {
          await navigator.clipboard.writeText(codeEl.textContent || "");
          target.textContent = "Copied!";
          target.classList.add("copied");
          setTimeout(() => {
            target.textContent = "Copy";
            target.classList.remove("copied");
          }, 2000);
        } catch (err) {
          console.error("Failed to copy:", err);
        }
      }
    }
  });

  // Initial mobile view state
  if (isMobileLayout) {
    setMobileView("list");
  }

  // Set up search and sort event listeners
  sessionSearchInput.addEventListener("input", () => {
    searchQuery = sessionSearchInput.value.toLowerCase();
    renderSessionList();
    scheduleContentSearch(sessionSearchInput.value);
    // Any new typing dismisses the back pill — the user is starting a
    // new search, not returning to an old one.
    hideSearchBackPill();
    // Show/hide the inline clear button based on whether there's text.
    const clearBtn = document.getElementById("session-search-clear");
    if (clearBtn) clearBtn.hidden = sessionSearchInput.value.length === 0;
  });

  // Inline X button on the search input — same effect as Esc / clearing manually.
  document.getElementById("session-search-clear")?.addEventListener("click", () => {
    sessionSearchInput.value = "";
    sessionSearchInput.dispatchEvent(new Event("input", { bubbles: true }));
    sessionSearchInput.focus();
  });
  // Refocusing the search input means the user is heading back to look
  // at results; the explicit pill is no longer needed.
  sessionSearchInput.addEventListener("focus", () => hideSearchBackPill());

  // Wire the back pill: re-render the overlay from the cached snapshot.
  document.getElementById("search-back-pill")?.addEventListener("click", () => {
    reopenSearchOverlayFromSnapshot();
  });

  // Esc inside the search box clears the query and hides the overlay,
  // restoring whatever session was active underneath.
  sessionSearchInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (sessionSearchInput.value) {
        sessionSearchInput.value = "";
        sessionSearchInput.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        sessionSearchInput.blur();
      }
    }
  });

  sortSelect.addEventListener("change", () => {
    currentSort = sortSelect.value as SortOption;
    // Update session list class for drag handle visibility
    if (currentSort === "custom") {
      sessionListEl.classList.remove("session-list-sorted");
    } else {
      sessionListEl.classList.add("session-list-sorted");
    }
    renderSessionList();
  });

  // Set up event listeners - direct session creation
  document.getElementById("new-session-btn")!.addEventListener("click", createQuickSession);
  document.getElementById("empty-new-session-btn")!.addEventListener("click", createQuickSession);
  document.getElementById("modal-cancel")!.addEventListener("click", hideNewSessionModal);
  document.getElementById("modal-create")!.addEventListener("click", saveSessionFromModal);

  // Dropdown menu for creating sessions with different agents
  const dropdownBtn = document.getElementById("new-session-dropdown-btn")!;
  const dropdownMenu = document.getElementById("new-session-menu")!;

  dropdownBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    dropdownMenu.classList.toggle("visible");
  });

  // Handle dropdown menu item clicks
  dropdownMenu.querySelectorAll("button[data-agent]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      dropdownMenu.classList.remove("visible");
      const agentType = (btn as HTMLElement).dataset.agent as Session["agentType"];
      if (!agentType) return; // Safety check
      if (agentType === "custom") {
        // Show modal for custom command
        showNewSessionModal("custom");
      } else {
        // Quick create with selected agent
        await createQuickSessionWithAgent(agentType);
      }
    });
  });

  // Handle "Claude in Directory" button - opens modal focused on directory input
  document.getElementById("open-claude-in-dir")?.addEventListener("click", (e) => {
    e.stopPropagation();
    dropdownMenu.classList.remove("visible");

    // Show the new session modal with claude-json pre-selected, focused on working dir
    showNewSessionModal("claude-json", { workingDir: "~/dev/", focusWorkingDir: true });
  });

  // Handle "New Folder" button
  document.getElementById("create-folder-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    dropdownMenu.classList.remove("visible");
    createFolder();
  });

  // Close dropdowns when clicking outside
  document.addEventListener("click", () => {
    dropdownMenu.classList.remove("visible");
  });

  // Enter key to save in session modal
  sessionNameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveSessionFromModal();
    }
  });

  // Agent type change handler
  agentTypeSelect.addEventListener("change", () => {
    customCommandGroup.style.display = agentTypeSelect.value === "custom" ? "block" : "none";
  });

  // Close modal on backdrop click
  newSessionModal.addEventListener("click", (e) => {
    if (e.target === newSessionModal) hideNewSessionModal();
  });

  // Settings modal event listeners
  document.getElementById("settings-cancel")!.addEventListener("click", hideSettingsModal);
  document.getElementById("settings-save")!.addEventListener("click", saveSettings);
  document.getElementById("settings-check-update")!.addEventListener("click", checkForUpdates);
  document.getElementById("settings-rebuild-index")!.addEventListener("click", rebuildSearchIndex);
  document.getElementById("settings-import-orphans")!.addEventListener("click", importOrphanJsonls);
  void subscribeToSearchProgress();
  settingsModal.addEventListener("click", (e) => {
    if (e.target === settingsModal) hideSettingsModal();
  });

  // About modal event listeners
  document.getElementById("about-close")!.addEventListener("click", hideAboutModal);
  aboutModal.addEventListener("click", (e) => {
    if (e.target === aboutModal) hideAboutModal();
  });

  // Diff modal event listeners
  const diffModal = document.getElementById("diff-modal")!;
  document.getElementById("diff-modal-close")!.addEventListener("click", hideDiffModal);
  diffModal.addEventListener("click", (e) => {
    if (e.target === diffModal) hideDiffModal();
  });

  // Plan modal event listeners
  const planModal = document.getElementById("plan-modal")!;
  document.getElementById("plan-modal-close")!.addEventListener("click", hidePlanModal);
  planModal.addEventListener("click", (e) => {
    if (e.target === planModal) hidePlanModal();
  });

  setupLinkHandling();
  setupLocalPaths();

  // Keepalive pings and idle compaction run in the backend (`sweep_caches`):
  // macOS stops this webview's timers while its window can't be seen, which is
  // exactly when sessions sit idle. It reports what it did as "cache-sweep".

  // Event delegation for diff expand buttons and clickable paths (dynamically added)
  // Use chat-container since chat-messages elements are created dynamically per session
  document.getElementById("chat-container")!.addEventListener("click", (e) => {
    // Handle image click - open in lightbox
    const clickedImg = (e.target as HTMLElement).closest(".user-image, .chat-image img") as HTMLImageElement;
    if (clickedImg && clickedImg.tagName === "IMG" && clickedImg.src) {
      e.preventDefault();
      showImageLightbox(clickedImg.src);
      return;
    }

    // Handle diff expand buttons
    const btn = (e.target as HTMLElement).closest(".diff-expand-btn") as HTMLButtonElement;
    if (btn) {
      const path = btn.dataset.path || "";
      const oldB64 = btn.dataset.old || "";
      const newB64 = btn.dataset.new || "";
      // Decode from base64
      const oldContent = decodeURIComponent(escape(atob(oldB64)));
      const newContent = decodeURIComponent(escape(atob(newB64)));
      showDiffModal(path, oldContent, newContent);
      return;
    }

    // Link handling lives on document, not here - see setupLinkHandling()

    // Handle AskUserQuestion option clicks
    const askOption = (e.target as HTMLElement).closest(".ask-option") as HTMLButtonElement;
    if (askOption) {
      e.preventDefault();
      handleAskOptionClick(askOption);
      return;
    }

    // Handle AskUserQuestion submit button
    const askSubmit = (e.target as HTMLElement).closest(".ask-submit") as HTMLButtonElement;
    if (askSubmit && !askSubmit.disabled) {
      e.preventDefault();
      handleAskSubmit(askSubmit);
      return;
    }

    // Handle plan expand button
    const planExpandBtn = (e.target as HTMLElement).closest(".plan-expand-btn") as HTMLButtonElement;
    if (planExpandBtn) {
      e.preventDefault();
      const planContainer = planExpandBtn.closest(".exit-plan-mode");
      const planContent = planContainer?.querySelector(".plan-content.loaded");
      if (planContent) {
        showPlanModal(planContent.innerHTML);
      }
      return;
    }

    // Handle plan approve button
    const planApproveBtn = (e.target as HTMLElement).closest(".plan-approve-btn") as HTMLButtonElement;
    if (planApproveBtn && !planApproveBtn.disabled) {
      e.preventDefault();
      handlePlanApprove(planApproveBtn);
      return;
    }

    // Handle plan request changes button
    const planChangesBtn = (e.target as HTMLElement).closest(".plan-changes-btn") as HTMLButtonElement;
    if (planChangesBtn && !planChangesBtn.disabled) {
      e.preventDefault();
      const container = planChangesBtn.closest(".exit-plan-mode") as HTMLElement;
      if (container) {
        const inputArea = container.querySelector(".plan-changes-input") as HTMLElement;
        if (inputArea) {
          inputArea.style.display = "block";
          const textarea = inputArea.querySelector(".plan-changes-text") as HTMLTextAreaElement;
          if (textarea) textarea.focus();
        }
      }
      return;
    }

    // Handle plan changes submit button
    const planChangesSubmit = (e.target as HTMLElement).closest(".plan-changes-submit") as HTMLButtonElement;
    if (planChangesSubmit && !planChangesSubmit.disabled) {
      e.preventDefault();
      handlePlanChangesSubmit(planChangesSubmit);
      return;
    }
  });

  // Claude sessions modal event listeners
  const claudeSessionsModalEl = document.getElementById("claude-sessions-modal")!;
  document.getElementById("claude-sessions-cancel")!.addEventListener("click", hideClaudeSessionsModal);
  claudeSessionsModalEl.addEventListener("click", (e) => {
    if (e.target === claudeSessionsModalEl) hideClaudeSessionsModal();
  });

  // Start session banner click handler
  document.getElementById("start-session-banner")!.addEventListener("click", async () => {
    if (activeSessionId) {
      const session = sessions.get(activeSessionId);
      if (session && !session.isRunning) {
        await startSessionProcess(session);
      }
    }
  });

  // Listen for menu events from Rust
  // Rust names the window the menu action is for (the focused one)
  await listen<{ id: string; window: string }>("menu-event", (event) => {
    if (event.payload.window !== windowLabel) return;
    handleMenuEvent(event.payload.id);
  });

  // A message typed in another window of this app: render it here too. It was
  // persisted where it was born.
  await listen<{ sessionId: string; message: ClaudeJsonMessage; from: string }>("hub-local-message", (event) => {
    const { sessionId, message, from } = event.payload;
    if (from === windowLabel) return;
    if (!chatSessions.has(sessionId)) return;
    addChatMessage(sessionId, message, false);
    const cs = chatSessions.get(sessionId)!;
    if (message.type === "user") {
      cs.isProcessing = true;
      cs.dirty = true;
      updateSessionActivityIndicator(sessionId, true);
      renderSessionList();
    }
  });

  // Session renamed/edited in another window
  await listen<{ id: string; name: string; from: string }>("hub-session-saved", async (event) => {
    const { id, name, from } = event.payload;
    if (from === windowLabel) return;
    const session = sessions.get(id);
    if (session && session.name !== name) {
      session.name = name;
      renderSessionList();
    }
    if (isPopout && id === popoutSessionId) await refreshPopoutTitle();
  });

  // Set aside or brought back in another window
  await listen<{ id: string; later: Later | null; from: string }>("hub-session-later", async (event) => {
    const { id, later, from } = event.payload;
    if (from !== windowLabel) applyLater(id, later ?? undefined);
    if (later && isPopout && id === popoutSessionId) await getCurrentWindow().close();
  });

  // Session closed in the main window: a pop-out showing it has nothing left to show
  await listen<{ id: string }>("hub-session-closed", async (event) => {
    if (isPopout && event.payload.id === popoutSessionId) await getCurrentWindow().close();
  });

  // The user closed a pop-out window (Rust forwards this to main only)
  await listen<string>("popout-closed", (event) => {
    if (isPopout) return;
    poppedOutSessions.delete(event.payload);
    renderSessionList();
    // Back into the grid if it's running or pinned there
    syncGridCards();
  });

  // Haiku wrote (or rewrote) a session's subtitle
  await listen<{ session_id: string; title: string }>("session-title-updated", async (event) => {
    const session = sessions.get(event.payload.session_id);
    if (!session) return;
    session.aiTitle = event.payload.title;
    renderSessionList();
    refreshSessionTitles();
    if (isPopout && session.id === popoutSessionId) await refreshPopoutTitle();
  });

  // Listen for PTY events
  // Batch terminal writes using requestAnimationFrame to avoid overwhelming WKWebView
  // This collects all output within a frame and writes it in one batch
  const pendingWrites: Map<string, string> = new Map();
  let writeFrameScheduled = false;

  const flushPendingWrites = () => {
    writeFrameScheduled = false;
    for (const [sessionId, data] of pendingWrites) {
      const session = sessions.get(sessionId);
      if (session?.terminal) {
        session.terminal.write(data);
      }
    }
    pendingWrites.clear();
  };

  await listen<PtyOutput>("pty-output", (event) => {
    const sessionId = event.payload.session_id;
    const data = event.payload.data;
    const currentData = pendingWrites.get(sessionId) || "";
    pendingWrites.set(sessionId, currentData + data);

    // Update activity state (for spinner indicator)
    updateActivityState(sessionId);

    // Process for read-aloud if enabled
    processReadAloudOutput(sessionId, data);

    // Detect Claude session errors
    detectClaudeSessionError(sessionId, data);

    if (!writeFrameScheduled) {
      writeFrameScheduled = true;
      nextFrame(flushPendingWrites);
    }
  });

  await listen<PtyOutput>("pty-exit", async (event) => {
    const session = sessions.get(event.payload.session_id);
    if (session) {
      session.isRunning = false;
      session.terminal?.write("\r\n\x1b[33m[Process exited]\x1b[0m\r\n");

      // Save terminal buffer when process exits
      await saveTerminalBuffer(session);

      renderSessionList();
      updateStartBanner();

      // Send notification if enabled and window is not focused
      if (appSettings.notifications_enabled) {
        try {
          const win = getCurrentWindow();
          const isFocused = await win.isFocused();
          if (!isFocused) {
            await showNotification(
              "Process Completed",
              `Session "${session.name}" has exited`
            );
          }
        } catch (err) {
          console.error("Failed to check focus or send notification:", err);
        }
      }
    }
  });

  // Listen for Claude session ID detection (for PTY/terminal sessions)
  // The backend scans ~/.claude/projects/ after starting Claude to find the actual session ID
  // The CLI took in a message we sent ("started"; "completed" if it skipped
  // straight there). Mid-turn that happens at the next tool-call boundary.
  await listen<{ session_id: string; command_uuid: string | null; state: string | null }>("json-command-lifecycle", (event) => {
    const { session_id, command_uuid, state } = event.payload;
    if (command_uuid && state) handleCommandLifecycle(session_id, command_uuid, state);
  });
  await listen<{ session_id: string; response: ControlResponse | null }>("json-control-response", (event) => {
    handleControlResponse(event.payload.response);
  });
  await listen<{ session_id: string; suggestion: string | null }>("json-prompt-suggestion", (event) => {
    if (event.payload.suggestion) showPromptSuggestion(event.payload.session_id, event.payload.suggestion);
  });

  await listen<{ session_id: string; claude_session_id: string }>("claude-session-detected", async (event) => {
    const { session_id, claude_session_id } = event.payload;
    const session = sessions.get(session_id);
    if (session && session.agentType === "claude") {
      session.claudeSessionId = claude_session_id;
      session.hasBeenStarted = true;
      // DB is already updated by backend, but we keep the local state in sync
    }
  });

  // JSON process event listeners (for claude-json sessions)
  // NEW: Pre-parsed messages from Rust - no JSON parsing needed in JS
  const messageBuffer: Map<string, ClaudeJsonMessage[]> = new Map();
  let messageFlushScheduled = false;

  function flushMessageBuffer() {
    messageFlushScheduled = false;
    for (const [sessionId, messages] of messageBuffer) {
      const cs = chatSessions.get(sessionId);
      for (const message of messages) {
        // Typed on mobile web mid-turn: queued in the CLI like one typed here
        // (the CLI's own stdout lines all carry received_at; mobile's echo
        // doesn't, until addChatMessage stamps it - so look first)
        const remoteQueued = !!cs && message.type === "user" && !!message.uuid && message.received_at === undefined
          && cs.isProcessing && typeof message.message?.content === "string";
        addChatMessage(sessionId, message, false);
        if (cs && remoteQueued && message.uuid && typeof message.message?.content === "string") {
          const text = message.message.content;
          if (!cs.queued) cs.queued = new Map();
          cs.queued.set(message.uuid, { uuid: message.uuid, text, message, remote: true });
          markUserMessageQueued(cs, message.uuid);
          renderQueue(sessionId);
        }
        if (cs) {
          // Background-initiated turns (task notifications etc.) must re-light
          // the activity indicator even though the user didn't send anything
          markSessionProcessingFromStream(sessionId, cs, message);
          // Track live context size from assistant events / compact boundaries
          updateContextFromMessage(sessionId, cs, message);
          trackBackgroundTasks(cs, message);
          updateBackgroundIndicator(cs);
        }
        if (cs && message.type === "system" && message.subtype === "api_retry") {
          showApiRetryStatus(cs, message);
        }
        // Handle result message completion
        handleResultMessage(sessionId, message);
      }
      if (gridViewActive) updateGridCardStatus(sessionId);
    }
    messageBuffer.clear();
  }

  // Handle result message to update session status
  function handleResultMessage(sessionId: string, message: ClaudeJsonMessage) {
    const chatSession = chatSessions.get(sessionId);
    if (!chatSession) return;

    // Check if this is a final result (has num_turns, total_cost_usd, or duration_ms)
    const isFinalResult = message.type === "result" && (message.num_turns !== undefined || message.total_cost_usd !== undefined || message.duration_ms !== undefined);
    if (!isFinalResult) return;

    chatSession.isProcessing = false;
    updateSessionActivityIndicator(sessionId, false);
    const thinkingEl = chatSession.containerEl.querySelector(".chat-thinking") as HTMLElement;
    if (thinkingEl) thinkingEl.style.display = "none";

    // End of turn: the transcript may now record background tasks finishing.
    // No-ops unless something is actually outstanding.
    void reconcileBackgroundTasks(sessionId, chatSession);

    // Exact context figure from the CLI, replacing the per-message estimate
    window.setTimeout(() => void refreshContextUsage(sessionId), 300);

    // Update status with detailed usage info
    const parts: string[] = ["Done"];

    if (message.num_turns && message.num_turns > 1) {
      parts.push(`${message.num_turns} turns`);
    }

    if (chatSession.toolUseCount > 0) {
      parts.push(`${chatSession.toolUseCount} tool${chatSession.toolUseCount > 1 ? "s" : ""}`);
    }

    const usage = message.usage;
    if (usage) {
      const tokenDetails: string[] = [];
      const totalIn = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
      if (totalIn > 0) tokenDetails.push(`${formatTokens(totalIn)} in`);
      if (usage.output_tokens) tokenDetails.push(`${formatTokens(usage.output_tokens)} out`);
      if (tokenDetails.length > 0) {
        parts.push(tokenDetails.join("/"));
      }
      // Note: totalIn here is the whole turn's summed usage (every API call),
      // NOT the current context size — the indicator is fed from assistant
      // events in updateContextFromMessage instead.
    }
    updateContextWindowFromResult(chatSession, message);

    if (message.duration_ms) {
      const secs = (message.duration_ms / 1000).toFixed(1);
      parts.push(`${secs}s`);
    } else if (chatSession.startTime) {
      const elapsed = Math.round((Date.now() - chatSession.startTime) / 1000);
      parts.push(`${elapsed}s`);
    }

    if (message.total_cost_usd && message.total_cost_usd > 0) {
      parts.push(`$${message.total_cost_usd.toFixed(4)}`);
    }

    chatSession.statusEl.textContent = parts.join(" · ");
    chatSession.statusEl.className = "chat-status connected";
    chatSession.startTime = null;
  }

  await listen<{ session_id: string; message: ClaudeJsonMessage }>("json-process-message", (event) => {
    const { session_id, message } = event.payload;

    // Confirm the model off the live stream, before buffering - replaying
    // persisted history must never re-confirm a model the session has since
    // been switched off. init covers cold starts; assistant messages are the
    // only signal on a --resume start, which emits no init.
    // init echoes --model back without validating it (`--model junk` yields
    // `"model":"junk"`), so it can label the badge but never confirm it. Only a
    // real assistant turn proves which model is actually answering.
    if (message.type === "system" && message.subtype === "init") {
      noteResolvedModel(session_id, message.model, false);
    } else if (message.type === "assistant" && !message.parent_tool_use_id) {
      // A subagent's turns say nothing about the session's own model
      noteResolvedModel(session_id, message.message?.model, true, refusalFallbackOf(message));
    }

    // Add to buffer
    if (!messageBuffer.has(session_id)) {
      messageBuffer.set(session_id, []);
    }
    messageBuffer.get(session_id)!.push(message);

    // Schedule flush on next animation frame if not already scheduled
    if (!messageFlushScheduled) {
      messageFlushScheduled = true;
      nextFrame(flushMessageBuffer);
    }
  });

  // LEGACY: Raw string output (fallback for unparseable messages)
  const outputBuffer: Map<string, string[]> = new Map();
  let outputFlushScheduled = false;

  function flushOutputBuffer() {
    outputFlushScheduled = false;
    for (const [sessionId, chunks] of outputBuffer) {
      if (chunks.length > 0) {
        // Process all buffered chunks for this session at once
        const combined = chunks.join("");
        processChatOutput(sessionId, combined);
      }
    }
    outputBuffer.clear();
  }

  await listen<{ session_id: string; data: string }>("json-process-output", (event) => {
    const { session_id, data } = event.payload;

    // Detect Claude session errors (auth failures, session not found) in raw output
    detectClaudeSessionError(session_id, data);

    // Add to buffer
    if (!outputBuffer.has(session_id)) {
      outputBuffer.set(session_id, []);
    }
    outputBuffer.get(session_id)!.push(data);

    // Schedule flush on next animation frame if not already scheduled
    if (!outputFlushScheduled) {
      outputFlushScheduled = true;
      nextFrame(flushOutputBuffer);
    }
  });

  await listen<{ session_id: string }>("json-process-started", async (event) => {
    const session = sessions.get(event.payload.session_id);
    if (session) {
      session.isRunning = true;
      startingJsonSessions.delete(event.payload.session_id); // Clear starting flag
      // Closing a card dismissed *that* run. A new one - a webhook, a
      // scheduled job, a resumed message - is activity worth showing, and the
      // grid exists to surface running sessions.
      gridDismissed.delete(event.payload.session_id);
      const chatSession = chatSessions.get(event.payload.session_id);
      if (chatSession) {
        chatSession.statusEl.textContent = "Connected";
        chatSession.statusEl.className = "chat-status connected";
      }
      renderSessionList();
      updateStartBanner();

      // Re-send pending message from a failed resume retry
      const pendingMsg = pendingRetryMessages.get(event.payload.session_id);
      if (pendingMsg && chatSession) {
        pendingRetryMessages.delete(event.payload.session_id);
        chatSession.statusEl.textContent = "Thinking...";
        chatSession.statusEl.className = "chat-status";
        const jsonMessage = JSON.stringify({
          type: "user",
          message: { role: "user", content: pendingMsg }
        }) + "\n";
        try {
          await invoke("write_to_process", { sessionId: event.payload.session_id, data: jsonMessage });
        } catch (err) {
          console.error("Failed to re-send message after retry:", err);
        }
      }
    }
  });

  await listen<{ session_id: string; exit_code?: number }>("json-process-exit", async (event) => {
    // Whatever was still queued died with the process
    returnQueuedToInput(event.payload.session_id);
    // Expected kill (model switch, reset, suspend, close): the initiator owns
    // state and any restart. Bail out so this stale exit event can't mark a
    // freshly restarted process as stopped or trigger the resume fallback.
    if (intentionalKills.delete(event.payload.session_id)) {
      resumeAttemptedSessions.delete(event.payload.session_id);
      sessionReceivedInit.delete(event.payload.session_id);
      sessionModelConfirmed.delete(event.payload.session_id);
      sessionModelMismatchWarned.delete(event.payload.session_id);
      clearFallbackNotices(event.payload.session_id);
      renderSessionList();
      updateStartBanner();
      return;
    }

    const session = sessions.get(event.payload.session_id);
    if (session) {
      session.isRunning = false;

      // If we tried to resume and it failed before Claude even started (no init
      // message), retry the resume once — startup failures are often transient
      // (CLI crash, network) and dropping to a fresh session loses all context.
      // Only after a second failure fall back to fresh, and say so loudly.
      if (resumeAttemptedSessions.has(event.payload.session_id) && event.payload.exit_code !== 0) {
        resumeAttemptedSessions.delete(event.payload.session_id);
        const receivedInit = sessionReceivedInit.has(event.payload.session_id);
        sessionReceivedInit.delete(event.payload.session_id);
        sessionModelConfirmed.delete(event.payload.session_id);
        sessionModelMismatchWarned.delete(event.payload.session_id);
        clearFallbackNotices(event.payload.session_id);
        if (!receivedInit) {
          const attempts = (resumeRetryCounts.get(event.payload.session_id) || 0) + 1;
          resumeRetryCounts.set(event.payload.session_id, attempts);

          if (attempts <= 1) {
            console.log(`Resume failed for ${session.name} (exit ${event.payload.exit_code}), retrying resume once`);
            addChatMessage(event.payload.session_id, {
              type: "system",
              result: `⚠️ Session failed to start (exit code ${event.payload.exit_code ?? "unknown"}) — retrying resume...`,
            });
            startingJsonSessions.delete(event.payload.session_id);
            await startJsonProcess(session);
            return;
          }

          console.log(`Resume failed twice for ${session.name}, falling back to a fresh session`);
          resumeRetryCounts.delete(event.payload.session_id);
          // Find the last user message to re-send after retry
          const chatSession = chatSessions.get(event.payload.session_id);
          if (chatSession) {
            for (let i = chatSession.messages.length - 1; i >= 0; i--) {
              if (chatSession.messages[i].type === "user" && chatSession.messages[i].result) {
                pendingRetryMessages.set(event.payload.session_id, chatSession.messages[i].result!);
                break;
              }
            }
          }
          // Clear the claudeSessionId so it starts fresh (but keep hasBeenStarted for history)
          const oldClaudeId = session.claudeSessionId;
          session.claudeSessionId = undefined;
          await saveSessionToDb(session);
          addChatMessage(event.payload.session_id, {
            type: "system",
            result: `**⚠️ Could not resume the previous Claude session — starting fresh.**\nClaude will NOT remember the conversation above (the chat log is kept for display only). Your last message will be re-sent to the new session.\nPrevious Claude session: \`${oldClaudeId || "unknown"}\` — its transcript may still exist in your Claude config dir; you can try \`claude --resume ${oldClaudeId || "<id>"}\` from a terminal to recover it.`,
          });
          // Retry
          startingJsonSessions.delete(event.payload.session_id);
          await startJsonProcess(session);
          return;
        }
      }
      resumeAttemptedSessions.delete(event.payload.session_id);
      sessionReceivedInit.delete(event.payload.session_id);
      sessionModelConfirmed.delete(event.payload.session_id);
      sessionModelMismatchWarned.delete(event.payload.session_id);
      clearFallbackNotices(event.payload.session_id);

      const chatSession = chatSessions.get(event.payload.session_id);
      if (chatSession) {
        const wasProcessing = chatSession.isProcessing;
        chatSession.isProcessing = false;
        updateSessionActivityIndicator(event.payload.session_id, false);
        const thinkingEl = chatSession.containerEl.querySelector(".chat-thinking") as HTMLElement;
        if (thinkingEl) thinkingEl.style.display = "none";

        // If we were processing a request when the session stopped, show a warning
        if (wasProcessing) {
          chatSession.statusEl.textContent = "Session stopped unexpectedly";
          chatSession.statusEl.className = "chat-status error";
          addChatMessage(event.payload.session_id, {
            type: "system",
            result: "**Session stopped while processing.** The request may not have completed. Try sending your message again.",
          });
        } else {
          chatSession.statusEl.textContent = `Process exited (${event.payload.exit_code ?? "unknown"})`;
          chatSession.statusEl.className = "chat-status";
        }

        // Add session stopped event
        addSessionEvent(event.payload.session_id, "stopped");
      }
      renderSessionList();
      updateStartBanner();

      // Send notification if enabled and window is not focused
      if (appSettings.notifications_enabled) {
        try {
          const win = getCurrentWindow();
          const isFocused = await win.isFocused();
          if (!isFocused) {
            await showNotification(
              "Process Completed",
              `Chat session "${session.name}" has exited`
            );
          }
        } catch (err) {
          console.error("Failed to check focus or send notification:", err);
        }
      }
    }
  });

  await listen<{ session_id: string; error: string }>("json-process-error", (event) => {
    const chatSession = chatSessions.get(event.payload.session_id);
    if (chatSession) {
      chatSession.statusEl.textContent = `Error: ${event.payload.error}`;
      chatSession.statusEl.className = "chat-status error";
      addChatMessage(event.payload.session_id, {
        type: "system",
        subtype: "error",
        result: event.payload.error,
      });
    }
  });

  // Listen for remote client disconnect (restore desktop terminal size)
  await listen<string>("remote-client-disconnected", async (event) => {
    const sessionId = event.payload;
    const session = sessions.get(sessionId);
    if (session?.terminal && session.fitAddon) {
      // Re-fit terminal to desktop window size and notify PTY
      session.fitAddon.fit();
      const dims = session.fitAddon.proposeDimensions();
      if (dims) {
        const ptyDims = getPtyDimensions(dims.cols, dims.rows);
        await invoke("resize_pty", {
          sessionId,
          cols: ptyDims.cols,
          rows: ptyDims.rows,
        });
      }
    }
  });

  // Listen for remote session starts (from mobile web)
  await listen<string>("remote-session-started", async (event) => {
    const sessionId = event.payload;
    const session = sessions.get(sessionId);
    if (session) {
      // Session already exists in our map, just mark as running and switch to it
      session.isRunning = true;
      // Every window gets this event. Only the main one follows it: a pop-out or
      // the PR window keeps showing what the user opened it for.
      if (isPopout) {
        renderSessionList();
        return;
      }
      // JSON sessions have no PTY - building a terminal for one both wastes an
      // xterm instance and forces #terminal-container visible, which in grid
      // view leaves two flex:1 panes fighting for the window
      if (isJsonAgent(session.agentType)) {
        if (!chatSessions.has(sessionId)) await initializeChatView(session);
      } else if (!session.terminal) {
        // Terminal sessions can't live in a card, so leave the grid first -
        // the terminal needs a visible container to size itself against
        if (gridViewActive) setGridView(false);
        // Create terminal if it doesn't exist
        await initializeTerminalView(session);
      }
      // Set aside on purpose: a phone waking it mustn't pull it off the Later bar
      if (!session.later) switchToSession(sessionId);
      renderSessionList();

      // Send notification
      if (appSettings.notifications_enabled) {
        try {
          const win = getCurrentWindow();
          const isFocused = await win.isFocused();
          if (!isFocused) {
            await showNotification(
              "Remote Session Started",
              `Session "${session.name}" started from mobile`
            );
          }
        } catch (err) {
          console.error("Failed to send notification:", err);
        }
      }
    }
  });

  // The backend's cache sweeper acted on a session (see sweep_caches). It writes
  // straight to the process, so mark it here: a keepalive "OK" or a compaction
  // would otherwise appear with no prompt above it.
  await listen<{ session_id: string; kind: string; tokens?: number; expires_at?: string; name?: string }>("cache-sweep", async (event) => {
    if (isPopout) return;
    const { session_id: sid, kind } = event.payload;
    const session = sessions.get(sid);
    if (!session) return;
    if (kind === "keepalive-off") {
      session.keepaliveUntil = undefined;
      renderSessionList();
      showToast(`Keepalive off for "${session.name}" — session isn't running`);
      return;
    }
    if (kind === "keepalive") {
      addChatMessage(sid, { type: "system", result: `--- Cache keepalive ping (${new Date().toLocaleTimeString()}) ---` });
      return;
    }
    if (kind === "compact") {
      const expiry = event.payload.expires_at ? new Date(event.payload.expires_at).toLocaleTimeString() : "soon";
      addChatMessage(sid, {
        type: "system",
        result: `--- Idle compact: ${Math.round((event.payload.tokens || 0) / 1000)}k tokens, cache expires ${expiry} ---`,
      });
      const chat = chatSessions.get(sid);
      if (chat) {
        chat.isProcessing = true;
        updateSessionActivityIndicator(sid, true);
      }
    }
  });

  // A session was started by the backend without being asked from here: a PR
  // review (Sync, webhook, Add PR), a scheduled job, or an idle compact resuming
  // a stopped session. Like remote-session-started, but it must not steal the main view.
  await listen<string>("pr-session-started", async (event) => {
    // Usually lands while remote-session-created is still loading the row
    const session = await adoptSessionFromDb(event.payload);
    if (!session) return;
    session.isRunning = true;
    session.hasBeenStarted = true;
    // A pop-out only shows its own session: no need to load this one's history
    if (popoutSessionId && session.id !== popoutSessionId) return;
    if (!chatSessions.has(session.id)) await initializeChatView(session);
    renderSessionList();
  });

  // The PR was merged, closed or ignored: close its session the normal way
  // (recently-closed entry, process stop, UI teardown). Main window only.
  await listen<{ session_id: string }>("pr-session-close", async (event) => {
    if (isPopout) return;
    if (sessions.has(event.payload.session_id)) await closeSession(event.payload.session_id);
  });

  // Listen for remote session creation (from mobile web)
  await listen<{ session: { id: string; name: string; agent_type: string; working_dir: string }; quiet?: boolean }>("remote-session-created", async (event) => {
    const { session: remoteSession, quiet } = event.payload;

    // Only add the new session if it doesn't already exist (to avoid overwriting terminal instances)
    await adoptSessionFromDb(remoteSession.id);
    renderSessionList();

    // Send notification (not for sessions the app starts on its own, e.g. PR reviews)
    if (!quiet && appSettings.notifications_enabled) {
      try {
        const win = getCurrentWindow();
        const isFocused = await win.isFocused();
        if (!isFocused) {
          await showNotification(
            "Remote Session Created",
            `Session "${remoteSession.name}" created from mobile`
          );
        }
      } catch (err) {
        console.error("Failed to send notification:", err);
      }
    }
  });

  // Listen for pairing requests (show code to user for mobile authentication)
  await listen<{ code: string; device_name?: string }>("pairing-requested", async (event) => {
    if (isPopout) return; // the main window shows the code
    const { code, device_name } = event.payload;

    // Show pairing modal with the code
    showPairingModal(code, device_name);

    // Also try to show a notification (in case app is in background)
    const deviceInfo = device_name ? ` from "${device_name}"` : "";
    await showNotification(
      "Device Pairing Request",
      `Enter code ${code}${deviceInfo} to pair this device`
    );
  });

  // Listen for successful pairing (hide modal)
  await listen("device-paired", () => {
    hidePairingModal();
    void loadPairedDevices();
  });

  // Listen for MCP execute requests from the HTTP API
  await listen<{ request_id: string; code: string; window?: string }>("mcp-execute", async (event) => {
    // Every window hears this; only the one the request named runs it
    if ((event.payload.window ?? "main") !== windowLabel) return;
    const { request_id, code } = event.payload;
    let result: unknown;
    try {
      // Execute the JS code using eval to properly return expression values
      // eslint-disable-next-line no-eval
      result = eval(code);
      // Handle async results
      if (result instanceof Promise) {
        result = await result;
      }
    } catch (e) {
      result = { error: e instanceof Error ? e.message : String(e) };
    }
    // Send result back via HTTP
    try {
      const port = await invoke<number | null>("get_web_server_port") || 3857;
      // /api/mcp/result requires the local API token. We get it over Tauri IPC,
      // which an ordinary browser page has no access to.
      const localToken = await invoke<string>("get_local_api_token");
      await fetch(`http://localhost:${port}/api/mcp/result`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${localToken}`,
        },
        body: JSON.stringify({
          request_id,
          result: typeof result === "string" ? result : JSON.stringify(result),
        }),
      });
    } catch (e) {
      console.error("Failed to send MCP result:", e);
    }
  });

  // Pairing modal dismiss button
  document.getElementById("pairing-dismiss")!.addEventListener("click", hidePairingModal);

  // Handle window resize
  window.addEventListener("resize", () => {
    if (activeSessionId) {
      const session = sessions.get(activeSessionId);
      if (session?.fitAddon && session.terminal) {
        session.fitAddon.fit();
        const ptyDims = getPtyDimensions(session.terminal.cols, session.terminal.rows);
        invoke("resize_pty", {
          sessionId: session.id,
          cols: ptyDims.cols,
          rows: ptyDims.rows,
        });
      }
    }
  });

  // CRITICAL: Capture-phase handler for Ctrl+Tab to intercept BEFORE xterm.js gets it
  // This must use capture phase (true) and stopImmediatePropagation to prevent the key
  // from reaching xterm.js, which would otherwise send it to Claude Code's PTY
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      cycleSessions(e.shiftKey ? "prev" : "next");
    }
  }, true); // true = capture phase, runs before bubbling phase handlers

  // Keyboard shortcuts (bubbling phase)
  document.addEventListener("keydown", (e) => {
    // Cmd+Shift+T or Ctrl+Shift+T to reopen recently closed session
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === "t") {
      e.preventDefault();
      reopenLastClosedSession();
      return;
    }
    // Cmd+T or Ctrl+T for new session
    if ((e.metaKey || e.ctrlKey) && e.key === "t") {
      e.preventDefault();
      createQuickSession();
    }
    // Cmd+I to edit/rename current session
    if ((e.metaKey || e.ctrlKey) && e.key === "i") {
      e.preventDefault();
      if (activeSessionId) {
        showEditSessionModal(activeSessionId);
      }
    }
    // Cmd+, for settings
    if ((e.metaKey || e.ctrlKey) && e.key === ",") {
      e.preventDefault();
      showSettingsModal();
    }
    // Cmd+W to close current session (but not when typing in an input)
    if ((e.metaKey || e.ctrlKey) && e.key === "w") {
      const activeEl = document.activeElement;
      const isTyping = activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement;
      // A pop-out is a window, so Cmd+W closes it even from the input
      // (Ctrl+W stays with the input, where it deletes a word)
      if (isPopout && e.metaKey) {
        e.preventDefault();
        void getCurrentWindow().close();
      } else if (!isTyping) {
        e.preventDefault();
        if (isPopout) {
          void getCurrentWindow().close();
        } else if (activeSessionId) {
          closeSession(activeSessionId);
        }
      }
      // Let the chat input handle its own Ctrl+W for word deletion
    }
    // Cmd+B to toggle sidebar
    if ((e.metaKey || e.ctrlKey) && e.key === "b") {
      e.preventDefault();
      toggleSidebar();
    }
    // Cmd+Shift+G to toggle grid view
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "g") {
      e.preventDefault();
      setGridView(!gridViewActive);
    }
    // Cmd+Shift+M to set the current session aside for later
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "m") {
      const targetId = getFocusedSessionId();
      if (targetId && !isPrWindow && !isMobileLayout) {
        e.preventDefault();
        promptLater(targetId, null);
      }
    }
    // Cmd+F to search in the chat session the user is looking at
    if ((e.metaKey || e.ctrlKey) && e.key === "f") {
      const targetId = getFocusedSessionId();
      if (targetId) {
        const chatSession = chatSessions.get(targetId);
        if (chatSession) {
          e.preventDefault();
          showChatSearch(targetId);
        }
      }
    }
    // Escape to close modals or interrupt processing
    if (e.key === "Escape") {
      const diffModal = document.getElementById("diff-modal");
      const planModal = document.getElementById("plan-modal");
      const pairingModal = document.getElementById("pairing-modal");
      const claudeSessionsModal = document.getElementById("claude-sessions-modal");
      const chatSearchBar = document.querySelector(".chat-search-bar.visible");

      if (chatSearchBar) {
        hideChatSearch();
      } else if (gridZoomedSessionId) {
        unzoomGridCard();
      } else if (settingsModal.classList.contains("visible")) {
        hideSettingsModal();
      } else if (aboutModal.classList.contains("visible")) {
        hideAboutModal();
      } else if (newSessionModal.classList.contains("visible")) {
        hideNewSessionModal();
      } else if (diffModal?.classList.contains("visible")) {
        hideDiffModal();
      } else if (planModal?.classList.contains("visible")) {
        hidePlanModal();
      } else if (pairingModal?.classList.contains("visible")) {
        pairingModal.classList.remove("visible");
      } else if (claudeSessionsModal?.classList.contains("visible")) {
        claudeSessionsModal.classList.remove("visible");
      } else if (activeSessionId) {
        // Interrupt current session
        const session = sessions.get(activeSessionId);
        const chatSession = chatSessions.get(activeSessionId);

        if (chatSession?.isProcessing) {
          // JSON session - send interrupt signal
          interruptSession(activeSessionId);
        } else if (session?.isRunning && session.terminal && !isJsonAgent(session.agentType)) {
          // Terminal session - send Escape key to PTY (ASCII 27)
          // This interrupts Claude Code in xterm mode
          invoke("write_pty", { sessionId: activeSessionId, data: "\x1b" });
        }
      }
    }
    // Cmd+1-9,0 to switch to sessions (like iTerm2)
    if ((e.metaKey || e.ctrlKey) && /^[0-9]$/.test(e.key)) {
      e.preventDefault();
      const sessionArray = getFilteredAndSortedSessions();
      if (sessionArray.length > 0) {
        let index: number;
        if (e.key === "0") {
          // Cmd+0 = last session
          index = sessionArray.length - 1;
        } else {
          // Cmd+1 = first, Cmd+2 = second, etc.
          index = parseInt(e.key) - 1;
        }
        if (index >= 0 && index < sessionArray.length) {
          switchToSession(sessionArray[index].id);
        }
      }
    }
    // Cmd+Shift+] = next session, Cmd+Shift+[ = previous session (iTerm2 style)
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "]" || e.key === "[")) {
      e.preventDefault();
      cycleSessions(e.key === "]" ? "next" : "prev");
    }
    // Ctrl+V (not Cmd+V) = paste image (like Claude Code)
    if (e.ctrlKey && !e.metaKey && e.key === "v") {
      // Only handle for chat sessions
      if (activeSessionId) {
        const chatSession = chatSessions.get(activeSessionId);
        if (chatSession) {
          e.preventDefault();
          pasteImageFromClipboard(activeSessionId);
        }
      }
    }
  });

  // Save terminal buffers before window closes
  window.addEventListener("beforeunload", () => {
    // Note: beforeunload doesn't support async, so we start the save but can't await it
    // For better persistence, consider using Tauri's window close event instead
    saveAllTerminalBuffers();
  });

  // Also save periodically (every 30 seconds) to prevent data loss
  setInterval(() => {
    saveAllTerminalBuffers();
  }, 30000);

  // Mouse-based drag and drop for session and folder reordering
  document.addEventListener("mousemove", (e) => {
    if (!isDragging || currentSort !== "custom") return;
    if (!draggedSessionId && !draggedFolderId) return;

    const el = document.elementFromPoint(e.clientX, e.clientY);
    const target = el?.closest(".session-item") as HTMLElement;
    const folderTarget = el?.closest(".folder-header") as HTMLElement;

    // Clear all indicators
    sessionListEl.querySelectorAll(".session-item").forEach(el => {
      el.classList.remove("drag-over", "drag-over-bottom");
    });
    sessionListEl.querySelectorAll(".folder-header").forEach(el => {
      el.classList.remove("drag-over", "drag-over-bottom", "folder-drag-above", "folder-drag-below");
    });

    if (draggedFolderId) {
      // Dragging a folder - only show reorder indicators on other folder headers
      if (folderTarget && folderTarget.dataset.folderId !== draggedFolderId) {
        const rect = folderTarget.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (e.clientY < midY) {
          folderTarget.classList.add("folder-drag-above");
        } else {
          folderTarget.classList.add("folder-drag-below");
        }
      }
      return;
    }

    // Dragging a session - highlight folder header if hovering over it
    if (folderTarget) {
      folderTarget.classList.add("drag-over");
      return;
    }

    if (!target || target.dataset.sessionId === draggedSessionId) return;

    // Show indicator based on mouse position
    const rect = target.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    if (e.clientY < midY) {
      target.classList.add("drag-over");
    } else {
      target.classList.add("drag-over-bottom");
    }
  });

  document.addEventListener("mouseup", async (e) => {
    if (!isDragging || currentSort !== "custom") {
      isDragging = false;
      draggedSessionId = null;
      draggedFolderId = null;
      return;
    }

    const el = document.elementFromPoint(e.clientX, e.clientY);
    const folderTarget = el?.closest(".folder-header") as HTMLElement;

    // Clear indicators and dragging state
    sessionListEl.querySelectorAll(".session-item").forEach(el => {
      el.classList.remove("drag-over", "drag-over-bottom", "dragging");
    });
    sessionListEl.querySelectorAll(".folder-header").forEach(el => {
      el.classList.remove("drag-over", "drag-over-bottom", "dragging", "folder-drag-above", "folder-drag-below");
    });
    document.body.style.cursor = "";

    // Handle folder drag-reorder
    if (draggedFolderId) {
      if (folderTarget && folderTarget.dataset.folderId && folderTarget.dataset.folderId !== draggedFolderId) {
        const targetFolderId = folderTarget.dataset.folderId;
        const rect = folderTarget.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        const insertBefore = e.clientY < midY;

        const allFolders = Array.from(folders.values()).sort((a, b) => a.sortOrder - b.sortOrder);
        const draggedFolder = folders.get(draggedFolderId);
        if (draggedFolder) {
          const reordered = allFolders.filter(f => f.id !== draggedFolderId);
          let targetIdx = reordered.findIndex(f => f.id === targetFolderId);
          if (!insertBefore) targetIdx += 1;
          reordered.splice(targetIdx, 0, draggedFolder);

          const updates: [string, number][] = [];
          reordered.forEach((f, i) => {
            f.sortOrder = i;
            updates.push([f.id, i]);
          });
          await updateFolderOrders(updates);
          renderSessionListImmediate();
        }
      }
      isDragging = false;
      draggedFolderId = null;
      return;
    }

    if (!draggedSessionId) {
      isDragging = false;
      return;
    }

    // If dropped on a folder header, move session to that folder
    if (folderTarget && folderTarget.dataset.folderId) {
      const folderId = folderTarget.dataset.folderId;
      await moveSessionToFolder(draggedSessionId, folderId);
      isDragging = false;
      draggedSessionId = null;
      return;
    }

    // Find the session item we're over
    const target = el?.closest(".session-item") as HTMLElement;

    if (!target || target.dataset.sessionId === draggedSessionId) {
      isDragging = false;
      draggedSessionId = null;
      return;
    }

    const targetSessionId = target.dataset.sessionId;
    if (!targetSessionId) {
      isDragging = false;
      draggedSessionId = null;
      return;
    }

    const rect = target.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    const insertBefore = e.clientY < midY;

    // Reorder sessions
    const draggedSession = sessions.get(draggedSessionId);
    if (!draggedSession) {
      isDragging = false;
      draggedSessionId = null;
      return;
    }

    // Move session to the target session's folder (or out of folder if target is unfiled)
    const targetSession = sessions.get(targetSessionId);
    if (targetSession && draggedSession.folderId !== targetSession.folderId) {
      await moveSessionToFolder(draggedSessionId, targetSession.folderId || null);
    }

    // Get all sessions sorted by current order
    const allSessions = Array.from(sessions.values()).sort((a, b) => a.sortOrder - b.sortOrder);

    // Remove dragged session from its position
    const reorderedSessions = allSessions.filter(s => s.id !== draggedSessionId);

    // Find target index
    let targetIndex = reorderedSessions.findIndex(s => s.id === targetSessionId);
    if (!insertBefore) {
      targetIndex += 1;
    }

    // Insert at new position
    reorderedSessions.splice(targetIndex, 0, draggedSession);

    // Update sort orders
    const updates: [string, number][] = [];
    reorderedSessions.forEach((s, index) => {
      s.sortOrder = index;
      updates.push([s.id, index]);
    });

    await updateSessionOrders(updates);
    isDragging = false;
    draggedSessionId = null;
    renderSessionListImmediate(); // Immediate for drag-drop responsiveness
  });

  // Load saved sessions and folders from database
  await loadSavedSessions();
  await loadFolders();
  await loadRecentlyClosed();

  // Reopen last session's working set (needs the sessions to exist first)
  if (isPrWindow) {
    await enterPrWindow({
      adoptSession: (id) => adoptSessionFromDb(id),
      switchToSession: (id) => switchToSession(id),
      isProcessing: (id) => !!chatSessions.get(id)?.isProcessing,
      isRunning: (id) => !!sessions.get(id)?.isRunning,
      openUrl: (url) => openUrl(url),
      toast: (text) => showToast(text),
    });
  } else if (isPopout) {
    await enterPopoutMode();
  } else {
    await restoreOpenSessions();
    await reopenPopouts();
    if (await invoke<boolean>("pr_window_was_open").catch(() => false)) {
      invoke("open_pr_window").catch((err) => console.error("Failed to reopen PR window:", err));
    }
    document.getElementById("pr-reviews-btn")?.addEventListener("click", () => {
      invoke("open_pr_window").catch((err) => showToast(`Couldn't open PR Reviews: ${err}`));
    });
  }

  // Initial render
  renderSessionListImmediate();
  updateView();

  // Check for updates in the background after a short delay
  setTimeout(async () => {
    try {
      const update = await check();
      if (update) {
        console.log(`Update available: v${update.version}`);
        // Show notification about available update
        if (appSettings.notifications_enabled) {
          await showNotification(
            "Update Available",
            `Agent Hub v${update.version} is available. Open Settings to install.`
          );
        }
      }
    } catch (err) {
      console.log("Update check skipped:", err);
    }
  }, 5000); // Check 5 seconds after startup
});

async function loadSavedSessions() {
  try {
    const savedSessions: SessionData[] = await invoke("load_sessions");
    // A window opened (or reloaded) mid-run starts with sessions already going
    const running = new Set(await invoke<string[]>("list_running_sessions").catch(() => []));
    for (const data of savedSessions) {
      const session: Session = {
        id: data.id,
        name: data.name,
        agentType: data.agent_type as Session["agentType"],
        command: data.command,
        workingDir: data.working_dir,
        createdAt: new Date(data.created_at),
        isRunning: running.has(data.id),
        claudeSessionId: data.claude_session_id || undefined,
        // If the session has a claudeSessionId saved, it has been started before
        // This ensures we use --resume when restarting
        hasBeenStarted: !!data.claude_session_id,
        sortOrder: data.sort_order,
        folderId: data.folder_id || undefined,
        envVars: data.env_vars || undefined,
        aiTitle: data.ai_title || undefined,
        contextTokens: data.context_tokens ?? undefined,
        cacheExpiresAt: data.cache_expires_at ?? undefined,
        cacheTtlSecs: data.cache_ttl_secs ?? undefined,
        keepaliveUntil: data.keepalive_until ?? undefined,
        later: parseLater(data.later),
      };
      sessions.set(session.id, session);
    }
  } catch (err) {
    console.error("Failed to load sessions:", err);
  }
}

// Sessions the backend created (mobile, Teams webhook, PR reviews) reach the
// frontend as events. Load such a session's row into the map once; concurrent
// callers (the "created" and "started" events arrive back to back) share the load.
const adoptingSessions = new Map<string, Promise<Session | undefined>>();
function adoptSessionFromDb(sessionId: string): Promise<Session | undefined> {
  const existing = sessions.get(sessionId);
  if (existing) return Promise.resolve(existing);
  const pending = adoptingSessions.get(sessionId);
  if (pending) return pending;
  const load = (async () => {
    const savedSessions: SessionData[] = await invoke("load_sessions");
    const data = savedSessions.find(s => s.id === sessionId);
    if (!data) return undefined;
    if (sessions.has(sessionId)) return sessions.get(sessionId);
    const minSortOrder = Math.min(0, ...Array.from(sessions.values()).map(s => s.sortOrder));
    const claudeSessionId = data.agent_type === "claude" ? (data.claude_session_id || crypto.randomUUID()) : undefined;
    const session: Session = {
      id: data.id,
      name: data.name,
      agentType: data.agent_type as Session["agentType"],
      command: data.command,
      workingDir: data.working_dir,
      createdAt: new Date(data.created_at),
      isRunning: false,
      claudeSessionId,
      hasBeenStarted: false,
      sortOrder: data.sort_order || minSortOrder - 1,
      envVars: data.env_vars || undefined,
      aiTitle: data.ai_title || undefined,
      later: parseLater(data.later),
      folderId: data.folder_id || undefined,
    };
    // A backend-made session may sit in a folder the backend just created
    if (session.folderId && !folders.has(session.folderId)) await loadFolders();
    sessions.set(session.id, session);
    return session;
  })().finally(() => adoptingSessions.delete(sessionId));
  adoptingSessions.set(sessionId, load);
  return load;
}

async function loadFolders() {
  try {
    const savedFolders: FolderData[] = await invoke("load_folders");
    for (const data of savedFolders) {
      const folder: Folder = {
        id: data.id,
        name: data.name,
        sortOrder: data.sort_order,
        collapsed: data.collapsed,
      };
      folders.set(folder.id, folder);
    }
  } catch (err) {
    console.error("Failed to load folders:", err);
  }
}

async function saveSessionToDb(session: Session) {
  void emit("hub-session-saved", { id: session.id, name: session.name, from: windowLabel });
  if (isPopout && session.id === popoutSessionId) void refreshPopoutTitle();
  try {
    const data: SessionData = {
      id: session.id,
      name: session.name,
      agent_type: session.agentType,
      command: session.command,
      working_dir: session.workingDir,
      created_at: session.createdAt.toISOString(),
      claude_session_id: session.claudeSessionId || null,
      sort_order: session.sortOrder,
      folder_id: session.folderId || null,
      env_vars: session.envVars || null,
    };
    await invoke("save_session", { session: data });
  } catch (err) {
    console.error("Failed to save session:", err);
  }
}

async function saveFolderToDb(folder: Folder) {
  try {
    const data: FolderData = {
      id: folder.id,
      name: folder.name,
      sort_order: folder.sortOrder,
      collapsed: folder.collapsed,
    };
    await invoke("save_folder", { folder: data });
  } catch (err) {
    console.error("Failed to save folder:", err);
  }
}

async function deleteFolderFromDb(folderId: string) {
  try {
    await invoke("delete_folder", { folderId });
  } catch (err) {
    console.error("Failed to delete folder:", err);
  }
}

async function moveSessionToFolder(sessionId: string, folderId: string | null) {
  const session = sessions.get(sessionId);
  if (!session) return;
  session.folderId = folderId || undefined;
  try {
    await invoke("update_session_folder", { sessionId, folderId });
  } catch (err) {
    console.error("Failed to update session folder:", err);
  }
  renderSessionList();
}

async function toggleFolderCollapsed(folderId: string) {
  const folder = folders.get(folderId);
  if (!folder) return;
  folder.collapsed = !folder.collapsed;
  try {
    await invoke("toggle_folder_collapsed", { folderId, collapsed: folder.collapsed });
  } catch (err) {
    console.error("Failed to toggle folder collapsed:", err);
  }
  renderSessionList();
}

async function updateSessionOrders(sessionOrders: [string, number][]) {
  try {
    await invoke("update_session_orders", { sessionOrders });
  } catch (err) {
    console.error("Failed to update session orders:", err);
  }
}

async function updateFolderOrders(folderOrders: [string, number][]) {
  try {
    await invoke("update_folder_orders", { folderOrders });
  } catch (err) {
    console.error("Failed to update folder orders:", err);
  }
}

async function deleteSessionFromDb(sessionId: string) {
  try {
    await invoke("delete_session", { sessionId });
  } catch (err) {
    console.error("Failed to delete session:", err);
  }
}

// Quick create session without modal - auto-starts the session
async function createQuickSession() {
  // Calculate the next sort order (put new sessions at the top)
  const minSortOrder = Math.min(0, ...Array.from(sessions.values()).map(s => s.sortOrder));

  // Generate a Claude session ID for Claude sessions
  // This allows us to use --session-id on first run and --resume on subsequent runs
  const claudeSessionId = crypto.randomUUID();

  const session: Session = {
    id: crypto.randomUUID(),
    name: `Claude ${sessions.size + 1}`,
    agentType: "claude-json",
    command: applyDefaultModel(AGENT_COMMANDS["claude-json"]),
    workingDir: DEFAULT_WORKING_DIR,
    createdAt: new Date(),
    isRunning: false,
    claudeSessionId, // Pre-generated Claude session ID
    hasBeenStarted: false,
    sortOrder: minSortOrder - 1,
  };

  sessions.set(session.id, session);
  await saveSessionToDb(session);
  await switchToSession(session.id);
  // Auto-start new sessions
  await startSessionProcess(session);
  renderSessionList();
}

// Quick create session with a specific agent type
async function createQuickSessionWithAgent(agentType: Session["agentType"]) {
  const minSortOrder = Math.min(0, ...Array.from(sessions.values()).map(s => s.sortOrder));

  // Generate a Claude session ID for Claude sessions (both xterm and JSON)
  const claudeSessionId = (agentType === "claude" || agentType === "claude-json") ? crypto.randomUUID() : undefined;

  const agentLabel = getAgentLabel(agentType);
  const session: Session = {
    id: crypto.randomUUID(),
    name: `${agentLabel} ${sessions.size + 1}`,
    agentType,
    command: applyDefaultModel(AGENT_COMMANDS[agentType]),
    workingDir: DEFAULT_WORKING_DIR,
    createdAt: new Date(),
    isRunning: false,
    claudeSessionId,
    hasBeenStarted: false,
    sortOrder: minSortOrder - 1,
  };

  sessions.set(session.id, session);
  await saveSessionToDb(session);
  await switchToSession(session.id);
  await startSessionProcess(session);
  renderSessionList();
}

/**
 * Create a new session with a custom working directory
 */
async function createSessionWithDirectory(agentType: Session["agentType"], name: string, workingDir: string) {
  const minSortOrder = Math.min(0, ...Array.from(sessions.values()).map(s => s.sortOrder));

  // Expand ~ to home directory if needed
  let expandedDir = workingDir;
  if (workingDir.startsWith("~")) {
    try {
      const homeDir = await invoke<string>("get_home_dir");
      expandedDir = workingDir.replace("~", homeDir);
    } catch (e) {
      console.error("Failed to expand home directory:", e);
    }
  }

  // Generate a Claude session ID for Claude sessions
  const claudeSessionId = (agentType === "claude" || agentType === "claude-json") ? crypto.randomUUID() : undefined;

  const session: Session = {
    id: crypto.randomUUID(),
    name,
    agentType,
    command: applyDefaultModel(AGENT_COMMANDS[agentType]),
    workingDir: expandedDir,
    createdAt: new Date(),
    isRunning: false,
    claudeSessionId,
    hasBeenStarted: false,
    sortOrder: minSortOrder - 1,
  };

  sessions.set(session.id, session);
  await saveSessionToDb(session);
  await switchToSession(session.id);
  await startSessionProcess(session);
  renderSessionList();
}

// Edit session modal state
let editingSessionId: string | null = null;

function showEditSessionModal(sessionId: string) {
  const session = sessions.get(sessionId);
  if (!session) return;

  editingSessionId = sessionId;
  sessionNameInput.value = session.name;
  agentTypeSelect.value = session.agentType;
  workingDirInput.value = session.workingDir;
  customCommandInput.value = session.agentType === "custom" ? session.command : "";
  envVarsInput.value = envVarsToText(session.envVars);
  customCommandGroup.style.display = session.agentType === "custom" ? "block" : "none";

  // Update modal title and button for editing
  const modalTitle = newSessionModal.querySelector("h2");
  if (modalTitle) modalTitle.textContent = "Edit Session";
  const createBtn = document.getElementById("modal-create");
  if (createBtn) createBtn.textContent = "Save";

  newSessionModal.classList.add("visible");
  sessionNameInput.focus();
  sessionNameInput.select();
}

function showNewSessionModal(agentType: Session["agentType"] = "claude", options?: { workingDir?: string; focusWorkingDir?: boolean }) {
  editingSessionId = null;
  sessionNameInput.value = "";
  agentTypeSelect.value = agentType;
  customCommandInput.value = "";
  workingDirInput.value = options?.workingDir || DEFAULT_WORKING_DIR;
  envVarsInput.value = "";
  customCommandGroup.style.display = agentType === "custom" ? "block" : "none";

  // Update modal title and button for new
  const modalTitle = newSessionModal.querySelector("h2");
  if (modalTitle) modalTitle.textContent = "New Session";
  const createBtn = document.getElementById("modal-create");
  if (createBtn) createBtn.textContent = "Create";

  newSessionModal.classList.add("visible");

  if (options?.focusWorkingDir) {
    workingDirInput.focus();
    workingDirInput.select();
  } else {
    sessionNameInput.focus();
  }
}

function hideNewSessionModal() {
  newSessionModal.classList.remove("visible");
  editingSessionId = null;
}

async function saveSessionFromModal() {
  const workingDir = workingDirInput.value.trim() || DEFAULT_WORKING_DIR;
  // If no name provided, use the directory name (last component of the path)
  const dirName = workingDir.split("/").filter(Boolean).pop() || "Project";
  const name = sessionNameInput.value.trim() || dirName;
  const agentType = agentTypeSelect.value as Session["agentType"];
  let command = applyDefaultModel(AGENT_COMMANDS[agentType]);

  if (agentType === "custom") {
    command = customCommandInput.value.trim() || "/bin/zsh";
  }

  if (editingSessionId) {
    // Editing existing session
    const session = sessions.get(editingSessionId);
    if (session) {
      const oldAgentType = session.agentType;
      const oldEnvVars = session.envVars;
      session.name = name;
      session.agentType = agentType;
      session.command = command;
      session.workingDir = workingDirInput.value.trim() || DEFAULT_WORKING_DIR;
      session.envVars = envVarsToJson(envVarsInput.value);

      // If changing to/from Claude, handle claudeSessionId
      const isClaudeType = agentType === "claude" || agentType === "claude-json";
      if (isClaudeType && !session.claudeSessionId) {
        session.claudeSessionId = crypto.randomUUID();
        session.hasBeenStarted = false;
      } else if (!isClaudeType) {
        session.claudeSessionId = undefined;
      }

      // If agent type changed, mark as not started (new agent = fresh start)
      if (oldAgentType !== agentType) {
        session.hasBeenStarted = false;
      }

      await saveSessionToDb(session);
      renderSessionList();

      // If env vars changed on a running session, restart the process
      // so it picks up the new environment
      if (session.isRunning && oldEnvVars !== session.envVars) {
        console.log(`Env vars changed on running session "${session.name}" — restarting process`);
        if (isJsonAgent(session.agentType)) {
          await killJsonProcessIntentionally(session.id);
          // Small delay to let the process exit cleanly
          await new Promise(r => setTimeout(r, 500));
          await startJsonProcess(session);
        } else if (session.terminal) {
          await invoke("kill_pty", { sessionId: session.id });
          await new Promise(r => setTimeout(r, 500));
          await startSessionProcess(session);
        }
      }
    }
  } else {
    // Creating new session
    const minSortOrder = Math.min(0, ...Array.from(sessions.values()).map(s => s.sortOrder));

    // Generate a Claude session ID for Claude sessions
    const claudeSessionId = (agentType === "claude" || agentType === "claude-json") ? crypto.randomUUID() : undefined;

    const session: Session = {
      id: crypto.randomUUID(),
      name,
      agentType,
      command,
      workingDir: workingDirInput.value.trim() || DEFAULT_WORKING_DIR,
      createdAt: new Date(),
      isRunning: false,
      claudeSessionId,
      hasBeenStarted: false,
      sortOrder: minSortOrder - 1,
      envVars: envVarsToJson(envVarsInput.value),
    };

    sessions.set(session.id, session);
    await saveSessionToDb(session);
    await switchToSession(session.id);
    renderSessionList();
  }

  hideNewSessionModal();
}

// ============================================
// Mobile Navigation
// ============================================

function checkMobileLayout(): boolean {
  return !isPopout && window.matchMedia("(max-width: 768px)").matches;
}

function setMobileView(view: MobileView): void {
  currentMobileView = view;

  if (!isMobileLayout) return;

  document.body.classList.remove("mobile-view-list", "mobile-view-session");
  document.body.classList.add(`mobile-view-${view}`);

  updateMobileHeader();
}

function updateMobileHeader(): void {
  const titleEl = document.getElementById("mobile-session-name");
  const statusEl = document.getElementById("mobile-session-status");

  if (!titleEl || !statusEl) return;

  if (currentMobileView === "list" || !activeSessionId) {
    titleEl.textContent = "Sessions";
    statusEl.classList.remove("running");
    statusEl.style.display = "none";
  } else {
    const session = sessions.get(activeSessionId);
    if (session) {
      titleEl.textContent = session.name;
      statusEl.style.display = "inline-block";
      if (session.isRunning) {
        statusEl.classList.add("running");
      } else {
        statusEl.classList.remove("running");
      }
    }
  }
}

function updateMobileLayout(): void {
  isMobileLayout = checkMobileLayout();

  if (isMobileLayout) {
    if (gridViewActive) setGridView(false, false);
    setMobileView(currentMobileView);
  } else {
    document.body.classList.remove("mobile-view-list", "mobile-view-session");
  }
}

function navigateBackToList(): void {
  if (isMobileLayout) {
    setMobileView("list");
  }
}

function toggleMobileMenu(): void {
  const menu = document.getElementById("mobile-user-menu");
  if (menu) {
    menu.classList.toggle("visible");
  }
}

function hideMobileMenu(): void {
  const menu = document.getElementById("mobile-user-menu");
  if (menu) {
    menu.classList.remove("visible");
  }
}

async function initMobileMenuInfo(): Promise<void> {
  const serverUrlEl = document.getElementById("mobile-server-url");
  const appVersionEl = document.getElementById("mobile-app-version");

  if (appVersionEl) {
    try {
      const version = await getVersion();
      appVersionEl.textContent = version;
    } catch {
      appVersionEl.textContent = "Unknown";
    }
  }

  if (serverUrlEl) {
    serverUrlEl.textContent = window.location.host || "localhost:3857";
  }
}

async function switchToSession(sessionId: string) {
  // A pop-out belongs to one session. Showing another there puts that chat, and
  // its input, under the wrong window title.
  if (popoutSessionId && sessionId !== popoutSessionId) return;

  // Opening a session takes it off the Later bar
  if (!isPopout && sessions.get(sessionId)?.later) bringBackFromLater(sessionId);

  if (gridViewActive) {
    const target = sessions.get(sessionId);
    if (target && isJsonAgent(target.agentType)) {
      // Stay in the grid: make sure the session has a card, then focus it.
      // Picking a session is an explicit request to see it, so it undoes an
      // earlier card close - gridDismissed is filtered in getGridSessions()
      // and would otherwise beat gridPinned, leaving the click doing nothing.
      activeSessionId = sessionId;
      gridDismissed.delete(sessionId);
      gridPinned.add(sessionId);
      syncGridCards();
      focusGridCard(sessionId);
      // Reassert pane visibility: another path may have shown the terminal or
      // chat container, which would split the window with the grid
      updateView();
      renderSessionList();
      return;
    }
    // Terminal sessions can't be embedded in a card - fall back to full view
    setGridView(false);
  }

  // Hide current session UI
  if (activeSessionId) {
    const currentSession = sessions.get(activeSessionId);
    if (currentSession) {
      if (isJsonAgent(currentSession.agentType)) {
        // Hide chat session
        const chatSession = chatSessions.get(activeSessionId);
        if (chatSession) {
          chatSession.containerEl.classList.remove("active");
        }
      } else if (currentSession.terminal) {
        // Hide terminal
        currentSession.terminal.element?.parentElement?.classList.add("hidden");
      }
    }
  }

  activeSessionId = sessionId;
  const session = sessions.get(sessionId);
  if (!session) return;

  // Switch to session view on mobile
  if (isMobileLayout) {
    setMobileView("session");
  }

  // Handle JSON (chat) sessions differently
  if (isJsonAgent(session.agentType)) {
    // Create or show chat UI
    if (!chatSessions.has(sessionId)) {
      await initializeChatView(session);
    }
    showChatSession(sessionId);
    updateView();
    updateStartBanner();
    renderSessionList();
    return;
  }

  // Terminal-based sessions
  // Create terminal view if it doesn't exist (but don't auto-start process)
  if (!session.terminal) {
    await initializeTerminalView(session);
  } else {
    // Ensure terminal has correct theme before showing
    session.terminal.options.theme = getTerminalTheme();
    // Clear WebGL texture atlas to prevent visual artifacts
    if (session.webglAddon) {
      session.webglAddon.clearTextureAtlas();
    }
    // Show existing terminal (display:none prevents fitting, so show first)
    session.terminal.element?.parentElement?.classList.remove("hidden");
    session.fitAddon?.fit();
    session.terminal.focus();
    // Fit again after showing and refresh
    setTimeout(async () => {
      if (session.fitAddon && session.terminal) {
        session.fitAddon.fit();
        // Force a full refresh to redraw content at new size
        session.terminal.refresh(0, session.terminal.rows - 1);
        // Update PTY size if session is running
        if (session.isRunning) {
          const ptyDims = getPtyDimensions(session.terminal.cols, session.terminal.rows);
          await invoke("resize_pty", {
            sessionId: session.id,
            cols: ptyDims.cols,
            rows: ptyDims.rows,
          });
        }
      }
    }, 50);
  }

  // Hide chat container for terminal sessions
  chatContainerEl.style.display = "none";
  terminalContainerEl.style.display = "block";

  updateView();
  updateStartBanner();
  renderSessionList();

  // Focus terminal after all view updates to ensure it receives keyboard input
  // Keep trying until terminal is ready (can take seconds for large buffers)
  const focusTerminal = () => {
    if (session.terminal) {
      session.terminal.focus();
    }
  };

  // Try immediately and then periodically for up to 3 seconds
  focusTerminal();
  const focusInterval = setInterval(focusTerminal, 200);
  setTimeout(() => clearInterval(focusInterval), 3000);
}

/**
 * Initialize terminal view without starting the process.
 * This allows viewing session history without spawning a PTY.
 */
async function initializeTerminalView(session: Session) {
  // Ensure terminal container is visible and sized. In grid view the grid owns
  // the pane, so leave it hidden - showing it here would give two flex:1
  // siblings half the window each.
  if (!gridViewActive) {
    terminalContainerEl.style.display = "block";
    emptyStateEl.style.display = "none";
  }
  terminalContainerEl.style.position = "relative";

  // Create wrapper div for this terminal
  const wrapper = document.createElement("div");
  wrapper.className = "terminal-wrapper";
  wrapper.dataset.sessionId = session.id;
  // Set background to match terminal theme BEFORE adding to DOM to prevent flash
  const isDark = getEffectiveTheme() === "dark";
  wrapper.style.background = isDark ? "#1a1a1a" : "#ffffff";
  // Start hidden, show after terminal is ready
  wrapper.style.opacity = "0";
  terminalContainerEl.appendChild(wrapper);

  const terminal = new Terminal({
    fontFamily: appSettings.font_family || "Menlo, Monaco, 'Courier New', monospace",
    fontSize: appSettings.font_size || 13,
    theme: getTerminalTheme(),
    cursorBlink: true,
    cursorStyle: "block",
    scrollback: 10000,
    allowProposedApi: true,
    // Options that may help with TUI rendering (like Claude Code)
    customGlyphs: true, // Better rendering for box-drawing characters
    rescaleOverlappingGlyphs: true, // Fix overlapping glyphs
    drawBoldTextInBrightColors: false, // More consistent rendering
  });

  const fitAddon = new FitAddon();
  const serializeAddon = new SerializeAddon();
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(serializeAddon);
  terminal.loadAddon(new WebLinksAddon());

  terminal.open(wrapper);

  // Load WebGL addon for better rendering performance (must be after open)
  // Can be disabled in settings if experiencing visual artifacts
  let webglAddon: WebglAddon | undefined;
  if (appSettings.renderer === "webgl") {
    try {
      webglAddon = new WebglAddon();
      webglAddon.onContextLoss(() => {
        webglAddon?.dispose();
        session.webglAddon = undefined;
      });
      terminal.loadAddon(webglAddon);
    } catch (err) {
      console.warn("WebGL addon failed to load, falling back to canvas renderer:", err);
      webglAddon = undefined;
    }
  }

  session.terminal = terminal;
  session.fitAddon = fitAddon;
  session.serializeAddon = serializeAddon;
  session.webglAddon = webglAddon;

  // Try to restore saved terminal buffer
  try {
    const savedBuffer: string | null = await invoke("load_terminal_buffer", { sessionId: session.id });
    if (savedBuffer) {
      terminal.write(savedBuffer);
    }
  } catch (err) {
    console.error("Failed to load terminal buffer:", err);
  }

  // Fit after a short delay to ensure container is properly sized
  await new Promise(resolve => setTimeout(resolve, 100));
  fitAddon.fit();

  // Fit again after another delay to handle any layout changes
  await new Promise(resolve => setTimeout(resolve, 200));
  fitAddon.fit();

  // Show the wrapper now that terminal is ready
  wrapper.style.opacity = "1";

  // Custom key handler - intercept keys before they go to PTY
  terminal.attachCustomKeyEventHandler((event) => {
    // Shift+Enter - send newline
    if (event.key === "Enter" && event.shiftKey) {
      if (event.type === "keydown" && session.isRunning) {
        invoke("write_pty", { sessionId: session.id, data: "\n" });
      }
      return false;
    }
    // Ctrl+Tab / Ctrl+Shift+Tab - cycle sessions (prevent from going to PTY)
    if (event.ctrlKey && event.key === "Tab") {
      if (event.type === "keydown") {
        cycleSessions(event.shiftKey ? "prev" : "next");
      }
      return false;
    }
    return true;
  });

  // Handle terminal input - only send to PTY if session is running
  terminal.onData(async (data) => {
    if (!session.isRunning) {
      // Session not running - ignore input, user must click banner to start
      return;
    }
    // Record input time for echo filtering in activity indicator
    recordSessionInput(session.id);
    invoke("write_pty", { sessionId: session.id, data });

    // Mark Claude session as started when user sends first input
    if (session.agentType === "claude" && !session.hasBeenStarted) {
      session.hasBeenStarted = true;
      await saveSessionToDb(session);
    }
  });

  // Handle terminal resize - only if running
  terminal.onResize(({ cols, rows }) => {
    if (session.isRunning) {
      const ptyDims = getPtyDimensions(cols, rows);
      invoke("resize_pty", { sessionId: session.id, cols: ptyDims.cols, rows: ptyDims.rows });
    }
  });

  // Handle terminal bell (attention needed)
  terminal.onBell(async () => {
    // Show notification if enabled
    if (appSettings.bell_notifications_enabled) {
      try {
        const win = getCurrentWindow();
        const isFocused = await win.isFocused();
        if (!isFocused) {
          await showNotification(
            "Agent Hub",
            `${session.name} needs attention`
          );
        }
      } catch (err) {
        console.error("Failed to send bell notification:", err);
      }
    }

    // Bounce dock icon if enabled
    if (appSettings.bounce_dock_on_bell) {
      try {
        const win = getCurrentWindow();
        // 1 = informational attention (bounces once)
        // 2 = critical attention (bounces until focused)
        await win.requestUserAttention(1);
      } catch (err) {
        console.error("Failed to request user attention:", err);
      }
    }
  });

  // Set up mobile momentum scrolling
  setupMobileTouchScroll(terminal, wrapper);

  terminal.focus();
}

/**
 * Set up momentum-based touch scrolling for mobile devices.
 * xterm.js intercepts touch events for mouse reporting, which kills native
 * momentum scrolling. This implementation provides native-like inertia scrolling.
 */
function setupMobileTouchScroll(terminal: Terminal, wrapper: HTMLElement): void {
  // Only set up on touch devices
  if (!('ontouchstart' in window)) return;

  // Get the xterm viewport element where scrolling happens
  const viewport = wrapper.querySelector('.xterm-viewport') as HTMLElement | null;
  if (!viewport) return;

  // State for touch tracking
  let touchStartY = 0;
  let touchStartTime = 0;
  let lastTouchY = 0;
  let lastTouchTime = 0;
  let velocity = 0;
  let momentumId: number | null = null;
  let isTracking = false;

  // Velocity samples for smoother momentum calculation
  const velocitySamples: { dy: number; dt: number }[] = [];
  const maxSamples = 5;

  // Physics constants for natural feeling scroll
  const friction = 0.95; // Deceleration per frame (lower = more friction)
  const minVelocity = 0.5; // Stop momentum below this threshold
  const scrollMultiplier = 0.8; // Pixels per velocity unit

  function cancelMomentum(): void {
    if (momentumId !== null) {
      cancelAnimationFrame(momentumId);
      momentumId = null;
    }
    velocity = 0;
  }

  function handleTouchStart(e: TouchEvent): void {
    // Cancel any existing momentum scroll
    cancelMomentum();

    const touch = e.touches[0];
    touchStartY = touch.clientY;
    touchStartTime = performance.now();
    lastTouchY = touch.clientY;
    lastTouchTime = touchStartTime;
    velocitySamples.length = 0;
    isTracking = true;
  }

  function handleTouchMove(e: TouchEvent): void {
    if (!isTracking) return;

    const touch = e.touches[0];
    const currentTime = performance.now();
    const deltaY = lastTouchY - touch.clientY;
    const deltaTime = currentTime - lastTouchTime;

    // Scroll the terminal
    if (Math.abs(deltaY) > 0 && viewport) {
      // Use viewport scrollTop directly for smoother scrolling
      viewport.scrollTop += deltaY;

      // Prevent default to avoid page scroll
      e.preventDefault();
    }

    // Track velocity samples
    if (deltaTime > 0) {
      velocitySamples.push({ dy: deltaY, dt: deltaTime });
      if (velocitySamples.length > maxSamples) {
        velocitySamples.shift();
      }
    }

    lastTouchY = touch.clientY;
    lastTouchTime = currentTime;
  }

  function handleTouchEnd(e: TouchEvent): void {
    if (!isTracking) return;
    isTracking = false;

    // Calculate average velocity from samples
    if (velocitySamples.length > 0) {
      let totalDy = 0;
      let totalDt = 0;
      for (const sample of velocitySamples) {
        totalDy += sample.dy;
        totalDt += sample.dt;
      }
      // Velocity in pixels per millisecond
      velocity = totalDt > 0 ? (totalDy / totalDt) * 16 : 0; // Convert to per-frame
    }

    // Start momentum scrolling if velocity is significant
    if (Math.abs(velocity) > minVelocity) {
      startMomentumScroll();
    }
  }

  function startMomentumScroll(): void {
    function animate(): void {
      if (Math.abs(velocity) < minVelocity || !viewport) {
        cancelMomentum();
        return;
      }

      // Apply scroll
      const scrollAmount = velocity * scrollMultiplier;
      viewport.scrollTop += scrollAmount;

      // Apply friction
      velocity *= friction;

      // Continue animation
      momentumId = requestAnimationFrame(animate);
    }

    momentumId = requestAnimationFrame(animate);
  }

  // Add event listeners with passive: false to allow preventDefault
  viewport.addEventListener('touchstart', handleTouchStart, { passive: true });
  viewport.addEventListener('touchmove', handleTouchMove, { passive: false });
  viewport.addEventListener('touchend', handleTouchEnd, { passive: true });
  viewport.addEventListener('touchcancel', handleTouchEnd, { passive: true });
}

/**
 * Start the session process (spawn PTY or JSON process).
 * Called when user explicitly starts a session or types in an inactive one.
 */
async function startSessionProcess(session: Session) {
  if (session.isRunning) return;

  // Handle JSON sessions differently
  if (isJsonAgent(session.agentType)) {
    await startJsonProcess(session);
    return;
  }

  // Terminal-based sessions require terminal
  if (!session.terminal) return;

  const terminal = session.terminal;

  // For Claude sessions, determine if we should resume
  const shouldResume = session.agentType === "claude" && session.hasBeenStarted === true;

  const ptyDims = getPtyDimensions(terminal.cols, terminal.rows);

  try {
    await invoke("spawn_pty", {
      sessionId: session.id,
      command: session.command,
      workingDir: session.workingDir || null,
      cols: ptyDims.cols,
      rows: ptyDims.rows,
      claudeSessionId: session.claudeSessionId || null,
      resumeSession: shouldResume,
      envVars: session.envVars || null,
    });
    session.isRunning = true;
    updateStartBanner();
    renderSessionList();
  } catch (err) {
    terminal.write(`\x1b[31mError spawning PTY: ${err}\x1b[0m\r\n`);
  }
}

/**
 * Start a JSON streaming process for chat-based sessions.
 */
// Track sessions currently being started to prevent race conditions
const startingJsonSessions = new Set<string>();
// Track sessions that attempted --resume, so we can retry without it on failure
const resumeAttemptedSessions = new Set<string>();
// Track sessions that received an init message from Claude during current run
// (if Claude never sent init, the process failed before actually starting)
const sessionReceivedInit = new Set<string>();
// Sessions whose model has been confirmed by the CLI *this run* - from an init
// message, or from any assistant message (the only signal on a --resume run,
// which emits no init). Until then chatSession.model may be from an older run.
const sessionModelConfirmed = new Set<string>();
// Sessions already warned this run that the CLI is answering as a different
// model than the launch command requested, so the notice isn't repeated.
const sessionModelMismatchWarned = new Set<string>();
// Refusal fallbacks already announced this run, keyed "sessionId:from>to", so
// a session that keeps falling back on every turn gets one notice, not one per turn.
const sessionFallbackNoticed = new Set<string>();
// Track pending user messages that need to be re-sent after a retry
const pendingRetryMessages = new Map<string, string>();
// Count consecutive failed resume attempts per session, so we can retry the
// resume once before falling back to a fresh (context-less) session
const resumeRetryCounts = new Map<string, number>();
// Sessions killed on purpose (model switch, reset, suspend, close). Their exit
// events are expected: the initiator manages state and any restart, so the
// exit handler must not run crash/retry handling — a stale exit event landing
// after the replacement process started would clobber it.
const intentionalKills = new Set<string>();

/**
 * Kill a session's JSON process as part of a deliberate restart/shutdown.
 * Marks the exit as expected and clears the processing UI without the
 * "stopped unexpectedly" alarm.
 */
async function killJsonProcessIntentionally(sessionId: string): Promise<void> {
  intentionalKills.add(sessionId);
  try {
    await invoke("kill_json_process", { sessionId });
  } catch {
    // Might already be dead
  }
  const cs = chatSessions.get(sessionId);
  if (cs && cs.isProcessing) {
    cs.isProcessing = false;
    updateSessionActivityIndicator(sessionId, false);
    const thinkingEl = cs.containerEl.querySelector(".chat-thinking") as HTMLElement;
    if (thinkingEl) thinkingEl.style.display = "none";
  }
}

/**
 * Wait for an in-flight turn to finish before restarting a session (e.g. a
 * model switch). Killing the CLI mid-turn risks losing the tail of the
 * transcript. Returns false if the turn was still running at the timeout.
 */
async function waitForTurnEnd(sessionId: string, timeoutMs: number = 120000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!chatSessions.get(sessionId)?.isProcessing) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return !chatSessions.get(sessionId)?.isProcessing;
}

async function startJsonProcess(session: Session) {
  if (session.isRunning) return;

  // Prevent multiple concurrent start attempts
  if (startingJsonSessions.has(session.id)) return;
  startingJsonSessions.add(session.id);

  const chatSession = chatSessions.get(session.id);
  if (!chatSession) {
    startingJsonSessions.delete(session.id);
    return;
  }

  // For claude-json sessions, determine if we should resume
  const shouldResume = session.hasBeenStarted === true && !!session.claudeSessionId;
  if (shouldResume) {
    resumeAttemptedSessions.add(session.id);
  }

  chatSession.statusEl.textContent = "Starting...";
  chatSession.statusEl.className = "chat-status";

  // Check if this is a resume (session already has an init message)
  const existingInit = chatSession.messagesEl.querySelector(".init-details");
  const isResume = existingInit !== null;

  if (!existingInit) {
    // First time - insert a placeholder init message at the top
    const initPlaceholder = document.createElement("div");
    initPlaceholder.className = "chat-message system init-details";
    initPlaceholder.innerHTML = `
      <div class="init-header">Session starting...</div>
      <div class="init-main">${session.workingDir || "~"}</div>
    `;
    // Insert at the beginning, not end
    const firstChild = chatSession.messagesEl.firstChild;
    if (firstChild) {
      chatSession.messagesEl.insertBefore(initPlaceholder, firstChild);
    } else {
      chatSession.messagesEl.appendChild(initPlaceholder);
    }
  } else {
    // Resuming - add a session resumed event
    addSessionEvent(session.id, "resumed");
  }

  try {
    await invoke("spawn_json_process", {
      sessionId: session.id,
      command: session.command,
      workingDir: session.workingDir || null,
      claudeSessionId: session.claudeSessionId || null,
      resumeSession: shouldResume,
      envVars: session.envVars || null,
    });
    // Note: isRunning will be set by the json-process-started event
  } catch (err) {
    chatSession.statusEl.textContent = `Error: ${err}`;
    chatSession.statusEl.className = "chat-status error";
    addChatMessage(session.id, {
      type: "system",
      subtype: "error",
      result: `Failed to start process: ${err}`,
    });
  } finally {
    startingJsonSessions.delete(session.id);
  }
}

/**
 * Suspend a session: stop the process but keep the session, its history and
 * its row in the sidebar. Same semantics as `/exit` in a chat - it drops out
 * of the Active group (and the grid) and resumes on the next message.
 *
 * This is what the × means anywhere a row is listed *because it's running*:
 * the Active group and grid cards. The × on a stopped session in the main list
 * still means closeSession() - destructive is the right call there.
 */
async function suspendSession(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session || !session.isRunning) return;

  if (isJsonAgent(session.agentType)) {
    await killJsonProcessIntentionally(sessionId);
  } else {
    await invoke("kill_pty", { sessionId });
  }
  session.isRunning = false;

  const chatSession = chatSessions.get(sessionId);
  if (chatSession) {
    chatSession.statusEl.textContent = "Suspended";
    chatSession.statusEl.className = "chat-status";
    addChatMessage(sessionId, {
      type: "system",
      subtype: "stopped",
      result: "Session suspended. Send a message to resume.",
    });
  }

  renderSessionList();
  if (gridViewActive) syncGridCards();
}

/**
 * Restart a running session's process in place: same conversation (it comes
 * back with --resume), but a fresh CLI, so it loads MCP servers, skills,
 * settings and CLAUDE.md changes made since it started. Waits for an
 * in-flight turn first so the transcript isn't cut short.
 */
async function restartSession(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (!session.isRunning) {
    addChatMessage(sessionId, { type: "system", result: "Starting session..." });
    await startSessionProcess(session);
    return;
  }
  if (chatSessions.get(sessionId)?.isProcessing) {
    addChatMessage(sessionId, { type: "system", result: "Waiting for the current turn to finish before restarting… (Esc interrupts it)" });
    if (!(await waitForTurnEnd(sessionId))) {
      addChatMessage(sessionId, { type: "system", result: "⚠️ Turn still running after 2 minutes — restarting anyway; the in-flight turn may be cut short." });
    }
  }
  if (isJsonAgent(session.agentType)) {
    await killJsonProcessIntentionally(sessionId);
  } else {
    await invoke("kill_pty", { sessionId });
  }
  session.isRunning = false;
  // Let the old process exit before its replacement resumes the same transcript
  await new Promise((r) => setTimeout(r, 500));
  addChatMessage(sessionId, {
    type: "system",
    result: "Restarting session to reload MCP servers, skills and settings. The conversation carries on.",
  });
  await startSessionProcess(session);
  renderSessionList();
  if (gridViewActive) syncGridCards();
}

async function closeSession(sessionId: string) {
  const session = sessions.get(sessionId);
  if (!session) {
    console.warn("closeSession: session not found in Map, cleaning up orphaned UI", sessionId);
    // Clean up any orphaned UI elements
    const orphanedItem = sessionListEl.querySelector(`[data-session-id="${sessionId}"]`);
    if (orphanedItem) orphanedItem.remove();
    // Also try to delete from database in case it's there
    try {
      await deleteSessionFromDb(sessionId);
    } catch (e) {
      // Ignore - may not exist
    }
    return;
  }

  // Save to recently closed database before deleting
  const closedSession: RecentlyClosedSession = {
    id: session.id,
    name: session.name,
    agentType: session.agentType,
    command: session.command,
    workingDir: session.workingDir,
    claudeSessionId: session.claudeSessionId,
    closedAt: new Date(),
  };
  await saveRecentlyClosed(closedSession);
  await loadRecentlyClosed(); // Refresh the list from database

  // Kill process (PTY or JSON)
  if (isJsonAgent(session.agentType)) {
    killJsonProcessIntentionally(sessionId);
    // Remove chat UI
    const chatSession = chatSessions.get(sessionId);
    if (chatSession) {
      chatSession.containerEl.remove();
      chatSessions.delete(sessionId);
    }
  } else {
    invoke("kill_pty", { sessionId });
    // Remove terminal DOM
    const wrapper = terminalContainerEl.querySelector(`[data-session-id="${sessionId}"]`);
    if (wrapper) {
      session.terminal?.dispose();
      wrapper.remove();
    }
  }

  // Delete from database (including terminal buffer)
  await deleteSessionFromDb(sessionId);
  await deleteTerminalBuffer(sessionId);

  sessions.delete(sessionId);
  poppedOutSessions.delete(sessionId);
  void emit("hub-session-closed", { id: sessionId });

  // Switch to another session or show empty state
  if (activeSessionId === sessionId) {
    const remaining = Array.from(sessions.values()).filter((s) => !s.later).map((s) => s.id);
    if (remaining.length > 0) {
      switchToSession(remaining[remaining.length - 1]);
    } else {
      activeSessionId = null;
      updateView();
    }
  }

  renderSessionList();
}

// Recently closed functions
function reopenLastClosedSession() {
  if (recentlyClosed.length > 0) {
    restoreRecentlyClosed(0);
  }
}

async function restoreRecentlyClosed(index: number) {
  const closed = recentlyClosed[index];
  if (!closed) return;

  // Remove from database
  await invoke("delete_recently_closed", { sessionId: closed.id });
  await loadRecentlyClosed(); // Refresh the list from database

  // Calculate sort order
  const minSortOrder = Math.min(0, ...Array.from(sessions.values()).map(s => s.sortOrder));

  // Create the session with the saved settings
  const session: Session = {
    id: crypto.randomUUID(),
    name: closed.name,
    agentType: closed.agentType,
    command: closed.command,
    workingDir: closed.workingDir,
    createdAt: new Date(),
    isRunning: false,
    claudeSessionId: closed.claudeSessionId, // Preserve for --resume
    // Set it here rather than relying on the history load to flip it: the
    // start below can run before that lands, and without the flag the CLI is
    // spawned without --resume - a new conversation that knows nothing.
    hasBeenStarted: !!closed.claudeSessionId,
    sortOrder: minSortOrder - 1,
  };

  sessions.set(session.id, session);
  await saveSessionToDb(session);
  await switchToSession(session.id);
  await startSessionProcess(session);
  renderSessionList();
}

// Database helpers for recently closed sessions
async function saveRecentlyClosed(session: RecentlyClosedSession): Promise<void> {
  await invoke("save_recently_closed", {
    session: {
      id: session.id,
      name: session.name,
      agent_type: session.agentType,
      command: session.command,
      working_dir: session.workingDir,
      claude_session_id: session.claudeSessionId || null,
      closed_at: session.closedAt.toISOString(),
    },
  });
}

async function loadRecentlyClosed(): Promise<void> {
  try {
    const data = await invoke<Array<{
      id: string;
      name: string;
      agent_type: string;
      command: string;
      working_dir: string;
      claude_session_id: string | null;
      closed_at: string;
    }>>("get_recently_closed");

    recentlyClosed = data.map((d) => ({
      id: d.id,
      name: d.name,
      agentType: d.agent_type as RecentlyClosedSession["agentType"],
      command: d.command,
      workingDir: d.working_dir,
      claudeSessionId: d.claude_session_id || undefined,
      closedAt: new Date(d.closed_at),
    }));

    // Update the History menu with recently closed sessions
    await invoke("update_history_menu", {
      sessions: data,
    });
  } catch (err) {
    console.error("Failed to load recently closed sessions:", err);
    recentlyClosed = [];
  }
}

async function renameSession(sessionId: string, newName: string) {
  const session = sessions.get(sessionId);
  if (session) {
    session.name = newName.trim() || session.name;
    await saveSessionToDb(session);
    renderSessionList();
  }
}

// Helper function to cycle through sessions
function cycleSessions(direction: "next" | "prev"): void {
  let sessionArray: Session[];

  if (appSettings.show_active_sessions_group) {
    // When active sessions group is enabled, cycle only through running sessions
    sessionArray = Array.from(sessions.values())
      .filter(s => s.isRunning)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    // Fall back to all sessions if none are running
    if (sessionArray.length === 0) {
      sessionArray = getFilteredAndSortedSessions();
    }
  } else {
    sessionArray = getFilteredAndSortedSessions();
  }

  // Stepping through sessions mustn't take the set-aside ones off the Later bar
  sessionArray = sessionArray.filter(s => !s.later);

  if (sessionArray.length > 1 && activeSessionId) {
    const currentIndex = sessionArray.findIndex(s => s.id === activeSessionId);
    let nextIndex: number;
    if (direction === "prev") {
      nextIndex = currentIndex <= 0 ? sessionArray.length - 1 : currentIndex - 1;
    } else {
      nextIndex = currentIndex >= sessionArray.length - 1 ? 0 : currentIndex + 1;
    }
    switchToSession(sessionArray[nextIndex].id);
  } else if (sessionArray.length === 1 && activeSessionId !== sessionArray[0].id) {
    switchToSession(sessionArray[0].id);
  }
}

// Helper function to get sessions filtered and sorted (used by renderSessionList and keyboard shortcuts)
// Returns sessions in visual order - when folders are active, unfiled sessions come first,
// then sessions grouped by folder in folder sort order.
function getFilteredAndSortedSessions(): Session[] {
  let filteredSessions = Array.from(sessions.values());

  if (searchQuery) {
    filteredSessions = filteredSessions.filter(session => {
      const nameMatch = session.name.toLowerCase().includes(searchQuery);
      const agentMatch = session.agentType.toLowerCase().includes(searchQuery);
      const dirMatch = session.workingDir.toLowerCase().includes(searchQuery);
      return nameMatch || agentMatch || dirMatch;
    });
  }

  // Apply sorting
  let sortedSessions: Session[];
  switch (currentSort) {
    case "name":
      sortedSessions = filteredSessions.sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      break;
    case "date":
      sortedSessions = filteredSessions.sort((a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime()
      );
      break;
    case "agent":
      sortedSessions = filteredSessions.sort((a, b) =>
        a.agentType.localeCompare(b.agentType)
      );
      break;
    case "custom":
    default:
      sortedSessions = filteredSessions.sort((a, b) =>
        a.sortOrder - b.sortOrder
      );
      break;
  }

  // When folders are active, reorder to match visual layout:
  // unfiled sessions first, then sessions grouped by folder sort order
  // (skip collapsed folders so ctrl+tab skips hidden sessions)
  const useFolders = !searchQuery && currentSort === "custom" && folders.size > 0;
  if (useFolders) {
    const unfiled = sortedSessions.filter(s => !s.folderId);
    const sortedFolders = Array.from(folders.values()).sort((a, b) => a.sortOrder - b.sortOrder);
    const folderOrdered: Session[] = [...unfiled];
    for (const folder of sortedFolders) {
      if (!folder.collapsed) {
        const folderSessions = sortedSessions.filter(s => s.folderId === folder.id);
        folderOrdered.push(...folderSessions);
      }
    }
    return folderOrdered;
  }

  return sortedSessions;
}

// ----------------------------------------------------------------------
//  Search overlay
//
//  When the sidebar search input has 3+ chars we show a full-area
//  overlay above whatever's in #main. It lists every FTS hit grouped
//  by session, with before/after context lines fetched per-hit. Clicking
//  a card opens the session and scrolls to the matching message.
//  Clearing the input (or pressing Esc) just hides the overlay — the
//  underlying chat stays mounted, so you're back exactly where you were.
// ----------------------------------------------------------------------

interface SearchHit {
  message_id: number;
  session_id: string;
  session_name: string | null;
  claude_session_id: string;
  uuid: string;
  file_path: string;
  file_offset: number;
  role: string;
  ts: number;
  snippet: string;
  rank: number;
}

interface ContextEntry {
  uuid: string;
  role: string;
  ts: number;
  turn_index: number;
  message: Record<string, unknown>;
}
interface MessageContext {
  before: ContextEntry[];
  hit: ContextEntry | null;
  after: ContextEntry[];
}

let searchOverlayTimer: number | null = null;
let searchOverlaySeq = 0;
let pendingScrollTargetUuid: string | null = null;

/// Snapshot of the last search the user jumped from. Used by the
/// "Back to search results" pill to re-render the overlay instantly
/// without a re-query when the user wants to back out of a hit.
let lastSearchSnapshot: { query: string; hits: SearchHit[] } | null = null;

function scheduleContentSearch(rawQuery: string) {
  if (searchOverlayTimer !== null) {
    window.clearTimeout(searchOverlayTimer);
    searchOverlayTimer = null;
  }
  const query = rawQuery.trim();
  const overlay = document.getElementById("search-overlay");
  if (!overlay) return;

  if (query.length < 3) {
    overlay.hidden = true;
    return;
  }

  // Show overlay immediately with a loading state, then fill in hits.
  overlay.hidden = false;
  setOverlayQuery(query, null);
  showOverlayMessage('<div class="search-result-loading">Searching…</div>');

  const seq = ++searchOverlaySeq;
  searchOverlayTimer = window.setTimeout(async () => {
    searchOverlayTimer = null;
    try {
      const hits = await invoke<SearchHit[]>("search_messages", { query, limit: 100 });
      if (seq !== searchOverlaySeq) return;
      await renderSearchOverlay(hits, query);
    } catch (err) {
      if (seq !== searchOverlaySeq) return;
      showOverlayMessage(
        `<div class="search-result-empty">Search error: ${escapeHtml(String(err))}</div>`
      );
    }
  }, 220);
}

function setOverlayQuery(query: string, count: number | null) {
  const q = document.getElementById("search-overlay-query");
  const c = document.getElementById("search-overlay-count");
  if (q) q.textContent = `"${query}"`;
  if (c) c.textContent = count == null ? "" : `· ${count} match${count === 1 ? "" : "es"}`;
}

function showOverlayMessage(html: string) {
  const list = document.getElementById("search-overlay-results");
  if (list) list.innerHTML = html;
}

async function renderSearchOverlay(hits: SearchHit[], query: string) {
  const list = document.getElementById("search-overlay-results");
  if (!list) return;
  setOverlayQuery(query, hits.length);
  // Snapshot for the "Back" pill — overwritten every render so it's
  // always the most recent thing the user saw.
  lastSearchSnapshot = { query, hits };

  if (hits.length === 0) {
    showOverlayMessage(`<div class="search-result-empty">No matches for "${escapeHtml(query)}"</div>`);
    return;
  }

  // Group hits by session (preserves rank order within each group).
  const groups = new Map<string, { name: string; hits: SearchHit[] }>();
  for (const hit of hits) {
    const key = hit.session_id;
    if (!groups.has(key)) {
      groups.set(key, { name: hit.session_name || "(unnamed)", hits: [] });
    }
    groups.get(key)!.hits.push(hit);
  }

  list.innerHTML = "";
  for (const [sessionId, group] of groups) {
    const groupEl = document.createElement("div");
    groupEl.className = "search-session-group";

    const headerEl = document.createElement("div");
    headerEl.className = "search-session-header";
    const latestTs = group.hits.reduce((m, h) => (h.ts > m ? h.ts : m), 0);
    const latest = latestTs > 0 ? formatHitDate(latestTs) : null;
    headerEl.innerHTML = `
      <span class="session-name">${escapeHtml(group.name)}</span>
      <span class="session-folder">${escapeHtml(formatFolderBreadcrumb(sessionId))}</span>
      ${latest ? `<span class="session-last" title="Latest match in this session: ${escapeHtml(latest.full)}">latest match: ${escapeHtml(latest.short)}</span>` : ""}
      <span class="session-hits">${group.hits.length} hit${group.hits.length === 1 ? "" : "s"}</span>
    `;
    groupEl.appendChild(headerEl);

    for (const hit of group.hits) {
      groupEl.appendChild(buildHitCard(hit));
    }

    list.appendChild(groupEl);
  }

  // Lazy-fetch context for each card as it scrolls into view.
  const cards = list.querySelectorAll<HTMLElement>(".search-result-card[data-needs-context]");
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const el = entry.target as HTMLElement;
      io.unobserve(el);
      void hydrateCardContext(el);
    }
  }, { rootMargin: "200px" });
  cards.forEach((c) => io.observe(c));
}

function buildHitCard(hit: SearchHit): HTMLElement {
  const card = document.createElement("div");
  card.className = "search-result-card";
  card.dataset.messageId = String(hit.message_id);
  card.dataset.sessionId = hit.session_id;
  card.dataset.uuid = hit.uuid;
  card.dataset.needsContext = "1";

  const date = hit.ts > 0 ? formatHitDate(hit.ts) : null;
  const sessionName = hit.session_name || "(unnamed)";

  card.innerHTML = `
    <div class="search-result-meta">
      <span class="search-result-role ${hit.role}">${hit.role}</span>
      <span class="search-result-session" title="${escapeHtml(sessionName)}">${escapeHtml(sessionName)}</span>
      ${date ? `<span class="search-result-time" title="${escapeHtml(date.full)}">${escapeHtml(date.short)}</span>` : ""}
      <span class="search-result-turn">msg …</span>
    </div>
    <div class="search-result-context">
      <div class="search-result-line is-hit">
        <div class="line-role">${hit.role}</div>
        <div class="line-text">${hit.snippet}</div>
      </div>
    </div>
    <div class="search-result-actions">Open in session →</div>
  `;

  card.addEventListener("click", () => jumpToSearchHit(hit));
  return card;
}

async function hydrateCardContext(card: HTMLElement) {
  const messageId = Number(card.dataset.messageId);
  if (!messageId) return;
  let ctx: MessageContext;
  try {
    ctx = await invoke<MessageContext>("get_message_context", {
      messageId,
      before: 3,
      after: 3,
    });
  } catch {
    card.removeAttribute("data-needs-context");
    return;
  }

  // Replace the single hit-line with a stack of context + the highlighted hit.
  // Tool_result-only `user` records (the CLI's wire format for tool output
  // sent back to Claude) are dropped — they're noise, not user-visible
  // content. The hit itself is always shown.
  const ctxEl = card.querySelector(".search-result-context") as HTMLElement | null;
  if (!ctxEl) return;
  ctxEl.innerHTML = "";
  const items = [
    ...ctx.before.map((e) => ({ entry: e, hit: false })),
    ...(ctx.hit ? [{ entry: ctx.hit, hit: true }] : []),
    ...ctx.after.map((e) => ({ entry: e, hit: false })),
  ].filter(({ entry, hit }) => hit || isMeaningfulContextEntry(entry));

  for (const { entry, hit } of items) {
    const line = document.createElement("div");
    line.className = `search-result-line${hit ? " is-hit" : ""}`;
    const text = extractRenderableText(entry.message);
    line.innerHTML = `
      <div class="line-role">${escapeHtml(entry.role)}</div>
      <div class="line-text">${escapeHtml(text || "(empty)")}</div>
    `;
    ctxEl.appendChild(line);
  }

  if (ctx.hit) {
    const msgLabel = card.querySelector(".search-result-turn");
    if (msgLabel) msgLabel.textContent = `msg ${ctx.hit.turn_index}`;
  }
  card.removeAttribute("data-needs-context");
}

/// True if this context entry contains text the user would care to see.
/// Filters out user records that are pure tool_result wrappers, attachments
/// without any human-readable surface, etc.
function isMeaningfulContextEntry(entry: ContextEntry): boolean {
  const text = extractRenderableText(entry.message);
  if (text.trim().length > 0) return true;
  return false;
}

// Pull a short, plain-text representation from a JSONL message Value.
function extractRenderableText(msg: Record<string, unknown>): string {
  if (!msg || typeof msg !== "object") return "";
  const inner = (msg as any).message;
  if (typeof inner?.content === "string") return inner.content;
  if (Array.isArray(inner?.content)) {
    const parts: string[] = [];
    for (const block of inner.content) {
      if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
      else if (block?.type === "thinking" && typeof block.thinking === "string") parts.push(block.thinking);
      else if (block?.type === "tool_use") {
        const name = block.name ?? "tool_use";
        const input = block.input ? JSON.stringify(block.input) : "";
        parts.push(input ? `${name}: ${input.length > 80 ? input.slice(0, 80) + "…" : input}` : name);
      }
      // tool_result and image blocks are intentionally skipped — they're
      // either noise (tool_result) or non-text (image). If a user record
      // is *only* tool_results, the caller filters it out entirely.
    }
    return parts.join("\n");
  }
  if (typeof (msg as any).content === "string") return (msg as any).content;
  if ((msg as any).attachment?.type) return `[${(msg as any).attachment.type}]`;
  return "";
}

// Format a unix-millis timestamp for search results: shows enough info
// to tell you *when* without being verbose. Hover for full ISO.
function formatHitDate(ms: number): { short: string; full: string } {
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday = d.toDateString() === yesterday.toDateString();
  const sameYear = d.getFullYear() === now.getFullYear();
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

  let short: string;
  if (sameDay) short = `today ${time}`;
  else if (isYesterday) short = `yesterday ${time}`;
  else if ((now.getTime() - ms) < 7 * 86_400_000) {
    short = `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  } else if (sameYear) {
    short = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } else {
    short = d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }
  return { short, full: d.toLocaleString() };
}

function formatFolderBreadcrumb(sessionId: string): string {
  const session = sessions.get(sessionId);
  if (!session?.folderId) return "";
  const folder = folders.get(session.folderId);
  return folder ? `· ${folder.name}` : "";
}

function formatRelativeTime(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(2)}`;
}

async function jumpToSearchHit(hit: SearchHit) {
  pendingScrollTargetUuid = hit.uuid;
  // Hide the overlay first so the chat is visible underneath. The sidebar
  // search input keeps its value (handy for picking another result later).
  const overlay = document.getElementById("search-overlay");
  if (overlay) overlay.hidden = true;
  // Show the "Back" pill so the user can reverse this if they clicked the
  // wrong hit. The pill itself reads from lastSearchSnapshot.
  showSearchBackPill();
  if (activeSessionId !== hit.session_id) {
    await switchToSession(hit.session_id);
  }
  scrollToPendingTarget();
}

function showSearchBackPill() {
  const pill = document.getElementById("search-back-pill");
  const queryEl = document.getElementById("search-back-pill-query");
  if (!pill || !queryEl || !lastSearchSnapshot) return;
  queryEl.textContent = `"${lastSearchSnapshot.query}"`;
  pill.hidden = false;
}

function hideSearchBackPill() {
  const pill = document.getElementById("search-back-pill");
  if (pill) pill.hidden = true;
}

/// Re-open the overlay from the cached snapshot. Instant — no re-query.
function reopenSearchOverlayFromSnapshot() {
  if (!lastSearchSnapshot) return;
  const overlay = document.getElementById("search-overlay");
  if (!overlay) return;
  // Sync sidebar input so closing the overlay later behaves correctly.
  if (sessionSearchInput && sessionSearchInput.value !== lastSearchSnapshot.query) {
    sessionSearchInput.value = lastSearchSnapshot.query;
    searchQuery = lastSearchSnapshot.query.toLowerCase();
    renderSessionList();
  }
  overlay.hidden = false;
  setOverlayQuery(lastSearchSnapshot.query, lastSearchSnapshot.hits.length);
  // Render synchronously from cache.
  void renderSearchOverlay(lastSearchSnapshot.hits, lastSearchSnapshot.query);
  hideSearchBackPill();
}

function scrollToPendingTarget() {
  if (!pendingScrollTargetUuid) return;
  const uuid = pendingScrollTargetUuid;
  revealEarlierMessage(uuid);
  revealActivityMessage(uuid);
  const tryFind = (attemptsLeft: number) => {
    const el = document.querySelector(
      `.chat-message[data-uuid="${CSS.escape(uuid)}"]`
    ) as HTMLElement | null;
    if (el) {
      pendingScrollTargetUuid = null;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.remove("scroll-target-flash");
      void el.offsetWidth;
      el.classList.add("scroll-target-flash");
      return;
    }
    if (attemptsLeft > 0) {
      window.setTimeout(() => tryFind(attemptsLeft - 1), 120);
    } else {
      pendingScrollTargetUuid = null;
    }
  };
  tryFind(15); // ~1.8s window for slow renders
}

/**
 * Schedule a session list render on the next animation frame.
 * Multiple calls coalesce into a single render, reducing redundant DOM work.
 */
function scheduleRenderSessionList() {
  if (renderSessionListPending) return;
  renderSessionListPending = true;
  nextFrame(() => {
    renderSessionListPending = false;
    renderSessionListImmediate();
  });
}

/**
 * Render the session list immediately (use scheduleRenderSessionList for coalescing).
 */
/** Grid card headers and the window title follow the session's name and subtitle. */
function refreshSessionTitles(): void {
  for (const card of gridContainerEl.querySelectorAll<HTMLElement>(".grid-card")) {
    const session = card.dataset.sessionId ? sessions.get(card.dataset.sessionId) : undefined;
    if (!session) continue;
    const titleEl = card.querySelector(".grid-card-title");
    if (titleEl && titleEl.textContent !== session.name) {
      titleEl.textContent = session.name;
      titleEl.setAttribute("title", session.name);
    }
    const subEl = card.querySelector<HTMLElement>(".grid-card-subtitle");
    if (subEl) {
      const sub = session.aiTitle ?? "";
      if (subEl.textContent !== sub) subEl.textContent = sub;
      subEl.title = sub;
    }
  }
  void refreshMainWindowTitle();
}

// The title the window was created with ("Agent Hub" or "Agent Hub (Dev)")
let baseWindowTitle: string | null = null;
let lastWindowTitle: string | null = null;

/**
 * Main window title bar: the selected session and its subtitle in single
 * view, so the subtitle has room the sidebar row doesn't. Grid view and the
 * empty state fall back to the app name.
 */
async function refreshMainWindowTitle(): Promise<void> {
  if (isPopout) return;
  try {
    const win = getCurrentWindow();
    if (baseWindowTitle === null) baseWindowTitle = await win.title();
    const session = !gridViewActive && activeSessionId ? sessions.get(activeSessionId) : undefined;
    const title = session
      ? `${session.name}${session.aiTitle ? ` · ${session.aiTitle}` : ""} — ${baseWindowTitle}`
      : baseWindowTitle;
    // Runs on every session list render; skip the IPC round trips when unchanged
    if (title === lastWindowTitle) return;
    lastWindowTitle = title;
    await win.setTitle(title);
  } catch (err) {
    console.error("Failed to set window title:", err);
  }
}

function renderSessionListImmediate() {
  refreshSessionTitles();
  perfStart("renderSessionList");
  sessionListEl.innerHTML = "";
  activeSessionsEl.innerHTML = "";

  // Keep grid cards in sync with session membership (isRunning changes
  // always funnel through this render)
  if (gridViewActive) syncGridCards();
  renderLaterBar();

  // Same funnel: any change to what's open lands here, so this is where the
  // working set gets persisted for the next launch
  saveOpenSessionsIfChanged();

  const sortedSessions = getFilteredAndSortedSessions();

  // Show "no results" message if search has no matches
  if (sortedSessions.length === 0 && searchQuery) {
    const noResults = document.createElement("div");
    noResults.className = "no-results";
    noResults.textContent = `No sessions match "${searchQuery}"`;
    sessionListEl.appendChild(noResults);
    return;
  }

  // Render "Active Sessions" docked group above the scrollable list
  if (appSettings.show_active_sessions_group) {
    const runningSessions = Array.from(sessions.values())
      .filter(s => s.isRunning && !isPrReviewSession(s) && !s.later)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    if (runningSessions.length > 0) {
      const activeHeaderEl = document.createElement("div");
      activeHeaderEl.className = "active-sessions-header";
      activeHeaderEl.innerHTML = `
        <span class="active-sessions-icon">&#x25CF;</span>
        <span class="active-sessions-label">Active</span>
        <span class="active-sessions-count">${runningSessions.length}</span>
      `;
      activeSessionsEl.appendChild(activeHeaderEl);

      for (const session of runningSessions) {
        const item = createSessionItem(session, -1);
        item.classList.add("active-sessions-item");
        item.querySelector(".close-btn")?.setAttribute("title", "Suspend session (stop, keep history)");
        activeSessionsEl.appendChild(item);
      }
    }
  }

  // Track visible index for keyboard shortcuts (⌘1-9)
  let visibleIndex = 0;

  // When searching or sort != "custom", render flat list (no folder grouping)
  const useFolders = !searchQuery && currentSort === "custom" && folders.size > 0;

  if (useFolders) {
    // Render unfiled sessions first (no folder header)
    const unfiled = sortedSessions.filter(s => !s.folderId);
    for (const session of unfiled) {
      sessionListEl.appendChild(createSessionItem(session, visibleIndex++));
    }

    // Render each folder with its sessions
    const sortedFolders = Array.from(folders.values()).sort((a, b) => a.sortOrder - b.sortOrder);
    for (const folder of sortedFolders) {
      const folderSessions = sortedSessions.filter(s => s.folderId === folder.id);

      // Render folder header
      const headerEl = document.createElement("div");
      headerEl.className = "folder-header";
      headerEl.dataset.folderId = folder.id;
      headerEl.innerHTML = `
        <div class="folder-drag-handle" title="Drag to reorder">⋮⋮</div>
        <span class="folder-toggle">${folder.collapsed ? "▸" : "▾"}</span>
        <span class="folder-name">${escapeHtml(folder.name)}</span>
        <span class="folder-count">${folderSessions.length}</span>
      `;

      // Folder drag handle
      const folderDragHandle = headerEl.querySelector(".folder-drag-handle") as HTMLElement;
      if (folderDragHandle) {
        folderDragHandle.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
          isDragging = true;
          draggedFolderId = folder.id;
          dragStartY = e.clientY;
          headerEl.classList.add("dragging");
          document.body.style.cursor = "grabbing";
        });
      }

      // Click to toggle collapse
      headerEl.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        // Don't toggle when clicking on an inline rename input or drag handle
        if (target.tagName === "INPUT" || target.classList.contains("folder-drag-handle")) return;
        toggleFolderCollapsed(folder.id);
      });

      // Double-click folder name to rename
      const folderNameEl = headerEl.querySelector(".folder-name")!;
      folderNameEl.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        startRenamingFolder(folder.id, folderNameEl as HTMLElement);
      });

      // Right-click context menu on folder
      headerEl.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        showFolderContextMenu(e.clientX, e.clientY, folder.id);
      });

      sessionListEl.appendChild(headerEl);

      // Render sessions in this folder (if not collapsed)
      if (!folder.collapsed) {
        for (const session of folderSessions) {
          const item = createSessionItem(session, visibleIndex++);
          item.classList.add("folder-session");
          sessionListEl.appendChild(item);
        }
      }
    }
  } else {
    // Flat list (searching, or non-custom sort, or no folders exist)
    for (const session of sortedSessions) {
      sessionListEl.appendChild(createSessionItem(session, visibleIndex++));
    }
  }

  // After rebuilding the DOM, update all processing indicators
  // This ensures the correct state is shown even after full re-render
  for (const [sessionId, chatSession] of chatSessions) {
    if (chatSession.isProcessing) {
      updateSessionActivityIndicator(sessionId, true);
    }
  }
  perfEnd("renderSessionList");
}

function createSessionItem(session: Session, index: number): HTMLElement {
  const item = document.createElement("div");
  // Preserve activity state across re-renders
  const isSessionActive = activityState.get(session.id)?.isActive || false;
  item.className = `session-item${session.id === activeSessionId ? " active" : ""}${isSessionActive ? " session-active" : ""}${session.later ? " set-aside" : ""}`;
  item.dataset.sessionId = session.id;

  // Only show agent badge for non-Claude sessions (most are Claude, so skip to save space)
  const isClaudeSession = session.agentType === "claude" || session.agentType === "claude-json";
  const agentBadgeClass = session.agentType === "codex" ? "codex" :
                         session.agentType === "aider" ? "aider" : "";
  const agentBadgeHtml = isClaudeSession ? "" :
    `<div class="meta"><span class="agent-badge ${agentBadgeClass}">${getAgentLabel(session.agentType)}</span></div>`;

  // Show shortcut indicator for first 10 sessions (⌘1-9, ⌘0)
  const shortcutKey = index >= 0 && index < 9 ? String(index + 1) : index === 9 ? "0" : null;
  const shortcutHtml = shortcutKey ? `<span class="shortcut-hint">⌘${shortcutKey}</span>` : "";

  // Determine status class - for JSON sessions, show processing state with blue pulsing dot
  const chatSession = chatSessions.get(session.id);
  const isProcessing = chatSession?.isProcessing || false;
  const statusClass = isProcessing ? "processing" : (session.isRunning ? "running" : "");

  const chip = cacheChip(session);
  const chipHtml = chip
    ? `<span class="${chip.cls}" title="${escapeHtml(chip.title)}">${escapeHtml(chip.text)}</span>`
    : "";

  item.innerHTML = `
    <div class="drag-handle" title="Drag to reorder">⋮⋮</div>
    <div class="status ${statusClass}"></div>
    <div class="details">
      <div class="name">${escapeHtml(session.name)}${poppedOutSessions.has(session.id) ? ' <span class="popout-badge" title="Open in its own window">⧉</span>' : ""}</div>
      ${session.aiTitle ? `<div class="subtitle" title="${escapeHtml(session.aiTitle)}">${escapeHtml(session.aiTitle)}</div>` : ""}
      ${agentBadgeHtml}
    </div>
    ${chipHtml}
    ${shortcutHtml}
    <button class="close-btn" title="Close session">×</button>
  `;

  // Click to switch
  item.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (!target.classList.contains("close-btn") && !target.classList.contains("drag-handle")) {
      // If the user picks a session while the search overlay is up, that's a
      // navigation OUT of the overlay — hide it so the chat is visible. Keep
      // the search input value so they can return via the Back pill (if there
      // are cached results) or by reopening the overlay manually.
      const overlay = document.getElementById("search-overlay");
      const cameFromOverlay = overlay && !overlay.hidden;
      if (overlay) overlay.hidden = true;

      switchToSession(session.id);

      if (cameFromOverlay && lastSearchSnapshot) {
        showSearchBackPill();
      } else {
        // Manual nav (no active search) — clear any stale back-trail.
        hideSearchBackPill();
      }
    }
  });

  // Double-click to rename
  const nameEl = item.querySelector(".name")!;
  nameEl.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    startRenaming(session.id, nameEl as HTMLElement);
  });

  // Right-click context menu on session
  item.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    showSessionContextMenu(e.clientX, e.clientY, session.id);
  });

  // Close button
  item.querySelector(".close-btn")!.addEventListener("click", (e) => {
    e.stopPropagation();
    // In the Active group the row only exists because the session is running,
    // so × means "stop this run" (same as /exit). In the main list below it
    // means close the session for good. The class is added by the caller after
    // createSessionItem returns, which is why this is checked at click time.
    if (item.classList.contains("active-sessions-item")) {
      suspendSession(session.id);
    } else {
      closeSession(session.id);
    }
  });

  // Mouse-based drag - start on drag handle mousedown
  if (currentSort === "custom") {
    const dragHandle = item.querySelector(".drag-handle") as HTMLElement;
    if (dragHandle) {
      dragHandle.addEventListener("mousedown", (e) => {
        e.preventDefault();
        isDragging = true;
        draggedSessionId = session.id;
        dragStartY = e.clientY;
        item.classList.add("dragging");
        document.body.style.cursor = "grabbing";
      });
    }
  }

  return item;
}

/**
 * Render session list - coalesces multiple calls into a single RAF render.
 * For immediate rendering (e.g., after drag-drop), use renderSessionListImmediate().
 */
function renderSessionList() {
  scheduleRenderSessionList();
}

function startRenaming(sessionId: string, nameEl: HTMLElement) {
  const session = sessions.get(sessionId);
  if (!session) return;

  const input = document.createElement("input");
  input.type = "text";
  input.value = session.name;

  const finishRename = () => {
    renameSession(sessionId, input.value);
  };

  input.addEventListener("blur", finishRename);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      finishRename();
    }
    if (e.key === "Escape") {
      renderSessionListImmediate(); // Immediate for cancel responsiveness
    }
  });

  nameEl.innerHTML = "";
  nameEl.appendChild(input);
  input.focus();
  input.select();
}

function startRenamingFolder(folderId: string, nameEl: HTMLElement) {
  const folder = folders.get(folderId);
  if (!folder) return;

  const input = document.createElement("input");
  input.type = "text";
  input.value = folder.name;

  const finishRename = () => {
    const newName = input.value.trim();
    if (newName && newName !== folder.name) {
      folder.name = newName;
      saveFolderToDb(folder);
    }
    renderSessionListImmediate();
  };

  input.addEventListener("blur", finishRename);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      finishRename();
    }
    if (e.key === "Escape") {
      renderSessionListImmediate();
    }
  });
  input.addEventListener("click", (e) => {
    e.stopPropagation(); // Prevent folder toggle
  });

  nameEl.innerHTML = "";
  nameEl.appendChild(input);
  input.focus();
  input.select();
}

// --- Context Menu System ---

let activeContextMenu: HTMLElement | null = null;

function dismissContextMenu() {
  if (activeContextMenu) {
    activeContextMenu.remove();
    activeContextMenu = null;
  }
}

function createContextMenu(x: number, y: number): HTMLElement {
  dismissContextMenu();
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  document.body.appendChild(menu);
  activeContextMenu = menu;

  // Dismiss on click outside
  setTimeout(() => {
    const handler = (e: MouseEvent) => {
      if (!menu.contains(e.target as Node)) {
        dismissContextMenu();
        document.removeEventListener("click", handler, true);
      }
    };
    document.addEventListener("click", handler, true);
  }, 0);

  // Adjust position if menu goes off-screen
  requestAnimationFrame(() => {
    const rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth) {
      menu.style.left = `${window.innerWidth - rect.width - 8}px`;
    }
    if (rect.bottom > window.innerHeight) {
      menu.style.top = `${window.innerHeight - rect.height - 8}px`;
    }
  });

  return menu;
}

function addMenuItem(menu: HTMLElement, label: string, onClick: () => void): HTMLElement {
  const item = document.createElement("button");
  item.className = "context-menu-item";
  item.textContent = label;
  item.addEventListener("click", () => {
    dismissContextMenu();
    onClick();
  });
  menu.appendChild(item);
  return item;
}

function addMenuDivider(menu: HTMLElement) {
  const divider = document.createElement("div");
  divider.className = "context-menu-divider";
  menu.appendChild(divider);
}

function showSessionContextMenu(x: number, y: number, sessionId: string) {
  const menu = createContextMenu(x, y);

  // "Move to folder" submenu
  if (folders.size > 0) {
    const moveItem = document.createElement("div");
    moveItem.className = "context-menu-item context-menu-submenu-trigger";
    moveItem.textContent = "Move to Folder ▸";
    menu.appendChild(moveItem);

    const submenu = document.createElement("div");
    submenu.className = "context-menu context-menu-submenu";
    submenu.style.display = "none";
    moveItem.appendChild(submenu);

    // "No Folder" option
    addMenuItem(submenu, "No Folder", () => moveSessionToFolder(sessionId, null));

    const divider = document.createElement("div");
    divider.className = "context-menu-divider";
    submenu.appendChild(divider);

    // Each folder
    const sortedFolders = Array.from(folders.values()).sort((a, b) => a.sortOrder - b.sortOrder);
    for (const folder of sortedFolders) {
      addMenuItem(submenu, folder.name, () => moveSessionToFolder(sessionId, folder.id));
    }

    // Show/hide submenu on hover
    moveItem.addEventListener("mouseenter", () => { submenu.style.display = "block"; });
    moveItem.addEventListener("mouseleave", () => { submenu.style.display = "none"; });
  }

  // Chat sessions can live in their own window (another monitor, say)
  const ctxSession = sessions.get(sessionId);
  if (ctxSession && isJsonAgent(ctxSession.agentType)) {
    addMenuItem(menu, poppedOutSessions.has(sessionId) ? "Show Window" : "Open in New Window", () => popOutSession(sessionId));
    if (ctxSession.isRunning) {
      // Picks up MCP servers, skills and settings added since it started
      addMenuItem(menu, "Restart Session", () => void restartSession(sessionId));
    }
  }

  if (ctxSession?.later) {
    addMenuItem(menu, "Change Day or Note…", () => promptLater(sessionId, null));
    addMenuItem(menu, "Remove from Later Bar", () => setLater(sessionId, undefined));
  } else {
    addMenuItem(menu, "Minimize for Later…", () => promptLater(sessionId, null));
  }

  // Edit session (opens full edit modal with env vars, agent type, etc.)
  addMenuItem(menu, "Edit Session", () => showEditSessionModal(sessionId));

  // Rename
  addMenuItem(menu, "Rename", () => {
    const item = sessionListEl.querySelector(`[data-session-id="${sessionId}"]`);
    const nameEl = item?.querySelector(".name") as HTMLElement;
    if (nameEl) startRenaming(sessionId, nameEl);
  });

  addMenuDivider(menu);

  // Hand this session's history to a fresh one without carrying its context
  addMenuItem(menu, "Copy handoff for a fresh session", () => copySessionHandoff(sessionId));

  // Keepalive is only offered on 1h-TTL sessions. On a 5m TTL it would need a
  // ping every few minutes — twelve full context reads an hour, which costs
  // far more than the cold resume it's avoiding.
  const kaSession = sessions.get(sessionId);
  if (kaSession?.cacheTtlSecs === 3600 && kaSession.contextTokens) {
    if (keepaliveArmed(kaSession)) {
      addMenuItem(
        menu,
        `Stop keeping cache warm (until ${new Date(kaSession.keepaliveUntil!).toLocaleTimeString()})`,
        () => setKeepalive(sessionId, null)
      );
    } else {
      for (const [label, mins] of [["1 hour", 60], ["2 hours", 120], ["4 hours", 240]] as const) {
        addMenuItem(menu, `Keep cache warm for ${label}`, () => setKeepalive(sessionId, mins));
      }
    }
  }

  addMenuDivider(menu);

  // Close session
  addMenuItem(menu, "Close Session", () => closeSession(sessionId));
}

/** Brief confirmation for actions with no visible result of their own. */
let toastTimer: number | null = null;
function showToast(message: string): void {
  let el = document.getElementById("app-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "app-toast";
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add("visible");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el?.classList.remove("visible"), 2600);
}

/**
 * Put a paste-ready pointer to this session's transcript on the clipboard, so a
 * reset session can retrieve the old work on demand instead of carrying it.
 *
 * Deliberately tells the reader NOT to open the file: these transcripts run to
 * several MB, and reading one whole would cost more than the context the reset
 * was meant to shed. The search index is the cheap way in.
 */
async function copySessionHandoff(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session) return;
  const claudeId = session.claudeSessionId;
  if (!claudeId) {
    showToast("No transcript yet — this session hasn't run.");
    return;
  }
  const sizeNote = session.contextTokens
    ? ` It reached about ${formatTokensCompact(session.contextTokens)} tokens of context, so do not read it whole.`
    : "";
  const text =
    `Earlier work on this task is in a previous session: ${claudeId}` +
    ` (working directory ${session.workingDir}).${sizeNote}\n\n` +
    `Before re-deriving anything, search that history with the agent-hub MCP:\n` +
    `  search_messages(query: "<terms>", session_id: "${claudeId}")\n` +
    `  get_message_context(message_id: <id>)  — to expand around a hit\n\n` +
    `Pull back only what you need.`;
  try {
    await navigator.clipboard.writeText(text);
    showToast("Handoff copied — paste it into the fresh session");
  } catch (err) {
    console.error("Failed to copy handoff:", err);
  }
}

function showFolderContextMenu(x: number, y: number, folderId: string) {
  const menu = createContextMenu(x, y);

  // Rename folder
  addMenuItem(menu, "Rename Folder", () => {
    const headerEl = sessionListEl.querySelector(`[data-folder-id="${folderId}"]`);
    const nameEl = headerEl?.querySelector(".folder-name") as HTMLElement;
    if (nameEl) startRenamingFolder(folderId, nameEl);
  });

  addMenuDivider(menu);

  // Delete folder
  addMenuItem(menu, "Delete Folder", async () => {
    const folder = folders.get(folderId);
    if (!folder) return;

    // Move all sessions to unfiled
    for (const [, session] of sessions) {
      if (session.folderId === folderId) {
        session.folderId = undefined;
      }
    }

    folders.delete(folderId);
    await deleteFolderFromDb(folderId);
    renderSessionListImmediate();
  });
}

// --- Create Folder ---

async function createFolder(name?: string) {
  const folderName = name || "New Folder";
  const folderId = crypto.randomUUID();
  const maxOrder = Math.max(0, ...Array.from(folders.values()).map(f => f.sortOrder));

  const folder: Folder = {
    id: folderId,
    name: folderName,
    sortOrder: maxOrder + 1,
    collapsed: false,
  };
  folders.set(folderId, folder);
  await saveFolderToDb(folder);
  renderSessionListImmediate();

  // Start inline rename on the new folder
  requestAnimationFrame(() => {
    const headerEl = sessionListEl.querySelector(`[data-folder-id="${folderId}"]`);
    const nameEl = headerEl?.querySelector(".folder-name") as HTMLElement;
    if (nameEl) startRenamingFolder(folderId, nameEl);
  });
}

function updateView() {
  void refreshMainWindowTitle();
  // Grid view replaces all single-session panes
  if (gridViewActive) {
    emptyStateEl.style.display = "none";
    terminalContainerEl.style.display = "none";
    chatContainerEl.style.display = "none";
    gridContainerEl.style.display = "grid";
    updateMobileHeader();
    return;
  }
  gridContainerEl.style.display = "none";

  const hasActiveSession = activeSessionId !== null;
  const activeSession = activeSessionId ? sessions.get(activeSessionId) : null;
  const isJsonSession = activeSession && isJsonAgent(activeSession.agentType);

  emptyStateEl.style.display = hasActiveSession ? "none" : "flex";

  // Show terminal container only for terminal sessions, hide for JSON/chat sessions
  if (isJsonSession) {
    terminalContainerEl.style.display = "none";
    chatContainerEl.style.display = "flex";
  } else {
    terminalContainerEl.style.display = hasActiveSession ? "block" : "none";
    chatContainerEl.style.display = "none";
  }

  // Update terminal container to position properly
  if (hasActiveSession && !isJsonSession) {
    terminalContainerEl.style.position = "relative";
  }

  // Hide all terminal wrappers except active
  const wrappers = terminalContainerEl.querySelectorAll(".terminal-wrapper");
  wrappers.forEach((wrapper) => {
    const el = wrapper as HTMLElement;
    el.style.display = el.dataset.sessionId === activeSessionId ? "block" : "none";
  });

  // Update mobile header
  updateMobileHeader();
}

/**
 * Update the start banner visibility based on active session state.
 * For chat sessions, uses the inline status instead of the global banner.
 */
function updateStartBanner() {
  const startBanner = document.getElementById("start-session-banner");
  if (!startBanner) return;

  if (!activeSessionId) {
    startBanner.style.display = "none";
    return;
  }

  const session = sessions.get(activeSessionId);
  if (!session) {
    startBanner.style.display = "none";
    return;
  }

  // For JSON chat sessions, no banner needed - auto-resumes on send
  if (isJsonAgent(session.agentType)) {
    startBanner.style.display = "none";
    const chatSession = chatSessions.get(activeSessionId);
    if (chatSession && !session.isRunning) {
      // Just show "Ready" - will auto-resume when user sends a message
      chatSession.statusEl.textContent = "Ready";
      chatSession.statusEl.className = "chat-status";
    }
    return;
  }

  // Show banner if session is not running (terminal sessions)
  if (!session.isRunning) {
    startBanner.style.display = "flex";
    const statusText = startBanner.querySelector(".banner-status");
    const actionText = startBanner.querySelector(".banner-action");
    if (statusText) {
      statusText.textContent = session.hasBeenStarted ? "Session inactive" : "New session";
    }
    if (actionText) {
      actionText.textContent = session.hasBeenStarted ? "Press any key or click to resume" : "Press any key or click to start";
    }
  } else {
    startBanner.style.display = "none";
  }
}

// ============================================
// Later bar - sessions set aside, along the bottom of the main window
// ============================================

// Set-aside sessions seen working, and those whose turn has ended since: the
// bar marks the latter as having something new to read.
const laterWorking = new Set<string>();
const laterFinished = new Set<string>();
// Notes of sessions brought back this run, offered again if they're re-minimized
const lastLaterNotes = new Map<string, string>();
let laterBarSignature = "";

/** Ask for a day and note, then set the session aside (or update it if it already is). */
function promptLater(sessionId: string, anchor: DOMRect | null): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  const current = session.later;
  showLaterPopup(
    anchor,
    current ? session.name : `Minimize “${session.name}”`,
    { due: current?.due, note: current?.note ?? lastLaterNotes.get(sessionId) },
    (choice) => setLater(sessionId, { at: current?.at ?? new Date().toISOString(), ...choice })
  );
}

/** Set a session aside, or bring it back with undefined. Its process is left alone. */
function setLater(sessionId: string, later: Later | undefined): void {
  if (!sessions.has(sessionId)) return;
  applyLater(sessionId, later);
  invoke("set_session_later", { sessionId, later: later ? JSON.stringify(later) : null })
    .catch((err) => {
      console.error("Failed to save Later state:", err);
      showToast(`Couldn't save to the Later bar: ${err}`);
    })
    // After the save: this closes a pop-out showing the session
    .finally(() => void emit("hub-session-later", { id: sessionId, later: later ?? null, from: windowLabel }));
}

function bringBackFromLater(sessionId: string): void {
  const note = sessions.get(sessionId)?.later?.note;
  setLater(sessionId, undefined);
  if (note) showToast(`Note: ${note}`);
}

/** Reflect a change of Later state in this window. */
function applyLater(sessionId: string, later: Later | undefined): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  const wasLater = !!session.later;
  if (session.later?.note) lastLaterNotes.set(sessionId, session.later.note);
  if (later) lastLaterNotes.delete(sessionId);
  session.later = later;
  if (!later) {
    laterWorking.delete(sessionId);
    laterFinished.delete(sessionId);
  }
  if (isPopout) return;

  if (later && !wasLater) {
    gridPinned.delete(sessionId);
    if (activeSessionId === sessionId) {
      chatSessions.get(sessionId)?.containerEl.classList.remove("active");
      activeSessionId = null;
      // Move on to whatever else is on screen or running
      const next = gridViewActive
        ? getGridSessions()[0]
        : Array.from(sessions.values())
            .filter((s) => s.isRunning && !s.later && !isPrReviewSession(s) && !poppedOutSessions.has(s.id))
            .sort((a, b) => a.sortOrder - b.sortOrder)[0];
      if (next && gridViewActive) activeSessionId = next.id;
      else if (next) void switchToSession(next.id);
      updateView();
      updateStartBanner();
    }
  }
  renderSessionList();
}

/** Rebuild the bar if anything it shows changed. */
function renderLaterBar(): void {
  if (isPopout) return;
  const bar = document.getElementById("later-bar");
  if (!bar) return;

  const items = isMobileLayout
    ? []
    : Array.from(sessions.values())
        .filter((s): s is Session & { later: Later } => !!s.later)
        .sort((a, b) => compareLater(a.later, b.later))
        .map((s) => {
          if (chatSessions.get(s.id)?.isProcessing) {
            laterWorking.add(s.id);
            laterFinished.delete(s.id);
          } else if (laterWorking.delete(s.id)) {
            laterFinished.add(s.id);
          }
          const state = laterWorking.has(s.id) ? "processing"
            : laterFinished.has(s.id) ? "finished"
            : s.isRunning ? "running" : "stopped";
          return {
            id: s.id,
            name: s.name,
            subtitle: s.aiTitle ?? "",
            note: s.later.note ?? "",
            day: s.later.due ? dayLabel(s.later.due) : "",
            due: isDue(s.later),
            state,
          };
        });

  // Renders come often; rebuilding under the pointer would swallow clicks
  const signature = JSON.stringify(items);
  if (signature === laterBarSignature) return;
  laterBarSignature = signature;

  bar.hidden = items.length === 0;
  bar.innerHTML = "";
  if (items.length === 0) return;

  const label = document.createElement("span");
  label.className = "later-bar-label";
  label.textContent = `Later (${items.length})`;
  bar.appendChild(label);

  const stateText = { processing: "working", finished: "finished since you minimized it", running: "idle", stopped: "not running" };
  for (const item of items) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = `later-item${item.due ? " due" : ""}`;
    el.dataset.sessionId = item.id;
    el.title = [item.name, item.subtitle, item.note && `Note: ${item.note}`, stateText[item.state as keyof typeof stateText]]
      .filter(Boolean)
      .join("\n");
    el.innerHTML = `
      <span class="later-dot ${item.state}"></span>
      <span class="later-name">${escapeHtml(item.name)}</span>
      ${item.note ? `<span class="later-note">${escapeHtml(item.note)}</span>` : ""}
      ${item.day ? `<span class="later-day">${escapeHtml(item.day)}</span>` : ""}
    `;
    el.addEventListener("click", () => {
      const overlay = document.getElementById("search-overlay");
      if (overlay) overlay.hidden = true;
      void switchToSession(item.id);
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const menu = createContextMenu(e.clientX, e.clientY);
      addMenuItem(menu, "Open", () => void switchToSession(item.id));
      addMenuItem(menu, "Change Day or Note…", () => promptLater(item.id, el.getBoundingClientRect()));
      addMenuDivider(menu);
      addMenuItem(menu, "Close Session", () => void closeSession(item.id));
    });
    bar.appendChild(el);
  }
}

/** Main window only: keep day labels current, and panes sized around the bar. */
function initLaterBar(): void {
  const bar = document.getElementById("later-bar");
  if (!bar) return;

  let renderedDay = localDay();
  window.setInterval(() => {
    if (localDay() === renderedDay) return;
    renderedDay = localDay();
    renderLaterBar();
  }, 60_000);

  let height = 0;
  new ResizeObserver(() => {
    if (bar.offsetHeight === height) return;
    height = bar.offsetHeight;
    // Grid rows are sized from the window height, so they need the bar's share
    document.getElementById("main")!.style.setProperty("--later-bar-height", `${height}px`);
    // Terminals refit on window resize; the bar changes their space the same way
    window.dispatchEvent(new Event("resize"));
  }).observe(bar);
}

// ============================================
// Grid View - all active sessions as live cards
// ============================================

/**
 * Toggle the grid view on/off. Grid view replaces the single-session pane
 * with a card per active session (status, latest response, quick input).
 */
function setGridView(active: boolean, persist: boolean = true): void {
  if (isMobileLayout || isPopout) active = false;
  if (gridViewActive === active) {
    if (active) syncGridCards();
    updateView();
    return;
  }
  gridViewActive = active;
  gridToggleBtn.classList.toggle("active", active);
  gridToggleBtn.textContent = active ? "▤" : "⊞";
  gridToggleBtn.title = active ? "Back to single session (⌘⇧G)" : "Grid view (⌘⇧G)";

  // Show/hide the grid container first so cards are built while it has
  // layout - scrollHeight is 0 inside display:none, breaking scroll-to-bottom
  updateView();

  if (active) {
    gridDismissed.clear();
    gridPinned.clear();
    if (activeSessionId) gridPinned.add(activeSessionId);
    syncGridCards();
    if (gridTicker === null) {
      gridTicker = window.setInterval(() => {
        gridContainerEl.querySelectorAll<HTMLElement>(".grid-card").forEach((card) => {
          if (card.dataset.sessionId) updateGridCardStatus(card.dataset.sessionId);
        });
      }, 1000);
    }
  } else {
    if (gridTicker !== null) {
      window.clearInterval(gridTicker);
      gridTicker = null;
    }
    // Return embedded chat views to the normal chat container before
    // dropping the cards
    gridContainerEl.querySelectorAll<HTMLElement>(".grid-card").forEach(releaseGridCardDom);
    gridContainerEl.innerHTML = "";
    // The selection may have moved while in the grid; re-point the
    // single-session view at the current selection
    if (activeSessionId && chatSessions.has(activeSessionId)) {
      showChatSession(activeSessionId);
    }
  }

  if (persist) {
    appSettings.grid_view = active;
    saveAppSettings();
  }

  saveOpenSessionsIfChanged();
}

/**
 * The session a keyboard shortcut should act on. Normally the selection, but
 * in grid view several sessions are on screen at once, so whichever card holds
 * focus wins - that's the one the user is looking at. Falls back to the zoomed
 * card, then the selection, for when focus is somewhere neutral.
 */
function getFocusedSessionId(): string | null {
  if (gridViewActive) {
    const focused = document.activeElement as HTMLElement | null;
    const card = focused?.closest?.(".grid-card") as HTMLElement | null;
    if (card?.dataset.sessionId) return card.dataset.sessionId;
    if (gridZoomedSessionId) return gridZoomedSessionId;
  }
  return activeSessionId;
}

/**
 * PR review sessions (src/pr-window.ts) belong to the PR Reviews window. They
 * run on their own, so "running" alone mustn't put them in the main window's
 * grid or Active group; opening one from the sidebar still shows it here.
 */
function isPrReviewSession(s: Session): boolean {
  return s.workingDir.includes("/.pr-reviews/");
}

/** Sessions that should have a card: running ones, the selection, and any the user opened while in the grid. */
function getGridSessions(): Session[] {
  // A session shown in its own window leaves the grid, so the cards that
  // remain get the space; it comes back when that window closes
  const list = Array.from(sessions.values()).filter(
    (s) => ((s.isRunning && !isPrReviewSession(s)) || s.id === activeSessionId || gridPinned.has(s.id))
      && !s.later
      && !gridDismissed.has(s.id)
      && !poppedOutSessions.has(s.id)
  );
  return list.sort((a, b) => a.sortOrder - b.sortOrder);
}

/**
 * Reconcile grid cards with the current session set without rebuilding
 * existing cards (rebuilding would wipe card input focus/drafts).
 */
function syncGridCards(): void {
  if (!gridViewActive) return;
  const desired = getGridSessions();
  const desiredIds = new Set(desired.map((s) => s.id));

  gridContainerEl.querySelectorAll<HTMLElement>(".grid-card").forEach((card) => {
    if (!desiredIds.has(card.dataset.sessionId || "")) {
      releaseGridCardDom(card);
      card.remove();
    }
  });
  gridContainerEl.querySelector(".grid-empty")?.remove();

  // Insert with minimal DOM moves: re-parenting an existing card blurs any
  // focused input inside it and resets its scroll positions, so only cards
  // that are genuinely new or misplaced get touched
  const existingById = new Map(
    Array.from(gridContainerEl.querySelectorAll<HTMLElement>(".grid-card")).map((c) => [c.dataset.sessionId, c])
  );
  let cursor: Element | null = null;
  for (const session of desired) {
    const ref: Element | null = cursor ? cursor.nextElementSibling : gridContainerEl.firstElementChild;
    let card = existingById.get(session.id);
    if (!card) {
      card = createGridCard(session);
      gridContainerEl.insertBefore(card, ref);
    } else if (card !== ref) {
      // Preserve the conversation scroll across the move
      const messagesEl = card.querySelector(".chat-messages") as HTMLElement | null;
      const scrollTop = messagesEl?.scrollTop ?? 0;
      gridContainerEl.insertBefore(card, ref);
      if (messagesEl) messagesEl.scrollTop = scrollTop;
    }
    cursor = card;
  }

  if (desired.length === 0) {
    const empty = document.createElement("div");
    empty.className = "grid-empty";
    empty.innerHTML = `<div class="icon">⊞</div><p>No active sessions.<br>Sessions appear here while they're running.</p>`;
    gridContainerEl.appendChild(empty);
  }

  layoutGrid();

  // Card set just changed - persist it. Closing a card on an already-stopped
  // session reaches here and nowhere else (no render follows), so the render
  // hook alone would miss it.
  saveOpenSessionsIfChanged();
}

const GRID_GAP = 14; // matches #grid-container's gap
const GRID_MIN_CARD_WIDTH = 380;
const GRID_GOOD_CARD_WIDTH = 440; // below this, another row beats narrower cards
const GRID_MIN_CARD_HEIGHT = 300;

/**
 * Give every card a cell so the rows fill the pane: cards are spread as evenly
 * as they go (7 -> 4 + 3, 8 -> 4 + 4) and each row takes the full width.
 * More rows are added when cards would get narrow and they still fit on screen;
 * past that, only when they'd drop below the minimum width, and the grid scrolls.
 */
function layoutGrid(): void {
  if (!gridViewActive) return;
  const cards = Array.from(gridContainerEl.querySelectorAll<HTMLElement>(".grid-card"));
  const style = getComputedStyle(gridContainerEl);
  const width = gridContainerEl.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const height = gridContainerEl.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  if (width <= 0 || height <= 0) return; // not shown yet; the resize observer calls back
  const n = cards.length;
  if (n === 0) {
    gridContainerEl.style.gridTemplateColumns = "";
    gridContainerEl.style.gridAutoRows = "";
    return;
  }

  const cardWidth = (rows: number) => {
    const cols = Math.ceil(n / rows);
    return (width - GRID_GAP * (cols - 1)) / cols;
  };
  const rowsOnScreen = Math.max(1, Math.floor((height + GRID_GAP) / (GRID_MIN_CARD_HEIGHT + GRID_GAP)));
  let rows = n <= 2 ? 1 : 2;
  while (rows < n && cardWidth(rows) < (n > 2 && rows < rowsOnScreen ? GRID_GOOD_CARD_WIDTH : GRID_MIN_CARD_WIDTH)) rows++;

  const visibleRows = Math.min(rows, rowsOnScreen);
  const rowHeight = Math.max(GRID_MIN_CARD_HEIGHT, Math.floor((height - GRID_GAP * (visibleRows - 1)) / visibleRows));

  // Rows hold either `most` or `most - 1` cards, fuller ones first. With
  // most * (most - 1) tracks both kinds divide evenly.
  const most = Math.ceil(n / rows);
  const fullRows = n - rows * (most - 1);
  const tracks = most * Math.max(1, most - 1);
  gridContainerEl.style.gridTemplateColumns = `repeat(${tracks}, minmax(0, 1fr))`;
  gridContainerEl.style.gridAutoRows = `${rowHeight}px`;
  let i = 0;
  for (let row = 0; row < rows; row++) {
    const inRow = row < fullRows ? most : most - 1;
    const span = tracks / inRow;
    for (let col = 0; col < inRow; col++, i++) {
      cards[i].style.gridArea = `${row + 1} / ${col * span + 1} / auto / span ${span}`;
    }
  }
}

/**
 * Scroll a session's card into view, flash it, and focus its input.
 * Used when the user picks a sidebar session while the grid is up.
 */
function focusGridCard(sessionId: string): void {
  const card = gridContainerEl.querySelector(`.grid-card[data-session-id="${sessionId}"]`) as HTMLElement | null;
  if (!card) return;
  card.scrollIntoView({ behavior: "smooth", block: "nearest" });
  card.classList.add("focused");
  window.setTimeout(() => card.classList.remove("focused"), 1500);
  (card.querySelector(".chat-input") as HTMLTextAreaElement | null)?.focus();
}

/**
 * Pop a card out as a near-fullscreen overlay (or back). Pure CSS state on
 * the same DOM - no re-parenting, so scroll/focus/streaming carry through.
 */
function toggleGridZoom(sessionId: string): void {
  const card = gridContainerEl.querySelector(`.grid-card[data-session-id="${sessionId}"]`) as HTMLElement | null;
  if (!card) return;
  if (card.classList.contains("zoomed")) {
    unzoomGridCard();
    return;
  }
  unzoomGridCard(); // only one zoomed card at a time
  card.classList.add("zoomed");
  gridContainerEl.classList.add("has-zoom");
  gridZoomedSessionId = sessionId;
  const cs = chatSessions.get(sessionId);
  requestAnimationFrame(() => {
    if (cs) cs.messagesEl.scrollTop = cs.messagesEl.scrollHeight;
    (card.querySelector(".chat-input") as HTMLTextAreaElement | null)?.focus();
  });
}

function unzoomGridCard(): void {
  const card = gridContainerEl.querySelector(".grid-card.zoomed") as HTMLElement | null;
  gridContainerEl.classList.remove("has-zoom");
  const sid = gridZoomedSessionId;
  gridZoomedSessionId = null;
  if (!card) return;
  card.classList.remove("zoomed");
  const cs = sid ? chatSessions.get(sid) : undefined;
  requestAnimationFrame(() => {
    if (cs) cs.messagesEl.scrollTop = cs.messagesEl.scrollHeight;
  });
}

/**
 * Move a card's embedded chat view back to #chat-container. Cards host the
 * session's real .chat-session DOM, so it must be returned before the card
 * goes away or the single-session view would lose the conversation.
 */
function releaseGridCardDom(card: HTMLElement): void {
  if (card.classList.contains("zoomed")) unzoomGridCard();
  const chatEl = card.querySelector(".chat-session");
  if (chatEl) chatContainerEl.appendChild(chatEl);
}

function createGridCard(session: Session): HTMLElement {
  const card = document.createElement("div");
  card.className = "grid-card";
  card.dataset.sessionId = session.id;

  const isChat = isJsonAgent(session.agentType);
  card.innerHTML = `
    <div class="grid-card-header">
      <span class="status-dot"></span>
      <span class="grid-card-title">${escapeHtml(session.name)}</span>
      <span class="grid-card-subtitle">${escapeHtml(session.aiTitle ?? "")}</span>
      <span class="grid-card-model" title="Active model"></span>
      <span class="grid-card-cache"></span>
      <span class="grid-card-status"></span>
      ${isChat ? `<button class="grid-card-popout" title="Open in its own window">⧉</button><button class="grid-card-zoom" title="Zoom (Esc to close)">⤢</button>` : ""}
      <button class="grid-card-later" title="Minimize for later (⌘⇧M)">–</button>
      <button class="grid-card-close" title="Suspend session (stop, keep history)">×</button>
    </div>
    <div class="grid-card-body">
      ${isChat ? "" : `<div class="grid-card-terminal-note">Terminal session — open full view to interact.</div>`}
    </div>
  `;

  card.querySelector(".grid-card-title")!.setAttribute("title", session.name);

  // Open the session in the normal single-session view
  card.querySelector(".grid-card-title")!.addEventListener("click", () => {
    setGridView(false);
    switchToSession(session.id);
  });

  // Typing in a card makes it the selection. Without this the selection stays
  // wherever it was when the grid opened, so shortcuts keyed on it (Cmd+F,
  // Cmd+W, Escape) act on a card the user isn't in. Sets the id directly
  // rather than calling switchToSession, which would re-focus the card and
  // fight the click that got us here.
  card.addEventListener("focusin", () => {
    if (activeSessionId === session.id) return;
    activeSessionId = session.id;
    renderSessionList();
    updateStartBanner();
  });

  card.querySelector(".grid-card-later")!.addEventListener("click", (e) => {
    promptLater(session.id, (e.currentTarget as HTMLElement).getBoundingClientRect());
  });

  card.querySelector(".grid-card-close")!.addEventListener("click", async () => {
    // Same meaning as the × in the sidebar's Active group: stop the run. The
    // dismiss/unpin still happens so the card goes away even when this is the
    // selected session (which getGridSessions would otherwise keep showing).
    gridDismissed.add(session.id);
    gridPinned.delete(session.id);
    releaseGridCardDom(card);
    card.remove();
    // Resync before the await so the layout matches the DOM immediately -
    // otherwise the layout briefly reflows to the stale count's rules while
    // the process is being stopped.
    syncGridCards();
    await suspendSession(session.id);
    syncGridCards();
  });

  if (isChat) {
    card.querySelector(".grid-card-popout")!.addEventListener("click", () => popOutSession(session.id));
    card.querySelector(".grid-card-zoom")!.addEventListener("click", () => toggleGridZoom(session.id));
    // Double-click the header (not its buttons) also zooms
    card.querySelector(".grid-card-header")!.addEventListener("dblclick", (e) => {
      if ((e.target as HTMLElement).tagName !== "BUTTON") toggleGridZoom(session.id);
    });
  }

  if (isChat) {
    const body = card.querySelector(".grid-card-body") as HTMLElement;
    const adopt = (cs: ChatSession) => {
      body.appendChild(cs.containerEl);
      // Pin to the latest message. The card may not be laid out yet
      // (createGridCard runs before the card is appended), so retry after
      // the frame lands and once more for late-rendering content
      const pin = () => {
        cs.messagesEl.scrollTop = cs.messagesEl.scrollHeight;
      };
      pin();
      requestAnimationFrame(pin);
      setTimeout(pin, 150);
    };
    const existing = chatSessions.get(session.id);
    if (existing) {
      adopt(existing);
    } else {
      // Builds the hidden chat view and loads saved history
      initializeChatView(session).then((cs) => {
        // Skip if the card left the grid while history was loading
        if (!gridViewActive || !card.isConnected) return;
        adopt(cs);
        updateGridCardStatus(session.id);
      });
    }
  }

  updateGridCardStatus(session.id);
  return card;
}

/**
 * Compact human label for a model id: "claude-opus-5[1m]" -> "opus-5 · 1M".
 * Falls back to the --model flag on the launch command when the CLI hasn't
 * reported the resolved model yet (session not started this run).
 */
/**
 * Clock time for a message's footer. Arrival time, not the model's own notion
 * of when it replied - close enough to be useful for "when did this happen"
 * and the only timestamp stream-json makes available. Empty for messages
 * persisted before stamping existed, so the footer just omits it.
 */
function formatMessageTime(message: ClaudeJsonMessage): string {
  if (!message.received_at) return "";
  const d = new Date(message.received_at);
  if (isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  // Disambiguate anything not from today - long sessions span days
  const today = new Date();
  const sameDay = d.getFullYear() === today.getFullYear()
    && d.getMonth() === today.getMonth()
    && d.getDate() === today.getDate();
  return sameDay ? time : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
}

/**
 * Subagent runs seen this session, keyed by the Agent call's tool_use id -
 * which is exactly what messages from inside that run carry as
 * parent_tool_use_id. Several subagents can be in flight at once and their
 * output interleaves in the transcript, so each run gets a stable colour and
 * short id to tell them apart.
 *
 * Type comes from the Agent call's input; model is learned from the first
 * subagent turn that reports one. Neither is guaranteed - the stream often
 * carries no model on subagent messages at all - so both are optional and the
 * chip just shows less when they're missing.
 */
const subagentRuns = new Map<string, { type?: string; model?: string; color: number }>();
const SUBAGENT_COLORS = 6;

function subagentRun(id: string): { type?: string; model?: string; color: number } {
  let run = subagentRuns.get(id);
  if (!run) {
    run = { color: subagentRuns.size % SUBAGENT_COLORS };
    subagentRuns.set(id, run);
  }
  return run;
}

/** `toolu_01HxGKet…` -> `01HxGK` - enough to distinguish concurrent runs. */
function shortRunId(id: string): string {
  return id.replace(/^toolu_/, "").slice(0, 6);
}

/** The badge shown on the Agent call and on every message from that run. */
function subagentChipHtml(id: string): string {
  const run = subagentRun(id);
  const parts = [run.type || "subagent", `#${shortRunId(id)}`];
  if (run.model) parts.splice(1, 0, run.model.replace(/^claude-/, "").replace(/-\d{8}$/, ""));
  return `<span class="subagent-chip c${run.color}">${parts.map(escapeHtml).join(" · ")}</span>`;
}

/**
 * Re-render chips for a run after its model is discovered, so messages already
 * on screen pick it up instead of being stuck on the first-seen label.
 */
function refreshSubagentChips(id: string): void {
  document
    .querySelectorAll(`[data-agent-run="${CSS.escape(id)}"] .subagent-chip`)
    .forEach((el) => { el.outerHTML = subagentChipHtml(id); });
}

/** The --model value on a session's launch command, if any. */
function requestedModelId(sessionId: string): string | undefined {
  const session = sessions.get(sessionId);
  return session?.command.match(/--model\s+'([^']*)'/)?.[1]
    || session?.command.match(/--model\s+(\S+)/)?.[1];
}

/**
 * Whether two model ids name the same model, ignoring the two ways the CLI
 * legitimately reports a different string than was requested:
 *   - context variant: launched as `claude-opus-5[1m]`, reported `claude-opus-5`
 *   - dated snapshot:  launched as `claude-sonnet-4-5`,
 *                      reported `claude-sonnet-4-5-20250929`
 * Comparing raw strings would report a failed switch on both.
 */
function sameModelFamily(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const norm = (m: string) => m.replace("[1m]", "").replace(/-\d{8}$/, "");
  return norm(a) === norm(b);
}

/**
 * Whether a requested --model value can be meaningfully compared to the id the
 * CLI reports. The CLI also accepts short aliases (`--model sonnet`), which
 * never string-match the resolved `claude-sonnet-5` - comparing those would
 * report a failed switch on every correctly-honoured one.
 */
function isFullModelId(model?: string): boolean {
  return !!model && model.startsWith("claude-");
}

/**
 * What model this session is actually on, and how sure we are.
 *
 * chatSession.model is only trustworthy once the CLI has confirmed it *this
 * run*: a --resume start emits no init message, so a value restored from
 * persisted history can be days old and name a different model than the launch
 * command. Until an assistant message arrives we fall back to the requested
 * model but mark it unconfirmed rather than assert it - a switch the CLI
 * silently ignored must not look like a successful one.
 */
function activeModel(sessionId: string): { id?: string; confirmed: boolean } {
  const cs = chatSessions.get(sessionId);
  const session = sessions.get(sessionId);
  const requested = requestedModelId(sessionId);
  if (sessionModelConfirmed.has(sessionId) && cs?.model) {
    // The CLI reports the bare id (`claude-opus-5`) even when launched as
    // `claude-opus-5[1m]`, so prefer the requested spelling when they're the
    // same model - it carries the context variant the label wants to show.
    const id = sameModelFamily(requested, cs.model) ? requested : cs.model;
    return { id, confirmed: true };
  }
  // Not running: the label is a statement about the next start, not this one
  if (!session?.isRunning) return { id: requested || cs?.model, confirmed: true };
  // Running but unproven. Prefer the requested model - on a resume cs.model is
  // whatever the last cold start reported and may be stale. cs.model still
  // covers sessions launched with no --model at all, where init is all we have.
  return { id: requested || cs?.model, confirmed: false };
}

function formatModelLabel(sessionId: string): string {
  const { id, confirmed } = activeModel(sessionId);
  if (!id) return "";
  let m = id.replace(/^claude-/, "");
  const oneM = m.includes("[1m]");
  m = m.replace("[1m]", "").replace(/-\d{8}$/, "");
  const label = oneM ? `${m} · 1M` : m;
  return confirmed ? label : `${label}?`;
}

/**
 * Record the model the CLI reports for the current run, from an init message
 * or any assistant turn. Warns once if it disagrees with what was requested,
 * so a model switch the CLI didn't honour is visible instead of silent.
 */
/**
 * The refusal fallback recorded on an assistant message, if any. The API marks
 * each switch point with a `fallback` content block; the CLI (which opts into
 * server-side fallbacks for Fable/Mythos-tier models) passes it through in the
 * assistant message's content. The last block wins when several models
 * declined in one turn.
 */
function refusalFallbackOf(message: ClaudeJsonMessage): { from: string; to: string } | undefined {
  const blocks = message.message?.content;
  if (!Array.isArray(blocks)) return undefined;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.type === "fallback" && b.from?.model && b.to?.model) return { from: b.from.model, to: b.to.model };
  }
  return undefined;
}

function clearFallbackNotices(sessionId: string): void {
  for (const key of sessionFallbackNoticed) {
    if (key.startsWith(`${sessionId}:`)) sessionFallbackNoticed.delete(key);
  }
}

/** Models whose safety classifiers can decline a request, causing the CLI to
 *  re-run the turn on a fallback model. */
function canRefusalFallback(model?: string): boolean {
  return !!model && /^claude-(fable|mythos|opus-5)/.test(model);
}

function noteResolvedModel(sessionId: string, model: string | undefined, confirms: boolean, fallback?: { from: string; to: string }): void {
  // `<synthetic>` is the CLI's placeholder on turns it generated itself rather
  // than getting from a model - notably the "model does not exist" error. It
  // is not a model and must never be recorded or compared.
  if (!model || /^<.*>$/.test(model)) return;
  const cs = chatSessions.get(sessionId);
  if (!cs) return;
  const changed = cs.model !== model || (confirms && !sessionModelConfirmed.has(sessionId));
  cs.model = model;
  if (confirms) sessionModelConfirmed.add(sessionId);
  if (changed) updateModelIndicator(sessionId);
  if (!confirms) return;

  const requested = requestedModelId(sessionId);
  if (fallback) {
    // A fallback explains the model disagreement: it is not a failed switch.
    // Later turns may be served straight by the fallback model (sticky routing,
    // ~1 hour) with no fallback block, so suppress the mismatch warning too.
    sessionModelMismatchWarned.add(sessionId);
    const key = `${sessionId}:${fallback.from}>${fallback.to}`;
    if (!sessionFallbackNoticed.has(key)) {
      sessionFallbackNoticed.add(key);
      addChatMessage(sessionId, {
        type: "system",
        result: `↩️ **Refusal fallback:** \`${fallback.from}\` declined this turn (safety classifier), so the CLI re-ran it on \`${fallback.to}\`. Later turns may stay on the fallback model for up to an hour.`,
      });
    }
    return;
  }
  if (isFullModelId(requested) && !sameModelFamily(requested, model) && !sessionModelMismatchWarned.has(sessionId)) {
    sessionModelMismatchWarned.add(sessionId);
    const hint = canRefusalFallback(requested)
      ? " Either the switch did not take effect, or an earlier turn fell back after a refusal and the conversation is still routed to the fallback model."
      : " The model switch did not take effect.";
    addChatMessage(sessionId, {
      type: "system",
      result: `⚠️ This session launched with \`--model ${requested}\`, but the CLI is answering as \`${model}\`.${hint}`,
    });
  }
}

/** Refresh the model label in a session's chat footer (full view and grid cards). */
function updateModelIndicator(sessionId: string): void {
  const cs = chatSessions.get(sessionId);
  if (!cs) return;
  const el = cs.containerEl.querySelector(".chat-model") as HTMLElement | null;
  if (el) el.textContent = formatModelLabel(sessionId);
}

function formatGridElapsed(ms: number): string {
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s`;
}

/** Last tool_use name in the transcript, for the "using Bash" hint while working. */
function getLastToolName(cs: ChatSession): string | null {
  for (let i = cs.messages.length - 1; i >= 0; i--) {
    const msg = cs.messages[i];
    if (msg.type !== "assistant" || !Array.isArray(msg.message?.content)) continue;
    for (let j = msg.message!.content.length - 1; j >= 0; j--) {
      const block = msg.message!.content[j];
      if (block.type === "tool_use" && block.name) return block.name;
    }
  }
  return null;
}

/** Update the status dot and working/idle text in one card's header. */
function updateGridCardStatus(sessionId: string): void {
  if (!gridViewActive) return;
  const card = gridContainerEl.querySelector(`.grid-card[data-session-id="${sessionId}"]`);
  if (!card) return;
  const session = sessions.get(sessionId);
  if (!session) return;
  const cs = chatSessions.get(sessionId);

  const dot = card.querySelector(".status-dot") as HTMLElement;
  const statusEl = card.querySelector(".grid-card-status") as HTMLElement;
  const modelEl = card.querySelector(".grid-card-model") as HTMLElement;
  if (modelEl) setTextIfChanged(modelEl, formatModelLabel(sessionId));

  // Rides the 1s grid ticker, so the warm countdown updates on its own
  const cacheEl = card.querySelector(".grid-card-cache") as HTMLElement | null;
  if (cacheEl) {
    const chip = cacheChip(session);
    setTextIfChanged(cacheEl, chip ? chip.text : "");
    const cls = chip ? `grid-card-cache ${chip.cls}` : "grid-card-cache";
    if (cacheEl.className !== cls) cacheEl.className = cls;
    if (cacheEl.title !== (chip?.title ?? "")) cacheEl.title = chip?.title ?? "";
  }

  card.classList.toggle("working", !!cs?.isProcessing);
  if (cs?.isProcessing) {
    setClassIfChanged(dot, "status-dot processing");
    const elapsed = cs.startTime ? ` ${formatGridElapsed(Date.now() - cs.startTime)}` : "";
    const tool = getLastToolName(cs);
    setTextIfChanged(statusEl, `▶ working${elapsed}${tool ? ` · ${tool}` : ""}`);
  } else if (session.isRunning) {
    setClassIfChanged(dot, "status-dot running");
    setTextIfChanged(statusEl, "idle");
  } else {
    setClassIfChanged(dot, "status-dot");
    setTextIfChanged(statusEl, "not running");
  }
}

// The grid ticker rewrites every card each second; an identical write still
// replaces the text node and dirties layout, so skip it.
function setTextIfChanged(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

function setClassIfChanged(el: HTMLElement, cls: string): void {
  if (el.className !== cls) el.className = cls;
}

function getAgentLabel(agentType: string): string {
  switch (agentType) {
    case "claude": return "Claude (xterm)";
    case "claude-json": return "Claude";
    case "aider": return "Aider";
    case "shell": return "Shell";
    case "custom": return "Custom";
    default: return agentType;
  }
}

// Check if agent type uses JSON streaming (chat UI) vs terminal
function isJsonAgent(agentType: string): boolean {
  return agentType === "claude-json";
}

/**
 * Create an image preview element for the attachments area
 */
function createImagePreview(
  mediaType: string,
  base64Data: string,
  chatSession: ChatSession
): HTMLElement {
  const dataUrl = `data:${mediaType};base64,${base64Data}`;
  const previewEl = document.createElement("div");
  previewEl.className = "attachment-preview";
  previewEl.innerHTML = `
    <img src="${dataUrl}" alt="Attached image" />
    <button class="attachment-remove" title="Remove">×</button>
  `;

  // Remove button handler
  const removeBtn = previewEl.querySelector(".attachment-remove")!;
  removeBtn.addEventListener("click", () => {
    const idx = chatSession.pendingImages.findIndex(img => img.previewEl === previewEl);
    if (idx >= 0) {
      chatSession.pendingImages.splice(idx, 1);
    }
    previewEl.remove();
  });

  chatSession.attachmentsEl.appendChild(previewEl);
  return previewEl;
}

// ============================================
// Chat UI Functions for JSON Sessions
// ============================================

/**
 * Initialize chat UI for a JSON session
 */
async function initializeChatView(session: Session): Promise<ChatSession> {
  // Create chat container for this session
  const containerEl = document.createElement("div");
  containerEl.className = "chat-session";
  containerEl.dataset.sessionId = session.id;

  containerEl.innerHTML = `
    <div class="chat-todos"></div>
    <div class="chat-messages"></div>
    <div class="chat-thinking" style="display: none;">
      <span>Claude is thinking</span>
      <div class="dots">
        <span class="dot"></span>
        <span class="dot"></span>
        <span class="dot"></span>
      </div>
    </div>
    <div class="chat-attachments"></div>
    <div class="chat-queue" style="display: none;"></div>
    <div class="chat-input-container">
      <button class="chat-attach-btn" title="Attach files">📎</button>
      <input type="file" class="chat-file-input" accept="image/*" multiple />
      <textarea class="chat-input" placeholder="Type a message..." rows="1"></textarea>
      <button class="chat-send-btn" title="Send (↩). While Claude is working, ⌘↩ interrupts and sends.">Send</button>
    </div>
    <div class="chat-footer">
      <div class="chat-status">Ready</div>
      <div class="chat-model" title="Active model"></div>
      <div class="chat-context" title="Context usage">—</div>
      <div class="chat-background" title="Background tasks"></div>
      <button class="chat-artifacts-btn" style="display: none;" title="Artifacts published in this session"></button>
      <button class="chat-activity-toggle" title="Show all tool calls and subagent output instead of rolling them up">⊞ activity</button>
      <button class="chat-later-btn" title="Minimize for later (⌘⇧M)">–</button>
      <button class="chat-popout-btn" title="Open this session in its own window">⧉</button>
    </div>
  `;

  chatContainerEl.appendChild(containerEl);

  const messagesEl = containerEl.querySelector(".chat-messages") as HTMLElement;
  const inputEl = containerEl.querySelector(".chat-input") as HTMLTextAreaElement;
  const sendBtn = containerEl.querySelector(".chat-send-btn") as HTMLButtonElement;
  const statusEl = containerEl.querySelector(".chat-status") as HTMLElement;
  const contextEl = containerEl.querySelector(".chat-context") as HTMLElement;
  const attachmentsEl = containerEl.querySelector(".chat-attachments") as HTMLElement;
  const todosEl = containerEl.querySelector(".chat-todos") as HTMLElement;
  const attachBtn = containerEl.querySelector(".chat-attach-btn") as HTMLButtonElement;
  const fileInput = containerEl.querySelector(".chat-file-input") as HTMLInputElement;

  const chatSession: ChatSession = {
    messagesEl,
    inputEl,
    sendBtn,
    statusEl,
    contextEl,
    containerEl,
    attachmentsEl,
    todosEl,
    messages: [],
    todos: [],
    isProcessing: false,
    inputBuffer: "",
    pendingImages: [],
    pastedTextBlocks: [],
    pasteBlockCounter: 0,
    // Until the init message reports the real one; history rendering never
    // sees init, and relative paths in replies need something to resolve against
    cwd: session.workingDir,
    toolUseCount: 0,
    streamingTokens: 0,
    startTime: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    backgroundTasks: new Map(),
    dirty: false,
    activityGroup: null,
    activityGroups: [],
    activityExpanded: false,
    earlierEls: [],
    earlierBtn: null,
  };

  // File attachment button click opens file picker
  attachBtn.addEventListener("click", () => fileInput.click());

  const popoutBtn = containerEl.querySelector(".chat-popout-btn") as HTMLButtonElement;
  popoutBtn.addEventListener("click", () => popOutSession(session.id));

  const laterBtn = containerEl.querySelector(".chat-later-btn") as HTMLButtonElement;
  laterBtn.addEventListener("click", () => promptLater(session.id, laterBtn.getBoundingClientRect()));

  const artifactsBtn = containerEl.querySelector(".chat-artifacts-btn") as HTMLButtonElement;
  artifactsBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleArtifactsList(chatSession, artifactsBtn);
  });

  const activityToggle = containerEl.querySelector(".chat-activity-toggle") as HTMLButtonElement;
  activityToggle.addEventListener("click", () => {
    setActivityExpanded(chatSession, !chatSession.activityExpanded);
    activityToggle.textContent = chatSession.activityExpanded ? "⊟ activity" : "⊞ activity";
    activityToggle.classList.toggle("active", chatSession.activityExpanded);
  });

  // File selection handler
  fileInput.addEventListener("change", () => {
    const files = fileInput.files;
    if (!files?.length) return;

    for (const file of Array.from(files)) {
      // Validate it's an image
      if (!file.type.startsWith("image/")) {
        console.warn("Skipping non-image file:", file.name);
        continue;
      }

      // Read as base64
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result as string;
        const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (!match) return;

        const [, mediaType, base64Data] = match;
        const previewEl = createImagePreview(mediaType, base64Data, chatSession);
        chatSession.pendingImages.push({ mediaType, base64Data, previewEl });
      };
      reader.readAsDataURL(file);
    }

    // Clear input so same file can be selected again
    fileInput.value = "";
  });

  // Auto-resize textarea
  inputEl.addEventListener("input", () => {
    inputEl.style.height = "auto";
    inputEl.style.height = Math.min(inputEl.scrollHeight, 150) + "px";
  });

  // Send on Enter (Shift+Enter for newline)
  inputEl.addEventListener("keydown", (e) => {
    const csForKey = chatSessions.get(session.id);
    if (e.key === "Tab" && !e.shiftKey && csForKey?.suggestion && !inputEl.value) {
      e.preventDefault();
      inputEl.value = csForKey.suggestion;
      clearPromptSuggestion(csForKey);
      inputEl.dispatchEvent(new Event("input"));
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      interruptAndSend(session.id);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendChatMessage(session.id);
    }
    // Ctrl+W to delete previous word
    if (e.key === "w" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      const pos = inputEl.selectionStart || 0;
      const text = inputEl.value;
      // Find start of previous word
      let wordStart = pos;
      // Skip trailing spaces
      while (wordStart > 0 && text[wordStart - 1] === " ") wordStart--;
      // Skip word characters
      while (wordStart > 0 && text[wordStart - 1] !== " ") wordStart--;
      // Delete from wordStart to pos
      inputEl.value = text.slice(0, wordStart) + text.slice(pos);
      inputEl.selectionStart = inputEl.selectionEnd = wordStart;
      inputEl.dispatchEvent(new Event("input")); // Trigger resize
    }
  });

  // Handle paste events for images and long text
  inputEl.addEventListener("paste", async (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    // Check for images first
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        e.preventDefault();
        const file = item.getAsFile();
        if (!file) continue;

        // Read as base64
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = reader.result as string;
          const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
          if (!match) return;

          const [, mediaType, base64Data] = match;
          const previewEl = createImagePreview(mediaType, base64Data, chatSession);
          chatSession.pendingImages.push({ mediaType, base64Data, previewEl });
        };
        reader.readAsDataURL(file);
        return; // Don't process text if pasting image
      }
    }

    // Check for long text paste (>500 chars or >10 lines) - use inline placeholder like CC
    const pastedText = e.clipboardData?.getData("text");
    if (pastedText) {
      const lineCount = pastedText.split("\n").length;
      const charCount = pastedText.length;

      if (charCount > 500 || lineCount > 10) {
        e.preventDefault();

        // Increment block counter and create placeholder
        chatSession.pasteBlockCounter++;
        const blockId = chatSession.pasteBlockCounter;
        const placeholder = `[Pasted text #${blockId} +${lineCount} lines]`;

        // Store the actual text
        chatSession.pastedTextBlocks.push({
          id: blockId,
          text: pastedText,
          lineCount,
        });

        // Insert placeholder at cursor position
        const cursorPos = inputEl.selectionStart || 0;
        const beforeCursor = inputEl.value.slice(0, cursorPos);
        const afterCursor = inputEl.value.slice(inputEl.selectionEnd || cursorPos);

        inputEl.value = beforeCursor + placeholder + afterCursor;

        // Position cursor after the placeholder
        const newCursorPos = cursorPos + placeholder.length;
        inputEl.selectionStart = inputEl.selectionEnd = newCursorPos;

        // Trigger resize
        inputEl.dispatchEvent(new Event("input"));
      }
    }
  });

  // Send button click
  sendBtn.addEventListener("click", () => sendChatMessage(session.id));

  // Status click to start/resume inactive session
  statusEl.addEventListener("click", () => {
    const sess = sessions.get(session.id);
    if (sess && !sess.isRunning && statusEl.classList.contains("inactive")) {
      startSessionProcess(sess);
    }
  });

  // Context indicator click - show detailed breakdown
  contextEl.addEventListener("click", () => {
    showContextDetails(session.id);
  });

  chatSessions.set(session.id, chatSession);

  // Always try to load existing messages - buffer may exist even if claudeSessionId is missing
  // (e.g., session was used but claudeSessionId wasn't saved properly)
  await loadChatMessages(session.id, chatSession);
  trimTranscript(chatSession);
  updateBackgroundIndicator(chatSession);

  // If we loaded messages, mark the session as having been started
  if (chatSession.messages.length > 0 && !session.hasBeenStarted) {
    session.hasBeenStarted = true;
  }

  // Show the model even before the CLI reports one (falls back to --model flag)
  updateModelIndicator(session.id);

  if (session.isRunning && isJsonAgent(session.agentType)) await restoreLiveState(session.id, chatSession);

  return chatSession;
}

/**
 * A session already running when this window opened it - it kept going through
 * an app restart, or this is a pop-out. Its history doesn't say whether a turn
 * is in progress, or what is still waiting in the CLI's queue.
 */
async function restoreLiveState(sessionId: string, chatSession: ChatSession): Promise<void> {
  try {
    // The main window takes the queue over, saving each message once the CLI
    // reads it; a pop-out only shows it
    const state = await invoke<{ busy: boolean; queued: ClaudeJsonMessage[] }>(
      "json_session_state", { sessionId, takeQueued: !isPopout });
    if (state.busy && !chatSession.isProcessing) {
      chatSession.isProcessing = true;
      chatSession.startTime = Date.now();
      updateSessionActivityIndicator(sessionId, true);
      const thinkingEl = chatSession.containerEl.querySelector(".chat-thinking") as HTMLElement;
      if (thinkingEl) thinkingEl.style.display = "flex";
      chatSession.statusEl.textContent = "Working...";
      chatSession.statusEl.className = "chat-status";
    } else if (!state.busy && !chatSession.isProcessing) {
      chatSession.statusEl.textContent = "Connected";
      chatSession.statusEl.className = "chat-status connected";
    }
    for (const message of state.queued) {
      if (!message.uuid || chatSession.queued?.has(message.uuid)) continue;
      addChatMessage(sessionId, message, false);
      chatSession.queued ??= new Map();
      chatSession.queued.set(message.uuid, { uuid: message.uuid, text: message.result ?? "", message, remote: isPopout });
      markUserMessageQueued(chatSession, message.uuid);
    }
    if (state.queued.length) renderQueue(sessionId);
  } catch (err) {
    console.error("Failed to restore live state:", err);
  }
}

/**
 * Handle slash commands in chat
 * Returns true if the command was handled, false to pass through to Claude
 */
async function handleSlashCommand(sessionId: string, command: string): Promise<boolean> {
  const session = sessions.get(sessionId);
  const chatSession = chatSessions.get(sessionId);
  if (!session || !chatSession) return false;

  const parts = command.slice(1).split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const args = parts.slice(1).join(" ");

  switch (cmd) {
    case "help":
      addChatMessage(sessionId, {
        type: "system",
        result: `**App Commands (handled locally):**
• \`/help\` - Show this help message
• \`/clear\` - Clear chat display (keeps conversation in Claude's context)
• \`/exit\` - Suspend session (frees memory, resumes on next message)
• \`/exitall\` - Suspend all other sessions
• \`/reset\` - **Wipe Claude's memory** of this conversation and start fresh (chat log stays visible, but Claude won't remember it)
• \`/model [name]\` - Switch Claude model (opus, sonnet, haiku, or full ID). A running session switches in place, no restart
• \`/restart\` (or \`/reload\`) - Restart the session's process, keeping the conversation, to pick up new MCP servers, skills and settings
• \`/status\` - Show session status
• \`/btw <question>\` - Ask a side question without interrupting Claude (answered from context, no tools, not added to the conversation)

**While Claude is working:**
• Enter - queue a message; Claude reads it after its current step. Queued messages are listed above the input with **Send now**, **Edit** and **✕**
• ⌘↩ - interrupt the current turn and send
• Esc - interrupt (Claude keeps the conversation)
• Tab in an empty box - use the suggested next prompt

**Claude Commands (passed through):**
• \`/usage\` - Per-model session usage, cost, and plan limit bars
• \`/compact [instructions]\` - Compact conversation context
• \`/cost\` - Show token usage and cost
• \`/context\` - Show detailed context usage (MCP, tools, skills, etc.)
• \`/review\` - Review code changes
• \`/init\` - Reinitialize session

**Not available in JSON mode:**
• \`/resume\` - Use Session > Browse Claude Sessions menu instead
• \`/memory\`, \`/config\` - Interactive only`,
      });
      return true;

    case "btw":
      await askSideQuestion(sessionId, args);
      return true;

    case "clear":
      // Clear the chat display (but not Claude's context)
      chatSession.messagesEl.innerHTML = "";
      chatSession.messages = [];
      chatSession.activityGroup = null;
      chatSession.activityGroups = [];
      chatSession.earlierEls = [];
      chatSession.earlierBtn = null;
      addChatMessage(sessionId, {
        type: "system",
        result: "Chat display cleared. Claude still remembers the conversation.",
      });
      return true;

    case "exit":
    case "suspend":
    case "sleep":
      // Suspend the session - kill process but keep session for later resume
      if (!session.isRunning) {
        addChatMessage(sessionId, {
          type: "system",
          result: "Session is not running.",
        });
        return true;
      }

      await suspendSession(sessionId);
      return true;

    case "restart":
    case "reload":
      await restartSession(sessionId);
      return true;

    case "reset":
      // Reset Claude's context while keeping chat history visible
      if (session.agentType !== "claude-json" && session.agentType !== "claude") {
        addChatMessage(sessionId, {
          type: "system",
          result: "`/reset` is only available for Claude sessions.",
        });
        return true;
      }

      // Kill the current process if running
      if (session.isRunning) {
        await killJsonProcessIntentionally(sessionId);
        session.isRunning = false;
      }

      // Generate a new Claude session ID - this means next start won't resume
      const oldSessionId = session.claudeSessionId;
      session.claudeSessionId = crypto.randomUUID();
      session.hasBeenStarted = false;

      // Reset token tracking for context indicator
      if (chatSession) {
        chatSession.totalInputTokens = 0;
        chatSession.totalOutputTokens = 0;
        updateContextIndicator(chatSession);
      }

      // ...and the persisted size/cache state behind the sidebar and card chips.
      // The old context is gone and its cache entry is unreachable - the new
      // Claude session id above means the next start can't resume onto it - so
      // leaving the chip showing the pre-reset size would be actively wrong.
      await clearSessionCacheState(session);

      // Save to database
      await saveSessionToDb(session);

      // Add visual indicator
      addChatMessage(sessionId, {
        type: "system",
        subtype: "stopped",
        result: contextResetNotice(oldSessionId, session.claudeSessionId),
      });

      // Update status
      chatSession.statusEl.textContent = "Context reset - ready";
      chatSession.statusEl.className = "chat-status";

      return true;

    case "status":
      const currentModelMatch = session.command.match(/--model\s+'([^']*)'/) || session.command.match(/--model\s+(\S+)/);
      const statusInfo = [
        `**Session:** ${session.name}`,
        `**Agent:** ${session.agentType}`,
        currentModelMatch ? `**Model:** ${currentModelMatch[1]}` : null,
        `**Running:** ${session.isRunning ? "Yes" : "No"}`,
        `**Working Dir:** ${session.workingDir}`,
        session.claudeSessionId ? `**Claude Session:** ${session.claudeSessionId}` : null,
      ].filter(Boolean).join("\n");
      addChatMessage(sessionId, { type: "system", result: statusInfo });
      return true;

    case "model": {
      // Switch Claude model mid-session
      if (session.agentType !== "claude-json" && session.agentType !== "claude") {
        addChatMessage(sessionId, {
          type: "system",
          result: "`/model` is only available for Claude sessions.",
        });
        return true;
      }

      if (!args) {
        // Show current model and usage. The CLI-resolved model wins, but only
        // once confirmed this run - see activeModel().
        const requestedModel = requestedModelId(sessionId);
        const resolved = activeModel(sessionId);
        const activeModelName = resolved.id || "default (from CLI config)";
        const maxContext = MODEL_MAX_CONTEXT[activeModelName] || MODEL_MAX_CONTEXT.default;
        const contextLine = `**Context window:** ${formatTokens(maxContext)} tokens`
          + (resolved.confirmed ? "" : "\n_(not yet confirmed by the CLI this run — shown from the launch command)_");
        // Surface a genuine disagreement (e.g. Fable 5 falling back to Opus, or
        // a switch the CLI ignored). [1m] is a context variant, not a different
        // model, so compare families - otherwise every 1M session looks wrong.
        const fellBack = [...sessionFallbackNoticed].some((k) => k.startsWith(`${sessionId}:`));
        const mismatchLine = resolved.confirmed && isFullModelId(requestedModel) && !sameModelFamily(requestedModel, resolved.id)
          ? `\n_(requested \`${requestedModel}\`, CLI resolved \`${resolved.id}\`${fellBack ? " after a refusal fallback this run" : ""})_`
          : "";
        const settingsDefault = appSettings.default_model ? `Settings default: \`${appSettings.default_model}\`` : "No settings default (using CLI config)";
        addChatMessage(sessionId, {
          type: "system",
          result: `**Current model:** ${activeModelName}${mismatchLine}\n${contextLine}\n${settingsDefault}\n\n**Usage:** \`/model <name>\`\n\n**Shortcuts:** \`opus\` (Opus 5.6, 1M), \`opus-200k\`, \`opus-5.5\`, \`opus-5\`, \`fable\` (Fable 5.2, 1M), \`fable-200k\` (Fable 5.1), \`fable-5.1\`, \`fable-5\`, \`sonnet\` (Sonnet 5.6), \`sonnet-5.5\`, \`sonnet-5\`, \`haiku\`, \`opus-4.8\`, \`opus-4.7\`, \`opus-4.6\`, \`sonnet-4.6\`, \`default\`\n**Full IDs:** \`claude-opus-5-6\`, \`claude-fable-5-2\`, \`claude-opus-5-5[1m]\`, \`claude-opus-5-5\`, \`claude-opus-5[1m]\`, \`claude-fable-5-1[1m]\`, \`claude-fable-5[1m]\`, \`claude-opus-4-8[1m]\`, \`claude-sonnet-5-5\`, \`claude-sonnet-5\`, etc.\n**Reset:** \`/model default\` to use CLI default`,
        });
        return true;
      }

      // Handle "default" to strip --model flag entirely
      const argLower = args.toLowerCase();
      if (argLower === "default" || argLower === "reset") {
        session.command = session.command.replace(/\s*--model\s+'[^']*'/, "").replace(/\s*--model\s+\S+/, "");
        if (await switchModelLive(sessionId, null)) return true;

        // Don't kill mid-turn — the CLI could lose the tail of the transcript
        if (chatSession.isProcessing) {
          addChatMessage(sessionId, { type: "system", result: "Waiting for the current turn to finish before switching models… (Esc interrupts it)" });
          if (!(await waitForTurnEnd(sessionId))) {
            addChatMessage(sessionId, { type: "system", result: "⚠️ Turn still running after 2 minutes — switching anyway; the in-flight turn may be cut short." });
          }
        }

        // Kill, save, restart
        if (session.isRunning) {
          await killJsonProcessIntentionally(sessionId);
          session.isRunning = false;
        }
        await saveSessionToDb(session);

        addChatMessage(sessionId, {
          type: "system",
          result: "Switching to **default model** (from CLI config)... Session will resume with conversation history.",
        });

        await startSessionProcess(session);
        return true;
      }

      // Map shorthand names to model IDs
      const MODEL_ALIASES: Record<string, string> = {
        fable: "claude-fable-5-2",
        "fable-1m": "claude-fable-5-2",
        "fable-5.2": "claude-fable-5-2",
        "fable-200k": "claude-fable-5-1",
        "fable-5.1": "claude-fable-5-1[1m]",
        "fable-5": "claude-fable-5[1m]",
        mythos: "claude-mythos-5-1",
        "mythos-5.1": "claude-mythos-5-1",
        "mythos-5": "claude-mythos-5",
        opus: "claude-opus-5-6",
        "opus-1m": "claude-opus-5-6",
        "opus-5.6": "claude-opus-5-6",
        "opus-200k": "claude-opus-5-5",
        "opus-5.5": "claude-opus-5-5[1m]",
        "opus-5": "claude-opus-5[1m]",
        "opus-4.8": "claude-opus-4-8[1m]",
        sonnet: "claude-sonnet-5-6",
        "sonnet-5.6": "claude-sonnet-5-6",
        "sonnet-5.5": "claude-sonnet-5-5",
        "sonnet-5": "claude-sonnet-5",
        "opus-4.7": "claude-opus-4-7[1m]",
        "opus-4.6": "claude-opus-4-6[1m]",
        "sonnet-4.6": "claude-sonnet-4-6",
        haiku: "claude-haiku-4-5-20251001",
      };
      const modelId = MODEL_ALIASES[argLower] || args;

      // Update the command: remove existing --model flag if present, add new one
      // Match both quoted and unquoted model values
      let newCommand = session.command.replace(/\s*--model\s+'[^']*'/, "").replace(/\s*--model\s+\S+/, "");
      newCommand = newCommand.replace(/claude(?=\s|$)/, `claude --model '${modelId}'`);

      session.command = newCommand;
      if (await switchModelLive(sessionId, modelId)) return true;

      // Not running (or the in-place switch failed): restart on the new model.
      // Don't kill mid-turn — the CLI could lose the tail of the transcript
      if (chatSession.isProcessing) {
        addChatMessage(sessionId, { type: "system", result: "Waiting for the current turn to finish before switching models… (Esc interrupts it)" });
        if (!(await waitForTurnEnd(sessionId))) {
          addChatMessage(sessionId, { type: "system", result: "⚠️ Turn still running after 2 minutes — switching anyway; the in-flight turn may be cut short." });
        }
      }

      // Kill the current process if running
      if (session.isRunning) {
        await killJsonProcessIntentionally(sessionId);
        session.isRunning = false;
      }

      // Save updated command to database
      await saveSessionToDb(session);

      addChatMessage(sessionId, {
        type: "system",
        result: `Switching to **${modelId}**... Session will resume with conversation history.`,
      });

      // Restart the process (will use --resume automatically since hasBeenStarted is true)
      await startSessionProcess(session);

      return true;
    }

    case "exitall":
    case "suspendall":
      // Suspend all running sessions to free memory
      let suspendedCount = 0;
      for (const [sid, sess] of sessions) {
        if (sess.isRunning && sid !== sessionId) {
          try {
            await killJsonProcessIntentionally(sid);
            sess.isRunning = false;
            const cs = chatSessions.get(sid);
            if (cs) {
              cs.statusEl.textContent = "Suspended";
              cs.statusEl.className = "chat-status";
            }
            suspendedCount++;
          } catch {
            // Ignore errors
          }
        }
      }
      addChatMessage(sessionId, {
        type: "system",
        result: `Suspended ${suspendedCount} other session(s). Send a message in any session to resume it.`,
      });
      return true;

    case "usage": {
      // Render a local usage panel (per-model breakdown across all runs of
      // this session + plan limit bars), then fall through to the CLI for
      // its "what's contributing to your limits usage" analytics.
      const { totals, totalCost, apiMs, turns } = computeSessionModelUsage(chatSession.messages);

      const lines: string[] = ["**Session usage** _(all runs of this Agent Hub session)_", ""];
      const models = Object.keys(totals).sort();
      if (models.length === 0) {
        lines.push("_No per-model usage recorded yet — it accumulates from responses received going forward._");
      } else {
        lines.push("| Model | Input | Output | Cache read | Cache write | Cost |");
        lines.push("|---|---:|---:|---:|---:|---:|");
        for (const model of models) {
          const u = totals[model];
          lines.push(
            `| ${model} | ${formatTokensCompact(u.inputTokens || 0)} | ${formatTokensCompact(u.outputTokens || 0)} | ${formatTokensCompact(u.cacheReadInputTokens || 0)} | ${formatTokensCompact(u.cacheCreationInputTokens || 0)} | $${(u.costUSD || 0).toFixed(2)} |`,
          );
        }
        lines.push("");
        lines.push(`**Total:** $${totalCost.toFixed(2)} · ${turns} turn${turns === 1 ? "" : "s"} · API time ${formatApiDuration(apiMs)}`);
      }

      try {
        const limitsResp = await invoke<{
          limits?: Array<{
            kind?: string;
            percent?: number;
            resets_at?: string;
            scope?: { model?: { display_name?: string } };
          }>;
        }>("fetch_claude_usage_limits");
        const entries = (limitsResp.limits || []).filter((l) => typeof l.percent === "number");
        if (entries.length > 0) {
          lines.push("", "**Plan limits**", "", "```");
          for (const l of entries) {
            const label =
              l.kind === "session"
                ? "Current session"
                : l.kind === "weekly_all"
                  ? "Current week (all models)"
                  : l.scope?.model?.display_name
                    ? `Current week (${l.scope.model.display_name})`
                    : l.kind || "Limit";
            const resets = l.resets_at
              ? new Date(l.resets_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
              : "";
            lines.push(label);
            lines.push(`${buildUsageBar(l.percent!)} ${l.percent}% used${resets ? ` · resets ${resets}` : ""}`);
            lines.push("");
          }
          lines.push("```");
        }
      } catch (err) {
        lines.push("", `_Plan limits unavailable: ${err}_`);
      }

      // Defer so the panel lands after the caller adds the user's "/usage"
      // bubble; the CLI's contributing-analytics response follows it.
      const usagePanel = lines.join("\n");
      setTimeout(() => addChatMessage(sessionId, { type: "system", result: usagePanel }), 0);
      // Also send /usage to the CLI for the contributing-analytics section.
      return false;
    }

    // These commands work in JSON mode and are passed through to Claude
    case "compact":
    case "cost":
    case "context":
    case "review":
    case "init":
    case "pr-comments":
    case "release-notes":
    case "security-review":
      // Pass these to Claude - return false so they're sent as messages
      return false;

    // These commands don't work in JSON mode - show helpful message
    case "resume":
    case "memory":
    case "config":
      addChatMessage(sessionId, {
        type: "system",
        result: `\`/${cmd}\` requires interactive mode and doesn't work in Agent Hub. See Session menu for alternatives.`,
      });
      return true;

    default:
      // Unknown command - let Claude handle it
      return false;
  }
}

/**
 * Interrupt a running chat session (like pressing Escape in CLI)
 */
async function interruptSession(sessionId: string) {
  const session = sessions.get(sessionId);
  const chatSession = chatSessions.get(sessionId);
  if (!session || !chatSession || !chatSession.isProcessing) return;

  try {
    // Asks the CLI to end the turn over stdin; the process and its memory of
    // the conversation stay alive. The backend falls back to SIGINT if the
    // turn hasn't ended after a few seconds.
    await invoke("interrupt_json_process", { sessionId });
    chatSession.statusEl.textContent = "Interrupting...";
    chatSession.statusEl.className = "chat-status";
    addSessionEvent(sessionId, "interrupted");
    // Note: isProcessing will be set to false when we receive the result message
  } catch (err) {
    console.error("Failed to interrupt session:", err);
  }
}

/**
 * Flag a user bubble as waiting in the CLI's queue. Cleared by the CLI's
 * `command_lifecycle` "started"; a message the turn never reaches is taken in
 * when the next turn starts, which clears it the same way.
 */
function markUserMessageQueued(chatSession: ChatSession, uuid: string) {
  const el = chatSession.messagesEl.querySelector(`.chat-message.user[data-uuid="${CSS.escape(uuid)}"]`);
  if (!el) return;
  el.classList.add("queued");
  el.setAttribute("title", "Queued: Claude reads this after its current step finishes. ⌘↩ interrupts and sends instead.");
}

function markUserMessageDelivered(sessionId: string, uuid: string) {
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession) return;
  const el = chatSession.messagesEl.querySelector(`.chat-message.user[data-uuid="${CSS.escape(uuid)}"]`);
  if (!el || !el.classList.contains("queued")) return;
  el.classList.remove("queued");
  el.removeAttribute("title");
}

// ============================================
// Control requests (stream-json stdin protocol)
// ============================================

const pendingControlRequests = new Map<string, { resolve: (r: any) => void; reject: (e: Error) => void; timer: number }>();
// A reply that beat invoke()'s own resolution to this window
const earlyControlResponses = new Map<string, ControlResponse>();

interface ControlResponse {
  subtype?: string;
  request_id?: string;
  error?: string;
  response?: any;
}

/**
 * Send a control request to a session's CLI and resolve with its response
 * payload. Only works while the process runs; nothing here starts it.
 */
async function controlRequest<T = any>(sessionId: string, request: Record<string, unknown>, timeoutMs = 30000): Promise<T> {
  const requestId = await invoke<string>("send_control_request", { sessionId, request });
  return new Promise<T>((resolve, reject) => {
    const early = earlyControlResponses.get(requestId);
    if (early) {
      earlyControlResponses.delete(requestId);
      if (early.subtype === "error") reject(new Error(early.error || "request failed"));
      else resolve(early.response as T);
      return;
    }
    const timer = window.setTimeout(() => {
      pendingControlRequests.delete(requestId);
      reject(new Error(`${String(request.subtype)} timed out`));
    }, timeoutMs);
    pendingControlRequests.set(requestId, { resolve, reject, timer });
  });
}

function handleControlResponse(response: ControlResponse | null) {
  if (!response?.request_id) return;
  const pending = pendingControlRequests.get(response.request_id);
  if (!pending) {
    // Replies go to every window; only keep ones this window may be awaiting
    if (pendingControlRequests.size > 0 || earlyControlResponses.size < 20) {
      earlyControlResponses.set(response.request_id, response);
      window.setTimeout(() => earlyControlResponses.delete(response.request_id!), 5000);
    }
    return;
  }
  pendingControlRequests.delete(response.request_id);
  window.clearTimeout(pending.timer);
  if (response.subtype === "error") pending.reject(new Error(response.error || "request failed"));
  else pending.resolve(response.response);
}

/**
 * `/btw <question>`: ask about the work without joining the conversation or
 * stopping the turn. Claude answers from the session's context with no tools.
 */
async function askSideQuestion(sessionId: string, question: string) {
  const session = sessions.get(sessionId);
  const chatSession = chatSessions.get(sessionId);
  if (!session || !chatSession) return;
  if (!question) {
    addChatMessage(sessionId, { type: "system", result: "Usage: `/btw <question>` - ask without interrupting Claude." }, false);
    return;
  }
  if (!session.isRunning) {
    addChatMessage(sessionId, { type: "system", result: "`/btw` needs a running session. Nothing is in progress, so just send it as a normal message." }, false);
    return;
  }
  const el = document.createElement("div");
  el.className = "chat-message system side-question";
  el.innerHTML = `<div class="side-question-q">btw: ${escapeHtml(question)}</div><div class="side-question-a">…</div>`;
  chatSession.messagesEl.appendChild(el);
  el.scrollIntoView({ block: "end" });
  const answerEl = el.querySelector(".side-question-a") as HTMLElement;
  try {
    const r = await controlRequest<{ response?: string | null }>(sessionId, { subtype: "side_question", question }, 180000);
    answerEl.innerHTML = renderAgentMarkdown(r?.response ?? "(no answer)", session.workingDir || "");
  } catch (err) {
    answerEl.textContent = `Failed: ${err instanceof Error ? err.message : err}`;
  }
}

// ============================================
// claude.ai artifacts
// ============================================
//
// Sessions publish pages through the claude-artifacts MCP server. claude.ai
// refuses to be framed (frame-ancestors 'self'), so an artifact opens in the
// browser; what Agent Hub adds is finding it again: a card in the transcript
// at its latest version, and a per-session list in the footer.

const ARTIFACT_TOOLS = new Set([
  "mcp__claude-artifacts__create_from_type",
  "mcp__claude-artifacts__publish_version",
  "mcp__claude-artifacts__publish_files",
  "mcp__claude-artifacts__edit_version",
]);
const ARTIFACT_URL_RE = /https:\/\/claude\.ai\/artifact\/[A-Za-z0-9_-]+/g;

/** The JSON object in a tool result's text, if there is one */
function parseToolResultJson(content: unknown): Record<string, unknown> | null {
  // Results can carry several text blocks (the JSON, then a note), so each
  // is tried on its own
  const texts = typeof content === "string"
    ? [content]
    : Array.isArray(content)
      ? content.map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : ""))
      : [];
  for (const text of texts) {
    const start = text.indexOf("{");
    if (start < 0) continue;
    try {
      const v = JSON.parse(text.slice(start));
      if (v && typeof v === "object") return v;
    } catch {
      // not this block
    }
  }
  return null;
}

function messageTime(message: ClaudeJsonMessage): number | undefined {
  if (typeof message.received_at === "number") return message.received_at;
  const ts = (message as { timestamp?: string }).timestamp;
  const t = ts ? Date.parse(ts) : NaN;
  return isNaN(t) ? undefined : t;
}

/** Note artifact tool calls, their results, and artifact links in Claude's text */
function trackArtifacts(chatSession: ChatSession, message: ClaudeJsonMessage): void {
  const content = message.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content as any[]) {
    if (message.type === "assistant" && block?.type === "tool_use" && ARTIFACT_TOOLS.has(block.name)) {
      (chatSession.artifactCalls ??= new Map()).set(block.id, (block.input ?? {}) as Record<string, unknown>);
    } else if (message.type === "assistant" && block?.type === "text" && typeof block.text === "string" && block.text.includes("claude.ai/artifact/")) {
      for (const m of block.text.matchAll(ARTIFACT_URL_RE)) {
        const url = m[0];
        if (chatSession.artifacts?.has(url)) continue;
        // [Title](url) gives a name; a bare link doesn't
        const linked = block.text.match(new RegExp(`\\[([^\\]]+)\\]\\(${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));
        (chatSession.artifacts ??= new Map()).set(url, {
          url,
          title: linked?.[1] ?? "Artifact",
          updatedAt: messageTime(message),
          mentionedOnly: true,
        });
        updateArtifactsButton(chatSession);
      }
    } else if (message.type === "user" && block?.type === "tool_result" && chatSession.artifactCalls?.has(block.tool_use_id)) {
      const input = chatSession.artifactCalls.get(block.tool_use_id)!;
      chatSession.artifactCalls.delete(block.tool_use_id);
      if (block.is_error) continue;
      const r = parseToolResultJson(block.content);
      const url = typeof r?.url === "string" ? r.url : null;
      if (!r || !url) continue;
      const artifacts = (chatSession.artifacts ??= new Map());
      const slug = typeof r.slug === "string" ? r.slug : undefined;
      const known = artifacts.get(url) ?? [...artifacts.values()].find((a) => slug && a.slug === slug);
      const title = (typeof r.title === "string" && r.title)
        || (typeof input.title === "string" && input.title)
        || (known && !known.mentionedOnly ? known.title : "")
        || "Untitled artifact";
      const updated = typeof r.updated_at === "string" ? Date.parse(r.updated_at) : NaN;
      artifacts.set(url, {
        url,
        slug,
        title,
        seq: typeof r.seq === "number" ? r.seq : known?.seq,
        read: typeof r.read === "string" ? r.read : known?.read,
        updatedAt: isNaN(updated) ? messageTime(message) : updated,
      });
      (chatSession.artifactsPending ??= new Set()).add(url);
      updateArtifactsButton(chatSession);
    }
  }
}

function artifactAudience(read?: string): string {
  switch (read) {
    case "owner": return "private";
    case "users": return "shared";
    case "org": return "shared with org";
    case "public": return "public link";
    default: return "";
  }
}

function artifactMeta(a: ArtifactInfo): string {
  const parts: string[] = [];
  if (a.seq) parts.push(`v${a.seq}`);
  const audience = artifactAudience(a.read);
  if (audience) parts.push(audience);
  if (a.updatedAt) {
    const d = new Date(a.updatedAt);
    const sameDay = d.toDateString() === new Date().toDateString();
    parts.push(sameDay ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString([], { month: "short", day: "numeric" }));
  }
  return parts.join(" · ");
}

function openArtifact(url: string): void {
  openUrl(url).catch((err) => console.error("Failed to open artifact:", url, err));
}

/** Place the cards of artifacts published since the last readable message */
function placeArtifactCards(chatSession: ChatSession): void {
  const pending = chatSession.artifactsPending;
  if (!pending?.size) return;
  chatSession.artifactsPending = new Set();
  for (const url of pending) {
    const a = chatSession.artifacts?.get(url);
    if (!a) continue;
    // One card per artifact, at its newest version
    chatSession.messagesEl.querySelectorAll<HTMLElement>(".artifact-card").forEach((el) => {
      if (el.dataset.artifactUrl === url) el.remove();
    });
    chatSession.earlierEls = chatSession.earlierEls.filter((el) => el.dataset.artifactUrl !== url);

    const card = document.createElement("div");
    card.className = "chat-message artifact-card";
    card.dataset.artifactUrl = url;
    card.innerHTML = `
      <span class="artifact-icon">📄</span>
      <div class="artifact-main">
        <div class="artifact-title">${escapeHtml(a.title)}</div>
        <div class="artifact-meta">${escapeHtml(artifactMeta(a))}</div>
      </div>
      <button class="artifact-open" title="${escapeHtml(url)}">Open</button>
      <button class="artifact-copy" title="Copy link">Copy link</button>`;
    card.querySelector(".artifact-open")!.addEventListener("click", () => openArtifact(url));
    const copyBtn = card.querySelector(".artifact-copy") as HTMLButtonElement;
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard.writeText(url).then(() => {
        copyBtn.textContent = "Copied";
        window.setTimeout(() => (copyBtn.textContent = "Copy link"), 1200);
      });
    });
    closeActivityGroup(chatSession);
    chatSession.messagesEl.appendChild(card);
  }
}

function updateArtifactsButton(chatSession: ChatSession): void {
  const btn = chatSession.containerEl.querySelector(".chat-artifacts-btn") as HTMLButtonElement | null;
  if (!btn) return;
  const n = chatSession.artifacts?.size ?? 0;
  btn.style.display = n ? "" : "none";
  btn.textContent = `📄 ${n}`;
  btn.title = `${n} artifact${n === 1 ? "" : "s"} in this session`;
}

function toggleArtifactsList(chatSession: ChatSession, anchor: HTMLElement): void {
  const existing = chatSession.containerEl.querySelector(".artifacts-popover");
  if (existing) {
    existing.remove();
    return;
  }
  const list = [...(chatSession.artifacts?.values() ?? [])].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  if (list.length === 0) return;
  const pop = document.createElement("div");
  pop.className = "artifacts-popover";
  pop.innerHTML = `<div class="artifacts-popover-header">Artifacts in this session</div>` + list.map((a) => `
    <div class="artifacts-popover-item" data-url="${escapeHtml(a.url)}" title="${escapeHtml(a.url)}">
      <div class="artifact-title">${escapeHtml(a.title)}</div>
      <div class="artifact-meta">${escapeHtml(artifactMeta(a) || "linked")}</div>
    </div>`).join("");
  pop.querySelectorAll<HTMLElement>(".artifacts-popover-item").forEach((item) => {
    item.addEventListener("click", () => {
      openArtifact(item.dataset.url!);
      pop.remove();
    });
  });
  const footer = anchor.closest(".chat-footer") as HTMLElement;
  footer.appendChild(pop);
  pop.style.left = `${Math.max(0, anchor.offsetLeft + anchor.offsetWidth - pop.offsetWidth)}px`;
  const close = (e: MouseEvent) => {
    if (pop.contains(e.target as Node)) return;
    pop.remove();
    document.removeEventListener("click", close);
  };
  window.setTimeout(() => document.addEventListener("click", close), 0);
}

// ============================================
// Queued messages
// ============================================

/** The CLI reported a sent message's progress through its queue */
function handleCommandLifecycle(sessionId: string, uuid: string, state: string) {
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession) return;
  const queued = chatSession.queued?.get(uuid);
  if (state === "started" || state === "completed") {
    markUserMessageDelivered(sessionId, uuid);
    if (queued) {
      chatSession.queued!.delete(uuid);
      if (!queued.remote) persistLocalChatMessage(sessionId, queued.message);
      renderQueue(sessionId);
    }
  } else if (state === "cancelled" && queued) {
    dropQueuedMessage(chatSession, uuid);
    renderQueue(sessionId);
  }
}

/** Take a never-delivered message back out of the transcript */
function dropQueuedMessage(chatSession: ChatSession, uuid: string) {
  const queued = chatSession.queued?.get(uuid);
  chatSession.queued?.delete(uuid);
  chatSession.messagesEl.querySelector(`.chat-message.user[data-uuid="${CSS.escape(uuid)}"]`)?.remove();
  if (queued) {
    const i = chatSession.messages.indexOf(queued.message);
    if (i >= 0) chatSession.messages.splice(i, 1);
  }
}

/**
 * The process went away with messages still queued: the CLI's queue died
 * with it. Put their text back in the input rather than lose it.
 */
function returnQueuedToInput(sessionId: string) {
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession?.queued?.size) return;
  const texts = [...chatSession.queued.values()].map((q) => q.text);
  for (const uuid of [...chatSession.queued.keys()]) dropQueuedMessage(chatSession, uuid);
  const draft = chatSession.inputEl.value.trim();
  chatSession.inputEl.value = [...texts, ...(draft ? [draft] : [])].join("\n\n");
  chatSession.inputEl.dispatchEvent(new Event("input"));
  addChatMessage(sessionId, {
    type: "system",
    result: `${texts.length} queued message${texts.length === 1 ? " was" : "s were"} never delivered - the text is back in the message box.`,
  }, false);
  renderQueue(sessionId);
}

/** Cancel a queued message. Resolves false if the CLI had already taken it in. */
async function cancelQueuedMessage(sessionId: string, uuid: string): Promise<boolean> {
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession?.queued?.has(uuid)) return false;
  try {
    const r = await controlRequest<{ cancelled?: boolean }>(sessionId, { subtype: "cancel_async_message", message_uuid: uuid }, 10000);
    if (!r?.cancelled) return false;
    // The lifecycle event normally gets here first; this covers its absence
    if (chatSession.queued.has(uuid)) {
      dropQueuedMessage(chatSession, uuid);
      renderQueue(sessionId);
    }
    return true;
  } catch (err) {
    console.error("cancel_async_message failed:", err);
    return false;
  }
}

async function queueAction(sessionId: string, uuid: string, action: string) {
  const chatSession = chatSessions.get(sessionId);
  const queued = chatSession?.queued?.get(uuid);
  if (!chatSession || !queued) return;
  const text = queued.text;
  if (!(await cancelQueuedMessage(sessionId, uuid))) {
    if (action !== "cancel" || chatSession.queued?.has(uuid)) {
      chatSession.statusEl.textContent = "Already delivered - Claude has it";
    }
    return;
  }
  if (action === "edit") {
    const draft = chatSession.inputEl.value.trim();
    chatSession.inputEl.value = draft ? `${text}\n\n${draft}` : text;
    chatSession.inputEl.dispatchEvent(new Event("input"));
    chatSession.inputEl.focus();
  } else if (action === "now") {
    const draft = chatSession.inputEl.value;
    chatSession.inputEl.value = text;
    await interruptAndSend(sessionId);
    if (draft.trim() && !chatSession.inputEl.value) chatSession.inputEl.value = draft;
  }
}

/** The strip above the input listing what's still waiting for Claude */
function renderQueue(sessionId: string) {
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession) return;
  const el = chatSession.containerEl.querySelector(".chat-queue") as HTMLElement | null;
  if (!el) return;
  const items = [...(chatSession.queued?.values() ?? [])];
  if (items.length === 0) {
    el.style.display = "none";
    el.innerHTML = "";
    return;
  }
  el.style.display = "block";
  el.innerHTML = `<div class="chat-queue-header">Queued · Claude reads ${items.length === 1 ? "this" : "these"} after its current step</div>` +
    items.map((q) => `
      <div class="chat-queue-item" data-uuid="${escapeHtml(q.uuid)}">
        <span class="chat-queue-text" title="${escapeHtml(q.text)}">${escapeHtml(q.text.split("\n")[0])}</span>
        <button data-act="now" title="Interrupt Claude and send this now">Send now</button>
        <button data-act="edit" title="Take it back into the message box">Edit</button>
        <button data-act="cancel" title="Don't send">✕</button>
      </div>`).join("");
  el.querySelectorAll<HTMLButtonElement>("button[data-act]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const uuid = (btn.closest(".chat-queue-item") as HTMLElement).dataset.uuid!;
      el.querySelectorAll<HTMLButtonElement>(`.chat-queue-item[data-uuid="${CSS.escape(uuid)}"] button`).forEach((b) => (b.disabled = true));
      void queueAction(sessionId, uuid, btn.dataset.act!);
    });
  });
}

// ============================================
// Prompt suggestions
// ============================================

const DEFAULT_INPUT_PLACEHOLDER = "Type a message...";

function showPromptSuggestion(sessionId: string, suggestion: string) {
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession || !suggestion.trim()) return;
  // Stale by the time it arrived: a new turn is already under way
  if (chatSession.isProcessing) return;
  chatSession.suggestion = suggestion.trim();
  chatSession.inputEl.placeholder = `${chatSession.suggestion}   (Tab to use)`;
  chatSession.inputEl.classList.add("has-suggestion");
}

function clearPromptSuggestion(chatSession: ChatSession) {
  if (!chatSession.suggestion) return;
  chatSession.suggestion = undefined;
  chatSession.inputEl.placeholder = DEFAULT_INPUT_PLACEHOLDER;
  chatSession.inputEl.classList.remove("has-suggestion");
}

// ============================================
// Exact context usage
// ============================================

const contextUsageInFlight = new Set<string>();

/**
 * Ask the running CLI for its own context accounting - the same numbers as
 * `/context`, without spending a turn. Updates the footer indicator.
 */
async function refreshContextUsage(sessionId: string): Promise<ContextUsage | null> {
  const session = sessions.get(sessionId);
  const chatSession = chatSessions.get(sessionId);
  if (!session?.isRunning || !chatSession || !isJsonAgent(session.agentType)) return null;
  if (contextUsageInFlight.has(sessionId)) return chatSession.contextUsage ?? null;
  contextUsageInFlight.add(sessionId);
  try {
    const usage = await controlRequest<ContextUsage>(sessionId, { subtype: "get_context_usage" }, 15000);
    if (!usage || typeof usage.totalTokens !== "number") return null;
    usage.fetchedAt = Date.now();
    chatSession.contextUsage = usage;
    if (usage.totalTokens > 0) chatSession.totalInputTokens = usage.totalTokens;
    if (usage.maxTokens > 0) chatSession.contextWindow = usage.maxTokens;
    updateContextIndicator(chatSession);
    return usage;
  } catch (err) {
    console.warn("get_context_usage failed:", err);
    return null;
  } finally {
    contextUsageInFlight.delete(sessionId);
  }
}

/** HTML for the CLI's per-category breakdown, for the context modal */
function renderContextBreakdown(usage: ContextUsage): string {
  const rows = (usage.categories ?? [])
    .filter((c) => c.id !== "free_space" && c.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .map((c) => {
      const deferred = c.kind === "deferred" || c.isDeferred;
      const pct = usage.maxTokens ? ((c.tokens / usage.maxTokens) * 100).toFixed(1) : "";
      return `<tr class="${deferred ? "deferred" : ""}"><td>${escapeHtml(c.name)}</td><td>${formatTokens(c.tokens)}</td><td>${deferred ? "not loaded" : `${pct}%`}</td></tr>`;
    }).join("");
  const mb = usage.messageBreakdown;
  const tools = (mb?.toolCallsByType ?? [])
    .map((t) => ({ name: t.name, tokens: (t.callTokens || 0) + (t.resultTokens || 0) }))
    .filter((t) => t.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 6);
  const toolRows = tools.map((t) => `<tr><td>${escapeHtml(t.name)}</td><td>${formatTokens(t.tokens)}</td><td></td></tr>`).join("");
  const memory = (usage.memoryFiles ?? []).filter((m) => m.tokens > 0)
    .map((m) => `<tr><td title="${escapeHtml(m.path)}">${escapeHtml(m.path.split("/").slice(-2).join("/"))}</td><td>${formatTokens(m.tokens)}</td><td></td></tr>`).join("");
  const compactNote = usage.isAutoCompactEnabled === false
    ? "Auto-compact is off."
    : usage.autoCompactThreshold ? `Auto-compact at ${formatTokens(usage.autoCompactThreshold)}.` : "";
  return `
    <table class="context-breakdown">
      <thead><tr><th>Category</th><th>Tokens</th><th>Window</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${toolRows ? `<div class="context-breakdown-title">Largest tools in the conversation</div><table class="context-breakdown"><tbody>${toolRows}</tbody></table>` : ""}
    ${memory ? `<div class="context-breakdown-title">Memory files</div><table class="context-breakdown"><tbody>${memory}</tbody></table>` : ""}
    <div class="context-hint">From Claude Code's own accounting. ${compactNote}</div>`;
}

/**
 * The CLI is retrying a failed API call. Show it in the status line, so a
 * turn stuck behind 529s or rate limits doesn't pass for a long think.
 */
function showApiRetryStatus(chatSession: ChatSession, message: ClaudeJsonMessage) {
  const parts = [`API retry ${message.attempt ?? "?"}${message.max_retries ? `/${message.max_retries}` : ""}`];
  const err = typeof message.error === "string" ? message.error : "";
  if (message.error_status || err) parts.push([message.error_status, err].filter(Boolean).join(" "));
  if (message.retry_delay_ms) parts.push(`next in ${Math.round(message.retry_delay_ms / 1000)}s`);
  chatSession.statusEl.textContent = parts.join(" · ");
  chatSession.statusEl.className = "chat-status error";
}

/**
 * Switch a running chat session's model in place with the CLI's set_model.
 * No restart, so the conversation can't be lost the way a kill + --resume
 * could lose it. session.command must already carry the new --model (or none,
 * for the default) - it is saved here so later restarts launch on the same
 * model. Returns false when the session isn't running or the CLI refused, and
 * the caller falls back to restarting.
 */
async function switchModelLive(sessionId: string, modelId: string | null): Promise<boolean> {
  const session = sessions.get(sessionId);
  const chatSession = chatSessions.get(sessionId);
  if (!session || !chatSession || !session.isRunning || session.agentType !== "claude-json") return false;
  let resolved: string | undefined;
  try {
    const r = await controlRequest<{ model?: string }>(sessionId, { subtype: "set_model", model: modelId ?? "default" }, 20000);
    resolved = r?.model;
  } catch (err) {
    addChatMessage(sessionId, {
      type: "system",
      result: `Couldn't switch in place (${err instanceof Error ? err.message : err}) - restarting the session on the new model instead.`,
    });
    return false;
  }
  await saveSessionToDb(session);
  // A real assistant turn re-confirms the model; until then it's what the CLI said
  sessionModelConfirmed.delete(sessionId);
  sessionModelMismatchWarned.delete(sessionId);
  if (resolved) chatSession.model = resolved;
  chatSession.contextWindow = undefined;
  chatSession.contextUsage = undefined;
  updateModelIndicator(sessionId);
  updateContextIndicator(chatSession);
  void refreshContextUsage(sessionId);
  const label = modelId ?? "the default model";
  addChatMessage(sessionId, {
    type: "system",
    result: `Switched to **${label}**${resolved && resolved !== modelId ? ` (\`${resolved}\`)` : ""} in place - same session, no restart.` +
      (chatSession.isProcessing ? " The turn in progress uses it from its next step." : ""),
  });
  return true;
}

/**
 * ⌘/Ctrl+Enter while a turn is running: stop it, then send what's typed.
 * Plain Enter mid-turn still queues the message, and the CLI folds it in at
 * the next tool-call boundary - fine for a "btw", useless when the turn is
 * stuck in one long step.
 */
async function interruptAndSend(sessionId: string) {
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession) return;
  if (!chatSession.isProcessing) {
    await sendChatMessage(sessionId);
    return;
  }
  if (!chatSession.inputEl.value.trim() && chatSession.pendingImages.length === 0) {
    await interruptSession(sessionId);
    return;
  }
  await interruptSession(sessionId);
  // The backend's SIGINT fallback fires at 10s; give it a little past that
  await waitForTurnEnd(sessionId, 15000);
  await sendChatMessage(sessionId);
}

/**
 * Send a message in a chat session
 */
async function sendChatMessage(sessionId: string) {
  const session = sessions.get(sessionId);
  const chatSession = chatSessions.get(sessionId);
  if (!session || !chatSession) return;

  let message = chatSession.inputEl.value.trim();

  // Expand pasted text placeholders
  for (const block of chatSession.pastedTextBlocks) {
    const placeholder = `[Pasted text #${block.id} +${block.lineCount} lines]`;
    message = message.replace(placeholder, block.text);
  }

  // Allow sending if there's text OR images attached
  if (!message && chatSession.pendingImages.length === 0) return;

  // Handle slash commands
  if (message.startsWith("/")) {
    const handled = await handleSlashCommand(sessionId, message);
    if (handled) {
      chatSession.inputEl.value = "";
      chatSession.inputEl.style.height = "auto";
      return;
    }
    // If not handled, send as regular message (Claude may handle it)
  }

  // Clear input and pasted text blocks
  chatSession.inputEl.value = "";
  chatSession.inputEl.style.height = "auto";
  chatSession.pastedTextBlocks = [];

  // Capture images before they get cleared (for display in chat)
  const userImages = chatSession.pendingImages.length > 0
    ? [...chatSession.pendingImages]
    : undefined;

  // Add user message to UI (with images if any)
  // Stamped here rather than in Rust: what the user types never passes through
  // the stdout reader, so this is its only arrival point.
  //
  // The uuid goes to the CLI too, which echoes it back (--replay-user-messages)
  // once the message has actually entered the conversation. Mid-turn that is
  // only at the next tool-call boundary, so until then the bubble says queued.
  const messageUuid = crypto.randomUUID();
  const wasBusy = chatSession.isProcessing && session.isRunning;
  const userMessage: ClaudeJsonMessage = { type: "user", result: message, images: userImages, received_at: Date.now(), uuid: messageUuid };
  clearPromptSuggestion(chatSession);
  // A queued message is saved when the CLI takes it in, not now: it can
  // still be cancelled, and then it was never part of the conversation
  addChatMessage(sessionId, userMessage, !wasBusy);
  if (wasBusy) {
    if (!chatSession.queued) chatSession.queued = new Map();
    chatSession.queued.set(messageUuid, { uuid: messageUuid, text: message, message: userMessage });
    markUserMessageQueued(chatSession, messageUuid);
    renderQueue(sessionId);
  }

  // Show thinking indicator; a message joining a running turn keeps its stats
  chatSession.isProcessing = true;
  if (!wasBusy) {
    chatSession.toolUseCount = 0;
    chatSession.streamingTokens = 0;
    chatSession.startTime = Date.now();
    chatSession.statusEl.textContent = "Starting...";
    chatSession.statusEl.className = "chat-status";
  }
  updateSessionActivityIndicator(sessionId, true);
  const thinkingEl = chatSession.containerEl.querySelector(".chat-thinking") as HTMLElement;
  if (thinkingEl) thinkingEl.style.display = "flex";

  // Start session if not running
  if (!session.isRunning) {
    try {
      // Wait for the process-started event before continuing
      const processReady = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error("Process startup timed out"));
        }, 30000); // 30 second timeout for slow startup

        const unlisten = listen<{ session_id: string }>("json-process-started", (event) => {
          if (event.payload.session_id === sessionId) {
            clearTimeout(timeout);
            unlisten.then(fn => fn());
            resolve();
          }
        });

        const unlistenError = listen<{ session_id: string; error: string }>("json-process-error", (event) => {
          if (event.payload.session_id === sessionId) {
            clearTimeout(timeout);
            unlistenError.then(fn => fn());
            reject(new Error(event.payload.error));
          }
        });
      });

      await startJsonProcess(session);
      await processReady;
    } catch (err) {
      console.error("Failed to start session:", err);
      const errMsg = err instanceof Error ? err.message : String(err);
      chatSession.statusEl.textContent = `Start failed: ${errMsg}`;
      chatSession.statusEl.className = "chat-status error";
      chatSession.isProcessing = false;
      updateSessionActivityIndicator(sessionId, false);
      if (thinkingEl) thinkingEl.style.display = "none";
      return;
    }
  }

  if (!wasBusy) chatSession.statusEl.textContent = "Thinking...";

  // Build message content - either string or array with images
  let messageContent: string | Array<{type: string; text?: string; source?: {type: string; media_type: string; data: string}}>;

  if (chatSession.pendingImages.length > 0) {
    // Build content array with images and text
    messageContent = [];
    for (const img of chatSession.pendingImages) {
      messageContent.push({
        type: "image",
        source: {
          type: "base64",
          media_type: img.mediaType,
          data: img.base64Data,
        }
      });
    }
    if (message) {
      messageContent.push({ type: "text", text: message });
    }
    // Clear attachments
    chatSession.pendingImages = [];
    chatSession.attachmentsEl.innerHTML = "";
  } else {
    messageContent = message;
    // Clear any text paste preview
    chatSession.attachmentsEl.innerHTML = "";
  }

  // Send to process stdin as JSON
  // Format: {"type":"user","message":{"role":"user","content":"..."}}
  const jsonMessage = JSON.stringify({
    type: "user",
    uuid: messageUuid,
    message: {
      role: "user",
      content: messageContent,
    }
  }) + "\n";

  try {
    await invoke("write_to_process", { sessionId, data: jsonMessage });
  } catch (err) {
    console.error("Failed to send message:", err);
    let errMsg = err instanceof Error ? err.message : String(err);

    // "Process not found" means our isRunning is stale - the backend has no
    // process for this session even though the UI thinks it's live. Correct
    // the state and start it rather than dead-ending the typed message.
    // spawn_json_process only returns once the process is registered, so the
    // retry write is safe as soon as startJsonProcess resolves.
    if (errMsg.includes("Process not found")) {
      session.isRunning = false;
      renderSessionList();
      try {
        await startJsonProcess(session);
        await invoke("write_to_process", { sessionId, data: jsonMessage });
        chatSession.statusEl.textContent = "Thinking...";
        chatSession.statusEl.className = "chat-status";
        return;
      } catch (retryErr) {
        errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
      }
    }

    chatSession.statusEl.textContent = `Send failed: ${errMsg}`;
    chatSession.statusEl.className = "chat-status error";
    chatSession.isProcessing = false;
    updateSessionActivityIndicator(sessionId, false);
    if (thinkingEl) thinkingEl.style.display = "none";
  }
}

/**
 * Handle click on an AskUserQuestion option button
 */
function handleAskOptionClick(optionBtn: HTMLButtonElement) {
  const questionEl = optionBtn.closest(".ask-question") as HTMLElement;
  const questionContainer = optionBtn.closest(".ask-user-question") as HTMLElement;
  if (!questionEl || !questionContainer) return;

  const isMultiSelect = questionEl.dataset.multiSelect === "true";
  const isOther = optionBtn.classList.contains("ask-option-other");
  const otherInputEl = questionEl.querySelector(".ask-other-input") as HTMLElement;
  const otherTextEl = questionEl.querySelector(".ask-other-text") as HTMLInputElement;

  if (isMultiSelect) {
    // Toggle selection for multi-select
    optionBtn.classList.toggle("selected");

    // Show/hide "Other" input based on selection
    if (isOther) {
      if (optionBtn.classList.contains("selected")) {
        otherInputEl.style.display = "block";
        otherTextEl.focus();
      } else {
        otherInputEl.style.display = "none";
      }
    }
  } else {
    // Single select - deselect others in this question
    questionEl.querySelectorAll(".ask-option").forEach(opt => opt.classList.remove("selected"));
    optionBtn.classList.add("selected");

    // Show/hide "Other" input
    if (isOther) {
      otherInputEl.style.display = "block";
      otherTextEl.focus();
    } else {
      otherInputEl.style.display = "none";
    }
  }

  // Enable/disable submit button based on whether all questions have selections
  updateAskSubmitState(questionContainer);
}

/**
 * Update the submit button enabled state based on selections
 */
function updateAskSubmitState(container: HTMLElement) {
  const submitBtn = container.querySelector(".ask-submit") as HTMLButtonElement;
  if (!submitBtn) return;

  const questions = container.querySelectorAll(".ask-question");
  let allAnswered = true;

  questions.forEach(q => {
    const hasSelection = q.querySelector(".ask-option.selected") !== null;
    if (!hasSelection) allAnswered = false;

    // If "Other" is selected, check that text is provided
    const otherSelected = q.querySelector(".ask-option-other.selected");
    if (otherSelected) {
      const otherText = (q.querySelector(".ask-other-text") as HTMLInputElement)?.value.trim();
      if (!otherText) allAnswered = false;
    }
  });

  submitBtn.disabled = !allAnswered;
}

/**
 * Handle submit of AskUserQuestion answers
 */
async function handleAskSubmit(submitBtn: HTMLButtonElement) {
  const container = submitBtn.closest(".ask-user-question") as HTMLElement;
  if (!container || !activeSessionId) return;

  const chatSession = chatSessions.get(activeSessionId);
  if (!chatSession) return;

  // Collect answers from each question
  const answers: Record<string, string> = {};
  const questions = container.querySelectorAll(".ask-question");

  questions.forEach((q, idx) => {
    const selectedOptions = q.querySelectorAll(".ask-option.selected");
    const isMulti = (q as HTMLElement).dataset.multiSelect === "true";

    if (isMulti) {
      // Multi-select: join labels with comma
      const labels: string[] = [];
      selectedOptions.forEach(opt => {
        if (opt.classList.contains("ask-option-other")) {
          const otherText = (q.querySelector(".ask-other-text") as HTMLInputElement)?.value.trim();
          if (otherText) labels.push(otherText);
        } else {
          labels.push((opt as HTMLElement).dataset.label || "");
        }
      });
      answers[`q${idx}`] = labels.join(", ");
    } else {
      // Single select
      const selected = selectedOptions[0] as HTMLElement;
      if (selected) {
        if (selected.classList.contains("ask-option-other")) {
          answers[`q${idx}`] = (q.querySelector(".ask-other-text") as HTMLInputElement)?.value.trim() || "";
        } else {
          answers[`q${idx}`] = selected.dataset.label || "";
        }
      }
    }
  });

  // Disable container to prevent double-submit
  container.classList.add("answered");
  submitBtn.disabled = true;
  submitBtn.textContent = "Submitted";

  // Show user's selections as feedback
  questions.forEach(q => {
    q.querySelectorAll(".ask-option:not(.selected)").forEach(opt => {
      (opt as HTMLElement).style.display = "none";
    });
    const otherInput = q.querySelector(".ask-other-input") as HTMLElement;
    if (otherInput && !q.querySelector(".ask-option-other.selected")) {
      otherInput.style.display = "none";
    }
  });

  // Build the response message - Claude expects this format
  const answerText = Object.values(answers).join("\n");

  // Add user's answer to the chat display
  addChatMessage(activeSessionId, { type: "user", result: answerText });

  // Send as user message
  const jsonMessage = JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: answerText,
    }
  }) + "\n";

  // Show thinking indicator
  chatSession.isProcessing = true;
  chatSession.statusEl.textContent = "Processing...";
  chatSession.statusEl.className = "chat-status";
  updateSessionActivityIndicator(activeSessionId, true);
  const thinkingEl = chatSession.containerEl.querySelector(".chat-thinking") as HTMLElement;
  if (thinkingEl) thinkingEl.style.display = "flex";

  try {
    await invoke("write_to_process", { sessionId: activeSessionId, data: jsonMessage });
  } catch (err) {
    console.error("Failed to send answer:", err);
    chatSession.statusEl.textContent = `Failed to send answer`;
    chatSession.statusEl.className = "chat-status error";
    chatSession.isProcessing = false;
    updateSessionActivityIndicator(activeSessionId, false);
    if (thinkingEl) thinkingEl.style.display = "none";
  }
}

/**
 * Handle plan approve button click
 */
async function handlePlanApprove(approveBtn: HTMLButtonElement) {
  const container = approveBtn.closest(".exit-plan-mode") as HTMLElement;
  if (!container || !activeSessionId) return;

  const chatSession = chatSessions.get(activeSessionId);
  if (!chatSession) return;

  // Disable buttons
  container.classList.add("answered");
  approveBtn.disabled = true;
  approveBtn.textContent = "Approved";
  const changesBtn = container.querySelector(".plan-changes-btn") as HTMLButtonElement;
  if (changesBtn) changesBtn.style.display = "none";
  const changesInput = container.querySelector(".plan-changes-input") as HTMLElement;
  if (changesInput) changesInput.style.display = "none";

  const responseText = "Plan approved. Proceed with implementation. IMPORTANT: Plan mode has been exited by the user - do NOT call ExitPlanMode again. Begin implementing the plan immediately.";

  // Add user's approval to chat display
  addChatMessage(activeSessionId, { type: "user", result: "Plan approved. Proceed with implementation." });

  // Send as user message
  const jsonMessage = JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: responseText,
    }
  }) + "\n";

  // Show thinking indicator
  chatSession.isProcessing = true;
  chatSession.statusEl.textContent = "Processing...";
  chatSession.statusEl.className = "chat-status";
  updateSessionActivityIndicator(activeSessionId, true);
  const thinkingEl = chatSession.containerEl.querySelector(".chat-thinking") as HTMLElement;
  if (thinkingEl) thinkingEl.style.display = "flex";

  try {
    await invoke("write_to_process", { sessionId: activeSessionId, data: jsonMessage });
  } catch (err) {
    console.error("Failed to send plan approval:", err);
    chatSession.statusEl.textContent = `Failed to send approval`;
    chatSession.statusEl.className = "chat-status error";
    chatSession.isProcessing = false;
    updateSessionActivityIndicator(activeSessionId, false);
    if (thinkingEl) thinkingEl.style.display = "none";
  }
}

/**
 * Handle plan changes submit button click
 */
async function handlePlanChangesSubmit(submitBtn: HTMLButtonElement) {
  const container = submitBtn.closest(".exit-plan-mode") as HTMLElement;
  if (!container || !activeSessionId) return;

  const chatSession = chatSessions.get(activeSessionId);
  if (!chatSession) return;

  const textarea = container.querySelector(".plan-changes-text") as HTMLTextAreaElement;
  const feedback = textarea?.value.trim();
  if (!feedback) return;

  // Disable everything
  container.classList.add("answered");
  submitBtn.disabled = true;
  submitBtn.textContent = "Sent";
  textarea.disabled = true;
  const approveBtn = container.querySelector(".plan-approve-btn") as HTMLButtonElement;
  if (approveBtn) approveBtn.style.display = "none";
  const changesBtn = container.querySelector(".plan-changes-btn") as HTMLButtonElement;
  if (changesBtn) changesBtn.style.display = "none";

  // Add user's feedback to chat display
  addChatMessage(activeSessionId, { type: "user", result: feedback });

  // Send as user message with plan mode context
  const fullFeedback = `Plan changes requested: ${feedback}\n\nIMPORTANT: Plan mode has been exited by the user - do NOT call ExitPlanMode again. Revise the plan based on the feedback above, then proceed with implementation.`;
  const jsonMessage = JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: fullFeedback,
    }
  }) + "\n";

  // Show thinking indicator
  chatSession.isProcessing = true;
  chatSession.statusEl.textContent = "Processing...";
  chatSession.statusEl.className = "chat-status";
  updateSessionActivityIndicator(activeSessionId, true);
  const thinkingEl = chatSession.containerEl.querySelector(".chat-thinking") as HTMLElement;
  if (thinkingEl) thinkingEl.style.display = "flex";

  try {
    await invoke("write_to_process", { sessionId: activeSessionId, data: jsonMessage });
  } catch (err) {
    console.error("Failed to send plan feedback:", err);
    chatSession.statusEl.textContent = `Failed to send feedback`;
    chatSession.statusEl.className = "chat-status error";
    chatSession.isProcessing = false;
    updateSessionActivityIndicator(activeSessionId, false);
    if (thinkingEl) thinkingEl.style.display = "none";
  }
}

/**
 * Paste image from clipboard (Ctrl+V)
 */
async function pasteImageFromClipboard(sessionId: string) {
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession) return;

  try {
    const clipboardItems = await navigator.clipboard.read();
    for (const item of clipboardItems) {
      // Find image type
      const imageType = item.types.find(t => t.startsWith("image/"));
      if (imageType) {
        const blob = await item.getType(imageType);
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = reader.result as string;
          const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
          if (!match) return;

          const [, mediaType, base64Data] = match;
          const previewEl = createImagePreview(mediaType, base64Data, chatSession);
          chatSession.pendingImages.push({ mediaType, base64Data, previewEl });

          // Focus the input
          chatSession.inputEl.focus();
        };
        reader.readAsDataURL(blob);
      }
    }
  } catch (err) {
    console.error("Failed to read clipboard:", err);
  }
}

/**
 * Format tool call for display based on tool type
 * Makes common tools more readable (Read, Edit, Bash, etc.)
 */
function formatToolCall(toolName: string, input: Record<string, unknown>, cwd: string, toolUseId?: string): string {
  const escapeForHtml = (str: string) => {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  };

  // Helper to make paths relative to cwd
  const relativePath = (fullPath: string) => {
    if (cwd && fullPath.startsWith(cwd)) {
      const rel = fullPath.slice(cwd.length);
      return rel.startsWith("/") ? rel.slice(1) : rel;
    }
    return fullPath;
  };

  // Helper to create clickable file path that opens in VS Code
  const clickablePath = (fullPath: string, displayPath?: string, line?: number) => {
    const display = displayPath || relativePath(fullPath);
    const lineParam = line ? `:${line}` : "";
    return `<a class="tool-path clickable" href="#" data-vscode-path="${escapeForHtml(fullPath)}${lineParam}" title="Open in VS Code: ${escapeForHtml(fullPath)}${lineParam}">${escapeForHtml(display)}</a>`;
  };

  switch (toolName) {
    case "Read": {
      const filePath = input.file_path as string || "";
      const relPath = relativePath(filePath);
      const line = input.offset as number | undefined;
      let details = "";
      if (input.offset || input.limit) {
        const parts = [];
        if (input.offset) parts.push(`from line ${input.offset}`);
        if (input.limit) parts.push(`${input.limit} lines`);
        details = ` <span class="tool-detail">(${parts.join(", ")})</span>`;
      }
      return `<span class="tool-name">Read</span>${clickablePath(filePath, relPath, line)}${details}`;
    }

    case "Edit": {
      const filePath = input.file_path as string || "";
      const relPath = relativePath(filePath);
      const oldStr = input.old_string as string || "";
      const newStr = input.new_string as string || "";
      const replaceAll = input.replace_all as boolean;

      // Generate a proper line-by-line diff
      let diffHtml = "";
      if (oldStr || newStr) {
        const oldLines = oldStr.split("\n");
        const newLines = newStr.split("\n");

        // Find common prefix lines
        let prefixLen = 0;
        while (prefixLen < oldLines.length && prefixLen < newLines.length &&
               oldLines[prefixLen] === newLines[prefixLen]) {
          prefixLen++;
        }

        // Find common suffix lines (but don't overlap with prefix)
        let suffixLen = 0;
        while (suffixLen < oldLines.length - prefixLen &&
               suffixLen < newLines.length - prefixLen &&
               oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]) {
          suffixLen++;
        }

        // Extract the changed portions
        const oldChanged = oldLines.slice(prefixLen, oldLines.length - suffixLen);
        const newChanged = newLines.slice(prefixLen, newLines.length - suffixLen);

        // Build diff HTML showing only changed lines with minimal context
        diffHtml = `<div class="tool-diff">`;
        const maxLines = 8;
        const truncateLine = (s: string) => s.length > 80 ? s.slice(0, 80) + "..." : s;

        // Show context indicator if there's unchanged prefix
        if (prefixLen > 0) {
          const contextLine = prefixLen === 1 ? oldLines[0] : `... ${prefixLen} unchanged lines ...`;
          diffHtml += `<div class="diff-context">  ${escapeForHtml(truncateLine(contextLine))}</div>`;
        }

        // Show removed lines
        const oldToShow = oldChanged.length > maxLines ? oldChanged.slice(0, maxLines) : oldChanged;
        for (const line of oldToShow) {
          diffHtml += `<div class="diff-old">- ${escapeForHtml(truncateLine(line))}</div>`;
        }
        if (oldChanged.length > maxLines) {
          diffHtml += `<div class="diff-old">- ... ${oldChanged.length - maxLines} more lines removed</div>`;
        }

        // Show added lines
        const newToShow = newChanged.length > maxLines ? newChanged.slice(0, maxLines) : newChanged;
        for (const line of newToShow) {
          diffHtml += `<div class="diff-new">+ ${escapeForHtml(truncateLine(line))}</div>`;
        }
        if (newChanged.length > maxLines) {
          diffHtml += `<div class="diff-new">+ ... ${newChanged.length - maxLines} more lines added</div>`;
        }

        // Show context indicator if there's unchanged suffix
        if (suffixLen > 0) {
          const contextLine = suffixLen === 1 ? oldLines[oldLines.length - 1] : `... ${suffixLen} unchanged lines ...`;
          diffHtml += `<div class="diff-context">  ${escapeForHtml(truncateLine(contextLine))}</div>`;
        }

        diffHtml += `</div>`;
      }

      const replaceNote = replaceAll ? ` <span class="tool-detail">(replace all)</span>` : "";

      // Add expand button if there's actual diff content
      let expandBtn = "";
      if (oldStr || newStr) {
        // Encode the strings as base64 to safely embed in data attributes
        const oldB64 = btoa(unescape(encodeURIComponent(oldStr)));
        const newB64 = btoa(unescape(encodeURIComponent(newStr)));
        expandBtn = `<button class="diff-expand-btn" data-path="${escapeForHtml(relPath)}" data-old="${oldB64}" data-new="${newB64}" title="View full diff">⤢</button>`;
      }

      return `<span class="tool-name">Edit</span>${clickablePath(filePath, relPath)}${replaceNote}${expandBtn}${diffHtml}`;
    }

    case "Write": {
      const filePath = input.file_path as string || "";
      const relPath = relativePath(filePath);
      const content = input.content as string || "";
      const lineCount = content.split("\n").length;
      return `<span class="tool-name">Write</span>${clickablePath(filePath, relPath)}<span class="tool-detail">(${lineCount} lines)</span>`;
    }

    case "Bash": {
      const command = input.command as string || "";
      const description = input.description as string || "";
      const timeout = input.timeout as number;
      const background = input.run_in_background as boolean;

      let html = `<span class="tool-name">Bash</span>`;
      if (description) {
        html += `<span class="tool-desc">${escapeForHtml(description)}</span>`;
      }
      html += `<pre class="tool-command">${escapeForHtml(command)}</pre>`;

      const flags = [];
      if (background) flags.push("background");
      if (timeout) flags.push(`timeout: ${Math.round(timeout / 1000)}s`);
      if (flags.length > 0) {
        html += `<span class="tool-detail">(${flags.join(", ")})</span>`;
      }

      // Detect agent-browser screenshot commands and display the image
      const screenshotMatch = command.match(/agent-browser\s+screenshot\s+([^\s]+)/);
      if (screenshotMatch) {
        const imagePath = screenshotMatch[1];
        html += createImagePlaceholder(imagePath);
      }

      return html;
    }

    case "Glob":
    case "Grep": {
      const pattern = input.pattern as string || "";
      const path = input.path as string;
      let pathInfo = "";
      if (path) {
        pathInfo = ` in ${escapeForHtml(relativePath(path))}`;
      }
      return `<span class="tool-name">Search</span><code class="tool-pattern">${escapeForHtml(pattern)}</code>${pathInfo}`;
    }

    // "Agent" is the current name; "Task" is kept for history recorded under
    // the old one. Without the Agent case this card never rendered and every
    // subagent launch fell through to the raw-JSON fallback below, prompt and
    // all.
    case "Agent":
    case "Task": {
      const description = input.description as string || "";
      const subagentType = input.subagent_type as string || "";
      const prompt = input.prompt as string || "";
      // Register the run so its messages can be tagged with the same type,
      // colour and short id as this launch card.
      if (toolUseId) subagentRun(toolUseId).type = subagentType || undefined;
      let html = `<div class="tool-task"${toolUseId ? ` data-agent-run="${escapeForHtml(toolUseId)}"` : ""}>`;
      html += `<div class="tool-task-header"><span class="tool-name">Agent</span>`;
      html += toolUseId ? subagentChipHtml(toolUseId) : `<span class="tool-task-type">${escapeForHtml(subagentType)}</span>`;
      html += `</div>`;
      if (description) {
        html += `<div class="tool-task-desc">${escapeForHtml(description)}</div>`;
      }
      if (prompt) {
        const truncatedPrompt = prompt.length > 200 ? prompt.slice(0, 200) + "..." : prompt;
        html += `<div class="tool-task-prompt">${escapeForHtml(truncatedPrompt)}</div>`;
      }
      html += `</div>`;
      return html;
    }

    case "WebFetch": {
      const url = input.url as string || "";
      const prompt = input.prompt as string || "";
      return `<span class="tool-name">WebFetch</span><a href="${escapeForHtml(url)}" target="_blank" class="tool-url">${escapeForHtml(url)}</a><span class="tool-detail">${escapeForHtml(prompt.slice(0, 50))}${prompt.length > 50 ? "..." : ""}</span>`;
    }

    case "WebSearch": {
      const query = input.query as string || "";
      return `<span class="tool-name">WebSearch</span><span class="tool-query">"${escapeForHtml(query)}"</span>`;
    }

    case "EnterPlanMode": {
      return `<div class="plan-mode-indicator enter">
        <span class="plan-mode-icon">📝</span>
        <span class="plan-mode-text">Plan Mode Enabled</span>
        <span class="plan-mode-desc">Claude is exploring the codebase and designing an implementation approach</span>
      </div>`;
    }

    case "ExitPlanMode": {
      // ExitPlanMode doesn't have the plan in the tool call itself - it's written to a file
      // We'll create a placeholder and async load the plan content
      const allowedPrompts = input.allowedPrompts as Array<{ tool: string; prompt: string }> || [];
      const planId = `plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      // Async load the plan file content
      setTimeout(async () => {
        const planEl = document.getElementById(planId);
        if (!planEl) return;

        try {
          // Find the most recent plan file
          const planPath = await invoke<string>("find_latest_plan_file");
          if (planPath) {
            const planContent = await invoke<string>("read_text_file", { path: planPath });
            if (planContent) {
              const renderedPlan = marked.parse(planContent) as string;
              const contentEl = planEl.querySelector(".plan-content");
              if (contentEl) {
                contentEl.innerHTML = renderedPlan;
                contentEl.classList.remove("loading");
                contentEl.classList.add("loaded");
              }
            }
          }
        } catch (err) {
          console.error("Failed to load plan file:", err);
          const contentEl = planEl.querySelector(".plan-content");
          if (contentEl) {
            contentEl.innerHTML = `<em>Could not load plan file. Check ~/.claude/plans/ directory.</em>`;
            contentEl.classList.remove("loading");
          }
        }
      }, 0);

      let html = `<div id="${planId}" class="exit-plan-mode">`;
      html += `<div class="plan-header">`;
      html += `<span class="plan-icon">📋</span>`;
      html += `<span class="plan-title">Plan Ready for Review</span>`;
      html += `<button class="plan-expand-btn" title="View full plan">⤢</button>`;
      html += `</div>`;

      if (allowedPrompts.length > 0) {
        html += `<div class="plan-permissions">`;
        html += `<div class="plan-permissions-label">Requested permissions:</div>`;
        html += `<ul class="plan-permissions-list">`;
        for (const perm of allowedPrompts) {
          html += `<li><span class="perm-tool">${escapeForHtml(perm.tool)}</span>: ${escapeForHtml(perm.prompt)}</li>`;
        }
        html += `</ul>`;
        html += `</div>`;
      }

      html += `<div class="plan-content loading"><em>Loading plan...</em></div>`;
      html += `<div class="plan-actions">`;
      html += `<button class="plan-approve-btn">Approve Plan</button>`;
      html += `<button class="plan-changes-btn">Request Changes</button>`;
      html += `</div>`;
      html += `<div class="plan-changes-input" style="display:none">`;
      html += `<textarea class="plan-changes-text" placeholder="What changes would you like?"></textarea>`;
      html += `<button class="plan-changes-submit">Send Feedback</button>`;
      html += `</div>`;
      html += `</div>`;

      return html;
    }

    case "AskUserQuestion": {
      const questions = input.questions as Array<{
        question: string;
        header: string;
        options: Array<{ label: string; description: string }>;
        multiSelect?: boolean;
      }> || [];

      if (questions.length === 0) {
        return `<span class="tool-name">AskUserQuestion</span><span class="tool-detail">(no questions)</span>`;
      }

      // Generate unique ID for this question set
      const questionId = `ask-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      let html = `<div class="ask-user-question" data-question-id="${questionId}">`;

      for (let qIdx = 0; qIdx < questions.length; qIdx++) {
        const q = questions[qIdx];
        const isMulti = q.multiSelect === true;

        html += `<div class="ask-question" data-question-idx="${qIdx}" data-multi-select="${isMulti}">`;
        html += `<div class="ask-header">${escapeForHtml(q.header)}</div>`;
        html += `<div class="ask-text">${escapeForHtml(q.question)}</div>`;
        html += `<div class="ask-options">`;

        for (let oIdx = 0; oIdx < q.options.length; oIdx++) {
          const opt = q.options[oIdx];
          html += `<button class="ask-option" data-option-idx="${oIdx}" data-label="${escapeForHtml(opt.label)}">`;
          html += `<span class="ask-option-label">${escapeForHtml(opt.label)}</span>`;
          if (opt.description) {
            html += `<span class="ask-option-desc">${escapeForHtml(opt.description)}</span>`;
          }
          html += `</button>`;
        }

        // Always add "Other" option for custom text input
        html += `<button class="ask-option ask-option-other" data-option-idx="other" data-label="Other">`;
        html += `<span class="ask-option-label">Other</span>`;
        html += `<span class="ask-option-desc">Provide custom response</span>`;
        html += `</button>`;

        html += `</div>`; // .ask-options

        // Hidden text input for "Other" option
        html += `<div class="ask-other-input" style="display: none;">`;
        html += `<input type="text" class="ask-other-text" placeholder="Enter your response..." />`;
        html += `</div>`;

        html += `</div>`; // .ask-question
      }

      // Submit button (hidden until selections are made)
      html += `<div class="ask-submit-row">`;
      html += `<button class="ask-submit" disabled>Submit Answer</button>`;
      html += `</div>`;

      html += `</div>`; // .ask-user-question

      return html;
    }

    case "Skill": {
      const skill = input.skill as string || "unknown";
      const args = input.args as string || "";

      // Icon mapping for common skills
      const skillIcons: Record<string, string> = {
        "jira": "🎫",
        "confluence": "📄",
        "launchdarkly": "🚀",
        "rdeploy": "🚢",
        "agent-browser": "🌐",
        "office-web": "🏢",
        "support-web": "🎧",
        "lsa-web": "📱",
      };
      const icon = skillIcons[skill] || "⚡";

      let html = `<div class="skill-call">`;
      html += `<div class="skill-header">`;
      html += `<span class="skill-icon">${icon}</span>`;
      html += `<span class="skill-name">${escapeForHtml(skill)}</span>`;
      html += `</div>`;

      if (args) {
        // Truncate long args for display, show full on hover
        const truncated = args.length > 150 ? args.slice(0, 150) + "..." : args;
        html += `<div class="skill-args" title="${escapeForHtml(args)}">${escapeForHtml(truncated)}</div>`;
      }

      html += `</div>`;
      return html;
    }

    default: {
      // Fall back to JSON for unknown tools
      const inputJson = JSON.stringify(input || {}, null, 2);
      return `<span class="tool-name">${escapeForHtml(toolName)}</span><span class="tool-input">${escapeForHtml(inputJson)}</span>`;
    }
  }
}

/**
 * Add a session event (resumed, stopped) to the chat
 */
function addSessionEvent(sessionId: string, eventType: "resumed" | "stopped" | "interrupted") {
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession) return;

  const timestamp = new Date().toLocaleTimeString();
  const eventText = eventType === "resumed" ? "Session resumed"
    : eventType === "interrupted" ? "Interrupted" : "Session stopped";

  // Create event message
  const eventMessage: ClaudeJsonMessage = {
    type: "system",
    subtype: eventType,
    result: `--- ${eventText} (${timestamp}) ---`,
  };

  chatSession.messages.push(eventMessage);

  // Render the event
  const eventEl = document.createElement("div");
  eventEl.className = "chat-message system session-event";
  eventEl.textContent = `--- ${eventText} (${timestamp}) ---`;
  chatSession.messagesEl.appendChild(eventEl);

  persistLocalChatMessage(sessionId, eventMessage);
}

/**
 * The summary the CLI hands itself after a compaction. It arrives as a user
 * message, but nobody typed it and it runs to pages, so it renders collapsed.
 * Matched on the text, since not every history source keeps the CLI's flags;
 * text typed here is in `result`, so quoting a summary doesn't match.
 */
function compactSummaryText(message: ClaudeJsonMessage): string | null {
  const content: unknown = message.message?.content;
  if (message.type !== "user" || message.result !== undefined || typeof content !== "string") return null;
  return /^(<artifact-content-authored-by-others\/>[\s\S]{0,500}?)?This session is being continued from a previous conversation/
    .test(content.trimStart()) ? content : null;
}

function renderCompactSummary(messageEl: HTMLElement, text: string): void {
  messageEl.classList.add("system", "compact-summary");
  messageEl.innerHTML = `<details><summary>Compaction summary</summary><div class="compact-summary-text">${escapeHtml(text)}</div></details>`;
}

/**
 * Add a message to the chat UI
 */
function addChatMessage(sessionId: string, message: ClaudeJsonMessage, persist = true) {
  perfStart(`addChatMessage:${message.type}`);
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession) {
    perfEnd(`addChatMessage:${message.type}`);
    return;
  }

  trackArtifacts(chatSession, message);
  // Turn over: nothing readable may follow, so cards waiting for one go in now
  if (message.type === "result") placeArtifactCards(chatSession);

  // For init messages, only save the first one - ignore subsequent ones
  if (message.type === "system" && message.subtype === "init") {
    // Mark that Claude actually started (sent an init message) for this session
    sessionReceivedInit.add(sessionId);
    resumeRetryCounts.delete(sessionId);
    const hasInit = chatSession.messages.some(
      m => m.type === "system" && m.subtype === "init"
    );
    if (hasInit) {
      // Already have an init, ignore this one but still capture session_id
      if (message.session_id) {
        const session = sessions.get(sessionId);
        if (session) {
          session.claudeSessionId = message.session_id;
          saveSessionToDb(session);
        }
      }
      return; // Don't render or save duplicate init
    }
    // First init - insert at beginning
    chatSession.messages.unshift(message);
  } else {
    chatSession.messages.push(message);
  }
  // Stream output is persisted by the backend as it reads it; only messages
  // born in this window need reporting. Callers replaying the stream or bulk
  // loading history pass persist = false.
  if (persist) persistLocalChatMessage(sessionId, message);

  const messageEl = document.createElement("div");
  messageEl.className = "chat-message";
  // Search hits jump to a specific message via data-uuid; the JSONL
  // record's uuid is stable across reloads.
  if (message.uuid) {
    messageEl.dataset.uuid = message.uuid;
  }
  // Output from inside an Agent run. Concurrent subagents interleave here, so
  // the run is marked per message rather than grouped - reordering the
  // transcript to batch them would misrepresent when things actually happened.
  const agentRun = message.parent_tool_use_id;
  if (agentRun) {
    const run = subagentRun(agentRun);
    const model = message.message?.model;
    if (model && !/^<.*>$/.test(model) && run.model !== model) {
      run.model = model;
      refreshSubagentChips(agentRun);
    }
    messageEl.classList.add("subagent", `c${run.color}`);
    messageEl.dataset.agentRun = agentRun;
  }

  const compactSummary = compactSummaryText(message);
  if (compactSummary !== null) {
    renderCompactSummary(messageEl, compactSummary);
  } else if (message.type === "user") {
    // Extract user content from either desktop format (result) or mobile format (message.content)
    const userContent = message.result ?? message.message?.content;
    // Skip rendering user messages with empty/non-string content (e.g., tool_result messages)
    // but still save them to preserve history
    const hasImages = message.images && message.images.length > 0;
    if (!hasImages && (typeof userContent !== "string" || !userContent.trim())) {
      return;
    }
    messageEl.classList.add("user");

    // Build HTML for user message with optional images
    let userHtml = "";
    if (hasImages) {
      userHtml += '<div class="user-images">';
      for (const img of message.images!) {
        userHtml += `<img src="data:${img.mediaType};base64,${img.base64Data}" alt="Attached image" class="user-image" />`;
      }
      userHtml += '</div>';
    }
    if (typeof userContent === "string" && userContent.trim()) {
      userHtml += `<div class="user-text">${escapeHtml(userContent)}</div>`;
    }
    const userTime = formatMessageTime(message);
    if (userTime) userHtml += `<div class="token-usage">${userTime}</div>`;
    messageEl.innerHTML = userHtml;
  } else if (message.type === "assistant" && message.message?.content) {
    messageEl.classList.add("assistant");
    // Render assistant content and count tool uses
    const content = message.message.content;
    let html = "";
    let hasToolUse = false;
    for (const block of content) {
      if (block.type === "text" && block.text) {
        // Render markdown to HTML
        const renderedMarkdown = renderAgentMarkdown(block.text, chatSession.cwd);
        // Process image references [Image: source: /path/to/image.png]
        const processedHtml = processImageReferences(renderedMarkdown);
        html += `<div>${processedHtml}</div>`;
      } else if (block.type === "image" && block.source) {
        // Handle native image blocks from Claude API
        const src = block.source.type === "base64"
          ? `data:${block.source.media_type};base64,${block.source.data}`
          : block.source.url || "";
        html += `<div class="chat-image"><img src="${src}" alt="Image" loading="lazy" /></div>`;
      } else if (block.type === "fallback" && block.from?.model && block.to?.model) {
        // Server-side refusal fallback marker: everything after this point in
        // the turn came from `to`, not the model the session asked for.
        html += `<div class="fallback-notice" title="Safety classifier declined this turn on ${escapeHtml(block.from.model)}; the CLI re-ran it on ${escapeHtml(block.to.model)}">↩️ fell back from ${escapeHtml(block.from.model)} to ${escapeHtml(block.to.model)}</div>`;
      } else if (block.type === "tool_use") {
        hasToolUse = true;
        chatSession.toolUseCount++;
        messageEl.classList.remove("assistant");
        messageEl.classList.add("tool-use");

        // Special handling for TodoWrite - update the todo panel
        if (block.name === "TodoWrite") {
          const input = block.input as { todos?: TodoItem[] };
          if (input.todos && Array.isArray(input.todos)) {
            chatSession.todos = input.todos;
            renderTodosPanel(chatSession);
          }
          // Don't show TodoWrite in the message stream - it's shown in the panel
          continue;
        }

        // Format tool call with special handling for known tools
        const formattedTool = formatToolCall(block.name || "Tool", (block.input || {}) as Record<string, unknown>, chatSession.cwd, block.id);
        html += `<div class="tool-call">${formattedTool}</div>`;
      }
    }

    // Footer: token usage and the time it arrived. Either alone is enough to
    // render the line, so timestamps still show on turns with no usage data.
    const usage = message.message?.usage;
    const tokenParts: string[] = [];
    if (usage) {
      if (usage.input_tokens) tokenParts.push(`in: ${usage.input_tokens}`);
      if (usage.cache_read_input_tokens) tokenParts.push(`cache read: ${usage.cache_read_input_tokens}`);
      if (usage.cache_creation_input_tokens) tokenParts.push(`cache write: ${usage.cache_creation_input_tokens}`);
      if (usage.output_tokens) tokenParts.push(`out: ${usage.output_tokens}`);
    }
    const time = formatMessageTime(message);
    if (time) tokenParts.push(time);
    if (tokenParts.length > 0) {
      html += `<div class="token-usage">${tokenParts.join(" • ")}</div>`;
    }

    messageEl.innerHTML = html || "(empty response)";

    // Update streaming status
    if (chatSession.isProcessing && chatSession.startTime) {
      const elapsed = Math.round((Date.now() - chatSession.startTime) / 1000);
      const parts = ["Thinking..."];
      if (chatSession.toolUseCount > 0) {
        parts.push(`${chatSession.toolUseCount} tool${chatSession.toolUseCount > 1 ? "s" : ""}`);
      }
      parts.push(`${elapsed}s`);
      chatSession.statusEl.textContent = parts.join(" · ");
    }
  } else if (message.type === "result") {
    // Only show result messages if they're errors - normal results duplicate the assistant message
    if (message.is_error && message.result) {
      messageEl.classList.add("tool-result", "error");
      messageEl.innerHTML = `<pre><code>${escapeHtml(message.result)}</code></pre>`;
    } else {
      // Skip rendering non-error results (they just duplicate assistant content) but still save
      return;
    }
  } else if (message.type === "system" && message.subtype === "init") {
    messageEl.classList.add("system", "init-details");
    // Build detailed init message
    const details: string[] = [];
    if (message.model) details.push(message.model);
    if (message.cwd) details.push(message.cwd);

    const meta: string[] = [];
    if (message.permissionMode) meta.push(`permissions: ${message.permissionMode}`);
    if (message.claude_code_version) meta.push(`CC v${message.claude_code_version}`);
    if (message.session_id) meta.push(`session: ${message.session_id}`);

    messageEl.innerHTML = `
      <div class="init-header">Session initialized</div>
      <div class="init-main">${details.join(" • ")}</div>
      ${meta.length > 0 ? `<div class="init-meta">${meta.join(" • ")}</div>` : ""}
    `;

    // Capture session_id and cwd from init message
    if (message.session_id) {
      const session = sessions.get(sessionId);
      if (session) {
        session.claudeSessionId = message.session_id;
        session.hasBeenStarted = true;
        saveSessionToDb(session);
      }
    }
    // Store cwd for relative path display in tool calls
    if (message.cwd) {
      chatSession.cwd = message.cwd;
    }
    // The model is recorded by noteResolvedModel() off the live stream, not
    // here - addChatMessage also replays persisted history, and an old init
    // must not re-assert a model the session has since been switched off.

    // Insert or update init message at the very beginning
    const existingInit = chatSession.messagesEl.querySelector(".init-details") as HTMLElement;
    if (existingInit) {
      // Update existing placeholder with real init data
      existingInit.innerHTML = messageEl.innerHTML;
    } else {
      // No init yet - insert at the beginning
      const firstChild = chatSession.messagesEl.firstChild;
      if (firstChild) {
        chatSession.messagesEl.insertBefore(messageEl, firstChild);
      } else {
        chatSession.messagesEl.appendChild(messageEl);
      }
    }
    // Save init message so it persists across restarts
    return;
  } else if (message.type === "system" && message.subtype === "compact_boundary") {
    // Compaction boundary - render a visual divider
    messageEl.classList.add("system", "compact-boundary");
    const trigger = message.compact_metadata?.trigger || "auto";
    const preTokens = message.compact_metadata?.pre_tokens;
    const tokenInfo = preTokens ? ` (${Math.round(preTokens / 1000)}k tokens)` : "";
    messageEl.innerHTML = `<div class="compact-divider"><span>Context compacted${tokenInfo} — ${trigger}</span></div>`;
  } else if (message.type === "system" && message.subtype === "status") {
    // Status messages (e.g., compacting) - don't render, just save
    return;
  } else if (message.type === "system" && message.result) {
    // Plain system messages (e.g., from slash commands)
    messageEl.classList.add("system");
    // Render markdown
    const renderedMarkdown = renderAgentMarkdown(message.result, chatSession.cwd);
    messageEl.innerHTML = renderedMarkdown;
  } else {
    // Skip rendering other message types but still save
    return;
  }

  // Prepend the run badge once the branch above has written the body.
  if (agentRun) messageEl.insertAdjacentHTML("afterbegin", subagentChipHtml(agentRun));

  // Check if at bottom before appending (for smart scroll)
  const wasAtBottom = isChatAtBottom(chatSession.messagesEl);

  placeMessageEl(chatSession, messageEl, message);
  // Not while scrolled up - dropping items above would shift what's on screen
  if (wasAtBottom) trimTranscript(chatSession);

  // Only auto-scroll if was already at bottom (or user message)
  if (wasAtBottom || (message.type === "user" && compactSummary === null)) {
    // Use requestAnimationFrame to ensure DOM is painted before scrolling
    requestAnimationFrame(() => {
      chatSession.messagesEl.scrollTop = chatSession.messagesEl.scrollHeight;
    });
  }

  perfEnd(`addChatMessage:${message.type}`);
}

/**
 * Process incoming JSON data for a chat session
 */
function processChatOutput(sessionId: string, data: string) {
  perfStart("processChatOutput");
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession) {
    perfEnd("processChatOutput");
    return;
  }

  // Add to buffer and process complete lines
  chatSession.inputBuffer += data;

  const lines = chatSession.inputBuffer.split("\n");
  // Keep last incomplete line in buffer
  chatSession.inputBuffer = lines.pop() || "";

  for (let line of lines) {
    if (!line.trim()) continue;

    // Strip iTerm2 shell integration escape codes that may prefix the JSON
    // These look like: ]1337;RemoteHost=...]1337;CurrentDir=...{"type":...}
    const jsonStart = line.indexOf("{");
    if (jsonStart > 0) {
      line = line.substring(jsonStart);
    }

    try {
      const message = JSON.parse(line) as ClaudeJsonMessage;

      // Detect compaction messages and update status
      if (message.type === "system" && message.subtype === "status" && message.status === "compacting") {
        chatSession.statusEl.textContent = "Compacting context...";
        chatSession.statusEl.className = "chat-status compacting";
      }

      // Only the live stream can confirm the model for *this* run - replaying
      // persisted history through addChatMessage() must not, or a restored old
      // turn would re-confirm a model the session is no longer on.
      addChatMessage(sessionId, message, false);

      // Background-initiated turns must re-light the activity indicator
      markSessionProcessingFromStream(sessionId, chatSession, message);
      // Track live context size from assistant events / compact boundaries
      updateContextFromMessage(sessionId, chatSession, message);
      trackBackgroundTasks(chatSession, message);
      updateBackgroundIndicator(chatSession);

      // Check if response is complete - only the FINAL result has num_turns or total_cost_usd
      // Intermediate results (from Task subagents) don't have these fields
      const isFinalResult = message.type === "result" && (message.num_turns !== undefined || message.total_cost_usd !== undefined || message.duration_ms !== undefined);
      if (isFinalResult) {
        chatSession.isProcessing = false;
        updateSessionActivityIndicator(sessionId, false);
        const thinkingEl = chatSession.containerEl.querySelector(".chat-thinking") as HTMLElement;
        if (thinkingEl) thinkingEl.style.display = "none";

        // Update status with detailed usage info
        const parts: string[] = ["Done"];

        // Turns
        if (message.num_turns && message.num_turns > 1) {
          parts.push(`${message.num_turns} turns`);
        }

        // Tool uses
        if (chatSession.toolUseCount > 0) {
          parts.push(`${chatSession.toolUseCount} tool${chatSession.toolUseCount > 1 ? "s" : ""}`);
        }

        // Token breakdown from result
        const usage = message.usage;
        if (usage) {
          const tokenDetails: string[] = [];
          const totalIn = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
          if (totalIn > 0) tokenDetails.push(`${formatTokens(totalIn)} in`);
          if (usage.output_tokens) tokenDetails.push(`${formatTokens(usage.output_tokens)} out`);
          if (tokenDetails.length > 0) {
            parts.push(tokenDetails.join("/"));
          }
          // Note: totalIn is the whole turn's summed usage, not context size —
          // the indicator is fed from assistant events in updateContextFromMessage.
        }
        updateContextWindowFromResult(chatSession, message);

        // Duration from API
        if (message.duration_ms) {
          const secs = (message.duration_ms / 1000).toFixed(1);
          parts.push(`${secs}s`);
        } else if (chatSession.startTime) {
          const elapsed = Math.round((Date.now() - chatSession.startTime) / 1000);
          parts.push(`${elapsed}s`);
        }

        // Cost
        if (message.total_cost_usd && message.total_cost_usd > 0) {
          parts.push(`$${message.total_cost_usd.toFixed(4)}`);
        }

        chatSession.statusEl.textContent = parts.join(" · ");
        chatSession.statusEl.className = "chat-status connected";
        chatSession.startTime = null;

      }
    } catch (err) {
      console.warn("Failed to parse JSON line:", line, err);
    }
  }
  perfEnd("processChatOutput");
}

/**
 * Show chat session and hide terminal
 */
function showChatSession(sessionId: string) {
  // Hide all chat sessions
  chatContainerEl.querySelectorAll(".chat-session").forEach((el) => {
    (el as HTMLElement).classList.remove("active");
  });

  // Show the active one
  const chatSession = chatSessions.get(sessionId);
  if (chatSession) {
    chatSession.containerEl.classList.add("active");
    chatContainerEl.style.display = "flex";
    terminalContainerEl.style.display = "none";
    chatSession.inputEl.focus();
    // Scroll to bottom when opening session
    setTimeout(() => {
      chatSession.messagesEl.scrollTop = chatSession.messagesEl.scrollHeight;
    }, 50);
  }
}

/**
 * Check if chat is scrolled to bottom (within threshold)
 */
function isChatAtBottom(messagesEl: HTMLElement): boolean {
  const threshold = 50; // pixels from bottom to consider "at bottom"
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < threshold;
}

function escapeHtml(text: string): string {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

/**
 * Process image references in text content.
 * Converts image references to placeholder images that will be loaded asynchronously.
 * Supports:
 * - [Image: source: /path/to/image.png] - explicit pattern from Claude
 * - Standalone paths ending in image extensions mentioned in context
 */
function processImageReferences(html: string): string {
  // Track paths we've already processed to avoid duplicates
  const processedPaths = new Set<string>();

  // First, match explicit patterns like [Image: source: /path/to/file.png]
  let result = html.replace(/\[Image(?::\s*source)?:\s*([^\]]+)\]/g, (match, imagePath) => {
    const path = imagePath.trim();
    if (processedPaths.has(path)) return match;
    processedPaths.add(path);
    return createImagePlaceholder(path);
  });

  // Then, look for image paths in context (e.g., "saved at /tmp/screenshot.png")
  // Match paths that:
  // 1. Start with / or ~/
  // 2. End with common image extensions
  // 3. Are preceded by context words like "at", "to", "saved", etc.
  // Also handle paths wrapped in <code> tags from markdown rendering
  const pathPattern = /(?:saved|at|to|screenshot|image|file)\s+(?:<code>)?([\/~][^\s<>"']+\.(?:png|jpg|jpeg|gif|webp|svg))(?:<\/code>)?/gi;
  result = result.replace(pathPattern, (match, imagePath) => {
    const path = imagePath.trim();
    if (processedPaths.has(path)) return match;
    processedPaths.add(path);
    // Keep the context text and add the image after
    return match + createImagePlaceholder(path);
  });

  return result;
}

/**
 * Create an image placeholder that will be loaded asynchronously.
 */
function createImagePlaceholder(path: string): string {
  const imageId = `img-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

  // Load image asynchronously
  setTimeout(async () => {
    const imgEl = document.getElementById(imageId);
    if (!imgEl) return;

    try {
      const dataUrl = await invoke<string>("read_image_file", { path });
      imgEl.innerHTML = `<img src="${dataUrl}" alt="${escapeHtml(path)}" loading="lazy" />`;
      imgEl.classList.remove("loading");
      imgEl.classList.add("loaded");
    } catch (err) {
      console.error(`Failed to load image: ${path}`, err);
      imgEl.innerHTML = `<span class="image-error">Failed to load: ${escapeHtml(path)}</span>`;
      imgEl.classList.remove("loading");
      imgEl.classList.add("error");
    }
  }, 0);

  return `<div id="${imageId}" class="chat-image loading"><span class="image-loading">Loading image...</span></div>`;
}

function formatTokens(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1)}k`;
  }
  return tokens.toString();
}

function formatTokensCompact(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}m`;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return tokens.toString();
}

function formatApiDuration(ms: number): string {
  const totalSecs = Math.round(ms / 1000);
  const h = Math.floor(totalSecs / 3600);
  const m = Math.floor((totalSecs % 3600) / 60);
  const s = totalSecs % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/**
 * Aggregate per-model usage across all process runs of a session.
 * modelUsage on each result event is cumulative within one run, so we keep
 * the latest snapshot per run and sum snapshots across runs. Run boundaries
 * are detected by session_id changes (each --resume forks a new Claude
 * session id) or by counters going backwards (same id, fresh process).
 */
function computeSessionModelUsage(messages: ClaudeJsonMessage[]): {
  totals: Record<string, ModelUsageEntry>;
  totalCost: number;
  apiMs: number;
  turns: number;
} {
  const totals: Record<string, ModelUsageEntry> = {};
  let totalCost = 0;
  let apiMs = 0;
  let turns = 0;

  const addRun = (run: Record<string, ModelUsageEntry> | null) => {
    if (!run) return;
    for (const [model, u] of Object.entries(run)) {
      const t = (totals[model] ||= {});
      t.inputTokens = (t.inputTokens || 0) + (u.inputTokens || 0);
      t.outputTokens = (t.outputTokens || 0) + (u.outputTokens || 0);
      t.cacheReadInputTokens = (t.cacheReadInputTokens || 0) + (u.cacheReadInputTokens || 0);
      t.cacheCreationInputTokens = (t.cacheCreationInputTokens || 0) + (u.cacheCreationInputTokens || 0);
      t.costUSD = (t.costUSD || 0) + (u.costUSD || 0);
      totalCost += u.costUSD || 0;
    }
  };

  let runKey: string | null = null;
  let runUsage: Record<string, ModelUsageEntry> | null = null;

  for (const m of messages) {
    if (m.type !== "result") continue;
    if (m.duration_api_ms) apiMs += m.duration_api_ms;
    if (m.num_turns !== undefined || m.total_cost_usd !== undefined) turns++;
    if (!m.modelUsage) continue;

    const key = m.session_id || "unknown";
    const wentBackwards =
      runUsage !== null &&
      Object.entries(m.modelUsage).some(([model, u]) => {
        const prev = runUsage![model];
        return prev !== undefined && (u.outputTokens || 0) < (prev.outputTokens || 0);
      });
    if (key !== runKey || wentBackwards) {
      addRun(runUsage);
      runKey = key;
    }
    runUsage = { ...m.modelUsage };
  }
  addRun(runUsage);

  return { totals, totalCost, apiMs, turns };
}

function buildUsageBar(percent: number, width = 25): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

// Max context by model (conservative estimates for display)
const MODEL_MAX_CONTEXT: Record<string, number> = {
  "claude-opus-5-6": 1000000,
  "claude-sonnet-5-6": 1000000,
  "claude-opus-5-5[1m]": 1000000,
  "claude-opus-5-5": 200000,
  "claude-opus-5[1m]": 1000000,
  "claude-opus-5": 200000,
  "claude-sonnet-5-5": 1000000,
  "claude-sonnet-5": 1000000,
  "claude-fable-5-2": 1000000,
  "claude-fable-5-1[1m]": 1000000,
  "claude-fable-5-1": 200000,
  "claude-fable-5[1m]": 1000000,
  "claude-fable-5": 200000,
  "claude-mythos-5-1": 1000000,
  "claude-mythos-5": 1000000,
  "claude-opus-4-8[1m]": 1000000,
  "claude-opus-4-8": 200000,
  "claude-opus-4-7[1m]": 1000000,
  "claude-opus-4-7": 200000,
  "claude-opus-4-6[1m]": 1000000,
  "claude-opus-4-6": 200000,
  "claude-sonnet-4-6": 200000,
  "claude-opus-4-5-20251101": 200000,
  "claude-sonnet-4-20250514": 200000,
  "claude-3-5-sonnet-20241022": 200000,
  "claude-3-5-haiku-20241022": 200000,
  default: 200000,
};

// Autocompact buffer (reserved space)
const AUTOCOMPACT_BUFFER = 45000;

/**
 * Track the current context size from a streamed message.
 *
 * Each top-level assistant event's usage reflects the context footprint of
 * that single API call (input + cache read + cache creation), so the latest
 * one IS the live context size. This naturally follows compaction and /reset:
 * the next call simply reports a smaller context. Subagent messages
 * (parent_tool_use_id set) run in their own context and are ignored, as are
 * synthetic messages (zero usage). A compact boundary clears the value until
 * the next real call reports the post-compact size.
 */
/**
 * Which TTL this turn's cache entry was written with, in seconds.
 *
 * Only a turn that actually wrote to the cache states a TTL. Most turns are
 * pure reads, and a read refreshes the existing entry rather than replacing it -
 * so on those we carry the session's last known TTL forward instead of
 * defaulting, which would silently downgrade an hour-long cache to five minutes.
 */
function cacheTtlFromUsage(
  usage: ClaudeJsonMessage["message"] extends infer M ? any : any,
  previous?: number
): number {
  const cc = usage?.cache_creation;
  const oneHour = cc?.ephemeral_1h_input_tokens || 0;
  const fiveMin = cc?.ephemeral_5m_input_tokens || 0;
  if (oneHour > 0) return 3600;
  if (fiveMin > 0) return 300;
  return previous || 300;
}


/** True when keepalive is armed and hasn't expired. */
function keepaliveArmed(session: Session | undefined): boolean {
  if (!session?.keepaliveUntil) return false;
  const until = Date.parse(session.keepaliveUntil);
  return isFinite(until) && until > Date.now();
}

// Idle compaction's default threshold; the backend sweeper applies it. Break-
// even, with a 1h cache write at 2x input and output at 5x: compacting a
// context of C costs ~0.1C (cache read) plus ~40k input-equivalent for the
// summary, and saves ~2C if the session is ever continued. At 150k that pays
// off once roughly one idle compaction in five is followed by a real turn.
const IDLE_COMPACT_DEFAULT_MIN_TOKENS = 150_000;

/**
 * Forget a session's recorded size and cache state. Both reset paths need this:
 * a reset mints a new Claude session id, so the old cache entry can never be
 * resumed onto and a chip still showing the pre-reset size is just wrong.
 */
async function clearSessionCacheState(session: Session): Promise<void> {
  session.contextTokens = undefined;
  session.cacheExpiresAt = undefined;
  session.cacheTtlSecs = undefined;
  session.keepaliveUntil = undefined;
  renderSessionList();
  await invoke("clear_session_cache_state", { sessionId: session.id }).catch((err) =>
    console.error("Failed to clear cache state:", err)
  );
}

/**
 * The notice shown in the transcript after a context reset.
 *
 * Session ids are printed in full, on their own lines. They used to be cut to
 * eight characters, which is enough to recognise one and not enough to do
 * anything with it — you can't locate a transcript or hand it to a fresh session
 * from a prefix, and that is the entire reason anyone reads this notice.
 */
function contextResetNotice(oldId: string | undefined, newId: string): string {
  return (
    `--- Context reset at ${new Date().toLocaleTimeString()} ---\n` +
    `**Claude's memory of this conversation is now cleared.** The next message ` +
    `starts a brand-new session — Claude will not remember anything above. ` +
    `The chat log is kept for display only.\n\n` +
    `Previous Claude session:\n${oldId || "(none)"}\n\n` +
    `New Claude session:\n${newId}\n\n` +
    `The previous session's history is still on disk and searchable — ` +
    `"Copy handoff for a fresh session" in this session's right-click menu puts ` +
    `a paste-ready pointer to it on the clipboard.`
  );
}

// A background task still listed after this long is almost certainly finished —
// its completion notification arrived while the app was closed and replay can't
// recover it. Better to under-report than to leave a phantom running forever.
const BACKGROUND_TASK_MAX_AGE_MS = 4 * 60 * 60 * 1000;

/**
 * Track work launched with run_in_background.
 *
 * Unlike a normal tool call, the launching tool_result comes back immediately
 * ("Command running in background with ID: …") while the work carries on, so
 * nothing already in the UI reflects that anything is outstanding. Completion
 * arrives later as a <task-notification> carrying the launching tool_use id,
 * which makes launch → completion an exact join rather than a guess.
 *
 * Runs on replayed history too: launches and notifications are both in the
 * transcript, so replaying them reconstructs the correct end state.
 */
function trackBackgroundTasks(chatSession: ChatSession, message: ClaudeJsonMessage): void {
  // Replayed history must use the message's own timestamp, not now, or a task
  // launched hours ago looks brand new and never ages out of the running list.
  // received_at is an epoch ms number, not a string
  const startedAt = typeof message.received_at === "number" && isFinite(message.received_at)
    ? message.received_at
    : Date.now();
  const blocks = message.message?.content;
  if (!Array.isArray(blocks)) {
    // Notifications can also arrive as a plain string user message
    if (typeof message.message?.content === "string") {
      applyTaskNotifications(chatSession, message.message.content);
    }
    return;
  }

  for (const b of blocks as any[]) {
    if (b?.type === "tool_use" && b.name === "TaskStop") {
      // A stopped task never sends a completion notification, so without this it
      // sits in the running list until it ages out hours later.
      const stopId = b.input?.task_id || b.input?.shell_id;
      const victim = Array.from(chatSession.backgroundTasks.values()).find(
        (t) => t.taskId === stopId || t.toolUseId === stopId
      );
      if (victim) {
        victim.status = "stopped";
        victim.summary = "Stopped before completion";
      }
    } else if (b?.type === "tool_use" && b.input?.run_in_background === true) {
      chatSession.backgroundTasks.set(b.id, {
        toolUseId: b.id,
        description: String(b.input.description || b.input.command || "background task").slice(0, 120),
        startedAt,
      });
    } else if (b?.type === "tool_result") {
      const text = typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "");
      // The launching result carries the short task id
      // Not \S+ — the sentence continues "with ID: btnialu2e. Output is..." and
      // a greedy match swallows the full stop into the id.
      const started = /running in background with ID:\s*([A-Za-z0-9_-]+)/i.exec(text);
      if (started && b.tool_use_id) {
        const task = chatSession.backgroundTasks.get(b.tool_use_id);
        if (task) task.taskId = started[1];
      }
      applyTaskNotifications(chatSession, text);
    }
  }
}

/** Mark tasks finished from any <task-notification> blocks in a payload. */
function applyTaskNotifications(chatSession: ChatSession, text: string): void {
  if (!text.includes("<task-notification>")) return;
  const re = /<task-notification>([\s\S]*?)<\/task-notification>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const body = m[1];
    const toolUseId = /<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/.exec(body)?.[1];
    const taskId = /<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(body)?.[1];
    const status = /<status>\s*([^<]*?)\s*<\/status>/.exec(body)?.[1];
    const summary = /<summary>\s*([\s\S]*?)\s*<\/summary>/.exec(body)?.[1];

    // Prefer the tool_use id; fall back to the short task id for older payloads
    let task = toolUseId ? chatSession.backgroundTasks.get(toolUseId) : undefined;
    if (!task && taskId) {
      task = Array.from(chatSession.backgroundTasks.values()).find((t) => t.taskId === taskId);
    }
    if (task) {
      task.status = status || "completed";
      task.summary = summary;
    }
  }
}

/**
 * Reconcile outstanding tasks against the transcript.
 *
 * Completion notices are harness-injected user messages: they exist in the JSONL
 * but never appear in stream-json, so the live stream cannot tell us a task
 * finished. Called at end of turn, and only when something is actually
 * outstanding, so a session with no background work never touches the disk.
 */
async function reconcileBackgroundTasks(sessionId: string, chatSession: ChatSession): Promise<void> {
  if (runningBackgroundTasks(chatSession).length === 0) return;
  const session = sessions.get(sessionId);
  if (!session?.claudeSessionId || !session.workingDir) return;
  try {
    const notes = await invoke<any[]>("scan_task_notifications", {
      sessionId: session.claudeSessionId,
      project: session.workingDir,
    });
    for (const n of notes || []) {
      let task = n.tool_use_id ? chatSession.backgroundTasks.get(n.tool_use_id) : undefined;
      if (!task && n.task_id) {
        task = Array.from(chatSession.backgroundTasks.values()).find((t) => t.taskId === n.task_id);
      }
      if (task && !task.status) {
        task.status = n.status || "completed";
        task.summary = n.summary || undefined;
      }
    }
    updateBackgroundIndicator(chatSession);
  } catch (err) {
    console.error("Failed to reconcile background tasks:", err);
  }
}

/** Background tasks still believed to be running, newest first. */
function runningBackgroundTasks(chatSession: ChatSession | undefined): BackgroundTask[] {
  if (!chatSession) return [];
  const now = Date.now();
  return Array.from(chatSession.backgroundTasks.values())
    .filter((t) => !t.status && now - t.startedAt < BACKGROUND_TASK_MAX_AGE_MS)
    .sort((a, b) => b.startedAt - a.startedAt);
}

/** Refresh the footer's background-task indicator. */
function updateBackgroundIndicator(chatSession: ChatSession): void {
  const el = chatSession.containerEl.querySelector(".chat-background") as HTMLElement | null;
  if (!el) return;
  const running = runningBackgroundTasks(chatSession);
  if (running.length === 0) {
    el.textContent = "";
    el.className = "chat-background";
    el.title = "";
    return;
  }
  el.textContent = `⚙ ${running.length} running`;
  el.className = "chat-background active";
  el.title =
    `${running.length} background task${running.length === 1 ? "" : "s"} still running:\n` +
    running
      .map((t) => `• ${t.description} — ${formatGridElapsed(Date.now() - t.startedAt)}`)
      .join("\n");
}

/** Arm keepalive for a window, or disarm when minutes is null. */
async function setKeepalive(sessionId: string, minutes: number | null): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session) return;
  const until = minutes === null ? undefined : new Date(Date.now() + minutes * 60_000).toISOString();
  session.keepaliveUntil = until;
  renderSessionList();
  await invoke("set_session_keepalive", { sessionId, until: until ?? null }).catch((err) =>
    console.error("Failed to set keepalive:", err)
  );
  showToast(
    until
      ? `Keeping cache warm until ${new Date(until).toLocaleTimeString()}`
      : "Keepalive off"
  );
}

/** Cache state for the list/card/footer indicators, or null when unknown. */
function cacheChip(session: Session | undefined): { text: string; cls: string; title: string } | null {
  if (!session?.contextTokens) return null;
  const size = formatTokensCompact(session.contextTokens);
  const expiry = session.cacheExpiresAt ? Date.parse(session.cacheExpiresAt) : NaN;
  if (!isFinite(expiry)) {
    return { text: size, cls: "ctx-chip", title: `Context ${session.contextTokens.toLocaleString()} tokens` };
  }
  const msLeft = expiry - Date.now();
  const ttlLabel = session.cacheTtlSecs === 3600 ? "1h" : "5m";
  // The armed marker matters as much as the countdown: arming keepalive trades
  // one worry ("has it gone cold?") for another ("did I remember to arm it?"),
  // so the answer has to be on screen rather than in the user's head.
  const armed = keepaliveArmed(session);
  const armedNote = armed
    ? `\nKeepalive on until ${new Date(session.keepaliveUntil!).toLocaleTimeString()}`
    : "";
  if (msLeft > 0) {
    const mins = Math.max(1, Math.ceil(msLeft / 60000));
    return {
      text: `${armed ? "↻ " : ""}${size} · ${mins}m`,
      cls: `ctx-chip warm${armed ? " armed" : ""}`,
      title:
        `Context ${session.contextTokens.toLocaleString()} tokens\n` +
        `Prompt cache warm for ~${mins} more minute${mins === 1 ? "" : "s"} (${ttlLabel} TTL)\n` +
        `Resuming now costs a cache read; after it lapses, the whole context is rewritten.` +
        armedNote,
    };
  }
  return {
    text: `${size} · cold`,
    cls: "ctx-chip cold",
    title:
      `Context ${session.contextTokens.toLocaleString()} tokens\n` +
      `Prompt cache lapsed (${ttlLabel} TTL) — resuming rewrites the full context.`,
  };
}

function updateContextFromMessage(
  sessionId: string,
  chatSession: ChatSession,
  message: ClaudeJsonMessage,
  // False when replaying persisted history: those turns already happened, so
  // stamping a fresh expiry off them would mark every cold session warm on launch.
  live: boolean = true
): void {
  if (message.type === "system" && message.subtype === "compact_boundary") {
    chatSession.totalInputTokens = 0;
    chatSession.totalOutputTokens = 0;
    updateContextIndicator(chatSession);
    if (live) recordCacheState(sessionId, 0, undefined);
    return;
  }
  // Clearing the conversation emits no compact_boundary - it arrives as a
  // local_command naming the slash command. Without this the indicator keeps
  // the pre-clear number until the next assistant turn happens to overwrite it,
  // which is what made the percentages untrustworthy.
  if (message.type === "system" && message.subtype === "local_command") {
    if (/<command-name>\s*\/(clear|reset)\b/i.test(message.content || "")) {
      chatSession.totalInputTokens = 0;
      chatSession.totalOutputTokens = 0;
      updateContextIndicator(chatSession);
      if (live) recordCacheState(sessionId, 0, undefined);
    }
    return;
  }
  if (message.type !== "assistant" || message.parent_tool_use_id) return;
  const u = message.message?.usage;
  if (!u) return;
  const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  if (ctx <= 0) return;
  chatSession.totalInputTokens = ctx;
  chatSession.totalOutputTokens = u.output_tokens || 0;
  updateContextIndicator(chatSession);
  if (live) recordCacheState(sessionId, ctx, u);
}

/**
 * Persist context size and cache expiry so the sidebar can show them for
 * sessions that aren't open. Every turn refreshes the cache, so the countdown
 * restarts here rather than being tracked from when the entry was first written.
 */
function recordCacheState(sessionId: string, ctx: number, usage: NonNullable<ClaudeJsonMessage["message"]>["usage"]): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  const ttl = cacheTtlFromUsage(usage, session.cacheTtlSecs);
  session.contextTokens = ctx;
  session.cacheTtlSecs = ttl;
  session.cacheExpiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  renderSessionList();
  invoke("update_session_cache_state", { sessionId, contextTokens: ctx, ttlSecs: ttl }).catch((err) =>
    console.error("Failed to persist cache state:", err)
  );
}

/**
 * Capture the real context window from a result event's modelUsage (e.g.
 * 1m for claude-fable-5[1m]) so the indicator doesn't rely on the static
 * MODEL_MAX_CONTEXT table.
 */
function updateContextWindowFromResult(chatSession: ChatSession, message: ClaudeJsonMessage): void {
  if (message.type !== "result" || !message.modelUsage) return;
  const exact = chatSession.model ? message.modelUsage[chatSession.model]?.contextWindow : undefined;
  const windows = Object.values(message.modelUsage).map((m) => m.contextWindow || 0);
  const cw = exact || (windows.length ? Math.max(...windows) : 0);
  if (cw > 0) chatSession.contextWindow = cw;
}

/**
 * Update the context percentage indicator for a chat session
 */
function updateContextIndicator(chatSession: ChatSession, model?: string): void {
  // Prefer an explicit model, else the model the CLI resolved for this session.
  // Named to avoid shadowing activeModel(); this path has no session id, and
  // contextWindow (reported by the CLI) takes precedence anyway.
  const modelForContext = model || chatSession.model || "default";
  const maxContext = chatSession.contextWindow || MODEL_MAX_CONTEXT[modelForContext] || MODEL_MAX_CONTEXT.default;
  // The CLI's own auto-compact threshold when we have it, else an estimate
  const usableContext = chatSession.contextUsage?.autoCompactThreshold || (maxContext - AUTOCOMPACT_BUFFER);

  const totalTokens = chatSession.totalInputTokens;
  const percentage = Math.round((totalTokens / usableContext) * 100);

  // Calculate "% left to auto-compact"
  const percentLeft = Math.max(0, 100 - percentage);

  if (totalTokens === 0) {
    chatSession.contextEl.textContent = "—";
    chatSession.contextEl.title = "Context usage (no data yet)";
    chatSession.contextEl.className = "chat-context";
  } else {
    chatSession.contextEl.textContent = `${formatTokensCompact(totalTokens)} · ${percentage}%`;
    const exact = chatSession.contextUsage?.fetchedAt
      ? `\nExact as of ${new Date(chatSession.contextUsage.fetchedAt).toLocaleTimeString()} (from Claude Code); click for a breakdown`
      : "\nEstimated from the last API call; click for details";
    chatSession.contextEl.title = `Context: ${formatTokens(totalTokens)}/${formatTokens(usableContext)} tokens before auto-compact (${percentage}%)${exact}`;

    // Color coding based on remaining space
    if (percentLeft <= 10) {
      chatSession.contextEl.className = "chat-context critical";
    } else if (percentLeft <= 25) {
      chatSession.contextEl.className = "chat-context warning";
    } else {
      chatSession.contextEl.className = "chat-context";
    }
  }
}

/**
 * Show context usage modal
 */
function showContextDetails(sessionId: string): void {
  const session = sessions.get(sessionId);
  const chatSession = chatSessions.get(sessionId);
  if (!session || !chatSession) return;

  const modelForContext = activeModel(sessionId).id || "default";
  const maxContext = chatSession.contextWindow || MODEL_MAX_CONTEXT[modelForContext] || MODEL_MAX_CONTEXT.default;
  const usableContext = chatSession.contextUsage?.autoCompactThreshold || (maxContext - AUTOCOMPACT_BUFFER);
  const totalTokens = chatSession.totalInputTokens;
  const percentage = Math.round((totalTokens / usableContext) * 100);
  const percentLeft = Math.max(0, 100 - percentage);

  // Build visual bar
  const filledSegments = Math.round(percentage / 10);
  const barSegments: string[] = [];
  for (let i = 0; i < 10; i++) {
    if (i < filledSegments) {
      barSegments.push("█");
    } else if (i < 10 - Math.round((AUTOCOMPACT_BUFFER / maxContext) * 10)) {
      barSegments.push("░");
    } else {
      barSegments.push("▒"); // Reserved for autocompact
    }
  }
  const bar = barSegments.join("");

  // Create modal
  const modal = document.createElement("div");
  modal.className = "context-modal-overlay";
  modal.innerHTML = `
    <div class="context-modal">
      <div class="context-modal-header">
        <h3>Context Usage</h3>
        <button class="context-modal-close">&times;</button>
      </div>
      <div class="context-modal-body">
        <div class="context-bar-container">
          <code class="context-bar">${bar}</code>
          <span class="context-stats">${formatTokens(totalTokens)} / ${formatTokens(usableContext)} tokens (${percentage}%)</span>
        </div>
        <div class="context-remaining ${percentLeft <= 10 ? 'critical' : percentLeft <= 25 ? 'warning' : ''}">
          <strong>${percentLeft}%</strong> remaining before auto-compact
        </div>
        <div class="context-breakdown-slot">${
          session.isRunning
            ? (chatSession.contextUsage ? renderContextBreakdown(chatSession.contextUsage) : `<div class="context-hint">Loading breakdown…</div>`)
            : `<div class="context-hint">Start the session for an exact breakdown.</div>`
        }</div>
      </div>
      <div class="context-modal-footer">
        <button class="context-action-btn compact-btn">Compact</button>
        <button class="context-action-btn reset-btn">Reset Context</button>
      </div>
    </div>
  `;

  // Close handlers
  const closeModal = () => modal.remove();

  modal.querySelector(".context-modal-close")!.addEventListener("click", closeModal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal();
  });

  // Escape key to close
  const escHandler = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      closeModal();
      document.removeEventListener("keydown", escHandler);
    }
  };
  document.addEventListener("keydown", escHandler);

  // Action buttons
  modal.querySelector(".compact-btn")!.addEventListener("click", () => {
    closeModal();
    chatSession.inputEl.value = "/compact";
    sendChatMessage(sessionId);
  });

  modal.querySelector(".reset-btn")!.addEventListener("click", () => {
    if (!confirm("Reset context? Claude will forget this entire conversation — the chat log stays visible, but the next message starts from scratch. (To shrink context without losing it, use Compact instead.)")) {
      return;
    }
    closeModal();
    handleSlashCommand(sessionId, "/reset");
  });

  document.body.appendChild(modal);

  // Fresh numbers from the CLI; the modal opens on whatever was cached
  if (session.isRunning) {
    void refreshContextUsage(sessionId).then((usage) => {
      const slot = modal.querySelector(".context-breakdown-slot");
      if (!slot || !modal.isConnected) return;
      if (usage) {
        slot.innerHTML = renderContextBreakdown(usage);
        const pct = Math.round((usage.totalTokens / (usage.autoCompactThreshold || usableContext)) * 100);
        const stats = modal.querySelector(".context-stats");
        if (stats) stats.textContent = `${formatTokens(usage.totalTokens)} / ${formatTokens(usage.autoCompactThreshold || usableContext)} tokens (${pct}%)`;
      } else if (!chatSession.contextUsage) {
        slot.innerHTML = `<div class="context-hint">Couldn't get a breakdown from Claude Code.</div>`;
      }
    });
  }
}

/**
 * Render the todos panel for a chat session
 */
// Track which sessions have dismissed todos
const dismissedTodos = new Set<string>();

function renderTodosPanel(chatSession: ChatSession): void {
  const { todosEl, todos } = chatSession;

  // Get session ID from the container
  const sessionId = chatSession.containerEl.dataset.sessionId || "";

  // Hide if no todos or if dismissed
  if (!todos || todos.length === 0 || dismissedTodos.has(sessionId)) {
    todosEl.innerHTML = "";
    todosEl.style.display = "none";
    return;
  }

  todosEl.style.display = "block";

  // Count completed and find current task
  const completed = todos.filter((t) => t.status === "completed").length;
  const inProgress = todos.find((t) => t.status === "in_progress");
  const total = todos.length;

  // Build the HTML with dismiss button
  let html = `<div class="todos-header">
    <span class="todos-title">Tasks</span>
    <div class="todos-header-right">
      <span class="todos-progress">${completed}/${total}</span>
      <button class="todos-dismiss" title="Dismiss tasks panel">×</button>
    </div>
  </div>`;

  // Show current task prominently if there is one
  if (inProgress) {
    html += `<div class="todo-current">
      <span class="todo-spinner"></span>
      <span class="todo-text">${escapeHtml(inProgress.activeForm || inProgress.content)}</span>
    </div>`;
  }

  // Collapsible list of all todos
  html += `<div class="todos-list">`;
  for (const todo of todos) {
    const statusClass = todo.status;
    const icon =
      todo.status === "completed"
        ? "✓"
        : todo.status === "in_progress"
          ? "◐"
          : "○";
    html += `<div class="todo-item ${statusClass}">
      <span class="todo-icon">${icon}</span>
      <span class="todo-content">${escapeHtml(todo.content)}</span>
    </div>`;
  }
  html += `</div>`;

  todosEl.innerHTML = html;

  // Add dismiss button handler
  const dismissBtn = todosEl.querySelector(".todos-dismiss");
  if (dismissBtn) {
    dismissBtn.addEventListener("click", () => {
      dismissedTodos.add(sessionId);
      todosEl.innerHTML = "";
      todosEl.style.display = "none";
    });
  }
}

// ============================================
// Chat Search (Cmd+F)
// ============================================

interface ChatSearchState {
  sessionId: string;
  matches: HTMLElement[];
  currentIndex: number;
}

let chatSearchState: ChatSearchState | null = null;

function showChatSearch(sessionId: string): void {
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession) return;

  // Only one search at a time. In grid view the bar lives inside a card, so
  // searching a second card would otherwise leave the first card's bar open
  // with stale highlights, and Escape would only close one of them.
  const openBar = document.querySelector(".chat-search-bar.visible");
  if (openBar && !chatSession.containerEl.contains(openBar)) hideChatSearch();

  // Check if search bar already exists
  let searchBar = chatSession.containerEl.querySelector(".chat-search-bar") as HTMLElement;
  if (!searchBar) {
    // Create search bar
    searchBar = document.createElement("div");
    searchBar.className = "chat-search-bar";
    searchBar.innerHTML = `
      <input type="text" class="chat-search-input" placeholder="Search in conversation..." />
      <span class="chat-search-count"></span>
      <button class="chat-search-prev" title="Previous (Shift+Enter)">▲</button>
      <button class="chat-search-next" title="Next (Enter)">▼</button>
      <button class="chat-search-close" title="Close (Escape)">×</button>
    `;

    // Insert at the top of the chat session container
    chatSession.containerEl.insertBefore(searchBar, chatSession.containerEl.firstChild);

    const input = searchBar.querySelector(".chat-search-input") as HTMLInputElement;
    const countEl = searchBar.querySelector(".chat-search-count") as HTMLElement;
    const prevBtn = searchBar.querySelector(".chat-search-prev") as HTMLButtonElement;
    const nextBtn = searchBar.querySelector(".chat-search-next") as HTMLButtonElement;
    const closeBtn = searchBar.querySelector(".chat-search-close") as HTMLButtonElement;

    // Search on input
    input.addEventListener("input", () => {
      performChatSearch(sessionId, input.value, countEl);
    });

    // Keyboard navigation
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (e.shiftKey) {
          navigateChatSearch("prev");
        } else {
          navigateChatSearch("next");
        }
      } else if (e.key === "Escape") {
        hideChatSearch();
      }
    });

    // Button handlers
    prevBtn.addEventListener("click", () => navigateChatSearch("prev"));
    nextBtn.addEventListener("click", () => navigateChatSearch("next"));
    closeBtn.addEventListener("click", () => hideChatSearch());
  }

  // Show and focus
  searchBar.classList.add("visible");
  const input = searchBar.querySelector(".chat-search-input") as HTMLInputElement;
  input.focus();
  input.select();
}

function hideChatSearch(): void {
  const searchBar = document.querySelector(".chat-search-bar.visible");
  if (searchBar) {
    searchBar.classList.remove("visible");
    // Clear highlights
    clearChatSearchHighlights();
    chatSearchState = null;
  }
}

function performChatSearch(sessionId: string, query: string, countEl: HTMLElement): void {
  const chatSession = chatSessions.get(sessionId);
  if (!chatSession) return;

  // Clear previous highlights
  clearChatSearchHighlights();

  if (!query.trim()) {
    countEl.textContent = "";
    chatSearchState = null;
    return;
  }

  const matches: HTMLElement[] = [];
  const searchLower = query.toLowerCase();

  // Search through all message elements (direct children of messagesEl)
  // Messages have classes like .user, .assistant, .tool-use, .tool-result, .system
  const messageEls = chatSession.messagesEl.children;
  for (const msgEl of messageEls) {
    const text = msgEl.textContent || "";
    if (text.toLowerCase().includes(searchLower)) {
      (msgEl as HTMLElement).classList.add("search-match");
      matches.push(msgEl as HTMLElement);
    }
  }

  chatSearchState = {
    sessionId,
    matches,
    currentIndex: -1,
  };

  if (matches.length > 0) {
    countEl.textContent = `${matches.length} match${matches.length === 1 ? "" : "es"}`;
    // Navigate to first match
    navigateChatSearch("next");
  } else {
    countEl.textContent = "No matches";
  }
}

function navigateChatSearch(direction: "prev" | "next"): void {
  if (!chatSearchState || chatSearchState.matches.length === 0) return;

  // Remove current highlight
  if (chatSearchState.currentIndex >= 0) {
    chatSearchState.matches[chatSearchState.currentIndex].classList.remove("search-current");
  }

  // Update index
  if (direction === "next") {
    chatSearchState.currentIndex = (chatSearchState.currentIndex + 1) % chatSearchState.matches.length;
  } else {
    chatSearchState.currentIndex = chatSearchState.currentIndex <= 0
      ? chatSearchState.matches.length - 1
      : chatSearchState.currentIndex - 1;
  }

  // Highlight and scroll to current
  const current = chatSearchState.matches[chatSearchState.currentIndex];
  current.classList.add("search-current");
  current.closest("details")?.setAttribute("open", ""); // a match inside a collapsed summary
  current.scrollIntoView({ behavior: "smooth", block: "center" });

  // Update count display
  const searchBar = document.querySelector(".chat-search-bar.visible");
  if (searchBar) {
    const countEl = searchBar.querySelector(".chat-search-count") as HTMLElement;
    countEl.textContent = `${chatSearchState.currentIndex + 1}/${chatSearchState.matches.length}`;
  }
}

function clearChatSearchHighlights(): void {
  document.querySelectorAll(".search-match, .search-current").forEach((el) => {
    el.classList.remove("search-match", "search-current");
  });
}

// Chat message persistence functions

// Debounce timers for saving chat messages (prevents race conditions)
const savePendingTimers = new Map<string, number>();
const saveInProgress = new Map<string, boolean>();

/**
 * Report one desktop-originated message to the backend, which owns the
 * persisted history. O(message), unlike saveChatMessages() which re-serializes
 * the whole session - 30MB+ on a long one, and it used to run per message.
 */
function persistLocalChatMessage(sessionId: string, message: ClaudeJsonMessage): void {
  // What the user typed here shows up in every other window on this session
  if (message.type === "user") {
    void emit("hub-local-message", { sessionId, message, from: windowLabel });
  } else if (isPopout) {
    // Lifecycle notices ("session stopped", errors) are raised in every
    // window; the main window persists them, so a pop-out would only duplicate
    return;
  }
  invoke("append_chat_message", { sessionId, message }).catch((err) => {
    console.error("Failed to persist chat message:", err);
  });
}

/**
 * Save chat messages to the database (debounced to prevent race conditions)
 * Uses terminal_buffer table for storage.
 *
 * When many messages are added quickly (e.g., loading history), multiple saves
 * could complete out of order, causing an earlier save to overwrite a later one.
 * This debounced approach ensures we always save the final state.
 */
function saveChatMessages(sessionId: string): void {
  // Clear any pending save for this session
  const existingTimer = savePendingTimers.get(sessionId);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }

  // Schedule a new save after a short delay
  const timer = window.setTimeout(() => {
    savePendingTimers.delete(sessionId);
    doSaveChatMessages(sessionId);
  }, 100); // 100ms debounce

  savePendingTimers.set(sessionId, timer);
}

/**
 * Actually perform the save (called after debounce delay)
 */
async function doSaveChatMessages(sessionId: string): Promise<void> {
  // Prevent concurrent saves for the same session
  if (saveInProgress.get(sessionId)) {
    // A save is already in progress - schedule another save when it's done
    saveChatMessages(sessionId);
    return;
  }

  const chatSession = chatSessions.get(sessionId);
  if (!chatSession || chatSession.messages.length === 0) {
    return;
  }

  saveInProgress.set(sessionId, true);

  try {
    const bufferContent = JSON.stringify(chatSession.messages);
    await invoke("save_terminal_buffer", {
      sessionId,
      bufferContent,
    });
    chatSession.dirty = false;
  } catch (err) {
    console.error("Failed to save chat messages:", err);
  } finally {
    saveInProgress.set(sessionId, false);
  }
}

/**
 * Force an immediate save (bypasses debounce, used for explicit saves)
 */
async function saveChatMessagesImmediate(sessionId: string): Promise<void> {
  // Clear any pending debounced save
  const existingTimer = savePendingTimers.get(sessionId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    savePendingTimers.delete(sessionId);
  }

  // Wait for any in-progress save to complete
  while (saveInProgress.get(sessionId)) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  // Now do the save
  await doSaveChatMessages(sessionId);
}

/**
 * Load chat messages from the database and restore to UI
 */
async function loadChatMessages(sessionId: string, chatSession: ChatSession): Promise<void> {
  try {
    // Prefer the on-disk JSONL when we have one — it carries `uuid` on each
    // line, which is what enables search-hit jump-to-message. The legacy
    // `terminal_buffer` blob was serialized through a Rust struct that
    // dropped uuid, so messages restored from it can't be jumped to.
    const sess = sessions.get(sessionId);
    if (sess?.claudeSessionId && sess.workingDir) {
      try {
        const history = await invoke<ClaudeJsonMessage[]>(
          "load_claude_session_history",
          { sessionId: sess.claudeSessionId, project: sess.workingDir }
        );
        if (history && history.length > 0) {
          for (const msg of history) {
            chatSession.messages.push(msg);
            renderChatMessage(chatSession, msg);
          }
          if (chatSession.activityGroup) flushPendingActivity(chatSession, chatSession.activityGroup);
          placeArtifactCards(chatSession);
          return;
        }
      } catch {
        // JSONL not present (e.g. session never wrote one yet) — fall through.
      }
    }

    const bufferContent = await invoke<string | null>("load_terminal_buffer", { sessionId });
    if (bufferContent) {
      let messages: ClaudeJsonMessage[];

      // Try to parse as JSON array first
      try {
        messages = JSON.parse(bufferContent) as ClaudeJsonMessage[];
      } catch (parseErr) {
        // If that fails, the buffer might be corrupted or contain incomplete JSON
        // Try to recover by parsing line by line (newline-delimited JSON)
        console.warn("Failed to parse buffer as JSON array, attempting line-by-line recovery:", parseErr);
        messages = [];
        const lines = bufferContent.split("\n").filter(line => line.trim());
        for (const line of lines) {
          try {
            const msg = JSON.parse(line) as ClaudeJsonMessage;
            messages.push(msg);
          } catch {
            // Skip malformed lines
            console.warn("Skipping malformed line in buffer");
          }
        }
        if (messages.length === 0) {
          console.error("Could not recover any messages from buffer");
          return;
        }
        console.log(`Recovered ${messages.length} messages from buffer`);
      }

      // Find the most recent init message and filter out duplicates
      let latestInit: ClaudeJsonMessage | null = null;
      const nonInitMessages: ClaudeJsonMessage[] = [];

      for (const msg of messages) {
        if (msg.type === "system" && msg.subtype === "init") {
          latestInit = msg; // Keep the last one (most recent)
        } else {
          nonInitMessages.push(msg);
        }
      }

      // Add init first (if any), then other messages
      if (latestInit) {
        chatSession.messages.push(latestInit);
        renderChatMessage(chatSession, latestInit);
        if (latestInit.model) chatSession.model = latestInit.model;
        updateModelIndicator(sessionId);

        // If session is missing claudeSessionId, extract it from the init message
        const session = sessions.get(sessionId);
        if (session && !session.claudeSessionId && latestInit.session_id) {
          session.claudeSessionId = latestInit.session_id;
          session.hasBeenStarted = true;
          saveSessionToDb(session);
        }
      }

      for (const msg of nonInitMessages) {
        chatSession.messages.push(msg);
        renderChatMessage(chatSession, msg);
        // Replay context tracking in order so the indicator reflects the
        // latest top-level API call, honoring compact boundaries.
        updateContextFromMessage(sessionId, chatSession, msg, false);
        trackBackgroundTasks(chatSession, msg);
        updateContextWindowFromResult(chatSession, msg);
      }
      // The last group is the live tail - it stays open, so build it now
      if (chatSession.activityGroup) flushPendingActivity(chatSession, chatSession.activityGroup);
      placeArtifactCards(chatSession);
    }
  } catch (err) {
    console.error("Failed to load chat messages:", err);
  }
}

/**
 * Render a single chat message from history (without adding to messages array).
 * Activity behind a readable message is queued on its group rather than built,
 * so a 19k-message session doesn't cost 19k DOM nodes up front.
 */
function renderChatMessage(chatSession: ChatSession, message: ClaudeJsonMessage): void {
  trackArtifacts(chatSession, message);
  const altitude = messageAltitude(message);
  if (altitude === "hidden") return;
  if (altitude === "activity" && !chatSession.activityExpanded) {
    // Side effects that must run even when the DOM is deferred
    applyTodoWrite(chatSession, message);
    const group = chatSession.activityGroup ?? openActivityGroup(chatSession);
    tallyActivity(group, message);
    group.pending.push(message);
    return;
  }
  const messageEl = buildMessageEl(chatSession, message);
  if (messageEl) placeMessageEl(chatSession, messageEl, message);
}

/** TodoWrite drives the todo panel, not the transcript. */
function applyTodoWrite(chatSession: ChatSession, message: ClaudeJsonMessage): void {
  if (message.type !== "assistant" || message.parent_tool_use_id) return;
  for (const block of message.message?.content ?? []) {
    if (block.type !== "tool_use" || block.name !== "TodoWrite") continue;
    const input = block.input as { todos?: TodoItem[] };
    if (input?.todos && Array.isArray(input.todos)) {
      chatSession.todos = input.todos;
      renderTodosPanel(chatSession);
    }
  }
}

/**
 * Build the element for one message, or null when the message has nothing to
 * show. Doesn't touch the transcript (init messages are the exception - they
 * always slot in at the top and return null).
 */
function buildMessageEl(chatSession: ChatSession, message: ClaudeJsonMessage): HTMLElement | null {
  const messageEl = document.createElement("div");
  messageEl.className = "chat-message";
  // Search hits jump to a specific message via data-uuid; the JSONL
  // record's uuid is stable across reloads.
  if (message.uuid) {
    messageEl.dataset.uuid = message.uuid;
  }
  // Output from inside an Agent run. Concurrent subagents interleave here, so
  // the run is marked per message rather than grouped - reordering the
  // transcript to batch them would misrepresent when things actually happened.
  const agentRun = message.parent_tool_use_id;
  if (agentRun) {
    const run = subagentRun(agentRun);
    const model = message.message?.model;
    if (model && !/^<.*>$/.test(model) && run.model !== model) {
      run.model = model;
      refreshSubagentChips(agentRun);
    }
    messageEl.classList.add("subagent", `c${run.color}`);
    messageEl.dataset.agentRun = agentRun;
  }

  const compactSummary = compactSummaryText(message);
  if (compactSummary !== null) {
    renderCompactSummary(messageEl, compactSummary);
  } else if (message.type === "user") {
    // Messages typed here carry the text in `result`; records restored from
    // the JSONL transcript (and from mobile) carry it in `message.content`.
    // Tool results are arrays there and are never shown.
    const content = message.message?.content;
    const userText = message.result ?? (typeof content === "string" ? content : "");
    const hasImages = message.images && message.images.length > 0;
    if (!hasImages && !userText.trim()) {
      return null;
    }
    messageEl.classList.add("user");

    // Build HTML for user message with optional images
    let userHtml = "";
    if (hasImages) {
      userHtml += '<div class="user-images">';
      for (const img of message.images!) {
        userHtml += `<img src="data:${img.mediaType};base64,${img.base64Data}" alt="Attached image" class="user-image" />`;
      }
      userHtml += '</div>';
    }
    if (userText.trim()) {
      userHtml += `<div class="user-text">${escapeHtml(userText)}</div>`;
    }
    const userTime = formatMessageTime(message);
    if (userTime) userHtml += `<div class="token-usage">${userTime}</div>`;
    messageEl.innerHTML = userHtml;
  } else if (message.type === "assistant" && message.message?.content) {
    messageEl.classList.add("assistant");
    const content = message.message.content;
    let html = "";
    for (const block of content) {
      if (block.type === "text" && block.text) {
        // Render markdown to HTML
        const renderedMarkdown = renderAgentMarkdown(block.text, chatSession.cwd);
        // Process image references [Image: source: /path/to/image.png]
        const processedHtml = processImageReferences(renderedMarkdown);
        html += `<div>${processedHtml}</div>`;
      } else if (block.type === "image" && block.source) {
        // Handle native image blocks from Claude API
        const src = block.source.type === "base64"
          ? `data:${block.source.media_type};base64,${block.source.data}`
          : block.source.url || "";
        html += `<div class="chat-image"><img src="${src}" alt="Image" loading="lazy" /></div>`;
      } else if (block.type === "fallback" && block.from?.model && block.to?.model) {
        // Server-side refusal fallback marker: everything after this point in
        // the turn came from `to`, not the model the session asked for.
        html += `<div class="fallback-notice" title="Safety classifier declined this turn on ${escapeHtml(block.from.model)}; the CLI re-ran it on ${escapeHtml(block.to.model)}">↩️ fell back from ${escapeHtml(block.from.model)} to ${escapeHtml(block.to.model)}</div>`;
      } else if (block.type === "tool_use") {
        messageEl.classList.remove("assistant");
        messageEl.classList.add("tool-use");

        // Special handling for TodoWrite - update the todo panel
        if (block.name === "TodoWrite") {
          const input = block.input as { todos?: TodoItem[] };
          if (input.todos && Array.isArray(input.todos)) {
            chatSession.todos = input.todos;
            renderTodosPanel(chatSession);
          }
          // Don't show TodoWrite in the message stream
          continue;
        }

        // Format tool call with special handling for known tools
        const formattedTool = formatToolCall(block.name || "Tool", (block.input || {}) as Record<string, unknown>, chatSession.cwd, block.id);
        html += `<div class="tool-call">${formattedTool}</div>`;
      }
    }
    // Same footer as the live path, so usage and time survive a reload rather
    // than disappearing the moment history is restored from the buffer.
    const usage = message.message?.usage;
    const tokenParts: string[] = [];
    if (usage) {
      if (usage.input_tokens) tokenParts.push(`in: ${usage.input_tokens}`);
      if (usage.cache_read_input_tokens) tokenParts.push(`cache read: ${usage.cache_read_input_tokens}`);
      if (usage.cache_creation_input_tokens) tokenParts.push(`cache write: ${usage.cache_creation_input_tokens}`);
      if (usage.output_tokens) tokenParts.push(`out: ${usage.output_tokens}`);
    }
    const time = formatMessageTime(message);
    if (time) tokenParts.push(time);
    if (tokenParts.length > 0) {
      html += `<div class="token-usage">${tokenParts.join(" • ")}</div>`;
    }
    messageEl.innerHTML = html || "(empty response)";
  } else if (message.type === "result") {
    if (message.is_error && message.result) {
      messageEl.classList.add("tool-result", "error");
      messageEl.innerHTML = `<pre><code>${escapeHtml(message.result)}</code></pre>`;
    } else {
      return null; // Skip non-error results
    }
  } else if (message.type === "system" && message.subtype === "init") {
    messageEl.classList.add("system", "init-details");
    // Build detailed init message (same as live rendering)
    const details: string[] = [];
    if (message.model) details.push(message.model);
    if (message.cwd) details.push(message.cwd);

    const meta: string[] = [];
    if (message.permissionMode) meta.push(`permissions: ${message.permissionMode}`);
    if (message.claude_code_version) meta.push(`CC v${message.claude_code_version}`);
    if (message.session_id) meta.push(`session: ${message.session_id}`);

    messageEl.innerHTML = `
      <div class="init-header">Session initialized</div>
      <div class="init-main">${details.join(" • ")}</div>
      ${meta.length > 0 ? `<div class="init-meta">${meta.join(" • ")}</div>` : ""}
    `;

    // Insert init at the beginning, or update existing
    const existingInit = chatSession.messagesEl.querySelector(".init-details") as HTMLElement;
    if (existingInit) {
      existingInit.innerHTML = messageEl.innerHTML;
      return null;
    } else {
      const firstChild = chatSession.messagesEl.firstChild;
      if (firstChild) {
        chatSession.messagesEl.insertBefore(messageEl, firstChild);
      } else {
        chatSession.messagesEl.appendChild(messageEl);
      }
      return null;
    }
  } else if (message.type === "system" && (message.subtype === "resumed" || message.subtype === "stopped" || message.subtype === "interrupted")) {
    // Session event (resumed/stopped) - use saved result which includes timestamp
    messageEl.classList.add("system", "session-event");
    messageEl.textContent = message.result || `--- Session ${message.subtype} ---`;
  } else {
    return null; // Skip other message types
  }

  // Prepend the run badge once the branch above has written the body.
  if (agentRun) messageEl.insertAdjacentHTML("afterbegin", subagentChipHtml(agentRun));

  return messageEl;
}

// ---- Activity groups -------------------------------------------------------

type Altitude = "readable" | "activity" | "hidden";

/**
 * Where a message sits relative to the conversation. "readable" is what the
 * user came to read (and anything that needs their action); "activity" is
 * how the agent got there; "hidden" never renders.
 */
function messageAltitude(message: ClaudeJsonMessage): Altitude {
  if (message.type === "user") {
    const content = message.result ?? message.message?.content;
    const hasText = typeof content === "string" && content.trim().length > 0;
    return hasText || (message.images?.length ?? 0) > 0 ? "readable" : "hidden";
  }
  if (message.type === "assistant") {
    const content = message.message?.content;
    if (!content) return "hidden";
    // Subagent output is a level below even the main agent's tool calls
    if (message.parent_tool_use_id) return "activity";
    let hasText = false;
    let hasTool = false;
    for (const block of content) {
      if ((block.type === "text" && block.text?.trim()) || block.type === "image") hasText = true;
      else if (block.type === "tool_use") {
        if (block.name === "AskUserQuestion" || block.name === "ExitPlanMode") return "readable";
        if (block.name !== "TodoWrite") hasTool = true;
      }
    }
    if (hasText) return "readable";
    // Thinking-only turns used to render as a bare usage footer - pure noise
    return hasTool ? "activity" : "hidden";
  }
  if (message.type === "result") return message.is_error && message.result ? "readable" : "hidden";
  if (message.type === "system") {
    if (message.subtype === "init") return "readable"; // slots in at the top itself
    if (message.subtype === "resumed" || message.subtype === "stopped" || message.subtype === "compact_boundary") return "readable";
    if (message.subtype === "status") return "hidden";
    return message.result ? "readable" : "hidden";
  }
  return "hidden";
}

function messageAt(message: ClaudeJsonMessage): number | null {
  if (typeof message.received_at === "number") return message.received_at;
  // Raw JSONL records carry an ISO timestamp instead
  const ts = (message as { timestamp?: unknown }).timestamp;
  if (typeof ts === "string") {
    const t = Date.parse(ts);
    if (!isNaN(t)) return t;
  }
  return null;
}

/**
 * Put a built element in the transcript. Activity lands in the open group
 * (creating one if needed); anything readable first rolls up whatever
 * activity came before it, then goes in at top level.
 */
function placeMessageEl(chatSession: ChatSession, messageEl: HTMLElement, message: ClaudeJsonMessage): void {
  const altitude = messageAltitude(message);
  if (altitude === "hidden") return;
  if (altitude === "activity" && !chatSession.activityExpanded) {
    const group = chatSession.activityGroup ?? openActivityGroup(chatSession);
    tallyActivity(group, message);
    appendToGroup(group, messageEl, message);
    renderGroupHeader(group);
    return;
  }
  placeArtifactCards(chatSession);
  closeActivityGroup(chatSession);
  chatSession.messagesEl.appendChild(messageEl);
}

// ---- Transcript trimming ---------------------------------------------------
//
// Every top-level item in a visible transcript is laid out again whenever
// anything near it changes - a grid card's 1s status tick, a streamed message,
// the input box resizing as you type. A long-running session holds thousands
// of them, and with several on screen in grid view that cost reached seconds
// per keystroke. So only the newest TRANSCRIPT_KEEP items stay attached; older
// ones are detached (kept, not rebuilt) behind a "Show earlier" button.

const TRANSCRIPT_KEEP = 200;
// Trim in batches so it isn't a DOM shuffle on every message
const TRANSCRIPT_SLACK = 50;

function isTrimmable(chatSession: ChatSession, el: Element): el is HTMLElement {
  return el !== chatSession.earlierBtn && !el.classList.contains("init-details");
}

/** Detach the oldest items once the transcript is TRANSCRIPT_SLACK past its limit. */
function trimTranscript(chatSession: ChatSession): void {
  const messagesEl = chatSession.messagesEl;
  const fixed = (chatSession.earlierBtn ? 1 : 0) + (messagesEl.querySelector(":scope > .init-details") ? 1 : 0);
  let excess = messagesEl.childElementCount - fixed - TRANSCRIPT_KEEP;
  if (excess < TRANSCRIPT_SLACK) return;
  const removed: HTMLElement[] = [];
  for (let el = messagesEl.firstElementChild; el && excess > 0; ) {
    const next = el.nextElementSibling;
    if (isTrimmable(chatSession, el)) {
      removed.push(el);
      el.remove();
      excess--;
    }
    el = next;
  }
  chatSession.earlierEls.push(...removed);
  updateEarlierButton(chatSession);
}

/** Put back the newest `count` detached items (all of them by default), keeping the view still. */
function restoreEarlier(chatSession: ChatSession, count = chatSession.earlierEls.length): void {
  if (count <= 0) return;
  const restored = chatSession.earlierEls.splice(-count);
  const messagesEl = chatSession.messagesEl;
  const anchor = Array.from(messagesEl.children).find((el) => isTrimmable(chatSession, el)) ?? null;
  const fromBottom = messagesEl.scrollHeight - messagesEl.scrollTop;
  const frag = document.createDocumentFragment();
  frag.append(...restored);
  messagesEl.insertBefore(frag, anchor);
  messagesEl.scrollTop = messagesEl.scrollHeight - fromBottom;
  updateEarlierButton(chatSession);
}

function updateEarlierButton(chatSession: ChatSession): void {
  const n = chatSession.earlierEls.length;
  if (n === 0) {
    chatSession.earlierBtn?.remove();
    chatSession.earlierBtn = null;
    return;
  }
  let btn = chatSession.earlierBtn;
  if (!btn) {
    btn = document.createElement("button");
    btn.className = "chat-earlier-btn";
    btn.addEventListener("click", () => restoreEarlier(chatSession, TRANSCRIPT_KEEP));
    chatSession.earlierBtn = btn;
  }
  btn.textContent = `Show ${Math.min(n, TRANSCRIPT_KEEP)} earlier (${n} hidden)`;
  // First, or right after the init details when they're shown
  const init = chatSession.messagesEl.querySelector(":scope > .init-details");
  const want = init ? init.nextElementSibling : chatSession.messagesEl.firstElementChild;
  if (want !== btn) chatSession.messagesEl.insertBefore(btn, want);
}

/** A search jump to a detached message: put it (and everything after it) back. */
function revealEarlierMessage(uuid: string): void {
  const selector = `.chat-message[data-uuid="${CSS.escape(uuid)}"]`;
  for (const cs of chatSessions.values()) {
    const i = cs.earlierEls.findIndex((el) => {
      if (el.matches(selector) || el.querySelector(selector)) return true;
      const group = cs.activityGroups.find((g) => g.el === el);
      return !!group?.pending.some((m) => m.uuid === uuid);
    });
    if (i >= 0) {
      restoreEarlier(cs, cs.earlierEls.length - i);
      return;
    }
  }
}

function openActivityGroup(chatSession: ChatSession): ActivityGroup {
  const el = document.createElement("div");
  el.className = "activity-group open";
  const headerEl = document.createElement("div");
  headerEl.className = "activity-header";
  const bodyEl = document.createElement("div");
  bodyEl.className = "activity-body";
  el.append(headerEl, bodyEl);
  const group: ActivityGroup = {
    el, headerEl, bodyEl, open: true, pending: [], count: 0,
    toolCounts: new Map(), subagents: new Set(), edits: new Set(), errors: 0,
    firstAt: null, lastAt: null,
  };
  headerEl.addEventListener("click", () => toggleActivityGroup(chatSession, group));
  chatSession.messagesEl.appendChild(el);
  chatSession.activityGroup = group;
  chatSession.activityGroups.push(group);
  return group;
}

/** Something readable landed after this group: fold it to a summary line. */
function closeActivityGroup(chatSession: ChatSession): void {
  const group = chatSession.activityGroup;
  if (!group) return;
  chatSession.activityGroup = null;
  if (chatSession.activityExpanded) return;
  group.open = false;
  group.el.classList.remove("open");
  renderGroupHeader(group);
}

function toggleActivityGroup(chatSession: ChatSession, group: ActivityGroup): void {
  group.open = !group.open;
  if (group.open) flushPendingActivity(chatSession, group);
  group.el.classList.toggle("open", group.open);
  renderGroupHeader(group);
}

/** Build the DOM for history that was deferred while the group was collapsed. */
function flushPendingActivity(chatSession: ChatSession, group: ActivityGroup): void {
  if (group.pending.length === 0) return;
  const pending = group.pending;
  group.pending = [];
  for (const message of pending) {
    const el = buildMessageEl(chatSession, message);
    if (el) appendToGroup(group, el, message);
  }
}

/** Subagent output nests one level further, under a collapsed row per run. */
function appendToGroup(group: ActivityGroup, messageEl: HTMLElement, message: ClaudeJsonMessage): void {
  const run = message.parent_tool_use_id;
  if (!run) {
    group.bodyEl.appendChild(messageEl);
    return;
  }
  let runEl = group.bodyEl.querySelector<HTMLDetailsElement>(`details.subagent-run[data-run="${CSS.escape(run)}"]`);
  if (!runEl) {
    runEl = document.createElement("details");
    runEl.className = `subagent-run c${subagentRun(run).color}`;
    runEl.dataset.run = run;
    const summary = document.createElement("summary");
    summary.dataset.agentRun = run; // so refreshSubagentChips() reaches it
    summary.innerHTML = `${subagentChipHtml(run)} <span class="subagent-run-count"></span>`;
    runEl.appendChild(summary);
    group.bodyEl.appendChild(runEl);
  }
  runEl.appendChild(messageEl);
  const n = runEl.querySelectorAll(":scope > .chat-message").length;
  runEl.querySelector(".subagent-run-count")!.textContent = `${n} message${n === 1 ? "" : "s"}`;
}

function tallyActivity(group: ActivityGroup, message: ClaudeJsonMessage): void {
  group.count++;
  const at = messageAt(message);
  if (at !== null) {
    if (group.firstAt === null) group.firstAt = at;
    group.lastAt = at;
  }
  if (message.parent_tool_use_id) group.subagents.add(message.parent_tool_use_id);
  if (message.type === "assistant") {
    for (const block of message.message?.content ?? []) {
      if (block.type !== "tool_use" || !block.name) continue;
      group.toolCounts.set(block.name, (group.toolCounts.get(block.name) ?? 0) + 1);
      if ((block.name === "Edit" || block.name === "Write" || block.name === "NotebookEdit") && !message.parent_tool_use_id) {
        const path = (block.input as { file_path?: string; notebook_path?: string })?.file_path
          ?? (block.input as { notebook_path?: string })?.notebook_path;
        if (path) group.edits.add(path);
      }
    }
  } else if (message.type === "result" && message.is_error) {
    group.errors++;
  }
}

function renderGroupHeader(group: ActivityGroup): void {
  let tools = 0;
  for (const n of group.toolCounts.values()) tools += n;
  const parts: string[] = [];
  parts.push(`${tools} tool call${tools === 1 ? "" : "s"}`);
  if (group.subagents.size) parts.push(`${group.subagents.size} subagent${group.subagents.size === 1 ? "" : "s"}`);
  if (group.edits.size) parts.push(`✎ ${group.edits.size} file${group.edits.size === 1 ? "" : "s"}`);
  if (group.errors) parts.push(`<span class="activity-errors">⚠ ${group.errors} error${group.errors === 1 ? "" : "s"}</span>`);
  if (group.firstAt !== null && group.lastAt !== null && group.lastAt > group.firstAt) {
    parts.push(formatGridElapsed(group.lastAt - group.firstAt));
  }
  const top = [...group.toolCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)
    .map(([name, n]) => (n > 1 ? `${escapeHtml(name)} ×${n}` : escapeHtml(name)));
  group.headerEl.innerHTML =
    `<span class="activity-toggle">${group.open ? "▾" : "▸"}</span> ${parts.join(" · ")}` +
    (top.length ? ` <span class="activity-tools">${top.join(", ")}</span>` : "");
}

/** Open whichever collapsed group holds this message, so a search jump can reach it. */
function revealActivityMessage(uuid: string): void {
  for (const cs of chatSessions.values()) {
    for (const group of cs.activityGroups) {
      if (group.open) continue;
      const held = group.pending.some((m) => m.uuid === uuid)
        || !!group.bodyEl.querySelector(`.chat-message[data-uuid="${CSS.escape(uuid)}"]`);
      if (held) {
        toggleActivityGroup(cs, group);
        return;
      }
    }
  }
}

/** Session-wide "show all activity": opens every group and stops new ones folding. */
function setActivityExpanded(chatSession: ChatSession, expanded: boolean): void {
  chatSession.activityExpanded = expanded;
  chatSession.containerEl.classList.toggle("activity-expanded", expanded);
  // Turning it off folds everything back except the live tail
  for (const group of chatSession.activityGroups) {
    const wantOpen = expanded || group === chatSession.activityGroup;
    if (group.open !== wantOpen) toggleActivityGroup(chatSession, group);
  }
}

// Terminal buffer persistence functions

/**
 * Serialize and save the terminal buffer to the database.
 * This captures the entire scrollback buffer including all ANSI escape sequences.
 */
async function saveTerminalBuffer(session: Session): Promise<void> {
  if (!session.serializeAddon || !session.terminal) {
    return;
  }

  try {
    // Serialize the entire terminal buffer including scrollback
    const bufferContent = session.serializeAddon.serialize({
      scrollback: session.terminal.options.scrollback || 10000,
    });

    if (bufferContent && bufferContent.length > 0) {
      await invoke("save_terminal_buffer", {
        sessionId: session.id,
        bufferContent,
      });
    }
  } catch (err) {
    console.error("Failed to save terminal buffer:", err);
  }
}

/**
 * Delete terminal buffer from database when session is deleted.
 */
async function deleteTerminalBuffer(sessionId: string): Promise<void> {
  try {
    await invoke("delete_terminal_buffer", { sessionId });
  } catch (err) {
    console.error("Failed to delete terminal buffer:", err);
  }
}

/**
 * Save all active terminal buffers before app closes.
 * Call this on beforeunload or similar cleanup events.
 */
async function saveAllTerminalBuffers(): Promise<void> {
  const savePromises: Promise<void>[] = [];

  // Save xterm terminal buffers
  for (const session of sessions.values()) {
    if (session.terminal && session.serializeAddon) {
      savePromises.push(saveTerminalBuffer(session));
    }
  }

  // Chat history lives in the backend; have it write out anything unsaved
  savePromises.push(invoke<void>("flush_chat_messages").catch(() => {}));

  await Promise.all(savePromises);
}

// Settings modal functions

async function showSettingsModal(): Promise<void> {
  // Populate settings form with current values
  settingsFontSizeInput.value = String(appSettings.font_size);
  settingsFontFamilySelect.value = appSettings.font_family;
  settingsThemeSelect.value = appSettings.theme;
  settingsDefaultWorkingDirInput.value = appSettings.default_working_dir;
  settingsDefaultAgentSelect.value = appSettings.default_agent_type;
  settingsDefaultModelSelect.value = appSettings.default_model || "";
  settingsWebhookModelSelect.value = appSettings.webhook_model || "";
  settingsNotificationsCheckbox.checked = appSettings.notifications_enabled;
  settingsBellNotificationsCheckbox.checked = appSettings.bell_notifications_enabled ?? true;
  settingsBounceDockCheckbox.checked = appSettings.bounce_dock_on_bell ?? true;
  settingsReadAloudCheckbox.checked = appSettings.read_aloud_enabled ?? false;
  settingsActiveSessionsGroupCheckbox.checked = appSettings.show_active_sessions_group ?? true;
  settingsAiTitlesCheckbox.checked = appSettings.ai_titles_enabled ?? true;
  void loadPrWatchSettings();
  void loadPairedDevices();
  settingsPromptSuggestionsCheckbox.checked = appSettings.prompt_suggestions_enabled ?? true;
  settingsKeepSessionsCheckbox.checked = appSettings.keep_sessions_enabled ?? true;
  (document.getElementById("settings-idle-compact") as HTMLInputElement).checked = appSettings.idle_compact_enabled ?? true;
  (document.getElementById("settings-idle-compact-min") as HTMLInputElement).value =
    String(Math.round((appSettings.idle_compact_min_tokens ?? IDLE_COMPACT_DEFAULT_MIN_TOKENS) / 1000));
  settingsRendererSelect.value = appSettings.renderer || "webgl";
  settingsRemotePinInput.value = appSettings.remote_pin || "";
  settingsWebhookSecretInput.value = appSettings.webhook_secret || "";
  settingsTeamsReplyUrlInput.value = appSettings.teams_reply_url || "";
  (document.getElementById("settings-claude-config-dir") as HTMLInputElement).value = appSettings.claude_config_dir || "";
  (document.getElementById("settings-claude-search-dirs") as HTMLTextAreaElement).value =
    (appSettings.claude_search_dirs || ["~/.claude"]).join("\n");

  // Show app version
  try {
    const version = await getVersion();
    document.getElementById("settings-app-version")!.textContent = version;
  } catch {
    document.getElementById("settings-app-version")!.textContent = "unknown";
  }

  // Clear update status
  document.getElementById("settings-update-status")!.textContent = "";

  // Populate web interface URL
  await populateWebInterfaceUrl();

  // Populate search index stats
  await populateSearchIndexStats();

  // Populate scheduled jobs list
  await loadScheduledJobs();

  settingsModal.classList.add("visible");
}

interface SearchIndexStats {
  schema_version: string;
  indexed_files: number;
  indexed_messages: number;
  unlinked_files: number;
  last_completed_ms: number | null;
}
interface ImportStats {
  considered: number;
  imported: number;
  skipped: number;
  folder_id: string | null;
}

async function populateSearchIndexStats(): Promise<void> {
  const statsEl = document.getElementById("search-index-stats");
  const importBtn = document.getElementById("settings-import-orphans") as HTMLButtonElement | null;
  if (!statsEl || !importBtn) return;
  try {
    const stats = await invoke<SearchIndexStats>("get_search_index_stats");
    const lastIngest = stats.last_completed_ms
      ? new Date(stats.last_completed_ms).toLocaleString()
      : "never";
    statsEl.innerHTML = `
      <div>Indexed: <strong>${stats.indexed_messages.toLocaleString()}</strong> messages across <strong>${stats.indexed_files.toLocaleString()}</strong> files</div>
      <div>Unlinked JSONLs: <strong>${stats.unlinked_files.toLocaleString()}</strong></div>
      <div class="form-hint">Last ingest: ${lastIngest} · Schema v${stats.schema_version}</div>
    `;
    if (stats.unlinked_files > 0) {
      importBtn.hidden = false;
      importBtn.textContent = `Import ${stats.unlinked_files} unlinked JSONL${stats.unlinked_files === 1 ? "" : "s"}`;
      importBtn.disabled = false;
    } else {
      importBtn.hidden = true;
    }
  } catch (err) {
    statsEl.textContent = `Error: ${err}`;
  }
}

function hideSettingsModal(): void {
  settingsModal.classList.remove("visible");
}

async function populateWebInterfaceUrl(): Promise<void> {
  const urlContainer = document.getElementById("settings-web-url");
  if (!urlContainer) return;

  try {
    // Get port and local IPs from backend
    // Retry a few times in case web server is still starting up
    let port: number | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      port = await invoke<number | null>("get_web_server_port");
      if (port) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const ips = await invoke<string[]>("get_local_ips");

    if (!port) {
      urlContainer.innerHTML = `<span class="loading-text">Web server not running</span>`;
      return;
    }

    // Build URL list
    let html = "";
    for (const ip of ips) {
      const url = `http://${ip}:${port}`;
      html += `<a href="${url}" target="_blank" data-url="${url}">${url}</a>`;
    }

    // Add localhost fallback if no IPs found
    if (ips.length === 0) {
      const url = `http://localhost:${port}`;
      html = `<a href="${url}" target="_blank" data-url="${url}">${url}</a>`;
    }

    urlContainer.innerHTML = html;

    // Add click handlers to open in external browser
    urlContainer.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", async (e) => {
        e.preventDefault();
        const url = (link as HTMLAnchorElement).dataset.url;
        if (url) {
          await openUrl(url);
        }
      });
    });
  } catch (err) {
    console.error("Failed to get web interface URL:", err);
    urlContainer.innerHTML = `<span class="loading-text">Unable to determine URL</span>`;
  }
}

// PR watching settings live in pr-reviews.json (owned by src-tauri/src/pr_review.rs),
// not AppSettings: they're read and written separately from the main form.
interface PrWatchConfig {
  enabled: boolean;
  active_minutes: number;
  idle_minutes: number;
  search_minutes: number;
  active_start_hour: number;
  active_end_hour: number;
  weekdays_only: boolean;
}
let prWatchLoaded: PrWatchConfig | null = null;
const prWatchInput = (id: string) => document.getElementById(id) as HTMLInputElement;

async function loadPairedDevices(): Promise<void> {
  const listEl = document.getElementById("settings-paired-devices")!;
  try {
    const devices = await invoke<{ id: string; name: string; paired_at: string }[]>("list_paired_devices");
    listEl.replaceChildren(...devices.map((device) => {
      const row = document.createElement("div");
      row.className = "scheduled-job-item";
      const info = document.createElement("div");
      info.className = "job-info";
      const name = document.createElement("div");
      name.className = "job-name";
      name.textContent = device.name;
      const meta = document.createElement("div");
      meta.className = "job-meta";
      meta.textContent = `Paired ${new Date(device.paired_at).toLocaleString()}`;
      info.append(name, meta);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "danger-btn";
      remove.textContent = "Remove";
      remove.addEventListener("click", async () => {
        if (!(await confirm(`Remove "${device.name}"? It will need to pair again.`))) return;
        try {
          await invoke("remove_paired_device", { id: device.id });
        } catch (err) {
          console.error("Failed to remove device:", err);
        }
        await loadPairedDevices();
      });
      row.append(info, remove);
      return row;
    }));
    if (devices.length === 0) listEl.textContent = "No paired devices";
  } catch (err) {
    console.error("Failed to load paired devices:", err);
  }
}

async function loadPrWatchSettings(): Promise<void> {
  prWatchLoaded = null;
  try {
    const r = await invoke<{
      config: PrWatchConfig;
      status: { last_notifications_check: string | null; watching: number; last_error: string | null };
    }>("pr_watch_get");
    const c = r.config;
    prWatchInput("settings-pr-watch").checked = c.enabled;
    prWatchInput("settings-pr-watch-active").value = String(c.active_minutes);
    prWatchInput("settings-pr-watch-idle").value = String(c.idle_minutes);
    prWatchInput("settings-pr-watch-search").value = String(c.search_minutes);
    prWatchInput("settings-pr-watch-start").value = String(c.active_start_hour);
    prWatchInput("settings-pr-watch-end").value = String(c.active_end_hour);
    prWatchInput("settings-pr-watch-weekdays").checked = c.weekdays_only;
    const s = r.status;
    const last = s.last_notifications_check ? new Date(s.last_notifications_check).toLocaleTimeString() : "not yet";
    document.getElementById("settings-pr-watch-status")!.textContent =
      `Watching ${s.watching} PRs; last checked ${last}.` + (s.last_error ? ` Last error: ${s.last_error}` : "");
    prWatchLoaded = c;
  } catch {
    // Not available on this platform: hide the section
    document.getElementById("settings-pr-watch-section")?.setAttribute("hidden", "");
  }
}

async function savePrWatchSettings(): Promise<void> {
  if (!prWatchLoaded) return;
  const num = (id: string, fallback: number, min: number, max: number) => {
    const n = parseInt(prWatchInput(id).value, 10);
    return isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const watch: PrWatchConfig = {
    enabled: prWatchInput("settings-pr-watch").checked,
    active_minutes: num("settings-pr-watch-active", prWatchLoaded.active_minutes, 1, 120),
    idle_minutes: num("settings-pr-watch-idle", prWatchLoaded.idle_minutes, 1, 240),
    search_minutes: num("settings-pr-watch-search", prWatchLoaded.search_minutes, 1, 240),
    active_start_hour: num("settings-pr-watch-start", prWatchLoaded.active_start_hour, 0, 23),
    active_end_hour: num("settings-pr-watch-end", prWatchLoaded.active_end_hour, 1, 24),
    weekdays_only: prWatchInput("settings-pr-watch-weekdays").checked,
  };
  if (JSON.stringify(watch) === JSON.stringify(prWatchLoaded)) return;
  try {
    await invoke("pr_watch_set", { watch });
  } catch (err) {
    console.error("Failed to save PR watch settings:", err);
  }
}

async function saveSettings(): Promise<void> {
  const oldConfigDir = appSettings.claude_config_dir || null;
  appSettings = {
    font_size: parseInt(settingsFontSizeInput.value) || 13,
    font_family: settingsFontFamilySelect.value,
    theme: settingsThemeSelect.value,
    default_working_dir: settingsDefaultWorkingDirInput.value || DEFAULT_WORKING_DIR,
    default_agent_type: settingsDefaultAgentSelect.value || "claude",
    default_model: settingsDefaultModelSelect.value || null,
    webhook_model: settingsWebhookModelSelect.value || null,
    notifications_enabled: settingsNotificationsCheckbox.checked,
    bell_notifications_enabled: settingsBellNotificationsCheckbox.checked,
    bounce_dock_on_bell: settingsBounceDockCheckbox.checked,
    read_aloud_enabled: settingsReadAloudCheckbox.checked,
    renderer: settingsRendererSelect.value as "webgl" | "dom",
    remote_pin: settingsRemotePinInput.value || null,
    webhook_secret: settingsWebhookSecretInput.value || null,
    teams_reply_url: settingsTeamsReplyUrlInput.value || null,
    show_active_sessions_group: settingsActiveSessionsGroupCheckbox.checked,
    ai_titles_enabled: settingsAiTitlesCheckbox.checked,
    prompt_suggestions_enabled: settingsPromptSuggestionsCheckbox.checked,
    keep_sessions_enabled: settingsKeepSessionsCheckbox.checked,
    idle_compact_enabled: (document.getElementById("settings-idle-compact") as HTMLInputElement).checked,
    idle_compact_min_tokens: (() => {
      const k = parseInt((document.getElementById("settings-idle-compact-min") as HTMLInputElement).value, 10);
      return isFinite(k) && k > 0 ? k * 1000 : IDLE_COMPACT_DEFAULT_MIN_TOKENS;
    })(),
    grid_view: appSettings.grid_view ?? false,
    claude_config_dir: (document.getElementById("settings-claude-config-dir") as HTMLInputElement).value || null,
    claude_search_dirs: (() => {
      const raw = (document.getElementById("settings-claude-search-dirs") as HTMLTextAreaElement).value;
      const lines = raw.split("\n").map((s) => s.trim()).filter((s) => s.length > 0);
      return lines.length > 0 ? lines : ["~/.claude"];
    })(),
  };

  try {
    await invoke("save_app_settings", { settings: appSettings });
  } catch (err) {
    console.error("Failed to save app settings:", err);
  }

  await savePrWatchSettings();

  // Apply theme immediately
  await applyTheme();

  hideSettingsModal();

  // If CLAUDE_CONFIG_DIR changed, clear Claude session IDs on non-running sessions
  // so they won't try to resume with stale references from the old config dir.
  // Keep hasBeenStarted intact so chat history (local buffer) is still displayed.
  // The auto-retry logic handles resume failures gracefully if a session is started.
  const newConfigDir = appSettings.claude_config_dir || null;
  if (oldConfigDir !== newConfigDir) {
    console.log(`CLAUDE_CONFIG_DIR changed from "${oldConfigDir}" to "${newConfigDir}" — clearing session IDs on inactive sessions`);
    for (const [sessionId, session] of sessions) {
      if ((session.agentType === "claude" || session.agentType === "claude-json") && session.claudeSessionId && !session.isRunning) {
        // Save any in-memory chat messages to buffer before clearing session ID
        const chatSession = chatSessions.get(sessionId);
        if (chatSession && chatSession.messages.length > 0) {
          saveChatMessagesImmediate(sessionId);
        }
        session.claudeSessionId = undefined;
        // Don't reset hasBeenStarted — preserve chat history display
        saveSessionToDb(session);
      }
    }
  }

  // Re-render session list to show/hide active sessions group
  renderSessionListImmediate();
}

// Update checking
async function rebuildSearchIndex(): Promise<void> {
  const status = document.getElementById("search-index-status");
  const btn = document.getElementById("settings-rebuild-index") as HTMLButtonElement;
  if (!status || !btn) return;
  btn.disabled = true;
  status.textContent = "Rebuilding index…";
  // Live progress is delivered via the "search-progress" Tauri event,
  // subscribed once at app startup. It updates this same status element
  // while the rebuild_search_index call is in flight.
  try {
    const res = await invoke<{ files_ingested: number; rows_inserted: number; files_skipped_unlinked: number }>(
      "rebuild_search_index"
    );
    status.textContent = `Rebuild complete: ${res.rows_inserted} messages from ${res.files_ingested} files (${res.files_skipped_unlinked} unlinked).`;
    await populateSearchIndexStats();
  } catch (err) {
    status.textContent = `Rebuild failed: ${err}`;
  } finally {
    btn.disabled = false;
  }
}

// Subscribe to backfill progress events from the search module.
async function subscribeToSearchProgress() {
  await listen<{ phase: string; scanned?: number; total?: number; rows?: number; ingested?: number; unlinked?: number }>(
    "search-progress",
    (event) => {
      const status = document.getElementById("search-index-status");
      if (!status) return;
      const p = event.payload;
      if (p.phase === "scanning" && p.total) {
        status.textContent = `Indexing ${p.scanned}/${p.total} (${p.rows ?? 0} messages)…`;
      } else if (p.phase === "done") {
        status.textContent = `Indexed ${p.rows ?? 0} messages from ${p.ingested ?? 0} files (${p.unlinked ?? 0} unlinked).`;
      }
    }
  );
}

async function importOrphanJsonls(): Promise<void> {
  const status = document.getElementById("search-index-status");
  const btn = document.getElementById("settings-import-orphans") as HTMLButtonElement;
  if (!status || !btn) return;
  btn.disabled = true;
  status.textContent = "Importing unlinked JSONLs…";
  try {
    const res = await invoke<ImportStats>("import_orphan_jsonls");
    status.textContent = `Imported ${res.imported} session${res.imported === 1 ? "" : "s"} into IMPORTED folder${res.skipped ? ` (${res.skipped} skipped)` : ""}.`;
    // Refresh the sidebar so the new sessions + folder appear.
    await loadSavedSessions();
    await loadFolders();
    renderSessionListImmediate();
    await populateSearchIndexStats();
  } catch (err) {
    status.textContent = `Import failed: ${err}`;
  } finally {
    btn.disabled = false;
  }
}

async function checkForUpdates(): Promise<void> {
  const statusEl = document.getElementById("settings-update-status")!;
  const button = document.getElementById("settings-check-update") as HTMLButtonElement;

  try {
    button.disabled = true;
    statusEl.textContent = "Checking for updates...";

    const update = await check();

    if (update) {
      statusEl.innerHTML = `Update available: <strong>v${update.version}</strong>`;

      // Replace button with install button
      button.textContent = "Download & Install";
      button.disabled = false;
      button.onclick = async () => {
        try {
          button.disabled = true;
          statusEl.textContent = "Downloading update...";

          // Download the update
          let downloaded = 0;
          let contentLength = 0;
          let downloadComplete = false;

          await update.downloadAndInstall((progress) => {
            console.log("Update progress:", progress.event, "data" in progress ? progress.data : "");
            if (progress.event === "Started") {
              contentLength = (progress.data as { contentLength?: number }).contentLength || 0;
              statusEl.textContent = `Downloading...`;
            } else if (progress.event === "Progress") {
              downloaded += progress.data.chunkLength;
              if (contentLength > 0) {
                const percent = Math.round((downloaded / contentLength) * 100);
                statusEl.textContent = `Downloading... ${percent}%`;
              }
            } else if (progress.event === "Finished") {
              downloadComplete = true;
              statusEl.textContent = "Installing update...";
            }
          });

          if (!downloadComplete) {
            throw new Error("Download did not complete");
          }

          statusEl.textContent = "Update installed. Restarting...";
          console.log("Update installed successfully, relaunching...");

          // Small delay to ensure status is visible
          await new Promise(resolve => setTimeout(resolve, 500));

          // Relaunch the app. Not the plugin's relaunch(): this one leaves
          // the sessions running
          await invoke("restart_app");
        } catch (err) {
          console.error("Update install failed:", err);
          const errMsg = err instanceof Error ? err.message : String(err);

          // Check for common issues
          if (errMsg.includes("signature")) {
            statusEl.innerHTML = `<span style="color: var(--error-color)">Update failed: Signature verification failed.<br>Please download manually from GitHub.</span>`;
          } else if (errMsg.includes("permission") || errMsg.includes("access")) {
            statusEl.innerHTML = `<span style="color: var(--error-color)">Update failed: Permission denied.<br>Try moving the app or run as admin.</span>`;
          } else {
            statusEl.innerHTML = `<span style="color: var(--error-color)">Update failed: ${escapeHtml(errMsg)}</span>`;
          }

          button.textContent = "Retry";
          button.disabled = false;
        }
      };
    } else {
      statusEl.textContent = "You're running the latest version.";
      button.disabled = false;
    }
  } catch (err) {
    console.error("Update check failed:", err);
    statusEl.textContent = `Check failed: ${err}`;
    button.disabled = false;
  }
}

// Diff modal functions

function showDiffModal(path: string, oldContent: string, newContent: string): void {
  const modal = document.getElementById("diff-modal")!;
  const pathEl = document.getElementById("diff-modal-path")!;
  const oldEl = document.getElementById("diff-old-content")!;
  const newEl = document.getElementById("diff-new-content")!;

  pathEl.textContent = path;

  // Compute line-by-line diff
  const oldLines = oldContent.split("\n");
  const newLines = newContent.split("\n");

  // Simple diff: find changed, added, and removed lines
  // Use LCS-style approach for better matching
  const diff = computeLineDiff(oldLines, newLines);

  // Render old content with highlighting
  let oldHtml = "";
  let newHtml = "";

  for (const change of diff) {
    if (change.type === "unchanged") {
      oldHtml += `<div class="diff-line unchanged">${escapeHtml(change.oldLine || "")}</div>`;
      newHtml += `<div class="diff-line unchanged">${escapeHtml(change.newLine || "")}</div>`;
    } else if (change.type === "removed") {
      oldHtml += `<div class="diff-line removed">${escapeHtml(change.oldLine || "")}</div>`;
      newHtml += `<div class="diff-line spacer"></div>`;
    } else if (change.type === "added") {
      oldHtml += `<div class="diff-line spacer"></div>`;
      newHtml += `<div class="diff-line added">${escapeHtml(change.newLine || "")}</div>`;
    } else if (change.type === "modified") {
      oldHtml += `<div class="diff-line removed">${escapeHtml(change.oldLine || "")}</div>`;
      newHtml += `<div class="diff-line added">${escapeHtml(change.newLine || "")}</div>`;
    }
  }

  oldEl.innerHTML = oldHtml || "(empty)";
  newEl.innerHTML = newHtml || "(empty)";

  modal.classList.add("visible");
}

interface DiffChange {
  type: "unchanged" | "added" | "removed" | "modified";
  oldLine?: string;
  newLine?: string;
}

function computeLineDiff(oldLines: string[], newLines: string[]): DiffChange[] {
  const changes: DiffChange[] = [];

  // Simple diff algorithm using longest common subsequence approach
  const m = oldLines.length;
  const n = newLines.length;

  // Build LCS matrix
  const dp: number[][] = Array(m + 1).fill(null).map(() => Array(n + 1).fill(0));

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  // Backtrack to find the diff
  let i = m, j = n;
  const tempChanges: DiffChange[] = [];

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      tempChanges.unshift({ type: "unchanged", oldLine: oldLines[i - 1], newLine: newLines[j - 1] });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      tempChanges.unshift({ type: "added", newLine: newLines[j - 1] });
      j--;
    } else {
      tempChanges.unshift({ type: "removed", oldLine: oldLines[i - 1] });
      i--;
    }
  }

  // Merge adjacent removed+added into modified where lines are similar
  for (let k = 0; k < tempChanges.length; k++) {
    const change = tempChanges[k];
    const next = tempChanges[k + 1];

    // Check if this is a removed followed by added (potential modification)
    if (change.type === "removed" && next?.type === "added") {
      changes.push({ type: "modified", oldLine: change.oldLine, newLine: next.newLine });
      k++; // Skip the next one
    } else {
      changes.push(change);
    }
  }

  return changes;
}

function hideDiffModal(): void {
  const modal = document.getElementById("diff-modal")!;
  modal.classList.remove("visible");
}

// Plan modal functions

function showPlanModal(planHtml: string): void {
  const modal = document.getElementById("plan-modal")!;
  const bodyEl = document.getElementById("plan-modal-body")!;
  bodyEl.innerHTML = planHtml;
  modal.classList.add("visible");
}

function hidePlanModal(): void {
  const modal = document.getElementById("plan-modal")!;
  modal.classList.remove("visible");
}

// Image lightbox

function showImageLightbox(src: string): void {
  // Remove existing lightbox if any
  document.querySelector(".image-lightbox")?.remove();

  const overlay = document.createElement("div");
  overlay.className = "image-lightbox";
  overlay.innerHTML = `<img src="${src}" />`;
  overlay.addEventListener("click", () => overlay.remove());
  document.addEventListener("keydown", function onKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      overlay.remove();
      document.removeEventListener("keydown", onKey);
    }
  });
  document.body.appendChild(overlay);
}

// About modal functions

async function showAboutModal(): Promise<void> {
  // Update version dynamically from Tauri
  try {
    const version = await getVersion();
    const versionEl = aboutModal.querySelector(".version");
    if (versionEl) {
      versionEl.textContent = `Version ${version}`;
    }
  } catch (err) {
    console.warn("Failed to get app version:", err);
  }
  aboutModal.classList.add("visible");
}

function hideAboutModal(): void {
  aboutModal.classList.remove("visible");
}

// Claude Sessions Browser Modal

interface ClaudeSessionInfo {
  session_id: string;
  modified: number;
  first_message: string;
  project: string;
}

async function showClaudeSessionsModal(): Promise<void> {
  const claudeSessionsModal = document.getElementById("claude-sessions-modal")!;
  const claudeSessionsList = document.getElementById("claude-sessions-list")!;

  claudeSessionsModal.classList.add("visible");
  claudeSessionsList.innerHTML = '<p class="loading">Loading sessions...</p>';

  // Get the active session's working directory
  let workingDir: string | null = null;
  if (activeSessionId) {
    const session = sessions.get(activeSessionId);
    if (session?.workingDir) {
      workingDir = session.workingDir;
    }
  }

  try {
    const sessions_list = await invoke<ClaudeSessionInfo[]>("list_claude_sessions", {
      workingDir,
    });

    if (sessions_list.length === 0) {
      claudeSessionsList.innerHTML = '<p class="no-sessions">No Claude sessions found for this project.</p>';
      return;
    }

    claudeSessionsList.innerHTML = "";
    for (const session of sessions_list) {
      const item = document.createElement("div");
      item.className = "claude-session-item";

      const date = new Date(session.modified * 1000);
      const dateStr = date.toLocaleDateString() + " " + date.toLocaleTimeString();

      item.innerHTML = `
        <div class="session-date">${escapeHtml(dateStr)}</div>
        <div class="session-preview">${escapeHtml(session.first_message || "(No preview)")}</div>
        <div class="session-id">${escapeHtml(session.session_id)}</div>
      `;

      item.addEventListener("click", () => {
        resumeClaudeSession(session.session_id, session.project);
      });

      claudeSessionsList.appendChild(item);
    }
  } catch (err) {
    console.error("Failed to load Claude sessions:", err);
    claudeSessionsList.innerHTML = `<p class="no-sessions">Error loading sessions: ${err}</p>`;
  }
}

function hideClaudeSessionsModal(): void {
  const claudeSessionsModal = document.getElementById("claude-sessions-modal")!;
  claudeSessionsModal.classList.remove("visible");
}

async function resumeClaudeSession(claudeSessionId: string, project: string): Promise<void> {
  hideClaudeSessionsModal();

  // Create a new Agent Hub session that resumes the Claude session
  const newSession: Session = {
    id: crypto.randomUUID(),
    name: `Resumed: ${claudeSessionId.substring(0, 8)}...`,
    agentType: "claude-json",
    command: `claude --print --verbose --input-format stream-json --output-format stream-json --dangerously-skip-permissions`,
    workingDir: project,
    createdAt: new Date(),
    claudeSessionId: claudeSessionId,
    hasBeenStarted: true, // Mark as started since we're resuming an existing Claude session
    sortOrder: sessions.size,
    isRunning: false,
  };

  sessions.set(newSession.id, newSession);

  // Save to database
  const data: SessionData = {
    id: newSession.id,
    name: newSession.name,
    agent_type: newSession.agentType,
    command: newSession.command,
    working_dir: newSession.workingDir,
    created_at: newSession.createdAt.toISOString(),
    claude_session_id: newSession.claudeSessionId || null,
    sort_order: newSession.sortOrder,
    folder_id: newSession.folderId || null,
    env_vars: newSession.envVars || null,
  };
  await invoke("save_session", { session: data });

  renderSessionList();
  await switchToSession(newSession.id);

  // Load and display chat history from the Claude session file
  try {
    const history = await invoke<Array<Record<string, unknown>>>("load_claude_session_history", {
      sessionId: claudeSessionId,
      project: project,
    });

    if (history && history.length > 0) {
      for (const msg of history) {
        const msgType = msg.type as string;
        if (msgType === "user") {
          // User messages have message.content as a string
          const content = (msg.message as Record<string, unknown>)?.content as string;
          if (content) {
            const claudeMsg: ClaudeJsonMessage = {
              type: "user",
              result: content,
            };
            addChatMessage(newSession.id, claudeMsg, false);
          }
        } else if (msgType === "assistant") {
          // Assistant messages have full message structure
          const message = msg.message as ClaudeJsonMessage["message"];
          if (message) {
            const claudeMsg: ClaudeJsonMessage = {
              type: "assistant",
              message: message,
            };
            addChatMessage(newSession.id, claudeMsg, false);
          }
        }
      }

      // Ensure messages are saved after loading history (use immediate save to guarantee persistence)
      const chatSession = chatSessions.get(newSession.id);
      if (chatSession && chatSession.messages.length > 0) {
        await saveChatMessagesImmediate(newSession.id);
      }
    }
  } catch (e) {
    console.warn("Could not load session history:", e);
  }
}

// Pairing modal functions

let pairingExpiryInterval: number | null = null;

function showPairingModal(code: string, deviceName?: string): void {
  const modal = document.getElementById("pairing-modal")!;
  const codeValue = document.getElementById("pairing-code-value")!;
  const deviceNameEl = modal.querySelector(".pairing-device-name") as HTMLElement;
  const expiresTime = document.getElementById("pairing-expires-time")!;

  // Set the code
  codeValue.textContent = code;

  // Set device name if provided
  if (deviceName) {
    deviceNameEl.textContent = `Request from "${deviceName}"`;
    deviceNameEl.style.display = "block";
  } else {
    deviceNameEl.style.display = "none";
  }

  // Start countdown (5 minutes)
  let secondsLeft = 300;
  if (pairingExpiryInterval) {
    clearInterval(pairingExpiryInterval);
  }

  const updateTimer = () => {
    const mins = Math.floor(secondsLeft / 60);
    const secs = secondsLeft % 60;
    expiresTime.textContent = `${mins}:${secs.toString().padStart(2, "0")}`;
    secondsLeft--;
    if (secondsLeft < 0) {
      hidePairingModal();
    }
  };
  updateTimer();
  pairingExpiryInterval = window.setInterval(updateTimer, 1000);

  modal.classList.add("visible");
}

function hidePairingModal(): void {
  const modal = document.getElementById("pairing-modal")!;
  modal.classList.remove("visible");

  if (pairingExpiryInterval) {
    clearInterval(pairingExpiryInterval);
    pairingExpiryInterval = null;
  }
}

// Menu event handler

function handleMenuEvent(eventId: string): void {
  if (isPopout) {
    // Rust routes menu events to the focused window. A pop-out shows one
    // session and has no sidebar, so only a few actions mean anything here.
    switch (eventId) {
      case "close_session":
        void getCurrentWindow().close();
        return;
      case "settings":
      case "zoom_in":
      case "zoom_out":
      case "reset_zoom":
      case "rename_session":
        break;
      default:
        return;
    }
  }
  switch (eventId) {
    case "new_session":
      createQuickSession();
      break;
    case "close_session":
      if (activeSessionId) {
        closeSession(activeSessionId);
      }
      break;
    case "settings":
      showSettingsModal();
      break;
    case "toggle_sidebar":
      toggleSidebar();
      break;
    case "zoom_in":
      zoomIn();
      break;
    case "zoom_out":
      zoomOut();
      break;
    case "reset_zoom":
      resetZoom();
      break;
    case "rename_session":
      if (activeSessionId) {
        showEditSessionModal(activeSessionId);
      }
      break;
    case "duplicate_session":
      if (activeSessionId) {
        duplicateSession(activeSessionId);
      }
      break;
    case "reset_session_id":
      if (activeSessionId) {
        resetClaudeSessionId(activeSessionId);
      }
      break;
    case "next_session":
      cycleSessions("next");
      break;
    case "prev_session":
      cycleSessions("prev");
      break;
    case "browse_claude_sessions":
      showClaudeSessionsModal();
      break;
    case "about":
      showAboutModal();
      break;
    default:
      // Handle recently closed menu items (recent_0, recent_1, etc.)
      if (eventId.startsWith("recent_")) {
        const index = parseInt(eventId.replace("recent_", ""), 10);
        if (!isNaN(index)) {
          restoreRecentlyClosed(index);
        }
      }
  }
}

// Zoom functions

function zoomIn(): void {
  appSettings.font_size = Math.min(32, appSettings.font_size + 1);
  applyFontSettings();
  saveAppSettings();
}

function zoomOut(): void {
  appSettings.font_size = Math.max(8, appSettings.font_size - 1);
  applyFontSettings();
  saveAppSettings();
}

function resetZoom(): void {
  appSettings.font_size = 13;
  applyFontSettings();
  saveAppSettings();
}

function applyFontSettings(): void {
  sessions.forEach(session => {
    if (session.terminal) {
      session.terminal.options.fontSize = appSettings.font_size;
      session.terminal.options.fontFamily = appSettings.font_family;
      session.fitAddon?.fit();
    }
  });
}

// Sidebar toggle

let sidebarVisible = true;

function toggleSidebar(): void {
  sidebarVisible = !sidebarVisible;
  sidebarEl.classList.toggle("hidden", !sidebarVisible);
  sidebarResizeHandle.classList.toggle("hidden", !sidebarVisible);

  if (activeSessionId) {
    const session = sessions.get(activeSessionId);
    if (session?.fitAddon) {
      setTimeout(() => {
        session.fitAddon?.fit();
        if (session.terminal) {
          const ptyDims = getPtyDimensions(session.terminal.cols, session.terminal.rows);
          invoke("resize_pty", {
            sessionId: session.id,
            cols: ptyDims.cols,
            rows: ptyDims.rows,
          });
        }
      }, 100);
    }
  }
}

// Duplicate session

async function duplicateSession(sessionId: string): Promise<void> {
  const sourceSession = sessions.get(sessionId);
  if (!sourceSession) return;

  const minSortOrder = Math.min(0, ...Array.from(sessions.values()).map(s => s.sortOrder));

  // Generate a new Claude session ID for duplicated Claude sessions
  // This is a fresh session, not a resume of the original
  const claudeSessionId = sourceSession.agentType === "claude" ? crypto.randomUUID() : undefined;

  const newSession: Session = {
    id: crypto.randomUUID(),
    name: `${sourceSession.name} (Copy)`,
    agentType: sourceSession.agentType,
    command: sourceSession.command,
    workingDir: sourceSession.workingDir,
    createdAt: new Date(),
    isRunning: false,
    claudeSessionId,
    hasBeenStarted: false,
    sortOrder: minSortOrder - 1,
  };

  sessions.set(newSession.id, newSession);
  await saveSessionToDb(newSession);
  await switchToSession(newSession.id);
  renderSessionList();
}

// Window state and settings persistence

// The window state read at launch. Held so restoreOpenSessions() can use the
// session fields later - they can only be applied once the sessions themselves
// have been loaded from the database.
let loadedWindowState: WindowState | null = null;

/** Open (or focus) a session's own window. */
async function popOutSession(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session.later) bringBackFromLater(sessionId);
  try {
    await invoke("open_session_window", { sessionId, title: session.name });
    poppedOutSessions.add(sessionId);
    renderSessionList();
    syncGridCards();
  } catch (err) {
    console.error("Failed to open session window:", err);
    showToast(`Couldn't open window: ${err}`);
  }
}

/** Bring back the pop-out windows that were open when the app last quit. */
async function reopenPopouts(): Promise<void> {
  try {
    const saved = await invoke<{ session_id: string }[]>("list_popouts");
    for (const p of saved) {
      if (sessions.has(p.session_id)) await popOutSession(p.session_id);
    }
  } catch (err) {
    console.error("Failed to reopen pop-out windows:", err);
  }
}

/** Pop-out window title: the session name, plus its subtitle when there is one. */
async function refreshPopoutTitle(): Promise<void> {
  const session = popoutSessionId ? sessions.get(popoutSessionId) : undefined;
  if (!session) return;
  const title = session.aiTitle ? `${session.name} · ${session.aiTitle}` : session.name;
  try {
    await getCurrentWindow().setTitle(title);
  } catch (err) {
    console.error("Failed to set window title:", err);
  }
}

/**
 * This window is a pop-out: show its one session and keep its geometry saved
 * so it comes back on the same monitor next launch.
 */
async function enterPopoutMode(): Promise<void> {
  const win = getCurrentWindow();
  const session = popoutSessionId ? sessions.get(popoutSessionId) : undefined;
  if (!session || !popoutSessionId) {
    await win.close();
    return;
  }
  await refreshPopoutTitle();
  await switchToSession(popoutSessionId);

  let geometryTimer: number | null = null;
  const saveGeometry = () => {
    if (geometryTimer) clearTimeout(geometryTimer);
    geometryTimer = window.setTimeout(async () => {
      try {
        const scale = await win.scaleFactor();
        const size = await win.innerSize();
        const pos = await win.outerPosition();
        await invoke("save_popout_state", {
          sessionId: popoutSessionId,
          x: Math.round(pos.x / scale),
          y: Math.round(pos.y / scale),
          width: Math.round(size.width / scale),
          height: Math.round(size.height / scale),
        });
      } catch (err) {
        console.error("Failed to save pop-out geometry:", err);
      }
    }, 400);
  };
  await win.onResized(saveGeometry);
  await win.onMoved(saveGeometry);
  saveGeometry();
}

/**
 * Load window state from backend and apply it.
 */
async function loadWindowState(): Promise<void> {
  try {
    const state: WindowState = await invoke("load_window_state");
    loadedWindowState = state;

    // Apply sidebar width if saved
    if (state.sidebar_width && sidebarEl) {
      sidebarEl.style.width = `${state.sidebar_width}px`;
    }

    // Apply window size and position
    if (state.width && state.height) await restoreMainGeometry(state);
  } catch (err) {
    console.error("Failed to load window state:", err)
  }
  mainGeometryRestored = true;
  // Resizes are caught by the window's own resize event; moves have none
  await getCurrentWindow().onMoved(debouncedSaveWindowState);
}

// Saving before the restore would overwrite the saved geometry with the default
let mainGeometryRestored = false;

/** Put the main window back where it was, unless that screen is gone. */
async function restoreMainGeometry(state: WindowState): Promise<void> {
  const win = getCurrentWindow();
  const monitors = await availableMonitors();
  // Physical pixels are in the scale of the screen the window was on
  const savedOn = monitors.find((m) => state.x != null && state.y != null
    && state.x >= m.position.x && state.x < m.position.x + m.size.width
    && state.y >= m.position.y && state.y < m.position.y + m.size.height);
  const unit = state.logical ? 1 : savedOn?.scaleFactor ?? (await win.scaleFactor());
  let width = Math.round(state.width! / unit);
  let height = Math.round(state.height! / unit);
  const x = state.x == null ? null : Math.round(state.x / unit);
  const y = state.y == null ? null : Math.round(state.y / unit);

  const screens = monitors.map((m) => ({
    x: m.position.x / m.scaleFactor,
    y: m.position.y / m.scaleFactor,
    w: m.size.width / m.scaleFactor,
    h: m.size.height / m.scaleFactor,
  }));
  // Reachable means a usable stretch of the title bar is on some screen
  const visible = (s: (typeof screens)[number]) => x === null || y === null ? 0
    : y >= s.y - 5 && y < s.y + s.h - 40 ? Math.min(x + width, s.x + s.w) - Math.max(x, s.x) : 0;
  const screen = screens.slice().sort((a, b) => visible(b) - visible(a))[0];
  const reachable = !!screen && visible(screen) >= 120;

  // A window moved to another screen, or saved by a version that doubled its
  // size, may be larger than the screen it lands on
  if (screen && (!reachable || !state.logical)) {
    width = Math.min(width, screen.w);
    height = Math.min(height, screen.h);
  }
  await win.setSize(new LogicalSize(width, height));
  if (reachable) await win.setPosition(new LogicalPosition(x!, y!));
}

/**
 * The sessions currently "open" - the working set worth restoring next launch.
 * In grid view that's exactly the cards on screen (DOM order, so the restored
 * grid keeps its arrangement); otherwise it's the running sessions plus the
 * selection, since single-session view has no other notion of open.
 */
function getOpenSessionIds(): string[] {
  if (gridViewActive) {
    return Array.from(gridContainerEl.querySelectorAll<HTMLElement>(".grid-card"))
      .map((card) => card.dataset.sessionId || "")
      .filter((id) => id && sessions.has(id));
  }
  const ids = Array.from(sessions.values())
    .filter((s) => s.isRunning && !s.later)
    .map((s) => s.id);
  if (activeSessionId && !ids.includes(activeSessionId)) ids.push(activeSessionId);
  return ids;
}

function openSessionsSignature(): string {
  return `${gridViewActive ? "grid" : "single"}|${activeSessionId ?? ""}|${getOpenSessionIds().join(",")}`;
}

// Signature of the working set as last persisted. Session membership changes
// funnel through renderSessionListImmediate(), which fires far more often than
// the set actually changes - this keeps that from writing the file on every render.
let savedOpenSessionsSignature = "";

// Until the restore has run there is no working set to save, only an empty one
// that would overwrite what we're about to restore.
let openSessionsRestored = false;

/**
 * Persist the working set if it changed since the last save. Cheap enough to
 * call from render paths.
 */
function saveOpenSessionsIfChanged(): void {
  if (!openSessionsRestored) return;
  const signature = openSessionsSignature();
  if (signature === savedOpenSessionsSignature) return;
  savedOpenSessionsSignature = signature;
  debouncedSaveWindowState();
}

/**
 * Reopen the sessions that were open when the app last quit. Sessions are not
 * restarted - the cards/selection come back so a stopped session is one click
 * from resuming. Must run after loadSavedSessions(), and ids that no longer
 * exist are dropped.
 */
async function restoreOpenSessions(): Promise<void> {
  const state = loadedWindowState;
  if (!state) return;

  // Only rebuild the card set when the grid was up at quit. Seeding gridPinned
  // otherwise would leak a stale working set into a manual grid toggle much
  // later, where entering the grid is meant to start from what's running.
  if (gridViewActive) {
    for (const id of state.open_session_ids ?? []) {
      if (sessions.has(id)) gridPinned.add(id);
    }
    syncGridCards();
  }

  const activeId = state.active_session_id;
  if (activeId && sessions.has(activeId) && !isMobileLayout) {
    await switchToSession(activeId);
  }

  openSessionsRestored = true;
  savedOpenSessionsSignature = openSessionsSignature();
}

/**
 * Save the current window state to backend.
 */
async function saveWindowState(): Promise<void> {
  if (isPopout) return; // pop-out geometry is saved by enterPopoutMode()
  if (!mainGeometryRestored) return;
  try {
    const win = getCurrentWindow();
    const scale = await win.scaleFactor();
    const size = await win.innerSize();
    const position = await win.outerPosition();
    const sidebarWidth = sidebarEl ? parseInt(sidebarEl.style.width) || sidebarEl.offsetWidth : 250;

    const state: WindowState = {
      logical: true,
      width: Math.round(size.width / scale),
      height: Math.round(size.height / scale),
      x: Math.round(position.x / scale),
      y: Math.round(position.y / scale),
      sidebar_width: sidebarWidth,
      // A resize or sidebar drag can land before the restore has run; carry the
      // stored working set through rather than clobbering it with an empty one
      active_session_id: openSessionsRestored ? activeSessionId : loadedWindowState?.active_session_id ?? null,
      open_session_ids: openSessionsRestored ? getOpenSessionIds() : loadedWindowState?.open_session_ids ?? [],
    };

    await invoke("save_window_state", { state });
  } catch (err) {
    console.error("Failed to save window state:", err);
  }
}

/**
 * Load app settings from backend.
 */
async function loadAppSettings(): Promise<void> {
  try {
    const settings: AppSettings = await invoke("load_app_settings");
    appSettings = settings;
    await applyTheme();
  } catch (err) {
    console.error("Failed to load app settings:", err);
  }
}

/**
 * Save app settings to backend.
 */
async function saveAppSettings(): Promise<void> {
  try {
    await invoke("save_app_settings", { settings: appSettings });
  } catch (err) {
    console.error("Failed to save app settings:", err);
  }
}

/**
 * Get the effective theme (resolves "system" to actual theme).
 */
function getEffectiveTheme(): "dark" | "light" {
  if (appSettings.theme === "system") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return appSettings.theme as "dark" | "light";
}

/**
 * Get terminal theme colors based on the current app theme.
 */
function getTerminalTheme(): object {
  const isDark = getEffectiveTheme() === "dark";

  if (isDark) {
    return {
      background: "#1a1a1a",
      foreground: "#e6e6e6",
      cursor: "#e6e6e6",
      cursorAccent: "#1a1a1a",
      selectionBackground: "#444444",
      black: "#000000",
      red: "#ff5555",
      green: "#50fa7b",
      yellow: "#f1fa8c",
      blue: "#bd93f9",
      magenta: "#ff79c6",
      cyan: "#8be9fd",
      white: "#bbbbbb",
      brightBlack: "#555555",
      brightRed: "#ff5555",
      brightGreen: "#50fa7b",
      brightYellow: "#f1fa8c",
      brightBlue: "#bd93f9",
      brightMagenta: "#ff79c6",
      brightCyan: "#8be9fd",
      brightWhite: "#ffffff",
    };
  } else {
    // Light theme colors
    return {
      background: "#ffffff",
      foreground: "#1a1a1a",
      cursor: "#1a1a1a",
      cursorAccent: "#ffffff",
      selectionBackground: "#add6ff",
      black: "#000000",
      red: "#cd3131",
      green: "#00bc00",
      yellow: "#949800",
      blue: "#0451a5",
      magenta: "#bc05bc",
      cyan: "#0598bc",
      white: "#555555",
      brightBlack: "#666666",
      brightRed: "#cd3131",
      brightGreen: "#14ce14",
      brightYellow: "#b5ba00",
      brightBlue: "#0451a5",
      brightMagenta: "#bc05bc",
      brightCyan: "#0598bc",
      brightWhite: "#1a1a1a",
    };
  }
}

/**
 * Apply the current theme setting to the window and app.
 */
async function applyTheme(): Promise<void> {
  const win = getCurrentWindow();
  const effectiveTheme = getEffectiveTheme();

  // Set window theme (affects title bar on macOS)
  try {
    await win.setTheme(effectiveTheme as Theme);
  } catch (err) {
    console.error("Failed to set window theme:", err);
  }

  // Apply to document for CSS
  document.documentElement.setAttribute("data-theme", effectiveTheme);

  // Update all terminal themes
  const terminalTheme = getTerminalTheme();
  sessions.forEach(session => {
    if (session.terminal) {
      session.terminal.options.theme = terminalTheme;
    }
  });
}

// Listen for system theme changes
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (appSettings.theme === "system") {
    applyTheme();
  }
});

/**
 * Set up sidebar resize functionality.
 */
/**
 * Route every link click through the OS browser instead of the webview.
 *
 * This is bound to document rather than a container on purpose. It used to sit
 * on #chat-container, but grid view moves each session's chat DOM out of that
 * container and into its card, so links inside cards were never intercepted -
 * clicking one navigated the whole app off tauri://localhost, with the session
 * list, the grid and the running conversations replaced by the target page and
 * no in-app way back. Links in modals and the sidebar had the same hole.
 *
 * Anchors are matched by their resolved .href, so a scheme-less or relative
 * href ("jira.example.com/X-1") can't slip through the way an [href^='http']
 * selector let it. Anything that isn't a real external scheme is blocked
 * outright: nothing in a single-page app should ever navigate the webview.
 */
function setupLinkHandling(): void {
  document.addEventListener("click", (e) => {
    // An anchor with its own handler (the Settings URL list) has already acted
    if (e.defaultPrevented) return;

    const anchor = (e.target as HTMLElement).closest?.("a") as HTMLAnchorElement | null;
    if (!anchor) return;

    // VS Code file links carry a path rather than a usable href
    const vscodePath = anchor.dataset.vscodePath;
    if (vscodePath) {
      e.preventDefault();
      openUrl(`vscode://file${vscodePath}`).catch((err) =>
        console.error("Failed to open VS Code:", err)
      );
      return;
    }

    const href = anchor.getAttribute("href");
    if (!href || href.startsWith("#")) return; // in-page anchor, leave alone

    // Past this point the click must not reach the webview's navigation
    e.preventDefault();

    const url = anchor.href; // resolved against the page, so always absolute
    if (/^(https?|mailto):/i.test(url)) {
      openUrl(url).catch((err) => console.error("Failed to open external link:", url, err));
    } else {
      console.warn("Blocked in-app navigation to", url);
    }
  });
}

/**
 * Local file paths in agent replies: click opens one with its default app (as
 * `open` would), right-click offers Finder, VS Code and copying the path.
 *
 * Path-looking code spans arrive tagged data-local-path but inert; a debounced
 * sweep asks the backend which of them exist and only those get .local-path.
 * A MutationObserver drives the sweep because messages are built in several
 * places (live, history, grid cards) and some are attached after rendering.
 */
function setupLocalPaths(): void {
  let sweepTimer: number | null = null;
  const sweep = async () => {
    sweepTimer = null;
    const els = Array.from(
      document.querySelectorAll<HTMLElement>("code[data-local-path]:not([data-path-checked])")
    );
    if (els.length === 0) return;
    els.forEach((el) => (el.dataset.pathChecked = ""));
    try {
      const exists = await invoke<boolean[]>("existing_paths", {
        paths: els.map((el) => el.dataset.localPath!),
      });
      els.forEach((el, i) => {
        if (!exists[i]) return;
        el.classList.add("local-path");
        el.title = `${el.dataset.localPath} — click to open, right-click for more`;
      });
    } catch (err) {
      console.error("Failed to check local paths:", err);
    }
  };
  new MutationObserver(() => {
    if (sweepTimer === null) sweepTimer = window.setTimeout(sweep, 100);
  }).observe(document.body, { childList: true, subtree: true });

  const openLocal = (path: string) =>
    invoke("open_local_path", { path }).catch((err) => {
      console.error("Failed to open", path, err);
      showToast(`Couldn't open ${path}`);
    });

  document.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest?.(".local-path") as HTMLElement | null;
    if (!el?.dataset.localPath) return;
    // Runs before setupLinkHandling's handler, which would block href="#"
    // anchors as nothing to do
    e.preventDefault();
    e.stopPropagation();
    openLocal(el.dataset.localPath);
  }, true);

  document.addEventListener("contextmenu", (e) => {
    const el = (e.target as HTMLElement).closest?.(".local-path") as HTMLElement | null;
    const path = el?.dataset.localPath;
    if (!path) return;
    e.preventDefault();
    const line = el.dataset.localLine;
    const menu = createContextMenu(e.clientX, e.clientY);
    addMenuItem(menu, "Open", () => openLocal(path));
    addMenuItem(menu, "Reveal in Finder", () => {
      invoke("reveal_local_path", { path }).catch((err) => {
        console.error("Failed to reveal", path, err);
        showToast(`Couldn't reveal ${path}`);
      });
    });
    addMenuItem(menu, "Open in VS Code", async () => {
      const expanded = path.startsWith("~/")
        ? (await invoke<string>("get_home_dir")) + path.slice(1)
        : path;
      openUrl(`vscode://file${expanded}${line ? `:${line}` : ""}`).catch((err) =>
        console.error("Failed to open VS Code:", err)
      );
    });
    addMenuDivider(menu);
    addMenuItem(menu, "Copy Path", () => {
      navigator.clipboard.writeText(path).then(
        () => showToast("Path copied"),
        (err) => console.error("Failed to copy path:", err)
      );
    });
  });
}

function setupSidebarResize(): void {
  if (!sidebarResizeHandle || !sidebarEl) {
    console.warn("Sidebar resize elements not found");
    return;
  }

  let startX: number;
  let startWidth: number;

  const onMouseDown = (e: MouseEvent) => {
    isResizingSidebar = true;
    startX = e.clientX;
    startWidth = sidebarEl.offsetWidth;

    document.body.classList.add("resizing-sidebar");
    sidebarResizeHandle.classList.add("resizing");

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);

    e.preventDefault();
  };

  const onMouseMove = (e: MouseEvent) => {
    if (!isResizingSidebar) return;

    const deltaX = e.clientX - startX;
    const newWidth = Math.min(Math.max(startWidth + deltaX, 150), 500);

    sidebarEl.style.width = `${newWidth}px`;

    // Refit the active terminal
    if (activeSessionId) {
      const session = sessions.get(activeSessionId);
      if (session?.fitAddon) {
        session.fitAddon.fit();
      }
    }
  };

  const onMouseUp = () => {
    if (!isResizingSidebar) return;

    isResizingSidebar = false;
    document.body.classList.remove("resizing-sidebar");
    sidebarResizeHandle.classList.remove("resizing");

    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);

    // Save the new sidebar width
    saveWindowState();

    // Final terminal fit
    if (activeSessionId) {
      const session = sessions.get(activeSessionId);
      if (session?.fitAddon && session.terminal) {
        session.fitAddon.fit();
        const ptyDims = getPtyDimensions(session.terminal.cols, session.terminal.rows);
        invoke("resize_pty", {
          sessionId: session.id,
          cols: ptyDims.cols,
          rows: ptyDims.rows,
        });
      }
    }
  };

  sidebarResizeHandle.addEventListener("mousedown", onMouseDown);
}

/**
 * Show a macOS notification.
 */
async function showNotification(title: string, body: string): Promise<void> {
  if (isPopout) return; // the main window notifies once for the whole app
  try {
    let permissionGranted = await isPermissionGranted();

    if (!permissionGranted) {
      const permission = await requestPermission();
      permissionGranted = permission === "granted";
    }

    if (permissionGranted) {
      sendNotification({ title, body });
    }
  } catch (err) {
    console.error("Failed to send notification:", err);
  }
}

// Save window state when window is resized or moved (debounced)
let saveWindowStateTimeout: number | null = null;
function debouncedSaveWindowState(): void {
  if (saveWindowStateTimeout) {
    clearTimeout(saveWindowStateTimeout);
  }
  saveWindowStateTimeout = window.setTimeout(() => {
    saveWindowState();
    saveWindowStateTimeout = null;
  }, 500);
}

// Listen for window resize to save state
window.addEventListener("resize", debouncedSaveWindowState);

// ─── Scheduled Jobs ──────────────────────────────────────────────────────────

interface ScheduledJob {
  id: string;
  name: string;
  cron_expr: string;
  prompt: string;
  enabled: boolean;
  last_run_at: string | null;
  next_run_at: string;
  created_at: string;
}

let editingScheduleId: string | null = null;

function formatNextRun(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const diffMs = d.getTime() - now.getTime();
  const diffMins = Math.round(diffMs / 60000);
  if (diffMins < 60) return `in ${diffMins}m`;
  if (diffMins < 1440) return `in ${Math.round(diffMins / 60)}h`;
  return `in ${Math.round(diffMins / 1440)}d`;
}

async function loadScheduledJobs() {
  const listEl = document.getElementById('scheduled-jobs-list');
  const emptyEl = document.getElementById('scheduled-jobs-empty');
  if (!listEl) return;

  let jobs: ScheduledJob[] = [];
  try {
    jobs = await invoke<ScheduledJob[]>('list_scheduled_jobs');
  } catch (e) {
    console.error('Failed to load scheduled jobs:', e);
    return;
  }

  // Remove existing job rows (keep empty notice)
  listEl.querySelectorAll('.scheduled-job-item').forEach(el => el.remove());

  if (emptyEl) emptyEl.style.display = jobs.length === 0 ? '' : 'none';

  for (const job of jobs) {
    const item = document.createElement('div');
    item.className = 'scheduled-job-item';
    item.dataset.id = job.id;
    item.innerHTML = `
      <div class="job-info">
        <div class="job-name">${escapeHtml(job.name)}</div>
        <div class="job-meta"><code>${escapeHtml(job.cron_expr)}</code> · next ${formatNextRun(job.next_run_at)}${job.last_run_at ? ' · last ran ' + new Date(job.last_run_at).toLocaleString() : ''}</div>
      </div>
      <div class="job-actions">
        <label class="job-toggle" title="${job.enabled ? 'Enabled' : 'Disabled'}">
          <input type="checkbox" class="job-enabled-toggle" ${job.enabled ? 'checked' : ''} />
          <span>${job.enabled ? 'On' : 'Off'}</span>
        </label>
        <button class="job-edit-btn secondary-btn">Edit</button>
        <button class="job-delete-btn danger-btn">Delete</button>
      </div>
    `;

    item.querySelector('.job-enabled-toggle')!.addEventListener('change', async (e) => {
      const enabled = (e.target as HTMLInputElement).checked;
      try {
        await invoke('update_scheduled_job', { id: job.id, enabled });
        await loadScheduledJobs();
      } catch (err) {
        console.error('Failed to toggle job:', err);
      }
    });

    item.querySelector('.job-edit-btn')!.addEventListener('click', () => openScheduleModal(job));
    item.querySelector('.job-delete-btn')!.addEventListener('click', async () => {
      if (!confirm(`Delete scheduled job "${job.name}"?`)) return;
      try {
        await invoke('delete_scheduled_job', { id: job.id });
        await loadScheduledJobs();
      } catch (err) {
        console.error('Failed to delete job:', err);
      }
    });

    listEl.appendChild(item);
  }
}

function openScheduleModal(job?: ScheduledJob) {
  editingScheduleId = job?.id ?? null;
  const modal = document.getElementById('schedule-modal')!;
  const title = document.getElementById('schedule-modal-title')!;
  const nameEl = document.getElementById('schedule-modal-name') as HTMLInputElement;
  const cronEl = document.getElementById('schedule-modal-cron') as HTMLInputElement;
  const promptEl = document.getElementById('schedule-modal-prompt') as HTMLTextAreaElement;

  title.textContent = job ? 'Edit Scheduled Job' : 'New Scheduled Job';
  nameEl.value = job?.name ?? '';
  cronEl.value = job?.cron_expr ?? '';
  promptEl.value = job?.prompt ?? '';
  modal.style.display = 'flex';
  nameEl.focus();
}

function closeScheduleModal() {
  const modal = document.getElementById('schedule-modal')!;
  modal.style.display = 'none';
  editingScheduleId = null;
}

async function saveScheduleModal() {
  const nameEl = document.getElementById('schedule-modal-name') as HTMLInputElement;
  const cronEl = document.getElementById('schedule-modal-cron') as HTMLInputElement;
  const promptEl = document.getElementById('schedule-modal-prompt') as HTMLTextAreaElement;

  const name = nameEl.value.trim();
  const cron_expr = cronEl.value.trim();
  const prompt = promptEl.value.trim();

  if (!name || !cron_expr || !prompt) {
    alert('All fields are required.');
    return;
  }

  try {
    if (editingScheduleId) {
      await invoke('update_scheduled_job', { id: editingScheduleId, name, cronExpr: cron_expr, prompt });
    } else {
      await invoke('create_scheduled_job', { name, cronExpr: cron_expr, prompt });
    }
    closeScheduleModal();
    await loadScheduledJobs();
  } catch (err: any) {
    alert(`Failed to save: ${err}`);
  }
}

// Wire up schedule modal buttons (call this from init)
function initScheduleUI() {
  document.getElementById('schedule-add-btn')?.addEventListener('click', () => openScheduleModal());
  document.getElementById('schedule-modal-cancel')?.addEventListener('click', closeScheduleModal);
  document.getElementById('schedule-modal-save')?.addEventListener('click', saveScheduleModal);
  document.getElementById('schedule-modal')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeScheduleModal();
  });
}
