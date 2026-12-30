use axum::{
    Router,
    extract::{Path, WebSocketUpgrade, ws::{Message, WebSocket}},
    http::StatusCode,
    response::IntoResponse,
    routing::get,
    Json,
};

// App name - different for dev vs prod to easily distinguish them
#[cfg(debug_assertions)]
const APP_NAME: &str = "Agent Hub (Dev)";
#[cfg(not(debug_assertions))]
const APP_NAME: &str = "Agent Hub";
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
#[cfg(not(target_os = "ios"))]
use futures::{SinkExt, StreamExt};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
#[cfg(not(target_os = "ios"))]
use portable_pty::{native_pty_system, CommandBuilder, PtyPair, PtySize};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use events::publish;
use tauri::{AppHandle, Emitter, Manager};
#[cfg(not(target_os = "ios"))]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
#[cfg(not(target_os = "ios"))]
use tokio::sync::broadcast;
use tower_http::cors::CorsLayer;
#[cfg(not(target_os = "ios"))]
use tower_http::services::ServeDir;

// MCP server module for Claude Code integration
#[cfg(not(target_os = "ios"))]
mod mcp;

// Conversations as people read them, and the API native apps get them over
#[cfg(not(target_os = "ios"))]
mod client_api;
#[cfg(not(target_os = "ios"))]
mod transcript;
#[cfg(not(target_os = "ios"))]
mod push;

// Changing, closing and recovering sessions
#[cfg(not(target_os = "ios"))]
mod lifecycle;

// How the backend tells the windows something happened
mod events;

// Holds the Claude processes, so sessions outlive an app restart
#[cfg(not(target_os = "ios"))]
mod keeper;
#[cfg(not(target_os = "ios"))]
mod kept;
#[cfg(not(target_os = "ios"))]
pub use keeper::run_if_asked as run_keeper_if_asked;

// Full-content search index (wraps Claude's on-disk JSONL files).
mod search;

// GitHub PR reviews: one session per pull request (docs/pr-review-plan.md)
#[cfg(not(target_os = "ios"))]
mod pr_review;

// Flag to track if MCP mode is enabled
#[cfg(not(target_os = "ios"))]
static MCP_MODE: Lazy<std::sync::atomic::AtomicBool> =
    Lazy::new(|| std::sync::atomic::AtomicBool::new(false));

#[cfg(not(target_os = "ios"))]
struct PtySession {
    pair: PtyPair,
    writer: Box<dyn Write + Send>,
}

#[cfg(not(target_os = "ios"))]
static PTY_SESSIONS: Lazy<Mutex<HashMap<String, Arc<Mutex<PtySession>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

// Broadcast channels for PTY output - used by both Tauri and WebSocket clients
#[cfg(not(target_os = "ios"))]
static PTY_BROADCASTERS: Lazy<Mutex<HashMap<String, broadcast::Sender<Vec<u8>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

// JSON process sessions (non-PTY, for streaming JSON communication)
#[cfg(not(target_os = "ios"))]
struct JsonProcess {
    stdin: tokio::sync::mpsc::Sender<String>,
    /// Identifies which spawn owns this entry, so a dying process can tell
    /// whether the map still holds *its* handle or a replacement's.
    child_id: u32,
    /// The keeper holds it: it may outlive this app (see kept.rs)
    kept: bool,
}

#[cfg(not(target_os = "ios"))]
static JSON_PROCESSES: Lazy<Mutex<HashMap<String, JsonProcess>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// True when the exiting process still owns the session's registered handle.
///
/// JSON_PROCESSES is keyed by session id alone, so a restart (model switch,
/// /reset) that spawns a replacement before the old process's exit thread runs
/// leaves two children pointing at one key. Without this check the dying one
/// deletes the live one's entry and every send fails with "Process not found".
///
/// An absent entry counts as owned: kill_json_process removes the entry itself,
/// and the normal teardown after that must still run.
#[cfg(not(target_os = "ios"))]
fn owns_session_slot(session_id: &str, child_id: u32) -> bool {
    let processes = JSON_PROCESSES.lock();
    processes
        .get(session_id)
        .map_or(true, |p| p.child_id == child_id)
}

/// Sessions with a spawn under way, before the child is in JSON_PROCESSES.
#[cfg(not(target_os = "ios"))]
static JSON_SPAWNING: Lazy<Mutex<std::collections::HashSet<String>>> =
    Lazy::new(|| Mutex::new(std::collections::HashSet::new()));

/// Holds a session's place in JSON_SPAWNING until the spawn succeeds or fails.
#[cfg(not(target_os = "ios"))]
struct SpawnClaim(String);

#[cfg(not(target_os = "ios"))]
impl SpawnClaim {
    /// None when the session already has a live process or one is starting. A
    /// second process on the same conversation would leave the first running
    /// with nothing able to reach or stop it.
    fn take(session_id: &str) -> Option<Self> {
        let mut spawning = JSON_SPAWNING.lock();
        if json_process_alive(session_id) || !spawning.insert(session_id.to_string()) {
            return None;
        }
        Some(SpawnClaim(session_id.to_string()))
    }
}

#[cfg(not(target_os = "ios"))]
impl Drop for SpawnClaim {
    fn drop(&mut self) {
        JSON_SPAWNING.lock().remove(&self.0);
    }
}

/// Whether the session's registered process still exists. An exited one stays
/// registered while its last messages are saved, and mustn't block a restart.
#[cfg(not(target_os = "ios"))]
fn json_process_alive(session_id: &str) -> bool {
    JSON_PROCESSES
        .lock()
        .get(session_id)
        .is_some_and(|p| p.child_id != 0 && unsafe { libc::kill(p.child_id as i32, 0) } == 0)
}

/// Wait for a start someone else has under way: `spawn_json_process` returns at
/// once when it isn't the one starting the process.
#[cfg(not(target_os = "ios"))]
fn wait_until_running(session_id: &str) -> Result<(), String> {
    for _ in 0..100 {
        if json_process_alive(session_id) {
            return Ok(());
        }
        if !JSON_SPAWNING.lock().contains(session_id) && !json_process_alive(session_id) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    if json_process_alive(session_id) { Ok(()) } else { Err("The session didn't start".to_string()) }
}

/// Sessions with a live process, so a window that opens later (a pop-out, a
/// reload) knows what is already running instead of assuming nothing is.
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn list_running_sessions() -> Vec<String> {
    let json: Vec<String> = JSON_PROCESSES.lock().keys().cloned().collect();
    let mut ids: Vec<String> = json.into_iter().filter(|id| json_process_alive(id)).collect();
    ids.extend(PTY_SESSIONS.lock().keys().cloned());
    ids
}

/// Per-session count of completed turns (`result` lines seen on stdout), and
/// whether a turn is in flight. The interrupt fallback compares the count
/// before and after asking the CLI to stop, to tell a stopped turn from a
/// wedged process.
#[cfg(not(target_os = "ios"))]
#[derive(Default, Clone, Copy)]
struct TurnState {
    results: u64,
    busy: bool,
}

#[cfg(not(target_os = "ios"))]
static TURN_STATE: Lazy<Mutex<HashMap<String, TurnState>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

#[cfg(not(target_os = "ios"))]
fn set_busy(session_id: &str, busy: bool) {
    let was = std::mem::replace(&mut TURN_STATE.lock().entry(session_id.to_string()).or_default().busy, busy);
    if was != busy {
        publish("session-busy", serde_json::json!({ "session_id": session_id, "busy": busy }));
    }
}

/// Messages sent from mobile web while a turn was running, by session then
/// message uuid. The CLI queues them; they are persisted only once it reports
/// taking one in, so a cancelled message never lands in the history.
#[cfg(not(target_os = "ios"))]
static PENDING_DELIVERY: Lazy<Mutex<HashMap<String, HashMap<String, serde_json::Value>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Act on the CLI's report about a message we queued: persist it once taken
/// in, forget it once cancelled.
#[cfg(not(target_os = "ios"))]
fn settle_pending_delivery(session_id: &str, uuid: &str, state: &str) {
    kept::settle_queued(session_id, uuid, state);
    let msg = {
        let mut pending = PENDING_DELIVERY.lock();
        let Some(per_session) = pending.get_mut(session_id) else { return };
        if !matches!(state, "started" | "completed" | "cancelled") {
            return;
        }
        per_session.remove(uuid)
    };
    if let (Some(msg), true) = (msg, state != "cancelled") {
        append_session_message(session_id, msg);
        save_session_messages_to_db(session_id);
    }
}

/// How long the CLI gets to end a turn after a `control_request` interrupt
/// before we fall back to SIGINT.
#[cfg(not(target_os = "ios"))]
const INTERRUPT_GRACE: std::time::Duration = std::time::Duration::from_secs(10);

// Broadcast channels for JSON process output - used by WebSocket clients
#[cfg(not(target_os = "ios"))]
static JSON_BROADCASTERS: Lazy<Mutex<HashMap<String, broadcast::Sender<String>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

// Broadcast channel for session status changes (start/stop events)
// All connected WebSocket clients receive these notifications
#[cfg(not(target_os = "ios"))]
static STATUS_BROADCASTER: Lazy<broadcast::Sender<String>> =
    Lazy::new(|| broadcast::channel::<String>(64).0);

// Global AppHandle for web server to use
static APP_HANDLE: Lazy<Mutex<Option<AppHandle>>> = Lazy::new(|| Mutex::new(None));

// History menu submenu for dynamic updates
#[cfg(not(target_os = "ios"))]
static HISTORY_MENU: Lazy<Mutex<Option<Submenu<tauri::Wry>>>> = Lazy::new(|| Mutex::new(None));

// Web server port - determined at runtime with failover
static WEB_SERVER_PORT: Lazy<Mutex<Option<u16>>> = Lazy::new(|| Mutex::new(None));

// Shared database connection - initialized once, used everywhere
static DB_CONNECTION: Lazy<Mutex<Connection>> = Lazy::new(|| {
    let conn = Connection::open(get_db_path()).expect("Failed to open database");
    conn.busy_timeout(std::time::Duration::from_secs(5)).expect("Failed to set busy timeout");
    // Enable WAL mode for better concurrent read/write performance
    conn.execute_batch("PRAGMA journal_mode=WAL;").expect("Failed to enable WAL mode");
    Mutex::new(conn)
});

// Authentication: Active pairing requests (pairing_id -> code)
static PAIRING_REQUESTS: Lazy<Mutex<HashMap<String, PairingRequest>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

// Authentication: Paired devices (token -> device info)
static PAIRED_DEVICES: Lazy<Mutex<HashMap<String, PairedDevice>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

// MCP HTTP: Pending requests waiting for JS execution results
static MCP_HTTP_RESULTS: Lazy<Mutex<HashMap<String, Option<String>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

// Wrong-guess limits for the two sign-in endpoints that need no token. Both
// secrets are short, so without these they could simply be enumerated.
static PIN_GUESSES: Lazy<Mutex<GuessLimiter>> = Lazy::new(Default::default);
static PAIR_GUESSES: Lazy<Mutex<GuessLimiter>> = Lazy::new(Default::default);

const GUESS_WINDOW: std::time::Duration = std::time::Duration::from_secs(15 * 60);
const GUESSES_PER_ADDRESS: u32 = 5;
const GUESSES_OVERALL: u32 = 20;

/// Counts guesses per address and across all of them.
///
/// Everyone coming through haproxy shares one address: Docker hides the real
/// one from haproxy itself, so there is no forwarded address worth trusting.
/// That shared limit runs out well before the overall one, which leaves sign-in
/// from the local network working while strangers guess from outside.
#[derive(Default)]
struct GuessLimiter {
    by_address: HashMap<String, (u32, std::time::Instant)>,
    overall: Option<(u32, std::time::Instant)>,
}

impl GuessLimiter {
    /// Count a guess before it is checked, so parallel ones can't slip past.
    /// Err is how long until the next guess is allowed.
    fn begin(&mut self, address: &str, now: std::time::Instant) -> Result<(), std::time::Duration> {
        let left = |last: std::time::Instant| GUESS_WINDOW.saturating_sub(now.duration_since(last));
        self.by_address.retain(|_, (_, last)| !left(*last).is_zero());
        self.overall = self.overall.filter(|(_, last)| !left(*last).is_zero());

        let own = self.by_address.get(address).copied().unwrap_or((0, now));
        let all = self.overall.unwrap_or((0, now));
        if own.0 >= GUESSES_PER_ADDRESS {
            return Err(left(own.1));
        }
        if all.0 >= GUESSES_OVERALL {
            return Err(left(all.1));
        }
        self.by_address.insert(address.to_string(), (own.0 + 1, now));
        self.overall = Some((all.0 + 1, now));
        Ok(())
    }

    /// The guess was right: it doesn't count, and neither do that address's misses.
    fn succeeded(&mut self, address: &str) {
        if let Some((misses, _)) = self.by_address.remove(address) {
            if let Some((all, _)) = self.overall.as_mut() {
                *all = all.saturating_sub(misses);
            }
        }
    }
}

fn too_many_guesses(wait: std::time::Duration) -> axum::response::Response {
    (StatusCode::TOO_MANY_REQUESTS, Json(serde_json::json!({
        "error": "rate_limited",
        "message": format!("Too many attempts. Try again in {} minutes.", wait.as_secs() / 60 + 1)
    }))).into_response()
}

// Fires when a paired device is removed, so its open connections can close
static DEVICE_REMOVED: Lazy<tokio::sync::broadcast::Sender<()>> =
    Lazy::new(|| tokio::sync::broadcast::channel(16).0);

/// Resolves once `token` stops being accepted.
#[cfg(not(target_os = "ios"))]
async fn token_removed(token: String) {
    let mut removed = DEVICE_REMOVED.subscribe();
    while token_is_authorized(&token) {
        let _ = removed.recv().await;
    }
}

// How long a phone connection may stay open without signing in, and how many
// may be waiting to at once
#[cfg(not(target_os = "ios"))]
const MOBILE_AUTH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
#[cfg(not(target_os = "ios"))]
const MOBILE_MAX_WAITING: usize = 64;
#[cfg(not(target_os = "ios"))]
static MOBILE_WAITING: Lazy<Arc<tokio::sync::Semaphore>> =
    Lazy::new(|| Arc::new(tokio::sync::Semaphore::new(MOBILE_MAX_WAITING)));

// Token for same-machine tooling (the MCP bridge, scripts). Written to a 0600
// file at startup so local callers can authenticate without pairing.
//
// Deliberately NOT an "allow anything from 127.0.0.1" rule: the server sends
// permissive CORS, so trusting loopback would let any web page the user visits
// POST to http://127.0.0.1:<port>/api/mcp/execute and run JS in the webview.
// A file the browser cannot read is the thing that makes local callers local.
static LOCAL_TOKEN: Lazy<String> = Lazy::new(load_or_create_local_token);

// Mobile WebSocket: Channel for sending messages to mobile clients
// Each mobile client gets a sender that the server can use to push messages
#[cfg(not(target_os = "ios"))]
type MobileSender = tokio::sync::mpsc::UnboundedSender<String>;
#[cfg(not(target_os = "ios"))]
static MOBILE_CLIENTS: Lazy<Mutex<HashMap<String, MobileClient>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

// Backend-side message tracking: keeps all messages per session in memory
// so they can be persisted to DB independently of the desktop frontend.
// This ensures messages sent from mobile are never lost even if the desktop
// doesn't have the session tab open.
#[cfg(not(target_os = "ios"))]
static SESSION_MESSAGES: Lazy<Mutex<HashMap<String, Vec<serde_json::Value>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

// Track which sessions have been loaded from DB into SESSION_MESSAGES
#[cfg(not(target_os = "ios"))]
static SESSION_MESSAGES_LOADED: Lazy<Mutex<std::collections::HashSet<String>>> =
    Lazy::new(|| Mutex::new(std::collections::HashSet::new()));

// How many of a session's SESSION_MESSAGES are already in the DB. Held for the
// whole of any history write, so writes can't interleave.
#[cfg(not(target_os = "ios"))]
static SESSION_MESSAGES_SAVED: Lazy<Mutex<HashMap<String, usize>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

// Sessions whose SESSION_MESSAGES have grown since the last DB write
#[cfg(not(target_os = "ios"))]
static SESSION_MESSAGES_DIRTY: Lazy<Mutex<std::collections::HashSet<String>>> =
    Lazy::new(|| Mutex::new(std::collections::HashSet::new()));

/// A signed-in phone. Anything in MOBILE_CLIENTS receives broadcasts, so a
/// connection must only be added after its token has been checked.
#[cfg(not(target_os = "ios"))]
struct MobileClient {
    sender: MobileSender,
    subscribed_sessions: std::collections::HashSet<String>,
}

/// Broadcast a session event to all connected WebSocket clients
#[cfg(not(target_os = "ios"))]
fn broadcast_session_event(event_type: &str, data: serde_json::Value) {
    let msg = serde_json::json!({
        "type": event_type,
        "data": data
    }).to_string();
    let _ = STATUS_BROADCASTER.send(msg);
}

/// Broadcast a session status change (started/stopped)
#[cfg(not(target_os = "ios"))]
fn broadcast_session_status(session_id: &str, running: bool) {
    broadcast_session_event("session_status", serde_json::json!({
        "session_id": session_id,
        "running": running
    }));

    // Broadcast to ALL mobile clients so the session list status updates too
    let msg = serde_json::json!({
        "type": "session_status",
        "sessionId": session_id,
        "status": {
            "running": running
        }
    }).to_string();
    broadcast_to_mobile_clients(&msg);
}

/// Broadcast processing state change (thinking started/stopped)
#[cfg(not(target_os = "ios"))]
fn broadcast_processing_status(session_id: &str, processing: bool) {
    broadcast_session_event("processing_status", serde_json::json!({
        "session_id": session_id,
        "processing": processing
    }));

    // Broadcast to ALL mobile clients so the session list status updates too
    let msg = serde_json::json!({
        "type": "session_status",
        "sessionId": session_id,
        "status": {
            "isProcessing": processing
        }
    }).to_string();
    broadcast_to_mobile_clients(&msg);
}

/// What a phone is told about a session. An explicit list, so a new SessionData
/// field stays on this Mac until someone decides otherwise. The launch command,
/// environment variables and Claude session id are left out on purpose.
fn phone_session(s: &SessionData) -> serde_json::Value {
    serde_json::json!({
        "id": s.id,
        "name": s.name,
        "created_at": s.created_at,
        "agent_type": s.agent_type,
        "working_dir": s.working_dir,
        "sort_order": s.sort_order,
        "folder_id": s.folder_id,
        "ai_title": s.ai_title,
    })
}

fn phone_session_with_status(s: &SessionData, running: bool) -> serde_json::Value {
    let mut record = phone_session(s);
    record["running"] = running.into();
    record
}

/// Broadcast that a session was created
#[cfg(not(target_os = "ios"))]
fn broadcast_session_created(session: &SessionData) {
    let session = phone_session(session);
    broadcast_session_event("session_created", session.clone());

    // Also broadcast to all mobile clients
    let msg = serde_json::json!({
        "type": "session_created",
        "session": session
    }).to_string();
    broadcast_to_mobile_clients(&msg);
}

/// Broadcast that a session was deleted
#[cfg(not(target_os = "ios"))]
fn broadcast_session_deleted(session_id: &str) {
    broadcast_session_event("session_deleted", serde_json::json!({
        "session_id": session_id
    }));

    // Also broadcast to all mobile clients
    let msg = serde_json::json!({
        "type": "session_deleted",
        "sessionId": session_id
    }).to_string();
    broadcast_to_mobile_clients(&msg);
}

/// Broadcast that a session was updated
#[cfg(not(target_os = "ios"))]
fn broadcast_session_updated(session: &SessionData) {
    let session = phone_session(session);
    broadcast_session_event("session_updated", session.clone());

    // Also broadcast to all mobile clients
    let msg = serde_json::json!({
        "type": "session_updated",
        "session": session
    }).to_string();
    broadcast_to_mobile_clients(&msg);
}

/// Send a message to all mobile clients
#[cfg(not(target_os = "ios"))]
fn broadcast_to_mobile_clients(msg: &str) {
    let clients = MOBILE_CLIENTS.lock();
    for client in clients.values() {
        let _ = client.sender.send(msg.to_string());
    }
}

/// Send a message to mobile clients subscribed to a specific session
#[cfg(not(target_os = "ios"))]
fn broadcast_to_session_subscribers(session_id: &str, msg: &str) {
    let clients = MOBILE_CLIENTS.lock();
    for client in clients.values() {
        if client.subscribed_sessions.contains(session_id) {
            let _ = client.sender.send(msg.to_string());
        }
    }
}

/// Load session messages from DB into the in-memory SESSION_MESSAGES buffer,
/// once per session. Returns when they are there, whoever loaded them: a caller
/// told "loaded" too early would take the history to be empty.
///
/// SESSION_MESSAGES_LOADED only changes while SESSION_MESSAGES is held.
#[cfg(not(target_os = "ios"))]
fn ensure_session_messages_loaded(session_id: &str) {
    static LOADING: Lazy<Mutex<HashMap<String, Arc<Mutex<()>>>>> = Lazy::new(|| Mutex::new(HashMap::new()));
    if SESSION_MESSAGES_LOADED.lock().contains(session_id) {
        return;
    }
    let gate = LOADING.lock().entry(session_id.to_string()).or_default().clone();
    let _loading = gate.lock();
    if SESSION_MESSAGES_LOADED.lock().contains(session_id) {
        return;
    }
    let db_messages = match load_terminal_buffer(session_id.to_string()) {
        Ok(Some(buffer)) => parse_buffer_to_messages(&buffer),
        _ => Vec::new(),
    };
    let mut saved = SESSION_MESSAGES_SAVED.lock();
    let mut messages = SESSION_MESSAGES.lock();
    // The whole buffer may have been stored and set meanwhile
    if SESSION_MESSAGES_LOADED.lock().insert(session_id.to_string()) && !db_messages.is_empty() {
        saved.insert(session_id.to_string(), db_messages.len());
        messages.insert(session_id.to_string(), db_messages);
    }
}

/// Parse a buffer string (JSON array or NDJSON) into a Vec of messages
#[cfg(not(target_os = "ios"))]
fn parse_buffer_to_messages(buffer: &str) -> Vec<serde_json::Value> {
    // Try JSON array first (desktop format)
    if let Ok(messages) = serde_json::from_str::<Vec<serde_json::Value>>(buffer) {
        return messages;
    }

    // Fall back to NDJSON
    let mut messages = Vec::new();
    for line in buffer.lines() {
        if line.trim().is_empty() {
            continue;
        }
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(line) {
            messages.push(json);
        }
    }
    messages
}

/// Append a message to the in-memory SESSION_MESSAGES buffer for a session.
/// Ensures DB history is loaded first so we have the complete picture.
#[cfg(not(target_os = "ios"))]
fn append_session_message(session_id: &str, message: serde_json::Value) {
    append_session_message_from(session_id, message, None);
}

/// `source` is the output line the message came from. It is noted under the
/// same lock as the message, so a save never covers one without the other.
#[cfg(not(target_os = "ios"))]
fn append_session_message_from(session_id: &str, message: serde_json::Value, source: Option<&kept::Source>) {
    loop {
        ensure_session_messages_loaded(session_id);
        let mut messages = SESSION_MESSAGES.lock();
        // Cleared again in between
        if !SESSION_MESSAGES_LOADED.lock().contains(session_id) {
            continue;
        }
        client_api::appended(session_id, &message);
        messages.entry(session_id.to_string()).or_default().push(message);
        if let Some(source) = source {
            kept::note_handled(session_id, source);
        }
        break;
    }
    SESSION_MESSAGES_DIRTY.lock().insert(session_id.to_string());
}

/// Write the messages added since the last save to the DB, as one more row in
/// `history_chunks`.
///
/// Appends, never rewrites: this used to store the whole history again each
/// time, every 30s and at every turn end, which on a long session meant
/// hundreds of MB of buffers per save. macOS doesn't hand freed blocks that
/// size back, and overlapping saves stacked up, so the app's memory climbed
/// until the machine ran out.
#[cfg(not(target_os = "ios"))]
fn persist_session_messages(session_id: &str) {
    let mut saved = SESSION_MESSAGES_SAVED.lock();
    // Clear first: an append that lands mid-write re-marks the session
    SESSION_MESSAGES_DIRTY.lock().remove(session_id);
    let already = saved.get(session_id).copied().unwrap_or(0);
    let (added, handled) = {
        let messages = SESSION_MESSAGES.lock();
        let added = match messages.get(session_id) {
            Some(m) if m.len() > already => m[already..].to_vec(),
            _ => Vec::new(),
        };
        (added, kept::handled(session_id))
    };
    if added.is_empty() && handled.is_empty() {
        return;
    }
    let result = {
        let mut conn = DB_CONNECTION.lock();
        conn.transaction().map_err(|e| e.to_string()).and_then(|tx| {
            if !added.is_empty() {
                append_history_chunk(&tx, session_id, &added)?;
            }
            kept::save_progress(&tx, &handled)?;
            tx.commit().map_err(|e| e.to_string())
        })
    };
    match result {
        Ok(()) => {
            kept::saved(&handled);
            saved.insert(session_id.to_string(), already + added.len());
        }
        Err(e) => {
            eprintln!("[history] saving {}: {}", session_id, e);
            SESSION_MESSAGES_DIRTY.lock().insert(session_id.to_string());
        }
    }
}

/// Add one chunk: the messages as gzipped JSON lines.
fn append_history_chunk(conn: &Connection, session_id: &str, messages: &[serde_json::Value]) -> Result<(), String> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    for message in messages {
        writeln!(encoder, "{}", message).map_err(|e| format!("Failed to compress history: {}", e))?;
    }
    let data = encoder.finish().map_err(|e| format!("Failed to finish compression: {}", e))?;
    conn.execute(
        "INSERT INTO history_chunks (session_id, data) VALUES (?1, ?2)",
        params![session_id, data],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// The chunks saved after a session's buffer row, as JSON lines in order.
fn load_history_chunks(conn: &Connection, session_id: &str) -> Result<String, String> {
    let mut stmt = conn
        .prepare("SELECT data FROM history_chunks WHERE session_id = ?1 ORDER BY id")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query([session_id]).map_err(|e| e.to_string())?;
    let mut lines = String::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let data: Vec<u8> = row.get(0).map_err(|e| e.to_string())?;
        GzDecoder::new(&data[..])
            .read_to_string(&mut lines)
            .map_err(|e| format!("Failed to decompress history: {}", e))?;
    }
    Ok(lines)
}

/// A buffer row (JSON array or JSON lines) plus the JSON lines saved after it.
fn join_history(base: Option<String>, lines: String) -> Option<String> {
    if lines.is_empty() {
        return base;
    }
    let mut text = base.unwrap_or_default();
    text.truncate(text.trim_end().len());
    if text.starts_with('[') && text.ends_with(']') {
        // Keep it one JSON array, the form the frontend parses without recovery
        text.pop();
        for line in lines.lines() {
            if text.len() > 1 {
                text.push(',');
            }
            text.push_str(line);
        }
        text.push(']');
    } else {
        if !text.is_empty() {
            text.push('\n');
        } else {
            return join_history(Some("[]".to_string()), lines);
        }
        text.push_str(&lines);
    }
    Some(text)
}

/// Save the in-memory SESSION_MESSAGES buffer for a session to the database.
#[cfg(not(target_os = "ios"))]
fn save_session_messages_to_db(session_id: &str) {
    persist_session_messages(session_id);

    // End-of-turn: re-scan this session's JSONL file(s) and ingest any new
    // bytes into the search index. Idempotent (resumes from last_offset).
    // The JSONL is the canonical source — has user messages, real timestamps,
    // attachments, parentUuid chains. Stream-json on stdout is missing all of
    // those, which is why we don't tap it directly.
    search::ingest_session_files(session_id);

    // The CLI sometimes finishes flushing the final assistant line *after*
    // emitting the result message that brought us here, so the immediate
    // scan above can miss it. A brief delayed retry catches that case.
    // ingest_session_files is cheap when nothing has changed.
    let sid = session_id.to_string();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1500));
        search::ingest_session_files(&sid);
    });
}

/// Get session history for mobile clients (returns JSON messages parsed from buffer)
/// Prefers the on-disk JSONL when we have a claude_session_id (each line
/// carries `uuid` so search-hit jump-to-message works on mobile too); falls
/// back to the in-memory SESSION_MESSAGES buffer for sessions without a
/// JSONL on disk.
#[cfg(not(target_os = "ios"))]
fn get_session_history(session_id: &str) -> Option<Vec<serde_json::Value>> {
    let session_meta: Option<(Option<String>, String)> = {
        let conn = DB_CONNECTION.lock();
        conn.query_row(
            "SELECT claude_session_id, working_dir FROM sessions WHERE id = ?1",
            [session_id],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, String>(1)?)),
        )
        .ok()
    };
    if let Some((Some(claude_id), working_dir)) = session_meta {
        if let Ok(history) = load_claude_session_history(claude_id, working_dir) {
            if !history.is_empty() {
                return Some(history);
            }
        }
    }

    ensure_session_messages_loaded(session_id);
    let messages = SESSION_MESSAGES.lock();
    match messages.get(session_id) {
        Some(msgs) if !msgs.is_empty() => Some(msgs.clone()),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PairingRequest {
    code: String,
    created_at: chrono::DateTime<chrono::Utc>,
    device_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PairedDevice {
    id: String,
    name: String,
    paired_at: String,
    last_seen: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PtyOutput {
    session_id: String,
    data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct WindowState {
    /// Geometry is in logical pixels. False in files written before this field,
    /// which hold physical pixels and doubled the window on a Retina screen.
    #[serde(default)]
    logical: bool,
    width: Option<u32>,
    height: Option<u32>,
    x: Option<i32>,
    y: Option<i32>,
    sidebar_width: Option<u32>,
    /// Session selected when the app last quit, reselected on launch.
    #[serde(default)]
    active_session_id: Option<String>,
    /// The working set: sessions that had a grid card (or were running) at
    /// quit. Restored as grid cards on launch - the processes are not
    /// restarted, only re-opened.
    #[serde(default)]
    open_session_ids: Vec<String>,
    /// Sessions popped out into their own windows at quit, with where each
    /// window sat. Reopened on launch so a multi-monitor layout survives.
    #[serde(default)]
    popouts: Vec<PopoutState>,
    /// The PR Reviews window: where it sat, and whether it was open at quit.
    #[serde(default)]
    pr_window: Option<PopoutState>,
    #[serde(default)]
    pr_window_open: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PopoutState {
    session_id: String,
    x: Option<i32>,
    y: Option<i32>,
    width: Option<u32>,
    height: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AppSettings {
    font_size: u32,
    font_family: String,
    theme: String,
    default_working_dir: String,
    default_agent_type: String,
    notifications_enabled: bool,
    #[serde(default = "default_true")]
    bell_notifications_enabled: bool,
    #[serde(default = "default_true")]
    bounce_dock_on_bell: bool,
    #[serde(default)]
    read_aloud_enabled: bool,
    #[serde(default = "default_renderer")]
    renderer: String,
    #[serde(default)]
    remote_pin: Option<String>,
    /// Shared secret the Teams webhook must send as X-Webhook-Secret. Kept here
    /// rather than in the environment because a GUI-launched app sees no shell
    /// environment. Unset means the webhook is closed.
    #[serde(default)]
    webhook_secret: Option<String>,
    #[serde(default = "default_true")]
    show_active_sessions_group: bool,
    /// Write a one-line subtitle for each chat session with Haiku after a
    /// turn ends (a short `claude -p` call on the user's own login).
    #[serde(default = "default_true")]
    ai_titles_enabled: bool,
    /// Launch chat sessions with --prompt-suggestions: after each turn the CLI
    /// predicts the next prompt, offered as a Tab-to-accept placeholder.
    #[serde(default = "default_true")]
    prompt_suggestions_enabled: bool,
    /// Start chat sessions through the keeper, so they keep running while the
    /// app restarts or updates (see keeper.rs)
    #[serde(default = "default_true")]
    keep_sessions_enabled: bool,
    /// Compact an idle chat session just before its 1h prompt cache lapses,
    /// when its context is at least `idle_compact_min_tokens`. Read by the
    /// backend's cache sweeper (`sweep_caches`).
    #[serde(default = "default_true")]
    idle_compact_enabled: bool,
    #[serde(default = "default_idle_compact_min_tokens")]
    idle_compact_min_tokens: u64,
    /// Show all active sessions as a card grid instead of one at a time
    #[serde(default)]
    grid_view: bool,
    #[serde(default = "default_model_default")]
    default_model: Option<String>,
    /// Model for sessions the app launches on its own - the Teams webhook and
    /// scheduled jobs. Empty/None falls back to `default_model`, so these stop
    /// silently running on whatever the CLI defaults to.
    #[serde(default)]
    webhook_model: Option<String>,
    /// Power Automate "When an HTTP request is received" URL that posts a
    /// threaded reply back into the originating Teams channel. Held here rather
    /// than handed to the session because the URL carries its own SAS token in
    /// the query string — putting it in a prompt would persist it to the message
    /// DB. Unset means sessions research silently and never reply.
    #[serde(default)]
    teams_reply_url: Option<String>,
    #[serde(default)]
    claude_config_dir: Option<String>,
    /// Claude home directories to scan for JSONL search indexing. The
    /// CLI writes per-account history under <home>/projects/. Defaults
    /// to just ["~/.claude"]. Add e.g. "~/.claude-work" for additional
    /// accounts.
    #[serde(default = "default_claude_search_dirs")]
    claude_search_dirs: Vec<String>,
}

fn default_claude_search_dirs() -> Vec<String> {
    vec!["~/.claude".to_string()]
}

fn default_renderer() -> String {
    "webgl".to_string()
}

fn default_idle_compact_min_tokens() -> u64 {
    150_000
}

fn default_true() -> bool {
    true
}

fn default_model_default() -> Option<String> {
    Some("claude-opus-5-6".to_string())
}

/// Launch command for sessions the app starts on its own (Teams webhook,
/// scheduled jobs). These used to hardcode a bare `claude ...` with no
/// `--model`, so they silently ran on the CLI's default while every session
/// created in the UI honoured the app's default model.
///
/// Resolution: `webhook_model` if set, else `default_model`, else no flag
/// (CLI default). The quoting matches what the frontend writes, so the model
/// switcher's regex still reads and rewrites these commands.
#[cfg(not(target_os = "ios"))]
fn self_launched_claude_command() -> String {
    let settings = load_app_settings().unwrap_or_default();
    let model = settings
        .webhook_model
        .filter(|m| !m.trim().is_empty())
        .or(settings.default_model);
    claude_json_command(model)
}

/// Launch command on the app's default model, ignoring `webhook_model`: for
/// sessions the app starts but the user works in like any other (PR reviews).
#[cfg(not(target_os = "ios"))]
fn default_model_claude_command() -> String {
    claude_json_command(load_app_settings().unwrap_or_default().default_model)
}

#[cfg(not(target_os = "ios"))]
fn claude_json_command(model: Option<String>) -> String {
    let model_flag = model
        .filter(|m| !m.trim().is_empty() && !m.trim().eq_ignore_ascii_case("default"))
        .map(|m| format!("--model '{}' ", m.trim()))
        .unwrap_or_default();
    format!(
        "claude {}--print --verbose --input-format stream-json --output-format stream-json --dangerously-skip-permissions",
        model_flag
    )
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            font_size: 13,
            font_family: "Menlo, Monaco, 'Courier New', monospace".to_string(),
            theme: "dark".to_string(),
            default_working_dir: "~/dev/pplsi".to_string(),
            default_agent_type: "claude".to_string(),
            notifications_enabled: true,
            bell_notifications_enabled: true,
            bounce_dock_on_bell: true,
            read_aloud_enabled: false,
            renderer: "webgl".to_string(),
            remote_pin: None,
            webhook_secret: None,
            show_active_sessions_group: true,
            ai_titles_enabled: true,
            prompt_suggestions_enabled: true,
            keep_sessions_enabled: true,
            idle_compact_enabled: true,
            idle_compact_min_tokens: default_idle_compact_min_tokens(),
            grid_view: false,
            default_model: default_model_default(),
            webhook_model: None,
            teams_reply_url: None,
            claude_config_dir: None,
            claude_search_dirs: default_claude_search_dirs(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SessionData {
    id: String,
    name: String,
    agent_type: String,
    command: String,
    working_dir: String,
    created_at: String,
    claude_session_id: Option<String>,
    sort_order: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    folder_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    env_vars: Option<String>,
    /// Context size on the last top-level assistant turn. Persisted so the
    /// sidebar can tell a 600k session from a 60k one without opening it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context_tokens: Option<i64>,
    /// When the prompt cache for this session goes cold (RFC3339).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cache_expires_at: Option<String>,
    /// Which TTL the CLI actually asked for, 300 or 3600. Read from the usage
    /// object rather than assumed - it varies per session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cache_ttl_secs: Option<i64>,
    /// Keep the prompt cache warm until this instant (RFC3339). Deliberately an
    /// expiry rather than a boolean: an open-ended toggle left on overnight
    /// costs more than the cold resume it avoids, so arming is time-bounded and
    /// disarms itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    keepalive_until: Option<String>,
    /// Short Haiku-written summary of what the session is working on, shown
    /// under the name. Regenerated as the conversation moves on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ai_title: Option<String>,
    /// Set aside in the desktop's "Later" bar: JSON `{at, due?, note?}`, owned
    /// by the frontend (src/later.ts). None when the session isn't set aside.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    later: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct FolderData {
    id: String,
    name: String,
    sort_order: i32,
    collapsed: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct ScheduledJob {
    id: String,
    name: String,
    cron_expr: String,
    prompt: String,
    enabled: bool,
    last_run_at: Option<String>,
    next_run_at: String,
    created_at: String,
}

/// Claude JSON message content item (text, tool_use, tool_result, image)
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ClaudeContentItem {
    #[serde(rename = "type")]
    content_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_use_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_error: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<serde_json::Value>,
}

/// Per-TTL split of the cache write, as the CLI reports it. The flat
/// `cache_creation_input_tokens` is the sum and says nothing about how long the
/// entry lives; this nested object is the only place the TTL is stated, so it
/// has to be declared explicitly or serde drops it on the floor.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct CacheCreationDetail {
    #[serde(skip_serializing_if = "Option::is_none")]
    ephemeral_5m_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ephemeral_1h_input_tokens: Option<u64>,
}

/// Claude JSON message usage stats
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct ClaudeUsage {
    #[serde(skip_serializing_if = "Option::is_none")]
    input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_creation_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_read_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_creation: Option<CacheCreationDetail>,
}

/// Message content: blocks, or a plain string on messages the CLI writes
/// itself, e.g. the summary after a compaction. A line that doesn't parse goes
/// to the frontend by a separate event that isn't ordered with this one, and a
/// summary arriving after its turn's `result` left the session "working" forever.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum ClaudeMessageContent {
    Text(String),
    Blocks(Vec<ClaudeContentItem>),
}

/// Claude JSON message inner message structure
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ClaudeMessageInner {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    message_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    /// Model that produced this turn. The frontend uses it to confirm which
    /// model a session is really on - a --resume start emits no init message,
    /// so this is the only authoritative signal. Unlisted fields are dropped
    /// when this struct is re-serialized to the frontend, so it must be here.
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<ClaudeMessageContent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stop_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    usage: Option<ClaudeUsage>,
}

/// Claude JSON message - the outer envelope
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ClaudeJsonMessage {
    #[serde(rename = "type")]
    msg_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    subtype: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    // JSONL line uuid — preserved on round-trip so the frontend can
    // attach it as data-uuid and scroll-to-message from a search hit.
    #[serde(skip_serializing_if = "Option::is_none")]
    uuid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "parentUuid")]
    parent_uuid: Option<String>,
    // Set on messages emitted from inside a subagent (Task tool) — used by the
    // frontend to exclude subagent context from the context indicator.
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_tool_use_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<ClaudeMessageInner>,
    // When this line was read off the stream, epoch millis. stream-json carries
    // no timestamp of its own (the JSONL does, but its uuids only partly match
    // what the stream emits), so the arrival time is stamped here - the one
    // choke point feeding the live frontend, the in-memory buffer and the DB.
    #[serde(skip_serializing_if = "Option::is_none")]
    received_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_error: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_api_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_cost_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_output_tokens: Option<u64>,
    // system/api_retry fields: the CLI is retrying a failed API call (429,
    // 529 overloaded, dropped connection). Without these a stalled turn just
    // looks like a long "thinking".
    #[serde(skip_serializing_if = "Option::is_none")]
    attempt: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_retries: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_delay_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<serde_json::Value>,
    // Init message fields
    #[serde(skip_serializing_if = "Option::is_none")]
    cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    claude_code_version: Option<String>,
    #[serde(rename = "permissionMode", skip_serializing_if = "Option::is_none")]
    permission_mode: Option<String>,
    // Result message fields
    #[serde(skip_serializing_if = "Option::is_none")]
    num_turns: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    usage: Option<ClaudeUsage>,
    // Per-model usage from result events (cumulative within a process run).
    // Kept as raw JSON so new CLI fields pass through untouched.
    #[serde(rename = "modelUsage", skip_serializing_if = "Option::is_none")]
    model_usage: Option<serde_json::Value>,
    // Status/compaction fields
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    compact_metadata: Option<serde_json::Value>,
    #[serde(rename = "isSynthetic", skip_serializing_if = "Option::is_none")]
    is_synthetic: Option<bool>,
}

/// Parse a raw JSON line from Claude, handling escape codes
/// Lines the CLI writes about stdin traffic rather than the conversation,
/// as (frontend event, payload):
/// - `control_response`: the answer to a control request we sent
/// - `prompt_suggestion`: the CLI's guess at the next prompt (--prompt-suggestions)
/// - `command_lifecycle`: a user message we sent is queued / started /
///   completed, keyed by the uuid we sent it with. "started" mid-turn means
///   it was folded in at a tool-call boundary.
/// - the `isReplay` echo of a user message (--replay-user-messages): it
///   duplicates what the frontend already showed and saved where it was typed.
///   Passed on as a message it would render a second bubble.
fn stream_protocol_event(line: &str) -> Option<(&'static str, serde_json::Value)> {
    let json_str = &line[line.find('{')?..];
    // Cheap prefilter: most lines are none of these
    if !(json_str.contains("\"control_response\"")
        || json_str.contains("\"command_lifecycle\"")
        || json_str.contains("\"prompt_suggestion\"")
        || json_str.contains("\"isReplay\":true"))
    {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(json_str).ok()?;
    match v.get("type")?.as_str()? {
        "control_response" => Some(("json-control-response", serde_json::json!({ "response": v.get("response") }))),
        "command_lifecycle" => Some(("json-command-lifecycle", serde_json::json!({
            "command_uuid": v.get("command_uuid"),
            "state": v.get("state"),
        }))),
        "prompt_suggestion" => Some(("json-prompt-suggestion", serde_json::json!({ "suggestion": v.get("suggestion") }))),
        "user" if v.get("isReplay").and_then(|r| r.as_bool()) == Some(true) => {
            Some(("json-user-replayed", serde_json::json!({ "uuid": v.get("uuid") })))
        }
        _ => None,
    }
}

fn parse_claude_json(line: &str) -> Option<ClaudeJsonMessage> {
    // Strip iTerm2 shell integration escape codes that may prefix the JSON
    // These look like: ]1337;RemoteHost=...]1337;CurrentDir=...{"type":...}
    let json_str = if let Some(json_start) = line.find('{') {
        &line[json_start..]
    } else {
        line
    };

    serde_json::from_str(json_str).ok()
}

/// Get the app data directory name based on build type
/// In debug builds, use "agent-hub-dev" to separate data from production
fn get_app_data_dir_name() -> &'static str {
    if cfg!(debug_assertions) {
        "agent-hub-dev"
    } else {
        "agent-hub"
    }
}

fn get_db_path() -> PathBuf {
    let data_dir = dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(get_app_data_dir_name());
    std::fs::create_dir_all(&data_dir).ok();
    data_dir.join("sessions.db")
}

const HISTORY_CHUNKS_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS history_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        data BLOB NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_history_chunks_session ON history_chunks(session_id, id);";

/// Run database migrations once at startup using the shared connection.
/// Must be called before any other DB operations.
fn run_db_migrations() {
    let conn = DB_CONNECTION.lock();
    conn.execute(
        "CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            agent_type TEXT NOT NULL,
            command TEXT NOT NULL,
            working_dir TEXT NOT NULL,
            created_at TEXT NOT NULL,
            claude_session_id TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0
        )",
        [],
    ).expect("Failed to create sessions table");

    // Migration: Add sort_order column if it doesn't exist
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0", []);

    // Migration: cache state, so the session list can show how big a session is
    // and whether its prompt cache is still warm without opening it. Recorded
    // from each top-level assistant turn's usage.
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN context_tokens INTEGER", []);
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN cache_expires_at TEXT", []);
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN cache_ttl_secs INTEGER", []);
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN keepalive_until TEXT", []);

    // Migration: Haiku-written session subtitle
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN ai_title TEXT", []);

    // Migration: session set aside in the "Later" bar (JSON)
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN later TEXT", []);

    // Migration: Add running_pid column to track process PIDs across restarts
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN running_pid INTEGER", []);

    // Migration: Add folder_id column for folder/group support
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN folder_id TEXT", []);

    // Migration: Add env_vars column for per-session environment variables (JSON string)
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN env_vars TEXT", []);

    // Create folders table for session organization
    conn.execute(
        "CREATE TABLE IF NOT EXISTS folders (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            collapsed INTEGER NOT NULL DEFAULT 0
        )",
        [],
    ).expect("Failed to create folders table");

    // Create terminal_buffers table for scrollback persistence
    // Stores compressed (gzip + base64) terminal buffer content
    conn.execute(
        "CREATE TABLE IF NOT EXISTS terminal_buffers (
            session_id TEXT PRIMARY KEY,
            buffer_data TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        )",
        [],
    ).expect("Failed to create terminal_buffers table");

    // Chat history saved since the session's terminal_buffers row, in order
    conn.execute_batch(HISTORY_CHUNKS_SCHEMA).expect("Failed to create history_chunks table");

    #[cfg(not(target_os = "ios"))]
    conn.execute_batch(kept::SCHEMA).expect("Failed to create kept_runs table");

    // Create paired_devices table for remote access authentication
    conn.execute(
        "CREATE TABLE IF NOT EXISTS paired_devices (
            token TEXT PRIMARY KEY,
            id TEXT NOT NULL,
            name TEXT NOT NULL,
            paired_at TEXT NOT NULL,
            last_seen TEXT NOT NULL
        )",
        [],
    ).expect("Failed to create paired_devices table");
    #[cfg(not(target_os = "ios"))]
    push::migrate(&conn);

    // Create recently_closed table for undo close functionality
    conn.execute(
        "CREATE TABLE IF NOT EXISTS recently_closed (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            agent_type TEXT NOT NULL,
            command TEXT NOT NULL,
            working_dir TEXT NOT NULL,
            claude_session_id TEXT,
            closed_at TEXT NOT NULL
        )",
        [],
    ).expect("Failed to create recently_closed table");

    // Create scheduled_jobs table for cron-based prompt scheduling
    conn.execute(
        "CREATE TABLE IF NOT EXISTS scheduled_jobs (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            cron_expr TEXT NOT NULL,
            prompt TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            last_run_at TEXT,
            next_run_at TEXT NOT NULL,
            created_at TEXT NOT NULL
        )",
        [],
    ).expect("Failed to create scheduled_jobs table");

    // Search: schema-versioned migrations for message_index + session_files +
    // FTS. Drops/recreates if SCHEMA_VERSION has changed.
    search::run_search_migrations(&conn);

    #[cfg(not(target_os = "ios"))]
    pr_review::run_migrations(&conn);
}

// Load paired devices from database into memory
fn load_paired_devices() {
    let loaded: Vec<(String, PairedDevice)> = {
        let conn = DB_CONNECTION.lock();
        let mut stmt = match conn.prepare("SELECT token, id, name, paired_at, last_seen FROM paired_devices") {
            Ok(s) => s,
            Err(_) => return,
        };
        let result: Vec<(String, PairedDevice)> = match stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                PairedDevice {
                    id: row.get(1)?,
                    name: row.get(2)?,
                    paired_at: row.get(3)?,
                    last_seen: row.get(4)?,
                },
            ))
        }) {
            Ok(rows) => rows.flatten().collect(),
            Err(_) => return,
        };
        result
    };
    let mut devices = PAIRED_DEVICES.lock();
    for (token, device) in loaded {
        devices.insert(token, device);
    }
}

// Save a paired device to database
fn save_paired_device(token: &str, device: &PairedDevice) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute(
        "INSERT OR REPLACE INTO paired_devices (token, id, name, paired_at, last_seen) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![token, device.id, device.name, device.paired_at, device.last_seen],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

// Delete a paired device from database
fn delete_paired_device_db(token: &str) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute("DELETE FROM paired_devices WHERE token = ?1", params![token])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Phones and browsers that can sign in, newest first. Never includes tokens.
#[tauri::command]
fn list_paired_devices() -> Vec<PairedDevice> {
    let mut devices: Vec<_> = PAIRED_DEVICES.lock().values().cloned().collect();
    devices.sort_by(|a, b| b.paired_at.cmp(&a.paired_at));
    devices
}

/// Stop accepting a device and close whatever connections it has open.
#[tauri::command]
fn remove_paired_device(id: String) -> Result<(), String> {
    let token = PAIRED_DEVICES.lock().iter()
        .find(|(_, d)| d.id == id)
        .map(|(token, _)| token.clone())
        .ok_or("Device not found")?;
    delete_paired_device_db(&token)?;
    PAIRED_DEVICES.lock().remove(&token);
    let _ = DEVICE_REMOVED.send(());
    Ok(())
}

fn load_scheduled_jobs() -> Result<Vec<ScheduledJob>, String> {
    let conn = DB_CONNECTION.lock();
    let mut stmt = conn.prepare(
        "SELECT id, name, cron_expr, prompt, enabled, last_run_at, next_run_at, created_at FROM scheduled_jobs ORDER BY created_at ASC"
    ).map_err(|e| e.to_string())?;
    let jobs = stmt.query_map([], |row| {
        Ok(ScheduledJob {
            id: row.get(0)?,
            name: row.get(1)?,
            cron_expr: row.get(2)?,
            prompt: row.get(3)?,
            enabled: row.get::<_, i64>(4)? != 0,
            last_run_at: row.get(5)?,
            next_run_at: row.get(6)?,
            created_at: row.get(7)?,
        })
    }).map_err(|e| e.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| e.to_string())?;
    Ok(jobs)
}

fn save_scheduled_job(job: &ScheduledJob) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute(
        "INSERT OR REPLACE INTO scheduled_jobs (id, name, cron_expr, prompt, enabled, last_run_at, next_run_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        rusqlite::params![job.id, job.name, job.cron_expr, job.prompt, job.enabled as i64, job.last_run_at, job.next_run_at, job.created_at],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

/// Save/clear the running PID for a session
#[cfg(not(target_os = "ios"))]
fn save_session_pid(session_id: &str, pid: Option<u32>) {
    let conn = DB_CONNECTION.lock();
    let _ = conn.execute(
        "UPDATE sessions SET running_pid = ?1 WHERE id = ?2",
        params![pid.map(|p| p as i64), session_id],
    );
}

/// Check if a process is still running
#[cfg(not(target_os = "ios"))]
fn is_process_running(pid: u32) -> bool {
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

/// On app startup, check for sessions with running PIDs and clean them up
/// Since we can't reattach to orphaned processes (no stdin/stdout handles),
/// we kill them and clear the PIDs so the user can restart cleanly
#[cfg(not(target_os = "ios"))]
fn cleanup_orphaned_processes() {
    // Collect orphaned session data while holding the lock briefly
    let orphans: Vec<(String, u32)> = {
        let conn = DB_CONNECTION.lock();
        let mut stmt = match conn.prepare("SELECT id, running_pid FROM sessions WHERE running_pid IS NOT NULL") {
            Ok(s) => s,
            Err(_) => return,
        };
        let result: Vec<(String, u32)> = match stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u32))
        }) {
            Ok(rows) => rows.flatten().collect(),
            Err(_) => return,
        };
        result
    };
    // Process orphans without holding the DB lock (kill/sleep can be slow)
    for (session_id, pid) in orphans {
        // Picked up from the keeper, or started since we launched
        if JSON_PROCESSES.lock().get(&session_id).is_some_and(|p| p.child_id == pid) {
            continue;
        }
        if is_process_running(pid) {
            println!("Killing orphaned process for session {}: PID {}", session_id, pid);
            unsafe {
                libc::kill(pid as i32, libc::SIGTERM);
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
            unsafe {
                libc::kill(pid as i32, libc::SIGKILL);
            }
        } else {
            println!("Clearing stale PID {} for session {}", pid, session_id);
        }
        // Clear the PID - this will briefly lock DB_CONNECTION
        save_session_pid(&session_id, None);
    }
}

// Generate a random 6-digit pairing code.
//
// Drawn from the OS CSPRNG (via uuid v4), not the clock. A nanosecond timestamp
// looks random but is guessable by anyone who knows roughly when pairing started.
fn generate_pairing_code() -> String {
    let bytes = *uuid::Uuid::new_v4().as_bytes();
    let n = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    format!("{:06}", n % 1_000_000)
}

// Generate a random token for device auth.
//
// Two v4 UUIDs' worth of CSPRNG output (~244 bits). The previous version derived
// both halves from one nanosecond timestamp, so the real entropy was a single
// guessable clock reading and the second half was a pure function of the first.
fn generate_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

// Path to the local API token file.
fn local_token_path() -> PathBuf {
    dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(get_app_data_dir_name())
        .join("local-token")
}

// Read the local API token, creating it on first run. Mode 0600 so that only
// this user can read it; that file permission is the security boundary.
fn load_or_create_local_token() -> String {
    let path = local_token_path();

    if let Ok(existing) = std::fs::read_to_string(&path) {
        let existing = existing.trim().to_string();
        if !existing.is_empty() {
            return existing;
        }
    }

    let token = generate_token();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if std::fs::write(&path, &token).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
    }
    token
}

fn next_run_for_expr(expr: &str) -> Result<String, String> {
    use std::str::FromStr;
    let fields: Vec<&str> = expr.trim().split_whitespace().collect();
    let seven_field = match fields.len() {
        5 => format!("0 {} *", expr.trim()),
        7 => expr.trim().to_string(),
        _ => return Err(format!("Expected 5-field cron expression, got {} fields", fields.len())),
    };
    let schedule = cron::Schedule::from_str(&seven_field)
        .map_err(|e| format!("Invalid cron expression: {}", e))?;
    schedule.upcoming(chrono::Utc).next()
        .map(|t| t.to_rfc3339())
        .ok_or_else(|| "No upcoming run time".to_string())
}

// Compare two secrets without leaking their contents through timing.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

// Check if a token is valid
fn is_valid_token(token: &str) -> bool {
    let devices = PAIRED_DEVICES.lock();
    devices.contains_key(token)
}

#[tauri::command]
fn load_sessions() -> Result<Vec<SessionData>, String> {
    let conn = DB_CONNECTION.lock();
    let mut stmt = conn
        .prepare("SELECT id, name, agent_type, command, working_dir, created_at, claude_session_id, sort_order, folder_id, env_vars, context_tokens, cache_expires_at, cache_ttl_secs, keepalive_until, ai_title, later FROM sessions ORDER BY sort_order ASC, created_at DESC")
        .map_err(|e| e.to_string())?;

    let sessions = stmt
        .query_map([], |row| {
            Ok(SessionData {
                id: row.get(0)?,
                name: row.get(1)?,
                agent_type: row.get(2)?,
                command: row.get(3)?,
                working_dir: row.get(4)?,
                created_at: row.get(5)?,
                claude_session_id: row.get(6)?,
                sort_order: row.get(7)?,
                folder_id: row.get(8)?,
                env_vars: row.get(9)?,
                context_tokens: row.get(10).ok().flatten(),
                cache_expires_at: row.get(11).ok().flatten(),
                cache_ttl_secs: row.get(12).ok().flatten(),
                keepalive_until: row.get(13).ok().flatten(),
                ai_title: row.get(14).ok().flatten(),
                later: row.get(15).ok().flatten(),
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();

    Ok(sessions)
}

/// Record a session's context size and when its prompt cache goes cold.
///
/// Written on every top-level assistant turn, so it's a narrow UPDATE rather
/// than a full row save - `save_session` broadcasts to mobile and rewrites ten
/// columns, which is far too heavy for something that fires per turn.
#[tauri::command]
fn update_session_cache_state(
    session_id: String,
    context_tokens: i64,
    ttl_secs: i64,
) -> Result<(), String> {
    let expires_at = (chrono::Utc::now() + chrono::Duration::seconds(ttl_secs)).to_rfc3339();
    let conn = DB_CONNECTION.lock();
    conn.execute(
        "UPDATE sessions SET context_tokens = ?1, cache_expires_at = ?2, cache_ttl_secs = ?3 WHERE id = ?4",
        params![context_tokens, expires_at, ttl_secs, session_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Record context size and cache expiry from a top-level assistant line.
/// The frontend records the same thing, but its webview stops running while
/// the window can't be seen (displays off), and the cache sweeper below must
/// not act on a stale expiry.
#[cfg(not(target_os = "ios"))]
fn record_cache_state_from_line(session_id: &str, line: &str) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { return };
    if v.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
        return; // a subagent's turn, not the session's context
    }
    let Some(u) = v.pointer("/message/usage") else { return };
    let n = |k: &str| u.get(k).and_then(|x| x.as_i64()).unwrap_or(0);
    let ctx = n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens");
    if ctx <= 0 {
        return;
    }
    let c = |k: &str| u.pointer(&format!("/cache_creation/{}", k)).and_then(|x| x.as_i64()).unwrap_or(0);
    let ttl = if c("ephemeral_1h_input_tokens") > 0 {
        3600
    } else if c("ephemeral_5m_input_tokens") > 0 {
        300
    } else {
        let conn = DB_CONNECTION.lock();
        conn.query_row("SELECT cache_ttl_secs FROM sessions WHERE id = ?1", params![session_id], |r| r.get::<_, Option<i64>>(0))
            .ok()
            .flatten()
            .unwrap_or(300)
    };
    if let Err(e) = update_session_cache_state(session_id.to_string(), ctx, ttl) {
        eprintln!("[cache] recording state for {}: {}", session_id, e);
    }
}

// Cache sweeper: keepalive pings and idle compaction, run here rather than in
// the webview. macOS stops a webview's timers while its window can't be seen,
// so when the displays turned off (the Mac itself awake) the frontend's sweep
// never ran and every idle session's cache lapsed uncompacted.

/// Ping an armed session when its cache is this close to lapsing (either side).
#[cfg(not(target_os = "ios"))]
const KEEPALIVE_LEAD_SECS: i64 = 6 * 60;
/// Compacting must start while the cache is still warm: the summary call then
/// reads the context at cache-read price, and a returning turn only caches the
/// small summary. Once the cache has lapsed there is no point.
#[cfg(not(target_os = "ios"))]
const IDLE_COMPACT_LEAD_SECS: i64 = 4 * 60;
#[cfg(not(target_os = "ios"))]
const IDLE_COMPACT_INSTRUCTIONS: &str = "This session went idle and is being compacted automatically before its prompt cache expires. \
Keep the current task and its status, decisions made, open questions, and exact file paths, \
commands, branch names and identifiers needed to pick the work back up.";

#[cfg(not(target_os = "ios"))]
fn user_message_line(text: &str) -> String {
    serde_json::json!({ "type": "user", "message": { "role": "user", "content": text } }).to_string() + "\n"
}

#[cfg(not(target_os = "ios"))]
fn start_cache_sweeper() {
    std::thread::spawn(|| {
        // Session id -> the cache expiry an idle compact was already tried
        // against: one attempt per expiry, so a failure isn't retried every
        // pass and a compacted session (its next turn sets a new expiry) can't loop
        let mut compact_tried: HashMap<String, String> = HashMap::new();
        loop {
            std::thread::sleep(std::time::Duration::from_secs(30));
            if let Err(e) = sweep_caches(&mut compact_tried) {
                eprintln!("[cache] sweep: {}", e);
            }
        }
    });
}

#[cfg(not(target_os = "ios"))]
fn sweep_caches(compact_tried: &mut HashMap<String, String>) -> Result<(), String> {
    let settings = load_app_settings().unwrap_or_default();
    let min_tokens = if settings.idle_compact_min_tokens > 0 { settings.idle_compact_min_tokens } else { default_idle_compact_min_tokens() };
    let now = chrono::Utc::now();
    for s in load_sessions()? {
        if s.agent_type != "claude-json" {
            continue;
        }
        let Some(expiry) = s.cache_expires_at.as_deref().and_then(|e| chrono::DateTime::parse_from_rfc3339(e).ok()) else { continue };
        let secs_left = (expiry.with_timezone(&chrono::Utc) - now).num_seconds();
        if TURN_STATE.lock().get(&s.id).is_some_and(|t| t.busy) {
            continue;
        }
        let armed = s
            .keepalive_until
            .as_deref()
            .and_then(|u| chrono::DateTime::parse_from_rfc3339(u).ok())
            .is_some_and(|u| u.with_timezone(&chrono::Utc) > now);

        if armed {
            if secs_left.abs() > KEEPALIVE_LEAD_SECS {
                continue;
            }
            let ping = "(Automated keepalive from Agent Hub — no task attached. \
                        Reply with exactly OK. Do not use tools or take any action.)";
            match write_to_process(s.id.clone(), user_message_line(ping)) {
                Ok(()) => emit_cache_sweep(&s.id, "keepalive", serde_json::json!({})),
                Err(_) => {
                    // No process: nothing we send can keep this cache warm, so
                    // disarm rather than sit behind an "armed" chip doing nothing
                    let _ = set_session_keepalive(s.id.clone(), None);
                    emit_cache_sweep(&s.id, "keepalive-off", serde_json::json!({ "name": s.name }));
                }
            }
            continue;
        }

        // Idle compaction: only 1h caches (on a 5m TTL it would fire after
        // every short pause), only big contexts, and a minute of slack for
        // the sweep interval and a process start
        if !settings.idle_compact_enabled || s.cache_ttl_secs != Some(3600) {
            continue;
        }
        let ctx = s.context_tokens.unwrap_or(0);
        if (ctx as u64) < min_tokens || secs_left > IDLE_COMPACT_LEAD_SECS || secs_left < 60 {
            continue;
        }
        let expiry_key = s.cache_expires_at.clone().unwrap_or_default();
        if compact_tried.get(&s.id) == Some(&expiry_key) {
            continue;
        }
        compact_tried.insert(s.id.clone(), expiry_key);

        let line = user_message_line(&format!("/compact {}", IDLE_COMPACT_INSTRUCTIONS));
        let sent = match write_to_process(s.id.clone(), line.clone()) {
            Ok(()) => Ok(()),
            // No process - usually the app restarted (an update) after the last
            // turn. Resuming reads the same prefix, so the compact still hits
            // the warm cache.
            Err(_) if s.claude_session_id.is_some() => resume_for_sweep(&s).and_then(|()| write_to_process(s.id.clone(), line)),
            Err(e) => Err(e),
        };
        match sent {
            Ok(()) => {
                println!("[cache] idle compact: {} ({} tokens)", s.name, ctx);
                emit_cache_sweep(&s.id, "compact", serde_json::json!({ "tokens": ctx, "expires_at": s.cache_expires_at }));
            }
            Err(e) => eprintln!("[cache] idle compact for {}: {}", s.name, e),
        }
    }
    Ok(())
}

/// Start a stopped chat session's process with --resume, as a typed message would.
#[cfg(not(target_os = "ios"))]
fn resume_for_sweep(s: &SessionData) -> Result<(), String> {
    let env = pr_review::session_env(&s.id, s.env_vars.clone());
    spawn_json_process(
        s.id.clone(),
        s.command.clone(),
        Some(s.working_dir.clone()),
        s.claude_session_id.clone(),
        Some(true),
        env,
    )?;
    // Marks it running without switching to it (not remote-session-started,
    // which takes over the view and announces a mobile start)
    publish("pr-session-started", s.id.clone());
    // Same settle time the PR sessions give a fresh process before writing
    std::thread::sleep(std::time::Duration::from_secs(2));
    Ok(())
}

/// Tell the frontend what the sweeper did, so the chat shows it.
#[cfg(not(target_os = "ios"))]
fn emit_cache_sweep(session_id: &str, kind: &str, mut extra: serde_json::Value) {
    extra["session_id"] = serde_json::json!(session_id);
    extra["kind"] = serde_json::json!(kind);
    publish("cache-sweep", extra);
}

/// Forget a session's recorded size and cache expiry — used by /reset, which
/// mints a new Claude session id and therefore strands the old cache entry.
#[tauri::command]
fn clear_session_cache_state(session_id: String) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute(
        "UPDATE sessions SET context_tokens = NULL, cache_expires_at = NULL, cache_ttl_secs = NULL, keepalive_until = NULL WHERE id = ?1",
        params![session_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Arm or disarm cache keepalive. `until` is RFC3339, or None to disarm.
#[tauri::command]
fn set_session_keepalive(session_id: String, until: Option<String>) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute(
        "UPDATE sessions SET keepalive_until = ?1 WHERE id = ?2",
        params![until, session_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Set a session aside in the "Later" bar, or bring it back with None.
#[tauri::command]
fn set_session_later(session_id: String, later: Option<String>) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute(
        "UPDATE sessions SET later = ?1 WHERE id = ?2",
        params![later, session_id],
    )
    .map_err(|e| e.to_string())?;
    drop(conn);
    publish("sessions-changed", ());
    Ok(())
}

#[tauri::command]
fn save_session(session: SessionData) -> Result<(), String> {
    let is_new: bool;
    {
        let conn = DB_CONNECTION.lock();

        // Check if this is an update or create
        is_new = conn.query_row(
            "SELECT COUNT(*) FROM sessions WHERE id = ?1",
            params![session.id],
            |row| row.get::<_, i32>(0)
        ).unwrap_or(0) == 0;

        // Upsert only the columns this call owns. INSERT OR REPLACE rewrites the
        // whole row, which silently nulls every column added by a later migration
        // and not listed here - running_pid was already being wiped on every
        // rename, and the cache-state columns would be too.
        conn.execute(
            "INSERT INTO sessions (id, name, agent_type, command, working_dir, created_at, claude_session_id, sort_order, folder_id, env_vars)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               agent_type = excluded.agent_type,
               command = excluded.command,
               working_dir = excluded.working_dir,
               created_at = excluded.created_at,
               claude_session_id = excluded.claude_session_id,
               sort_order = excluded.sort_order,
               folder_id = excluded.folder_id,
               env_vars = excluded.env_vars",
            params![
                session.id,
                session.name,
                session.agent_type,
                session.command,
                session.working_dir,
                session.created_at,
                session.claude_session_id,
                session.sort_order,
                session.folder_id,
                session.env_vars,
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    // Broadcast after releasing the DB lock
    #[cfg(not(target_os = "ios"))]
    {
        if is_new {
            broadcast_session_created(&session);
        } else {
            broadcast_session_updated(&session);
        }
    }

    Ok(())
}

#[tauri::command]
fn update_session_orders(session_orders: Vec<(String, i32)>, from: Option<String>) -> Result<(), String> {
    {
        let conn = DB_CONNECTION.lock();
        for (session_id, sort_order) in &session_orders {
            conn.execute(
                "UPDATE sessions SET sort_order = ?1 WHERE id = ?2",
                params![sort_order, session_id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    publish("sessions-reordered", serde_json::json!({ "orders": session_orders, "from": from }));
    Ok(())
}

#[tauri::command]
fn delete_session(session_id: String) -> Result<(), String> {
    {
        let conn = DB_CONNECTION.lock();
        search::delete_search_data_for_session(&conn, &session_id);
        conn.execute("DELETE FROM sessions WHERE id = ?1", params![session_id])
            .map_err(|e| e.to_string())?;
    }
    // Broadcast after releasing the DB lock
    #[cfg(not(target_os = "ios"))]
    broadcast_session_deleted(&session_id);

    Ok(())
}

// --- Search commands ---

#[tauri::command]
fn rebuild_search_index() -> Result<search::BackfillStats, String> {
    Ok(search::rebuild_index())
}

#[tauri::command]
fn get_search_index_stats() -> Result<search::SearchStats, String> {
    Ok(search::get_stats())
}

#[tauri::command]
fn list_orphan_jsonls() -> Result<Vec<search::OrphanJsonl>, String> {
    Ok(search::list_orphan_jsonls())
}

#[tauri::command]
fn import_orphan_jsonls() -> Result<search::ImportStats, String> {
    Ok(search::import_orphans())
}

/// Propose links between stranded sessions and unlinked JSONLs by scoring
/// (cwd, time, name) similarity. Pure read; the UI / caller decides which
/// proposals to accept.
#[tauri::command]
fn propose_session_jsonl_reconciliation() -> Result<search::ReconciliationProposal, String> {
    Ok(search::propose_reconciliation())
}

/// Apply a previously-proposed reconciliation: re-link sessions, optionally
/// delete unmatched stranded ones, optionally import unmatched JSONLs as new.
#[tauri::command]
fn apply_session_jsonl_reconciliation(
    actions: search::ReconciliationActions,
) -> Result<search::ReconciliationResult, String> {
    Ok(search::apply_reconciliation(actions))
}

/// Read the Claude Code OAuth access token: macOS Keychain first (where the
/// CLI stores it), then ~/.claude/.credentials.json as a fallback.
fn read_claude_oauth_token() -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = std::process::Command::new("security")
            .args(["find-generic-password", "-s", "Claude Code-credentials", "-w"])
            .output()
        {
            if output.status.success() {
                if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&output.stdout) {
                    if let Some(token) = json
                        .pointer("/claudeAiOauth/accessToken")
                        .and_then(|v| v.as_str())
                    {
                        return Ok(token.to_string());
                    }
                }
            }
        }
    }

    let path = dirs::home_dir()
        .ok_or_else(|| "could not determine home directory".to_string())?
        .join(".claude")
        .join(".credentials.json");
    let data = std::fs::read_to_string(&path).map_err(|_| {
        "no Claude Code credentials found (Keychain lookup failed and ~/.claude/.credentials.json is missing)".to_string()
    })?;
    let json: serde_json::Value =
        serde_json::from_str(&data).map_err(|e| format!("failed to parse credentials: {}", e))?;
    json.pointer("/claudeAiOauth/accessToken")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "no accessToken in Claude Code credentials".to_string())
}

/// Fetch plan usage limits (session / weekly percentages) from the same
/// endpoint the Claude Code CLI uses for /usage.
#[tauri::command]
async fn fetch_claude_usage_limits() -> Result<serde_json::Value, String> {
    let token = read_claude_oauth_token()?;
    let client = reqwest::Client::new();
    let resp = client
        .get("https://api.anthropic.com/api/oauth/usage")
        .header("Authorization", format!("Bearer {}", token))
        .header("anthropic-beta", "oauth-2025-04-20")
        .header("Content-Type", "application/json")
        .send()
        .await
        .map_err(|e| format!("usage request failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("usage endpoint returned {}", resp.status()));
    }
    resp.json::<serde_json::Value>()
        .await
        .map_err(|e| format!("failed to parse usage response: {}", e))
}

#[tauri::command]
fn get_message_context(
    message_id: i64,
    before: Option<u32>,
    after: Option<u32>,
) -> Result<search::MessageContext, String> {
    search::get_message_context(message_id, before.unwrap_or(3), after.unwrap_or(3))
}

#[tauri::command]
fn search_messages(
    query: String,
    session_id: Option<String>,
    role: Option<String>,
    from_ts: Option<i64>,
    to_ts: Option<i64>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<search::SearchHit>, String> {
    search::search_messages(
        &query,
        search::SearchFilters {
            session_id,
            role,
            from_ts,
            to_ts,
            limit,
            offset,
        },
    )
}

// --- Scheduled job commands ---

#[tauri::command]
fn list_scheduled_jobs() -> Result<Vec<ScheduledJob>, String> {
    load_scheduled_jobs()
}

#[tauri::command]
fn create_scheduled_job(name: String, cron_expr: String, prompt: String) -> Result<ScheduledJob, String> {
    let next_run_at = next_run_for_expr(&cron_expr)?;
    let job = ScheduledJob {
        id: generate_token(),
        name,
        cron_expr,
        prompt,
        enabled: true,
        last_run_at: None,
        next_run_at,
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    save_scheduled_job(&job)?;
    Ok(job)
}

#[tauri::command]
fn update_scheduled_job(id: String, name: Option<String>, cron_expr: Option<String>, prompt: Option<String>, enabled: Option<bool>) -> Result<ScheduledJob, String> {
    let mut jobs = load_scheduled_jobs()?;
    let job = jobs.iter_mut().find(|j| j.id == id)
        .ok_or_else(|| "Job not found".to_string())?;
    if let Some(n) = name { job.name = n; }
    if let Some(p) = prompt { job.prompt = p; }
    if let Some(e) = enabled { job.enabled = e; }
    if let Some(expr) = cron_expr {
        job.next_run_at = next_run_for_expr(&expr)?;
        job.cron_expr = expr;
    }
    let job_clone = job.clone();
    save_scheduled_job(&job_clone)?;
    Ok(job_clone)
}

#[tauri::command]
fn delete_scheduled_job(id: String) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute("DELETE FROM scheduled_jobs WHERE id = ?1", [&id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

// --- Folder commands ---

#[tauri::command]
fn load_folders() -> Result<Vec<FolderData>, String> {
    let conn = DB_CONNECTION.lock();
    let mut stmt = conn
        .prepare("SELECT id, name, sort_order, collapsed FROM folders ORDER BY sort_order ASC")
        .map_err(|e| e.to_string())?;

    let folders = stmt
        .query_map([], |row| {
            Ok(FolderData {
                id: row.get(0)?,
                name: row.get(1)?,
                sort_order: row.get(2)?,
                collapsed: row.get::<_, i32>(3)? != 0,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();

    Ok(folders)
}

#[tauri::command]
fn save_folder(folder: FolderData) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute(
        "INSERT OR REPLACE INTO folders (id, name, sort_order, collapsed) VALUES (?1, ?2, ?3, ?4)",
        params![folder.id, folder.name, folder.sort_order, folder.collapsed as i32],
    )
    .map_err(|e| e.to_string())?;
    drop(conn);
    publish("sessions-changed", ());
    Ok(())
}

#[tauri::command]
fn delete_folder(folder_id: String) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    // Move sessions in this folder to unfiled
    conn.execute(
        "UPDATE sessions SET folder_id = NULL WHERE folder_id = ?1",
        params![folder_id],
    )
    .map_err(|e| e.to_string())?;
    // Delete the folder
    conn.execute("DELETE FROM folders WHERE id = ?1", params![folder_id])
        .map_err(|e| e.to_string())?;
    drop(conn);
    publish("sessions-changed", ());
    Ok(())
}

#[tauri::command]
fn update_folder_orders(folder_orders: Vec<(String, i32)>) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    for (folder_id, sort_order) in folder_orders {
        conn.execute(
            "UPDATE folders SET sort_order = ?1 WHERE id = ?2",
            params![sort_order, folder_id],
        )
        .map_err(|e| e.to_string())?;
    }
    drop(conn);
    publish("sessions-changed", ());
    Ok(())
}

#[tauri::command]
fn toggle_folder_collapsed(folder_id: String, collapsed: bool) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute(
        "UPDATE folders SET collapsed = ?1 WHERE id = ?2",
        params![collapsed as i32, folder_id],
    )
    .map_err(|e| e.to_string())?;
    drop(conn);
    publish("sessions-changed", ());
    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
struct RecentlyClosedData {
    id: String,
    name: String,
    agent_type: String,
    command: String,
    working_dir: String,
    claude_session_id: Option<String>,
    closed_at: String,
}

fn save_recently_closed(session: RecentlyClosedData) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();

    // Insert the newly closed session
    conn.execute(
        "INSERT OR REPLACE INTO recently_closed (id, name, agent_type, command, working_dir, claude_session_id, closed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            session.id,
            session.name,
            session.agent_type,
            session.command,
            session.working_dir,
            session.claude_session_id,
            session.closed_at,
        ],
    ).map_err(|e| e.to_string())?;

    // Keep only the 10 most recent entries
    conn.execute(
        "DELETE FROM recently_closed WHERE id NOT IN (
            SELECT id FROM recently_closed ORDER BY closed_at DESC LIMIT 10
        )",
        [],
    ).map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
fn get_recently_closed() -> Result<Vec<RecentlyClosedData>, String> {
    let conn = DB_CONNECTION.lock();
    let mut stmt = conn
        .prepare("SELECT id, name, agent_type, command, working_dir, claude_session_id, closed_at FROM recently_closed ORDER BY closed_at DESC")
        .map_err(|e| e.to_string())?;

    let sessions: Vec<RecentlyClosedData> = stmt
        .query_map([], |row| {
            Ok(RecentlyClosedData {
                id: row.get(0)?,
                name: row.get(1)?,
                agent_type: row.get(2)?,
                command: row.get(3)?,
                working_dir: row.get(4)?,
                claude_session_id: row.get(5)?,
                closed_at: row.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();

    Ok(sessions)
}

#[tauri::command]
fn delete_recently_closed(session_id: String) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute("DELETE FROM recently_closed WHERE id = ?1", params![session_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Update the History menu with recently closed sessions
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn update_history_menu(sessions: Vec<RecentlyClosedData>) -> Result<(), String> {
    let app_handle = APP_HANDLE.lock();
    let app = app_handle.as_ref().ok_or("App handle not available")?;

    let history_menu_guard = HISTORY_MENU.lock();
    let history_menu = history_menu_guard.as_ref().ok_or("History menu not available")?;

    // Remove all existing items
    if let Ok(items) = history_menu.items() {
        for item in items {
            let _ = history_menu.remove(&item);
        }
    }

    if sessions.is_empty() {
        // Add placeholder when no sessions
        let no_recent = MenuItem::with_id(app, "no_recent", "No Recently Closed", false, None::<&str>)
            .map_err(|e| e.to_string())?;
        history_menu.append(&no_recent).map_err(|e| e.to_string())?;
    } else {
        // Add each session as a menu item
        for (index, session) in sessions.iter().enumerate() {
            let id = format!("recent_{}", index);
            let label = &session.name;
            // Add keyboard shortcut for first item (Cmd+Shift+T)
            let accel = if index == 0 { Some("CmdOrCtrl+Shift+T") } else { None };
            let item = MenuItem::with_id(app, &id, label, true, accel)
                .map_err(|e| e.to_string())?;
            history_menu.append(&item).map_err(|e| e.to_string())?;
        }
    }

    Ok(())
}

// Stub for iOS - no menu support
#[cfg(target_os = "ios")]
#[tauri::command]
fn update_history_menu(_sessions: Vec<RecentlyClosedData>) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
fn update_session_claude_id(session_id: String, claude_session_id: String) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute(
        "UPDATE sessions SET claude_session_id = ?1 WHERE id = ?2",
        params![claude_session_id, session_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Get the user's home directory
#[tauri::command]
fn get_home_dir() -> Result<String, String> {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .ok_or_else(|| "Could not find home directory".to_string())
}

/// List Claude sessions for a given working directory
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn list_claude_sessions(working_dir: Option<String>) -> Result<Vec<ClaudeSessionInfo>, String> {
    use std::io::{BufRead, BufReader};

    let home = dirs::home_dir().ok_or("Could not find home directory")?;
    let claude_projects = home.join(".claude").join("projects");

    if !claude_projects.exists() {
        return Ok(vec![]);
    }

    // Resolve working directory
    let work_dir = working_dir
        .map(|s| std::path::PathBuf::from(shellexpand::tilde(&s).to_string()))
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default());

    // Convert to Claude's folder naming convention
    let project_folder_name = work_dir.to_string_lossy()
        .replace('/', "-")
        .trim_start_matches('-')
        .to_string();

    let project_folder = claude_projects.join(format!("-{}", project_folder_name));
    if !project_folder.exists() {
        return Ok(vec![]);
    }

    let mut sessions = Vec::new();

    if let Ok(entries) = std::fs::read_dir(&project_folder) {
        for entry in entries.flatten() {
            let path = entry.path();

            if path.is_dir() || path.extension().map(|e| e != "jsonl").unwrap_or(true) {
                continue;
            }

            let session_id = match path.file_stem() {
                Some(s) => s.to_string_lossy().to_string(),
                None => continue,
            };

            // Skip if not a UUID
            if session_id.len() != 36 || session_id.chars().filter(|c| *c == '-').count() != 4 {
                continue;
            }

            // Get modification time
            let modified = entry.metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);

            // Read first user message for preview
            let mut first_message = String::new();
            if let Ok(file) = std::fs::File::open(&path) {
                let reader = BufReader::new(file);
                for line in reader.lines().take(50) {
                    if let Ok(line) = line {
                        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&line) {
                            if json.get("type").and_then(|t| t.as_str()) == Some("user") {
                                if let Some(msg) = json.get("message")
                                    .and_then(|m| m.get("content"))
                                    .and_then(|c| c.as_str())
                                {
                                    first_message = msg.chars().take(100).collect();
                                    break;
                                }
                            }
                        }
                    }
                }
            }

            sessions.push(ClaudeSessionInfo {
                session_id,
                modified,
                first_message,
                project: work_dir.to_string_lossy().to_string(),
            });
        }
    }

    // Sort by modified time descending (newest first)
    sessions.sort_by(|a, b| b.modified.cmp(&a.modified));

    Ok(sessions)
}

#[cfg(target_os = "ios")]
#[tauri::command]
fn list_claude_sessions(_working_dir: Option<String>) -> Result<Vec<ClaudeSessionInfo>, String> {
    Ok(vec![])
}

/// Load the full message history from a Claude session file
/// Completion notices for background tasks, scanned out of the session's JSONL.
///
/// These arrive as harness-injected `user` messages and are absent from the
/// stream-json the CLI writes to stdout, so the live stream never carries them —
/// the transcript is the only place they exist. Without this, a finished task
/// stays on the running list until the next reload replays history.
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn scan_task_notifications(session_id: String, project: String) -> Result<Vec<serde_json::Value>, String> {
    let messages = load_claude_session_history(session_id, project)?;
    let mut out = Vec::new();
    for msg in messages {
        let content = msg
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(|c| c.as_str())
            .unwrap_or("");
        if !content.contains("<task-notification>") {
            continue;
        }
        for chunk in content.split("<task-notification>").skip(1) {
            let body = chunk.split("</task-notification>").next().unwrap_or("");
            let field = |tag: &str| -> Option<String> {
                let open = format!("<{}>", tag);
                let close = format!("</{}>", tag);
                let start = body.find(&open)? + open.len();
                let end = body[start..].find(&close)? + start;
                Some(body[start..end].trim().to_string())
            };
            out.push(serde_json::json!({
                "task_id": field("task-id"),
                "tool_use_id": field("tool-use-id"),
                "status": field("status"),
                "summary": field("summary"),
            }));
        }
    }
    Ok(out)
}

#[cfg(target_os = "ios")]
#[tauri::command]
fn scan_task_notifications(_session_id: String, _project: String) -> Result<Vec<serde_json::Value>, String> {
    Ok(vec![])
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn load_claude_session_history(session_id: String, project: String) -> Result<Vec<serde_json::Value>, String> {
    use std::io::{BufRead, BufReader};

    // Expand tilde so sessions stored with `~/...` match the path the CLI
    // wrote (which uses the absolute path).
    let expanded = shellexpand::tilde(&project).to_string();
    let project_folder_name = expanded
        .replace('/', "-")
        .trim_start_matches('-')
        .to_string();
    // The CLI files a transcript under the real path of its cwd, so a session
    // whose working dir goes through a symlink (~/dev -> /Volumes/Storage/dev)
    // lives under the resolved name. Try both.
    let mut folder_names = vec![project_folder_name.clone()];
    if let Ok(real) = std::fs::canonicalize(&expanded) {
        let real_name = real.to_string_lossy().replace('/', "-").trim_start_matches('-').to_string();
        if real_name != project_folder_name {
            folder_names.push(real_name);
        }
    }

    // Iterate every configured Claude home (settings.claude_search_dirs) and
    // pick the first one that has the file. Falls back to ~/.claude.
    let settings = load_app_settings().unwrap_or_default();
    let mut search_homes: Vec<String> = settings.claude_search_dirs.clone();
    // The home this app's own sessions write to must be searched first, even if
    // the user never added it to claude_search_dirs. Those two settings are
    // independent, and when they disagree every JSONL lookup fails and
    // loadChatMessages falls back to the legacy terminal_buffer blob - which
    // carries no uuid, silently breaking search jump-to-message.
    if let Some(dir) = settings
        .claude_config_dir
        .as_ref()
        .map(|d| d.trim())
        .filter(|d| !d.is_empty())
    {
        if !search_homes.iter().any(|h| h == dir) {
            search_homes.insert(0, dir.to_string());
        }
    }
    if !search_homes.iter().any(|h| h == "~/.claude") {
        search_homes.push("~/.claude".to_string());
    }

    let mut session_file: Option<std::path::PathBuf> = None;
    'homes: for home in &search_homes {
        let home_expanded = shellexpand::tilde(home).to_string();
        for folder in &folder_names {
            let candidate = std::path::PathBuf::from(&home_expanded)
                .join("projects")
                .join(format!("-{}", folder))
                .join(format!("{}.jsonl", session_id));
            if candidate.exists() {
                session_file = Some(candidate);
                break 'homes;
            }
        }
    }
    let session_file = match session_file {
        Some(p) => p,
        None => return Err(format!(
            "Session file not found in any configured Claude home: {} under -{}",
            session_id, project_folder_name
        )),
    };

    let file = std::fs::File::open(&session_file)
        .map_err(|e| format!("Could not open session file: {}", e))?;
    let reader = BufReader::new(file);

    let mut messages = Vec::new();
    for line in reader.lines() {
        if let Ok(line) = line {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&line) {
                // Include the message types the mobile + desktop renderers
                // know how to handle. Skip other attachments (huge
                // skill_listing bodies) and bookkeeping records (queue-operation,
                // last-prompt, permission-mode, file-history-snapshot).
                if let Some(msg_type) = json.get("type").and_then(|t| t.as_str()) {
                    if matches!(msg_type, "user" | "assistant" | "system" | "result") {
                        messages.push(with_images_as_typed(json));
                    } else if let Some(message) = message_taken_mid_turn(&json) {
                        messages.push(message);
                    }
                }
            }
        }
    }

    Ok(messages)
}

/// The CLI files a message it took in during a turn as an attachment.
#[cfg(not(target_os = "ios"))]
fn message_taken_mid_turn(record: &serde_json::Value) -> Option<serde_json::Value> {
    let queued = record.get("attachment")?;
    if queued["type"] != "queued_command" || queued["commandMode"] != "prompt" || queued["isMeta"] == true {
        return None;
    }
    Some(typed_record(record, &queued["source_uuid"], &queued["prompt"]))
}

/// A message sent with images, in the form the app shows; others as they are.
#[cfg(not(target_os = "ios"))]
fn with_images_as_typed(record: serde_json::Value) -> serde_json::Value {
    let content = &record["message"]["content"];
    let typed = record["type"] == "user"
        && record["isMeta"] != true
        && content.as_array().is_some_and(|c| c.iter().any(|b| b["type"] == "image"));
    if typed { typed_record(&record, &record["uuid"], content) } else { record }
}

#[cfg(not(target_os = "ios"))]
fn typed_record(record: &serde_json::Value, uuid: &serde_json::Value, content: &serde_json::Value) -> serde_json::Value {
    let mut typed = kept::as_typed(&serde_json::json!({ "uuid": uuid, "message": { "content": content } }));
    match record["timestamp"].as_str().and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()) {
        Some(at) => typed["received_at"] = serde_json::json!(at.timestamp_millis()),
        None => { typed.as_object_mut().map(|t| t.remove("received_at")); }
    }
    typed
}

#[cfg(target_os = "ios")]
#[tauri::command]
fn load_claude_session_history(_session_id: String, _project: String) -> Result<Vec<serde_json::Value>, String> {
    Ok(vec![])
}

#[derive(serde::Serialize)]
struct ClaudeSessionInfo {
    session_id: String,
    modified: u64,
    first_message: String,
    project: String,
}

/// Detect the actual Claude session ID by scanning the project folder for the newest session file.
/// Claude creates session files at ~/.claude/projects/[project-path]/[session-id].jsonl
/// The project-path is derived from the working directory by replacing / with - (and removing leading -)
/// Only considers files modified after `min_time` to avoid matching old session files.
#[cfg(not(target_os = "ios"))]
fn detect_claude_session_id(
    working_dir: &Option<std::path::PathBuf>,
    min_time: std::time::SystemTime,
) -> Option<String> {
    // Get home directory
    let home = dirs::home_dir()?;

    // Build the claude projects path
    let claude_projects = home.join(".claude").join("projects");
    if !claude_projects.exists() {
        return None;
    }

    // Resolve the working directory
    let work_dir = working_dir.as_ref()
        .map(|p| p.to_path_buf())
        .or_else(|| dirs::home_dir())?;

    // Convert path to Claude's folder naming convention: /Users/foo/bar -> -Users-foo-bar
    let project_folder_name = work_dir.to_string_lossy()
        .replace('/', "-")
        .trim_start_matches('-')
        .to_string();

    // Full project folder path
    let project_folder = claude_projects.join(format!("-{}", project_folder_name));
    if !project_folder.exists() {
        return None;
    }

    // Find the newest .jsonl file in the project folder that was created after min_time
    let mut newest_session: Option<(String, std::time::SystemTime)> = None;

    if let Ok(entries) = std::fs::read_dir(&project_folder) {
        for entry in entries.flatten() {
            let path = entry.path();

            // Skip directories and non-jsonl files
            if path.is_dir() {
                continue;
            }

            if let Some(ext) = path.extension() {
                if ext != "jsonl" {
                    continue;
                }
            } else {
                continue;
            }

            // Get file stem (filename without extension) as the session ID
            let session_id = match path.file_stem() {
                Some(s) => s.to_string_lossy().to_string(),
                None => continue,
            };

            // Skip if it doesn't look like a UUID
            if session_id.len() != 36 || session_id.chars().filter(|c| *c == '-').count() != 4 {
                continue;
            }

            // Get modification time
            if let Ok(metadata) = entry.metadata() {
                if let Ok(mtime) = metadata.modified() {
                    // Only consider files modified after min_time
                    if mtime <= min_time {
                        continue;
                    }

                    match &newest_session {
                        None => newest_session = Some((session_id, mtime)),
                        Some((_, prev_mtime)) if mtime > *prev_mtime => {
                            newest_session = Some((session_id, mtime));
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    newest_session.map(|(id, _)| id)
}

/// Struct for emitting detected Claude session ID event
#[derive(Clone, Serialize)]
struct ClaudeSessionDetected {
    session_id: String,         // Our internal session ID
    claude_session_id: String,  // Claude's actual session ID
}

/// Resolve the global CLAUDE_CONFIG_DIR to pass to a spawned agent, or None to
/// leave it unset.
///
/// Setting CLAUDE_CONFIG_DIR *at all* makes Claude Code read credentials from
/// <dir>/.credentials.json instead of the macOS Keychain. Pointing it at the
/// default ~/.claude therefore breaks auth for Keychain logins - the CLI fails
/// with "OAuth session expired and could not be refreshed" even though `claude`
/// works fine in a terminal. Claude Code already defaults to ~/.claude, so the
/// var only needs to be set when the user picked a *different* directory.
#[cfg(not(target_os = "ios"))]
fn resolve_claude_config_dir(
    custom_envs: &std::collections::HashMap<String, String>,
) -> Option<String> {
    if custom_envs.contains_key("CLAUDE_CONFIG_DIR") {
        return None; // per-session value wins; applied by the caller's loop
    }
    let config_dir = load_app_settings().unwrap_or_default().claude_config_dir?;
    let config_dir = config_dir.trim();
    if config_dir.is_empty() {
        return None;
    }
    let expanded = shellexpand::tilde(config_dir).to_string();
    if let Some(default_dir) = dirs::home_dir().map(|h| h.join(".claude")) {
        if expanded.trim_end_matches('/') == default_dir.to_string_lossy().trim_end_matches('/') {
            // Not silent: an explicitly-typed setting is being ignored on purpose
            eprintln!(
                "[agent-hub] Claude Config Directory is set to the default ({}); leaving \
                 CLAUDE_CONFIG_DIR unset so the CLI keeps using its Keychain login.",
                expanded
            );
            return None;
        }
    }
    Some(expanded)
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn spawn_pty(
    session_id: String,
    command: Option<String>,
    working_dir: Option<String>,
    cols: u16,
    rows: u16,
    claude_session_id: Option<String>,
    resume_session: Option<bool>,
    env_vars: Option<String>,
) -> Result<(), String> {
    let pty_system = native_pty_system();

    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;

    let mut cmd_str = command.unwrap_or_else(|| {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string())
    });

    // Handle Claude session resume
    // Only use --resume flag when explicitly resuming an existing session
    // For new sessions, start Claude fresh and let it create its own session ID
    if cmd_str.contains("claude") {
        if let Some(ref claude_id) = claude_session_id {
            if resume_session.unwrap_or(false) {
                // Replace the command to use --resume with the existing session ID
                // Keep --dangerously-skip-permissions if it was present
                let has_skip_perms = cmd_str.contains("--dangerously-skip-permissions");
                cmd_str = if has_skip_perms {
                    format!("claude --resume {} --dangerously-skip-permissions", claude_id)
                } else {
                    format!("claude --resume {}", claude_id)
                };
            }
            // For new sessions, don't use --session-id as it expects an existing session
            // Claude will create its own session ID, which we'll capture from output
        }
    }

    // Resolve working directory
    let work_dir = working_dir
        .map(|d| {
            if d.starts_with("~/") {
                dirs::home_dir()
                    .map(|h| h.join(&d[2..]))
                    .unwrap_or_else(|| std::path::PathBuf::from(&d))
            } else if d == "~" {
                dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from(&d))
            } else {
                std::path::PathBuf::from(&d)
            }
        })
        .or_else(|| dirs::home_dir());

    // Get user's home directory and shell
    let home_dir = dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "/Users".to_string());
    let user_shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());

    // Build PATH with common tool locations (GUI apps have minimal PATH)
    let existing_path = std::env::var("PATH").unwrap_or_default();
    let enhanced_path = format!(
        "{}/.local/bin:{}/.nvm/versions/node/v24.10.0/bin:{}/.cargo/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:{}",
        home_dir, home_dir, home_dir, existing_path
    );

    // Always use login shell for agent commands to get proper environment
    // This ensures nvm, pyenv, rbenv, etc. are properly initialized
    let mut cmd = if cmd_str.contains("claude") || cmd_str.contains("aider") || cmd_str.contains("codex") {
        let mut c = CommandBuilder::new(&user_shell);
        // Use -l (login) and -i (interactive) to source all profile files
        c.args(&["-l", "-i", "-c", &cmd_str]);
        c
    } else {
        CommandBuilder::new(&cmd_str)
    };

    // Set up environment for GUI app context
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("LANG", "en_US.UTF-8");
    cmd.env("HOME", &home_dir);
    cmd.env("PATH", &enhanced_path);
    cmd.env("SHELL", &user_shell);

    // Apply global CLAUDE_CONFIG_DIR from app settings (if not overridden per-session)
    let custom_envs: std::collections::HashMap<String, String> = env_vars
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    if let Some(expanded) = resolve_claude_config_dir(&custom_envs) {
        cmd.env("CLAUDE_CONFIG_DIR", &expanded);
    }

    // Apply custom environment variables (per-session, can override global)
    // A value of "default" means "don't set this env var" (use the tool's built-in default)
    for (key, value) in &custom_envs {
        if value.eq_ignore_ascii_case("default") || value == "~" {
            // Remove the env var entirely (undo any global setting above)
            cmd.env_remove(key);
        } else {
            let expanded = shellexpand::tilde(&value).to_string();
            cmd.env(key, &expanded);
        }
    }

    // Set working directory
    if let Some(ref dir) = work_dir {
        cmd.cwd(dir);
    }

    // Capture current time before spawning (for session ID detection)
    let spawn_time = std::time::SystemTime::now();

    let _child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| e.to_string())?;

    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;

    let session = Arc::new(Mutex::new(PtySession { pair, writer }));

    // Create broadcast channel for this session (for WebSocket clients)
    let (tx, _rx) = broadcast::channel::<Vec<u8>>(256);

    {
        let mut sessions = PTY_SESSIONS.lock();
        sessions.insert(session_id.clone(), session);
    }
    {
        let mut broadcasters = PTY_BROADCASTERS.lock();
        broadcasters.insert(session_id.clone(), tx.clone());
    }

    // Notify WebSocket clients that session started
    broadcast_session_status(&session_id, true);

    // For new Claude sessions (not resuming), spawn a thread to detect the actual session ID
    // Claude creates its own session ID, so we need to scan the projects folder
    let is_claude_command = cmd_str.contains("claude");
    let is_new_session = !resume_session.unwrap_or(false);

    if is_claude_command && is_new_session {
        let session_id_for_detection = session_id.clone();
        let work_dir_for_detection = work_dir.clone();

        thread::spawn(move || {
            // Wait for Claude to start and create its session file
            // We poll multiple times with increasing delays to catch the session file
            let delays_ms = [500, 1000, 2000, 3000, 5000];

            for delay in delays_ms.iter() {
                thread::sleep(std::time::Duration::from_millis(*delay));

                // Only detect sessions created after we spawned the process
                if let Some(detected_id) = detect_claude_session_id(&work_dir_for_detection, spawn_time) {
                    // Update the database
                    if let Err(e) = update_session_claude_id(
                        session_id_for_detection.clone(),
                        detected_id.clone(),
                    ) {
                        eprintln!("Failed to update session claude_id in DB: {}", e);
                    }

                    // Emit event to frontend
                    publish(
                        "claude-session-detected",
                        ClaudeSessionDetected {
                            session_id: session_id_for_detection.clone(),
                            claude_session_id: detected_id,
                        },
                    );

                    // Successfully detected, stop polling
                    break;
                }
            }
        });
    }

    // Spawn reader thread
    let session_id_clone = session_id.clone();
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => {
                    // EOF - process exited
                    publish(
                        "pty-exit",
                        PtyOutput {
                            session_id: session_id_clone.clone(),
                            data: String::new(),
                        },
                    );
                    break;
                }
                Ok(n) => {
                    let data_bytes = buf[..n].to_vec();
                    let data = String::from_utf8_lossy(&data_bytes).to_string();

                    // Emit to Tauri app
                    publish(
                        "pty-output",
                        PtyOutput {
                            session_id: session_id_clone.clone(),
                            data,
                        },
                    );

                    // Broadcast to WebSocket clients
                    let _ = tx.send(data_bytes);
                }
                Err(_) => break,
            }
        }
        // Clean up session
        {
            let mut sessions = PTY_SESSIONS.lock();
            sessions.remove(&session_id_clone);
        }
        {
            let mut broadcasters = PTY_BROADCASTERS.lock();
            broadcasters.remove(&session_id_clone);
        }
        // Notify WebSocket clients that session stopped
        broadcast_session_status(&session_id_clone, false);
    });

    Ok(())
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn write_pty(session_id: String, data: String) -> Result<(), String> {
    let sessions = PTY_SESSIONS.lock();
    if let Some(session) = sessions.get(&session_id) {
        let mut session = session.lock();
        session
            .writer
            .write_all(data.as_bytes())
            .map_err(|e| e.to_string())?;
        session.writer.flush().map_err(|e| e.to_string())?;
        Ok(())
    } else {
        Err("Session not found".to_string())
    }
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn resize_pty(session_id: String, cols: u16, rows: u16) -> Result<(), String> {
    let sessions = PTY_SESSIONS.lock();
    if let Some(session) = sessions.get(&session_id) {
        let session = session.lock();
        session
            .pair
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
        Ok(())
    } else {
        Err("Session not found".to_string())
    }
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn kill_pty(session_id: String) -> Result<(), String> {
    let mut sessions = PTY_SESSIONS.lock();
    sessions.remove(&session_id);
    Ok(())
}

// ============================================
// JSON Process Commands (for claude-json sessions)
// ============================================

/// Who a session is and who it works alongside, for injection at launch.
///
/// Returns the session's sidebar name and, when it sits in a folder with other
/// chat sessions, a roster of those siblings. The name becomes the CLI's `-n`,
/// which is the address peers use in ListAgents/SendMessage - without it they
/// see `<dirname>-<hex>` and can't tell a track from the director.
///
/// The roster goes in the system prompt, so it must stay byte-stable between
/// launches or every resume misses the prompt cache: sorted, and no volatile
/// state like running/idle (agents get that live from ListAgents).
#[cfg(not(target_os = "ios"))]
fn session_identity(session_id: &str) -> Option<(String, Option<String>)> {
    let conn = DB_CONNECTION.lock();
    let (name, working_dir, folder_id): (String, String, Option<String>) = conn
        .query_row(
            "SELECT name, working_dir, folder_id FROM sessions WHERE id = ?1",
            [session_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok()?;

    let Some(folder_id) = folder_id else {
        return Some((name, None));
    };
    let folder_name: String = conn
        .query_row("SELECT name FROM folders WHERE id = ?1", [&folder_id], |r| r.get(0))
        .unwrap_or_default();

    let siblings: Vec<(String, String)> = conn
        .prepare(
            "SELECT name, working_dir FROM sessions
             WHERE folder_id = ?1 AND id != ?2 AND agent_type = 'claude-json'
             ORDER BY name, id",
        )
        .and_then(|mut stmt| {
            stmt.query_map(params![folder_id, session_id], |r| Ok((r.get(0)?, r.get(1)?)))
                .map(|rows| rows.filter_map(Result::ok).collect())
        })
        .unwrap_or_default();
    if siblings.is_empty() {
        return Some((name, None));
    }

    let mut roster = format!(
        "# Agent Hub\nYou are the Agent Hub session \"{}\" in the folder \"{}\". Other agents address you by that name.\n\nSibling sessions in this folder - message one by name with SendMessage; ListAgents shows which are running right now:\n",
        name, folder_name
    );
    // Imported sessions are named after their first prompt, newlines and all
    let one_line = |s: &str| -> String {
        s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect()
    };
    const MAX_LISTED: usize = 40;
    let mut shared = false;
    for (sib_name, sib_dir) in siblings.iter().take(MAX_LISTED) {
        let same = sib_dir == &working_dir;
        shared |= same;
        roster.push_str(&format!(
            "- \"{}\" - {}{}\n",
            one_line(sib_name),
            sib_dir,
            if same { " (shares your working directory)" } else { "" }
        ));
    }
    if siblings.len() > MAX_LISTED {
        roster.push_str(&format!("- ...and {} more (see ListAgents)\n", siblings.len() - MAX_LISTED));
    }
    if shared {
        roster.push_str("\nSome siblings share your working directory: their uncommitted changes and commits land in the same checkout, so check with them before you push, rebase, or switch branches.\n");
    }
    Some((name, Some(roster)))
}

/// Spawn a JSON streaming process (non-PTY)
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn spawn_json_process(
    session_id: String,
    command: String,
    working_dir: Option<String>,
    claude_session_id: Option<String>,
    resume_session: Option<bool>,
    env_vars: Option<String>,
) -> Result<(), String> {
    use std::process::Stdio;
    use std::sync::mpsc;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::process::Command;

    let Some(_claim) = SpawnClaim::take(&session_id) else {
        // The caller's view was stale; tell every window it is running
        publish("json-process-started", serde_json::json!({ "session_id": session_id }));
        return Ok(());
    };

    lifecycle::launching(&session_id, lifecycle::Launch {
        command: command.clone(),
        working_dir: working_dir.clone(),
        claude_session_id: claude_session_id.clone(),
        resume: resume_session.unwrap_or(false),
        env_vars: env_vars.clone(),
    });

    // Build the command with resume flag if needed
    let mut cmd_str = command;
    if let Some(ref claude_id) = claude_session_id {
        if resume_session.unwrap_or(false) {
            // Add --resume flag for existing sessions
            if !cmd_str.contains("--resume") {
                cmd_str = cmd_str.replace("claude ", &format!("claude --resume {} ", claude_id));
            }
        }
    }

    // Name the session after its sidebar entry and tell it about its folder
    // siblings. Values travel as env vars so names with quotes or spaces can't
    // break the shell command.
    let mut identity_envs: Vec<(&str, String)> = Vec::new();
    if cmd_str.starts_with("claude ") {
        if let Some((name, roster)) = session_identity(&session_id) {
            if !cmd_str.contains(" -n ") && !cmd_str.contains("--name") {
                cmd_str = cmd_str.replacen("claude ", "claude -n \"$AGENT_HUB_SESSION_NAME\" ", 1);
                // Single line: imported sessions carry their whole first prompt as a name
                let address: String = name.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
                identity_envs.push(("AGENT_HUB_SESSION_NAME", address));
            }
            if let Some(roster) = roster {
                if !cmd_str.contains("--append-system-prompt") {
                    cmd_str = cmd_str.replacen("claude ", "claude --append-system-prompt \"$AGENT_HUB_ROSTER\" ", 1);
                    identity_envs.push(("AGENT_HUB_ROSTER", roster));
                }
            }
        }
    }

    // Have the CLI echo each stdin user message when it actually takes it in.
    // A message sent mid-turn waits in the CLI's queue until the next tool-call
    // boundary; the echo (matched on the uuid we send) is how the UI can tell
    // "queued" from "delivered".
    if cmd_str.starts_with("claude ")
        && cmd_str.contains("--input-format stream-json")
        && !cmd_str.contains("--replay-user-messages")
    {
        cmd_str = cmd_str.replacen("claude ", "claude --replay-user-messages ", 1);
    }
    // Next-prompt prediction after each turn (a `prompt_suggestion` line)
    if cmd_str.starts_with("claude ")
        && cmd_str.contains("--input-format stream-json")
        && !cmd_str.contains("--prompt-suggestions")
        && load_app_settings().map(|s| s.prompt_suggestions_enabled).unwrap_or(true)
    {
        cmd_str = cmd_str.replacen("claude ", "claude --prompt-suggestions ", 1);
    }

    let work_dir = working_dir
        .map(|d| shellexpand::tilde(&d).to_string())
        .unwrap_or_else(|| std::env::var("HOME").unwrap_or_else(|_| "/".to_string()));

    if cmd_str.trim().is_empty() {
        return Err(json_spawn_failed(&session_id, "Empty command".to_string()));
    }

    // Use an interactive shell to ensure PATH includes user-installed tools like nvm
    // GUI apps on macOS don't inherit the user's shell PATH
    // -i sources ~/.zshrc (where nvm is typically configured)
    // -l sources ~/.zprofile (login files)
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    let args: Vec<String> = ["-i", "-l", "-c", &cmd_str].iter().map(|a| a.to_string()).collect();

    // Changes to our own environment; None removes a variable
    let mut env: Vec<(String, Option<String>)> = Vec::new();
    for (key, value) in identity_envs {
        env.push((key.to_string(), Some(value)));
    }

    // The CLI leaves its Artifact tools out of --print sessions unless
    // this is set; without them a claude.ai/artifact link can't be opened.
    env.push(("CLAUDE_CODE_ARTIFACT".to_string(), Some("1".to_string())));

    // Parse custom environment variables (JSON string of key-value pairs)
    let custom_envs: std::collections::HashMap<String, String> = env_vars
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();

    // Apply global CLAUDE_CONFIG_DIR from app settings (if not overridden per-session)
    if let Some(expanded) = resolve_claude_config_dir(&custom_envs) {
        env.push(("CLAUDE_CONFIG_DIR".to_string(), Some(expanded)));
    }

    // Apply custom environment variables (per-session, can override global)
    // A value of "default" means "don't set this env var" (use the tool's built-in default)
    for (key, value) in &custom_envs {
        let set = !(value.eq_ignore_ascii_case("default") || value == "~");
        env.push((key.clone(), set.then(|| shellexpand::tilde(value).to_string())));
    }

    if kept::available().map_err(|e| json_spawn_failed(&session_id, e))? {
        return kept::spawn(&session_id, shell, args, work_dir, &env)
            .map_err(|e| json_spawn_failed(&session_id, format!("Failed to spawn process: {}", e)));
    }

    // Create channel for stdin
    let (stdin_tx, mut stdin_rx) = tokio::sync::mpsc::channel::<String>(100);

    // Create channel to signal when process is ready (registered in JSON_PROCESSES)
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();

    // Spawn the process in a tokio task
    std::thread::spawn(move || {
        let rt = tokio::runtime::Runtime::new().expect("Failed to create runtime");
        rt.block_on(async move {
            let mut cmd = Command::new(&shell);
            cmd.args(&args)
                .current_dir(&work_dir)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            for (key, value) in &env {
                match value {
                    Some(v) => cmd.env(key, v),
                    None => cmd.env_remove(key),
                };
            }

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    let _ = ready_tx.send(Err(json_spawn_failed(&session_id, format!("Failed to spawn process: {}", e))));
                    return;
                }
            };

            let child_id = child.id().unwrap_or(0);

            // Take ownership of stdin/stdout/stderr
            let mut stdin = child.stdin.take().expect("Failed to get stdin");
            let stdout = child.stdout.take().expect("Failed to get stdout");
            let stderr = child.stderr.take().expect("Failed to get stderr");

            // Create broadcast channel for WebSocket clients
            let (broadcast_tx, _rx) = broadcast::channel::<String>(256);

            register_json_process(&session_id, child_id, stdin_tx.clone(), broadcast_tx.clone(), false);

            // Signal that process is ready - WebSocket connections can now find it
            let _ = ready_tx.send(Ok(()));

            // Spawn task to handle stdin
            let session_id_stdin = session_id.clone();
            tokio::spawn(async move {
                while let Some(data) = stdin_rx.recv().await {
                    if let Err(e) = stdin.write_all(data.as_bytes()).await {
                        eprintln!("Error writing to stdin for {}: {}", session_id_stdin, e);
                        break;
                    }
                    if let Err(e) = stdin.flush().await {
                        eprintln!("Error flushing stdin for {}: {}", session_id_stdin, e);
                        break;
                    }
                }
            });

            // Spawn tasks to handle stdout, and stderr (usually non-JSON debug output)
            let (sid_out, tx_out) = (session_id.clone(), broadcast_tx.clone());
            let out = tokio::spawn(async move {
                let mut reader = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let now = chrono::Utc::now().timestamp_millis();
                    handle_json_line(&sid_out, line, now, false, &tx_out, None);
                }
            });
            let (sid_err, tx_err) = (session_id.clone(), broadcast_tx.clone());
            let err = tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let now = chrono::Utc::now().timestamp_millis();
                    handle_json_line(&sid_err, line, now, true, &tx_err, None);
                }
            });

            // Wait for process to exit
            let ended = child.wait().await.map(|s| s.code()).map_err(|e| e.to_string());
            // Its last lines first; something it left running can hold them open
            let _ = tokio::time::timeout(std::time::Duration::from_millis(500), async { tokio::join!(out, err) }).await;
            finish_json_process(&session_id, child_id, ended);
        });
    });

    // Wait for the process to be ready (registered in JSON_PROCESSES)
    // This ensures WebSocket connections can find the session immediately
    // Timeout after 10 seconds to avoid blocking forever
    match ready_rx.recv_timeout(std::time::Duration::from_secs(10)) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(e),
        Err(_) => Err("Timeout waiting for process to start".to_string()),
    }
}

/// Tell the windows a session couldn't start; returns the error for the caller.
#[cfg(not(target_os = "ios"))]
fn json_spawn_failed(session_id: &str, error: String) -> String {
    publish("json-process-error", serde_json::json!({ "session_id": session_id, "error": &error }));
    error
}

/// Held while a process's start or end is both recorded and announced, so a
/// replaced process can't be reported gone after its replacement started.
#[cfg(not(target_os = "ios"))]
static ANNOUNCING: Mutex<()> = Mutex::new(());

/// A session's process is running: make it reachable and say so.
#[cfg(not(target_os = "ios"))]
fn register_json_process(
    session_id: &str,
    child_id: u32,
    stdin: tokio::sync::mpsc::Sender<String>,
    broadcaster: broadcast::Sender<String>,
    kept: bool,
) {
    let announcing = ANNOUNCING.lock();
    JSON_PROCESSES.lock().insert(session_id.to_string(), JsonProcess { stdin, child_id, kept });
    JSON_BROADCASTERS.lock().insert(session_id.to_string(), broadcaster);
    lifecycle::registered(session_id, child_id);

    // A fresh process has no turn in flight, whatever the last one left
    set_busy(session_id, false);

    // Save the PID to database for crash recovery
    save_session_pid(session_id, Some(child_id));

    // Notify that process started
    publish("json-process-started", serde_json::json!({ "session_id": session_id }));

    drop(announcing);

    // Notify WebSocket clients that session started
    broadcast_session_status(session_id, true);
}

/// Handle one line a session's process printed. `at` is when it did, in ms;
/// `source` identifies the line when the keeper holds the process.
#[cfg(not(target_os = "ios"))]
fn handle_json_line(
    session_id: &str,
    line: String,
    at: i64,
    is_stderr: bool,
    broadcaster: &broadcast::Sender<String>,
    source: Option<&kept::Source>,
) {
    // Protocol lines about our own stdin traffic, not
    // conversation: handled here, never shown as messages
    if let Some((name, mut payload)) = stream_protocol_event(&line).filter(|_| !is_stderr) {
        if name == "json-command-lifecycle" {
            if let (Some(uuid), Some(state)) = (
                payload["command_uuid"].as_str(),
                payload["state"].as_str(),
            ) {
                settle_pending_delivery(session_id, uuid, state);
            }
        }
        // Mobile web gets the same events, e.g. "command_lifecycle"
        let mut mobile = payload.clone();
        mobile["type"] = serde_json::json!(name.trim_start_matches("json-").replace('-', "_"));
        mobile["sessionId"] = serde_json::json!(session_id);
        broadcast_to_session_subscribers(session_id, &mobile.to_string());

        payload["session_id"] = serde_json::json!(session_id);
        publish(name, payload);
        return;
    }

    // Parse JSON and emit structured message, which offloads parsing from the
    // frontend. On stderr some errors come as JSON too.
    let parsed = parse_claude_json(&line);
    lifecycle::heard(session_id, &line, parsed.as_ref());
    let Some(mut parsed) = parsed else {
        // Raw line, for debugging
        if !is_stderr {
            eprintln!("Failed to parse Claude JSON: {}", &line);
        }
        let data = line + "\n";
        publish("json-process-output", serde_json::json!({
            "session_id": session_id,
            "data": &data
        }));
        let _ = broadcaster.send(data);
        return;
    };

    let mut is_result = false;
    if !is_stderr {
        parsed.received_at = Some(at);
        // Detect processing state changes
        match parsed.msg_type.as_str() {
            "assistant" => {
                set_busy(session_id, true);
                broadcast_processing_status(session_id, true);
                record_cache_state_from_line(session_id, &line);
            }
            "result" => {
                is_result = true;
                TURN_STATE.lock().entry(session_id.to_string()).or_default().results += 1;
                set_busy(session_id, false);
                broadcast_processing_status(session_id, false);
            }
            _ => {}
        }
    }

    // Track message in backend-side buffer
    if let Ok(msg_value) = serde_json::to_value(&parsed) {
        append_session_message_from(session_id, msg_value, source);
    }
    // Save to DB on result messages (conversation turn complete)
    if is_result {
        save_session_messages_to_db(session_id);
        maybe_generate_session_title(session_id);
        if let Some(text) = serde_json::from_str::<serde_json::Value>(&line)
            .ok()
            .and_then(|v| v.get("result").and_then(|r| r.as_str()).map(|r| r.to_string()))
        {
            pr_review::on_turn_result(session_id, &text);
            client_api::turn_ended(session_id, &text, parsed.is_error == Some(true));
        }
    }

    // Emit pre-parsed message to Tauri frontend
    publish("json-process-message", serde_json::json!({
        "session_id": session_id,
        "message": parsed
    }));

    // Broadcast to mobile WebSocket subscribers (pre-parsed)
    let msg = serde_json::json!({
        "type": "chat_message",
        "sessionId": session_id,
        "message": parsed
    }).to_string();
    broadcast_to_session_subscribers(session_id, &msg);

    // Broadcast to legacy WebSocket clients (raw string for backward compat)
    let _ = broadcaster.send(line + "\n");
}

/// Clear a session's in-memory messages, saved or not.
#[cfg(not(target_os = "ios"))]
fn forget_session_messages(session_id: &str) {
    {
        let mut saved = SESSION_MESSAGES_SAVED.lock();
        SESSION_MESSAGES_DIRTY.lock().remove(session_id);
        saved.remove(session_id);
        let mut messages = SESSION_MESSAGES.lock();
        messages.remove(session_id);
        SESSION_MESSAGES_LOADED.lock().remove(session_id);
    }
}

/// Free a session's in-memory messages if the DB has them all.
#[cfg(not(target_os = "ios"))]
fn unload_session_messages(session_id: &str) {
    // Twice, for something said while the first save was writing
    for _ in 0..2 {
        persist_session_messages(session_id);
        let mut saved = SESSION_MESSAGES_SAVED.lock();
        let mut messages = SESSION_MESSAGES.lock();
        if messages.get(session_id).map_or(0, Vec::len) == saved.get(session_id).copied().unwrap_or(0) {
            messages.remove(session_id);
            saved.remove(session_id);
            SESSION_MESSAGES_LOADED.lock().remove(session_id);
            return;
        }
    }
}

/// A session's process has ended: say so, save what it said, and clear up.
#[cfg(not(target_os = "ios"))]
fn finish_json_process(session_id: &str, child_id: u32, ended: Result<Option<i32>, String>) {
    let mut retrying = false;
    match ended {
        Ok(code) => {
            let _announcing = ANNOUNCING.lock();
            // Stopping one on purpose, or replacing it, gives up its slot first
            let on_purpose = JSON_PROCESSES.lock().get(session_id).map(|p| p.child_id) != Some(child_id);
            retrying = !on_purpose && lifecycle::ended(session_id, child_id, code);
            publish("json-process-exit", serde_json::json!({
                "session_id": session_id,
                "exit_code": code,
                "retrying": retrying,
                "on_purpose": on_purpose,
                // With a replacement, it already is again
                "running": on_purpose && json_process_alive(session_id)
            }));
        }
        Err(e) => publish("json-process-error", serde_json::json!({
            "session_id": session_id,
            "error": format!("Process error: {}", e)
        })),
    };

    // The CLI's queue died with it. A retry sends what was in it again.
    if !retrying && owns_session_slot(session_id, child_id) {
        for (_, message) in PENDING_DELIVERY.lock().remove(session_id).unwrap_or_default() {
            let text = message["result"].as_str().unwrap_or_default();
            lifecycle::post_message(session_id, serde_json::json!({
                "type": "system",
                "result": format!("A queued message was never delivered:\n\n{}", text)
            }));
        }
    }

    // Save any remaining messages to DB before cleanup
    save_session_messages_to_db(session_id);

    // Only tear down if *this* child is still the registered process.
    //
    // The maps are keyed by session id alone, so a restart (model
    // switch, /reset) that spawns a replacement before this thread
    // notices the old exit would otherwise have the dying process
    // delete the live one's entries. The UI would still show the
    // session as running while every send failed with "Process not
    // found". Draining stdout/stderr and save_session_messages_to_db()
    // above make that window wide enough to hit in practice on a long
    // session - exactly when a model switch is most likely.
    {
        // A replacement registers under this too, so it can't slip in between
        let _announcing = ANNOUNCING.lock();
        if !owns_session_slot(session_id, child_id) {
            return;
        }
        JSON_PROCESSES.lock().remove(session_id);
        JSON_BROADCASTERS.lock().remove(session_id);
        unload_session_messages(session_id);
        if !retrying {
            kept::forget_queue(session_id);
        }
        set_busy(session_id, false);
        // Clear the PID from database
        save_session_pid(session_id, None);
    }
    client_api::process_gone(session_id);
    // Notify WebSocket clients that session stopped
    broadcast_session_status(session_id, false);
}

/// Write data to a JSON process stdin
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn write_to_process(session_id: String, data: String) -> Result<(), String> {
    let processes = JSON_PROCESSES.lock();
    if let Some(process) = processes.get(&session_id) {
        process.stdin.try_send(data.clone())
            .map_err(|e| format!("Failed to send to stdin: {}", e))?;
        lifecycle::wrote(&session_id, &data);
        kept::track_queued(&session_id, &data);
        // A user message starts (or queues into) a turn; mark it busy now so
        // an interrupt before the first assistant line still gets its fallback
        if data.contains("\"type\":\"user\"") {
            set_busy(&session_id, true);
        }
        if process.kept {
            kept::update_note(&session_id);
        }

        // Broadcast user message to WebSocket clients (mobile app)
        // so they can see messages typed on desktop
        drop(processes); // Release lock before acquiring another
        if let Some(tx) = {
            let broadcasters = JSON_BROADCASTERS.lock();
            broadcasters.get(&session_id).cloned()
        } {
            let _ = tx.send(data);
        }

        Ok(())
    } else {
        Err("Process not found".to_string())
    }
}

/// Interrupt the current turn of a JSON process.
///
/// Sends the stream-json `interrupt` control request on stdin, which ends the
/// turn but keeps the process - and the conversation - alive, like Esc in the
/// terminal UI. SIGINT used to be sent instead, but `claude --print` exits on
/// it, so the next message had to `--resume`, and when that failed the session
/// started over with no memory.
///
/// SIGINT stays as a fallback for a process too wedged to answer: if no turn
/// finishes within INTERRUPT_GRACE, the process is signalled.
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn interrupt_json_process(session_id: String) -> Result<(), String> {
    let (stdin, child_id) = {
        let processes = JSON_PROCESSES.lock();
        match processes.get(&session_id) {
            Some(p) => (p.stdin.clone(), p.child_id),
            None => return Err("Process not found".to_string()),
        }
    };
    lifecycle::interrupted(&session_id);
    let results_before = TURN_STATE.lock().get(&session_id).map_or(0, |t| t.results);

    let request = serde_json::json!({
        "type": "control_request",
        "request_id": format!("interrupt-{}", uuid::Uuid::new_v4()),
        "request": { "subtype": "interrupt" }
    }).to_string() + "\n";
    let sent = stdin.try_send(request).is_ok();

    let sigint = move || {
        if child_id > 0 {
            unsafe { libc::kill(child_id as i32, libc::SIGINT); }
        }
    };
    if !sent {
        sigint();
        return Ok(());
    }

    std::thread::spawn(move || {
        std::thread::sleep(INTERRUPT_GRACE);
        if !owns_session_slot(&session_id, child_id) {
            return;
        }
        if !JSON_PROCESSES.lock().contains_key(&session_id) {
            return;
        }
        let stuck = TURN_STATE
            .lock()
            .get(&session_id)
            .map_or(false, |t| t.busy && t.results == results_before);
        if stuck {
            eprintln!("[interrupt] {} ignored the interrupt request; sending SIGINT", session_id);
            sigint();
        }
    });
    Ok(())
}

/// Send a stream-json control request (side_question, get_context_usage,
/// set_model, cancel_async_message, ...) to a running session. Returns the
/// request id; the CLI's answer arrives as a `json-control-response` event
/// carrying it. `request` is the inner object, e.g. `{"subtype":"set_model",
/// "model":"sonnet"}`.
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn send_control_request(session_id: String, request: serde_json::Value) -> Result<String, String> {
    let subtype = request.get("subtype").and_then(|v| v.as_str()).ok_or("request.subtype is required")?;
    let stdin = {
        let processes = JSON_PROCESSES.lock();
        processes.get(&session_id).map(|p| p.stdin.clone()).ok_or("Process not found")?
    };
    let request_id = format!("{}-{}", subtype, uuid::Uuid::new_v4());
    let line = serde_json::json!({
        "type": "control_request",
        "request_id": &request_id,
        "request": request,
    }).to_string() + "\n";
    stdin.try_send(line).map_err(|e| format!("Failed to send to stdin: {}", e))?;
    Ok(request_id)
}

/// Kill a JSON process
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn kill_json_process(session_id: String) -> Result<(), String> {
    let mut processes = JSON_PROCESSES.lock();
    if let Some(process) = processes.remove(&session_id) {
        // Kill the process using its PID
        unsafe {
            libc::kill(process.child_id as i32, libc::SIGTERM);
        }
        // Give it a moment to terminate gracefully, then force kill
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(500));
            unsafe {
                libc::kill(process.child_id as i32, libc::SIGKILL);
            }
        });
    }
    Ok(())
}

/// Internal: Compress and save buffer content to the database only (no SESSION_MESSAGES update)
fn save_terminal_buffer_to_db(session_id: &str, buffer_content: &str) -> Result<(), String> {
    // Compress the buffer content using gzip
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(buffer_content.as_bytes())
        .map_err(|e| format!("Failed to compress buffer: {}", e))?;
    let compressed = encoder
        .finish()
        .map_err(|e| format!("Failed to finish compression: {}", e))?;

    // Encode to base64 for safe text storage
    let encoded = BASE64.encode(&compressed);

    let mut conn = DB_CONNECTION.lock();
    let now = chrono::Utc::now().to_rfc3339();

    // The buffer is the complete history, so the chunks are now part of it
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT OR REPLACE INTO terminal_buffers (session_id, buffer_data, updated_at)
         VALUES (?1, ?2, ?3)",
        params![session_id, encoded, now],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM history_chunks WHERE session_id = ?1", params![session_id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

/// Compress and save terminal buffer content to the database
/// Called from the desktop frontend. Also updates in-memory SESSION_MESSAGES
/// to stay in sync (desktop has the most complete view of messages).
/// `async` keeps the parse + gzip of a large buffer off the main thread.
#[tauri::command(async)]
fn save_terminal_buffer(session_id: String, buffer_content: String) -> Result<(), String> {
    // Update in-memory SESSION_MESSAGES when desktop saves (desktop has the most complete view)
    #[cfg(not(target_os = "ios"))]
    {
        let db_messages = parse_buffer_to_messages(&buffer_content);
        if !db_messages.is_empty() {
            let mut saved = SESSION_MESSAGES_SAVED.lock();
            save_terminal_buffer_to_db(&session_id, &buffer_content)?;
            saved.insert(session_id.clone(), db_messages.len());
            let handled = kept::handled(&session_id);
            kept::save_progress(&DB_CONNECTION.lock(), &handled)?;
            kept::saved(&handled);
            let mut messages = SESSION_MESSAGES.lock();
            client_api::replaced(&session_id, &db_messages);
            messages.insert(session_id.clone(), db_messages);
            SESSION_MESSAGES_LOADED.lock().insert(session_id);
            return Ok(());
        }
    }

    save_terminal_buffer_to_db(&session_id, &buffer_content)
}

/// Record a chat message that originated in the desktop UI (typed user
/// messages, local system notes). Stream output is already tracked by the
/// stdout reader, so the frontend only reports what the backend can't see -
/// it used to re-send the session's entire history on every message instead.
#[tauri::command]
fn append_chat_message(session_id: String, message: serde_json::Value) -> Result<(), String> {
    #[cfg(not(target_os = "ios"))]
    {
        // What was typed exists nowhere else yet, so don't leave it to the 30s flush
        let typed = message.get("type").and_then(|t| t.as_str()) == Some("user");
        append_session_message(&session_id, message);
        if typed {
            std::thread::spawn(move || persist_session_messages(&session_id));
        }
    }
    #[cfg(target_os = "ios")]
    let _ = (session_id, message);
    Ok(())
}

/// Persist every session with unsaved messages. Turn end and process exit
/// already save; this covers local notes and quitting mid-turn. The write
/// happens on a worker thread so the command returns immediately.
#[tauri::command]
fn flush_chat_messages() {
    #[cfg(not(target_os = "ios"))]
    {
        let dirty: Vec<String> = SESSION_MESSAGES_DIRTY.lock().iter().cloned().collect();
        if dirty.is_empty() {
            return;
        }
        std::thread::spawn(move || {
            for session_id in dirty {
                persist_session_messages(&session_id);
            }
        });
    }
}

/// Load and decompress terminal buffer content from the database
/// Returns the raw terminal content to be written to xterm.js
#[tauri::command]
fn load_terminal_buffer(session_id: String) -> Result<Option<String>, String> {
    let conn = DB_CONNECTION.lock();

    let result: Result<String, _> = conn.query_row(
        "SELECT buffer_data FROM terminal_buffers WHERE session_id = ?1",
        params![session_id],
        |row| row.get(0),
    );

    let encoded = match result {
        Ok(encoded) => Some(encoded),
        Err(rusqlite::Error::QueryReturnedNoRows) => None,
        Err(e) => return Err(e.to_string()),
    };
    let lines = load_history_chunks(&conn, &session_id)?;
    drop(conn);

    let base = match encoded {
        Some(encoded) => {
            // Decode from base64
            let compressed = BASE64
                .decode(&encoded)
                .map_err(|e| format!("Failed to decode buffer: {}", e))?;

            // Decompress using gzip
            let mut decoder = GzDecoder::new(&compressed[..]);
            let mut decompressed = String::new();
            decoder
                .read_to_string(&mut decompressed)
                .map_err(|e| format!("Failed to decompress buffer: {}", e))?;
            Some(decompressed)
        }
        None => None,
    };
    Ok(join_history(base, lines))
}

/// Delete terminal buffer when session is deleted
#[tauri::command]
fn delete_terminal_buffer(session_id: String) -> Result<(), String> {
    let conn = DB_CONNECTION.lock();
    conn.execute(
        "DELETE FROM terminal_buffers WHERE session_id = ?1",
        params![session_id],
    )
    .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM history_chunks WHERE session_id = ?1", params![session_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Get the web server port (for frontend to know which port to use for remote access)
#[tauri::command]
fn get_web_server_port() -> Result<Option<u16>, String> {
    let port = WEB_SERVER_PORT.lock();
    Ok(*port)
}

/// Hand the local API token to our own webview.
///
/// The webview posts JS execution results back over HTTP to /api/mcp/result,
/// which is gated on this token. It reaches us over Tauri IPC, so a web page in
/// an ordinary browser cannot call it.
#[tauri::command]
fn get_local_api_token() -> String {
    LOCAL_TOKEN.clone()
}

/// Get local IP addresses for remote access URL display
#[tauri::command]
fn get_local_ips() -> Vec<String> {
    use std::net::IpAddr;

    let mut ips = Vec::new();

    // Get the local IP address (primary network interface)
    if let Ok(ip) = local_ip_address::local_ip() {
        ips.push(ip.to_string());
    }

    // Also try to get all local IPs for multi-interface systems
    if let Ok(network_interfaces) = local_ip_address::list_afinet_netifas() {
        for (_, ip) in network_interfaces {
            // Skip loopback addresses
            if ip.is_loopback() {
                continue;
            }

            // Skip IPv6 link-local addresses (fe80::) - not useful for remote access
            if let IpAddr::V6(v6) = ip {
                // Check for link-local (starts with fe80)
                let segments = v6.segments();
                if segments[0] == 0xfe80 {
                    continue;
                }
            }

            let ip_str = ip.to_string();
            // Skip already-added addresses
            if !ips.contains(&ip_str) {
                ips.push(ip_str);
            }
        }
    }

    ips
}

fn get_config_path() -> PathBuf {
    let data_dir = dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(get_app_data_dir_name());
    std::fs::create_dir_all(&data_dir).ok();
    data_dir.join("config.json")
}

/// Durable notes file for a scheduled job. Each firing now runs in a fresh
/// Claude session, so this file is the only thing that carries between runs.
/// Plain Markdown on disk on purpose: the job edits it with its normal file
/// tools, and the user can read or reset it without going through the app.
fn job_memory_path(job_id: &str) -> PathBuf {
    let dir = dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(get_app_data_dir_name())
        .join("job_memory");
    std::fs::create_dir_all(&dir).ok();
    dir.join(format!("{}.md", job_id))
}

/// Frame a job's prompt with its carry-over notes. Split out from fire_job so
/// the wording is testable without spawning a process.
fn build_scheduled_prompt(prompt: &str, memory_path: &str, memory: &str) -> String {
    let notes = memory.trim();
    let notes_block = if notes.is_empty() {
        "(empty - either this is the first run or the last run saved nothing)"
    } else {
        notes
    };
    format!(
        "{prompt}\n\n\
         ---\n\
         This is a scheduled run in a fresh session. Nothing from previous runs is in your \
         context except the notes below.\n\n\
         Notes from previous runs ({memory_path}):\n\
         {notes_block}\n\n\
         Updating those notes is part of the job, not an optional extra - they are the only \
         thing the next run will have. Finish by writing the full replacement text to \
         {memory_path}: what the next run needs to compare against, what you already \
         reported, anything left unfinished. Keep it brief, since it is prepended to every \
         future run. Skip the write only if the notes above are already accurate."
    )
}

fn get_window_state_path() -> PathBuf {
    let data_dir = dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(get_app_data_dir_name());
    std::fs::create_dir_all(&data_dir).ok();
    data_dir.join("window_state.json")
}

/// Save window state to config file. The pop-out list is owned by the Rust
/// side (see open_session_window and friends); the frontend's copy is
/// whatever it loaded at launch, so it is not allowed to overwrite it.
#[tauri::command]
fn save_window_state(state: WindowState) -> Result<(), String> {
    let mut state = state;
    let on_disk = read_window_state();
    state.popouts = on_disk.popouts;
    state.pr_window = on_disk.pr_window;
    state.pr_window_open = on_disk.pr_window_open;
    write_window_state_raw(&state)
}

fn write_window_state_raw(state: &WindowState) -> Result<(), String> {
    let path = get_window_state_path();
    let json = serde_json::to_string_pretty(state)
        .map_err(|e| format!("Failed to serialize window state: {}", e))?;
    std::fs::write(&path, json)
        .map_err(|e| format!("Failed to write window state: {}", e))?;
    Ok(())
}

/// Load window state from config file
#[tauri::command]
fn load_window_state() -> Result<WindowState, String> {
    let path = get_window_state_path();
    if !path.exists() {
        return Ok(WindowState::default());
    }
    let json = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read window state: {}", e))?;
    let state: WindowState = serde_json::from_str(&json)
        .map_err(|e| format!("Failed to parse window state: {}", e))?;
    Ok(state)
}

// ---- AI session subtitles -----------------------------------------------------
//
// After a turn ends, a short Haiku call summarizes what the session is working
// on ("Auctria Stripe setup") for the sidebar. It goes through `claude -p` on
// the user's own login, like every other Claude call the app makes, so it needs
// no API key. Claude Code writes such titles itself for interactive sessions,
// but a session started with `-n <name>` gets a custom-title record instead,
// so the app has to produce its own.

const AI_TITLE_MODEL: &str = "claude-haiku-4-5";
const AI_TITLE_MIN_INTERVAL_SECS: u64 = 180;
const AI_TITLE_MIN_NEW_TURNS: usize = 3;

struct AiTitleState {
    in_flight: bool,
    last_at: Option<std::time::Instant>,
    user_turns_at_last: usize,
}

static AI_TITLE_STATE: Lazy<Mutex<HashMap<String, AiTitleState>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Text of a message the user would read: what they typed, or the assistant's
/// prose (never tool calls or tool results).
fn readable_message_text(msg: &serde_json::Value) -> Option<(&'static str, String)> {
    let kind = msg.get("type").and_then(|t| t.as_str())?;
    // Subagent output is a level below the conversation
    if msg.get("parent_tool_use_id").map_or(false, |v| !v.is_null()) {
        return None;
    }
    // Written by the CLI (a compaction summary, say), not typed by the user
    if msg.get("isSynthetic").and_then(|v| v.as_bool()) == Some(true) {
        return None;
    }
    let content = msg.get("result").or_else(|| msg.get("message").and_then(|m| m.get("content")));
    match kind {
        "user" => {
            let text = content.and_then(|c| c.as_str())?.trim().to_string();
            if text.is_empty() { None } else { Some(("user", text)) }
        }
        "assistant" => {
            let blocks = content.and_then(|c| c.as_array())?;
            let text: String = blocks
                .iter()
                .filter(|b| b.get("type").and_then(|t| t.as_str()) == Some("text"))
                .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("\n")
                .trim()
                .to_string();
            if text.is_empty() { None } else { Some(("assistant", text)) }
        }
        _ => None,
    }
}

/// The recent conversation, shaped for the title prompt: the last few
/// exchanges, each trimmed, capped in total so the call stays cheap.
fn build_title_excerpt(session_id: &str) -> (usize, String) {
    let messages = SESSION_MESSAGES.lock();
    let msgs = match messages.get(session_id) {
        Some(m) => m,
        None => return (0, String::new()),
    };
    let readable: Vec<(&'static str, String)> = msgs.iter().filter_map(readable_message_text).collect();
    let user_turns = readable.iter().filter(|(k, _)| *k == "user").count();
    let mut parts: Vec<String> = Vec::new();
    let mut total = 0usize;
    for (kind, text) in readable.iter().rev() {
        let mut t: String = text.chars().take(500).collect();
        if t.len() < text.len() { t.push_str(" …"); }
        total += t.len();
        parts.push(format!("{}: {}", kind, t));
        if parts.len() >= 12 || total > 5000 { break; }
    }
    parts.reverse();
    (user_turns, parts.join("\n\n"))
}

/// Decide whether this session is due for a new subtitle and, if so, produce
/// one on a worker thread. Called from the stream reader on every turn end.
fn maybe_generate_session_title(session_id: &str) {
    if !load_app_settings().map(|s| s.ai_titles_enabled).unwrap_or(true) {
        return;
    }
    let (user_turns, excerpt) = build_title_excerpt(session_id);
    if user_turns == 0 || excerpt.len() < 40 {
        return;
    }
    let has_title = load_sessions()
        .ok()
        .and_then(|list| list.into_iter().find(|s| s.id == session_id))
        .map_or(false, |s| s.ai_title.as_deref().map_or(false, |t| !t.is_empty()));
    {
        let mut states = AI_TITLE_STATE.lock();
        let state = states.entry(session_id.to_string()).or_insert(AiTitleState {
            in_flight: false,
            last_at: None,
            user_turns_at_last: 0,
        });
        if state.in_flight {
            return;
        }
        if has_title {
            // Only revisit once the conversation has moved on and some time passed
            let enough_turns = user_turns >= state.user_turns_at_last + AI_TITLE_MIN_NEW_TURNS;
            let enough_time = state.last_at.map_or(true, |t| t.elapsed().as_secs() >= AI_TITLE_MIN_INTERVAL_SECS);
            if !(enough_turns && enough_time) && state.last_at.is_some() {
                return;
            }
            if state.last_at.is_none() {
                // Title from a previous launch: treat it as current and wait for movement
                state.last_at = Some(std::time::Instant::now());
                state.user_turns_at_last = user_turns;
                return;
            }
        }
        state.in_flight = true;
        state.last_at = Some(std::time::Instant::now());
        state.user_turns_at_last = user_turns;
    }

    let session_id = session_id.to_string();
    std::thread::spawn(move || {
        let result = run_title_generation(&excerpt);
        {
            let mut states = AI_TITLE_STATE.lock();
            if let Some(state) = states.get_mut(&session_id) {
                state.in_flight = false;
            }
        }
        match result {
            Ok(title) => {
                let saved = {
                    let conn = DB_CONNECTION.lock();
                    conn.execute("UPDATE sessions SET ai_title = ?1 WHERE id = ?2", rusqlite::params![title, session_id])
                };
                if let Err(e) = saved {
                    eprintln!("[ai-title] failed to save title for {}: {}", session_id, e);
                    return;
                }
                publish("session-title-updated", serde_json::json!({
                    "session_id": session_id,
                    "title": title
                }));
                if let Some(session) = load_sessions().ok().and_then(|l| l.into_iter().find(|s| s.id == session_id)) {
                    broadcast_session_updated(&session);
                }
            }
            Err(e) => eprintln!("[ai-title] {}: {}", session_id, e),
        }
    });
}

/// Drop OSC (`ESC ] ... BEL` / `ESC ] ... ESC \\`) and CSI (`ESC [ ... m`)
/// sequences, keeping the printable text between them.
fn strip_terminal_escapes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\x1b' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some(']') => {
                // OSC: runs to BEL or ESC \
                let mut prev = '\0';
                for n in chars.by_ref() {
                    if n == '\x07' || (prev == '\x1b' && n == '\\') {
                        break;
                    }
                    prev = n;
                }
            }
            Some('[') => {
                // CSI: parameter bytes then one final byte in 0x40..=0x7e
                for n in chars.by_ref() {
                    if ('\x40'..='\x7e').contains(&n) {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// One `claude -p` call on Haiku with the excerpt on stdin. Returns the title.
fn run_title_generation(excerpt: &str) -> Result<String, String> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let home_dir = dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "/Users".to_string());
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    let existing_path = std::env::var("PATH").unwrap_or_default();
    let enhanced_path = format!(
        "{}/.local/bin:{}/.nvm/versions/node/v24.10.0/bin:{}/.cargo/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:{}",
        home_dir, home_dir, home_dir, existing_path
    );
    // No session file, no tools, no hooks worth keeping: this is a one-shot
    // classification call, not a session.
    let cmd_str = format!(
        "claude -p --no-session-persistence --model {} --output-format text --tools \"\"",
        AI_TITLE_MODEL
    );
    let prompt = format!(
        "Below is an excerpt from a conversation between a user and a coding agent. \
         Reply with a title of at most six words that says what the conversation is working on, \
         the way a terminal tab title would. Prefer the specific subject over generic words. \
         No quotes, no trailing period, nothing but the title.\n\n---\n{}\n---",
        excerpt
    );

    let mut cmd = Command::new(&shell);
    cmd.args(["-i", "-l", "-c", &cmd_str])
        .current_dir(&home_dir)
        .env("HOME", &home_dir)
        .env("PATH", &enhanced_path)
        .env("SHELL", &shell)
        .env("LANG", "en_US.UTF-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(dir) = resolve_claude_config_dir(&std::collections::HashMap::new()) {
        cmd.env("CLAUDE_CONFIG_DIR", dir);
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn failed: {}", e))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(prompt.as_bytes());
    }
    // A hung CLI must not leak a process; give it 90 seconds
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if std::time::Instant::now() > deadline {
                    let _ = child.kill();
                    return Err("timed out".to_string());
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            Err(e) => return Err(format!("wait failed: {}", e)),
        }
    }
    let output = child.wait_with_output().map_err(|e| format!("read failed: {}", e))?;
    if !output.status.success() {
        return Err(format!("claude exited with {}", output.status));
    }
    // The login shell's rc files can print terminal escape sequences (iTerm
    // shell integration does) ahead of the CLI's own output
    let raw = strip_terminal_escapes(&String::from_utf8_lossy(&output.stdout));
    // First non-empty line, stripped of quotes and trailing punctuation
    let title = raw
        .lines()
        .map(|l| l.trim().trim_matches(|c| c == '"' || c == '\'' || c == '`').trim_end_matches('.').trim())
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_string();
    if title.is_empty() || title.chars().count() > 80 || title.contains('\n') {
        return Err(format!("unusable title: {:?}", raw.trim()));
    }
    Ok(title)
}

// ---- Pop-out session windows ------------------------------------------------
//
// A session can be shown in its own window (label `session-<id>`) so it can
// live on another monitor. The window loads the same frontend, which reads
// its label and renders only that session; the backend is shared, so PTYs and
// Claude processes are unaffected.

const POPOUT_LABEL_PREFIX: &str = "session-";

/// Set while the app is shutting down, so pop-out windows being torn down
/// aren't mistaken for the user closing them (which forgets their state).
static EXITING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn popout_label(session_id: &str) -> String {
    format!("{}{}", POPOUT_LABEL_PREFIX, session_id)
}

fn read_window_state() -> WindowState {
    load_window_state().unwrap_or_default()
}

fn write_window_state(state: &WindowState) -> Result<(), String> {
    write_window_state_raw(state)
}

/// Open (or focus) the pop-out window for a session.
#[tauri::command]
fn open_session_window(app: AppHandle, session_id: String, title: String) -> Result<(), String> {
    let label = popout_label(&session_id);
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(());
    }
    let saved = read_window_state()
        .popouts
        .into_iter()
        .find(|p| p.session_id == session_id);

    let mut builder = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App("index.html".into()))
        .title(&title)
        .min_inner_size(480.0, 360.0);
    match &saved {
        Some(p) if p.width.is_some() && p.height.is_some() => {
            builder = builder.inner_size(p.width.unwrap() as f64, p.height.unwrap() as f64);
        }
        _ => {
            builder = builder.inner_size(1000.0, 720.0);
        }
    }
    if let Some(p) = &saved {
        if let (Some(x), Some(y)) = (p.x, p.y) {
            builder = builder.position(x as f64, y as f64);
        }
    } else if let Some(main) = app.get_webview_window("main") {
        // Cascade off the main window so the new one is obviously new
        if let Ok(pos) = main.outer_position() {
            let scale = main.scale_factor().unwrap_or(1.0);
            builder = builder.position(pos.x as f64 / scale + 60.0, pos.y as f64 / scale + 60.0);
        }
    }
    let window = builder.build().map_err(|e| format!("Failed to open session window: {}", e))?;
    let _ = window.set_focus();

    // Remember it so the layout comes back next launch
    let mut state = read_window_state();
    if !state.popouts.iter().any(|p| p.session_id == session_id) {
        state.popouts.push(PopoutState { session_id, ..Default::default() });
        write_window_state(&state)?;
    }
    Ok(())
}

/// A pop-out window moved or resized: remember where it is.
#[tauri::command]
fn save_popout_state(session_id: String, x: i32, y: i32, width: u32, height: u32) -> Result<(), String> {
    let mut state = read_window_state();
    match state.popouts.iter_mut().find(|p| p.session_id == session_id) {
        Some(p) => {
            p.x = Some(x);
            p.y = Some(y);
            p.width = Some(width);
            p.height = Some(height);
        }
        None => state.popouts.push(PopoutState {
            session_id,
            x: Some(x),
            y: Some(y),
            width: Some(width),
            height: Some(height),
        }),
    }
    write_window_state(&state)
}

/// Pop-out windows to reopen on launch.
#[tauri::command]
fn list_popouts() -> Vec<PopoutState> {
    read_window_state().popouts
}

/// Drop a session's pop-out from the saved layout (the user closed it).
fn forget_popout(session_id: &str) {
    let mut state = read_window_state();
    let before = state.popouts.len();
    state.popouts.retain(|p| p.session_id != session_id);
    if state.popouts.len() != before {
        let _ = write_window_state(&state);
    }
}

/// Close every pop-out window without forgetting its saved geometry.
fn close_all_popouts(app: &AppHandle) {
    EXITING.store(true, std::sync::atomic::Ordering::Relaxed);
    for (label, window) in app.webview_windows() {
        if label.starts_with(POPOUT_LABEL_PREFIX) || label == pr_review::PR_WINDOW_LABEL {
            let _ = window.close();
        }
    }
}

/// Route a menu action to the window the user is looking at. Pop-outs load
/// the same frontend, so a broadcast would make every window act on it.
fn emit_menu(app: &AppHandle, id: &str) {
    let focused = app
        .webview_windows()
        .into_iter()
        .find(|(_, w)| w.is_focused().unwrap_or(false))
        .map(|(label, _)| label);
    let target = focused.unwrap_or_else(|| "main".to_string());
    // Broadcast with the target named: JS listeners see every emit regardless
    // of target, and filter on `window` themselves
    publish("menu-event", serde_json::json!({ "id": id, "window": target }));
}

/// Save app settings to config file
#[tauri::command]
fn save_app_settings(settings: AppSettings) -> Result<(), String> {
    let path = get_config_path();
    let json = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("Failed to serialize settings: {}", e))?;
    std::fs::write(&path, json)
        .map_err(|e| format!("Failed to write settings: {}", e))?;
    Ok(())
}

/// Load app settings from config file
#[tauri::command]
fn load_app_settings() -> Result<AppSettings, String> {
    let path = get_config_path();
    if !path.exists() {
        return Ok(AppSettings::default());
    }
    let json = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read settings: {}", e))?;
    let settings: AppSettings = serde_json::from_str(&json)
        .map_err(|e| format!("Failed to parse settings: {}", e))?;
    Ok(settings)
}

/// Read an image file and return as base64
#[tauri::command]
fn read_image_file(path: String) -> Result<String, String> {
    use base64::Engine;

    // Expand ~ to home directory
    let expanded_path = shellexpand::tilde(&path);
    let file_path = std::path::Path::new(expanded_path.as_ref());

    if !file_path.exists() {
        return Err(format!("File not found: {}", path));
    }

    // Read file contents
    let contents = std::fs::read(file_path)
        .map_err(|e| format!("Failed to read file: {}", e))?;

    // Determine media type from extension
    let media_type = match file_path.extension().and_then(|e| e.to_str()) {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        _ => "application/octet-stream",
    };

    // Encode as base64 data URL
    let base64_data = base64::engine::general_purpose::STANDARD.encode(&contents);
    Ok(format!("data:{};base64,{}", media_type, base64_data))
}

/// Which of these paths exist on disk. The chat uses it to decide which
/// path-looking code spans to turn into links, so an app route like
/// `/fast-start` stays plain text.
#[tauri::command]
fn existing_paths(paths: Vec<String>) -> Vec<bool> {
    paths
        .iter()
        .map(|p| std::path::Path::new(shellexpand::tilde(p).as_ref()).exists())
        .collect()
}

/// Open a local file or folder with its default app, like `open <path>`.
/// Done here rather than through the opener plugin's JS API, whose open-path
/// scope would otherwise have to allow every path on disk.
#[tauri::command]
fn open_local_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let expanded = shellexpand::tilde(&path).into_owned();
    // `open` exits before failing, so a missing file would otherwise "succeed"
    if !std::path::Path::new(&expanded).exists() {
        return Err(format!("File not found: {}", path));
    }
    app.opener().open_path(expanded, None::<&str>).map_err(|e| e.to_string())
}

/// Show a local file or folder selected in Finder.
#[tauri::command]
fn reveal_local_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let expanded = shellexpand::tilde(&path).into_owned();
    // `open` exits before failing, so a missing file would otherwise "succeed"
    if !std::path::Path::new(&expanded).exists() {
        return Err(format!("File not found: {}", path));
    }
    app.opener().reveal_item_in_dir(expanded).map_err(|e| e.to_string())
}

/// Read a text file and return its contents
#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    let expanded_path = shellexpand::tilde(&path);
    let file_path = std::path::Path::new(expanded_path.as_ref());

    if !file_path.exists() {
        return Err(format!("File not found: {}", path));
    }

    std::fs::read_to_string(file_path)
        .map_err(|e| format!("Failed to read file: {}", e))
}

/// Find the most recently modified plan file in ~/.claude/plans/
#[tauri::command]
fn find_latest_plan_file() -> Result<String, String> {
    let home = dirs::home_dir().ok_or("Could not find home directory")?;
    let plans_dir = home.join(".claude").join("plans");

    if !plans_dir.exists() {
        return Err("Plans directory does not exist".to_string());
    }

    let mut latest: Option<(std::path::PathBuf, std::time::SystemTime)> = None;

    if let Ok(entries) = std::fs::read_dir(&plans_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().map_or(false, |e| e == "md") {
                if let Ok(metadata) = path.metadata() {
                    if let Ok(modified) = metadata.modified() {
                        if latest.as_ref().map_or(true, |(_, t)| modified > *t) {
                            latest = Some((path, modified));
                        }
                    }
                }
            }
        }
    }

    latest
        .map(|(path, _)| path.to_string_lossy().to_string())
        .ok_or("No plan files found".to_string())
}

/// MCP callback - receives results from JS execution
#[cfg(not(target_os = "ios"))]
#[tauri::command]
fn mcp_callback(request_id: String, result: String) {
    mcp::resolve_mcp_request(request_id, result);
}

#[cfg(not(target_os = "ios"))]
fn create_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    // App menu (macOS standard - has Quit)
    let about_text = format!("About {}", APP_NAME);
    let hide_text = format!("Hide {}", APP_NAME);
    let quit_text = format!("Quit {}", APP_NAME);

    let settings = MenuItem::with_id(app, "settings", "Settings...", true, Some("CmdOrCtrl+,"))?;
    let restart = MenuItem::with_id(app, "restart_app", format!("Restart {}", APP_NAME), true, None::<&str>)?;

    let app_menu = Submenu::with_items(
        app,
        APP_NAME,
        true,
        &[
            &PredefinedMenuItem::about(app, Some(&about_text), None)?,
            &PredefinedMenuItem::separator(app)?,
            &settings,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, Some("Services"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some(&hide_text))?,
            &PredefinedMenuItem::hide_others(app, Some("Hide Others"))?,
            &PredefinedMenuItem::show_all(app, Some("Show All"))?,
            &PredefinedMenuItem::separator(app)?,
            &restart,
            &PredefinedMenuItem::quit(app, Some(&quit_text))?,
        ],
    )?;

    // File menu
    let new_session = MenuItem::with_id(app, "new_session", "New Session", true, Some("CmdOrCtrl+T"))?;
    let close_session = MenuItem::with_id(app, "close_session", "Close Session", true, Some("CmdOrCtrl+W"))?;

    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &new_session,
            &close_session,
        ],
    )?;

    // Edit menu
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, Some("Undo"))?,
            &PredefinedMenuItem::redo(app, Some("Redo"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some("Cut"))?,
            &PredefinedMenuItem::copy(app, Some("Copy"))?,
            &PredefinedMenuItem::paste(app, Some("Paste"))?,
            &PredefinedMenuItem::select_all(app, Some("Select All"))?,
        ],
    )?;

    // View menu
    let toggle_sidebar = MenuItem::with_id(app, "toggle_sidebar", "Toggle Sidebar", true, Some("CmdOrCtrl+B"))?;
    let zoom_in = MenuItem::with_id(app, "zoom_in", "Zoom In", true, Some("CmdOrCtrl+Plus"))?;
    let zoom_out = MenuItem::with_id(app, "zoom_out", "Zoom Out", true, Some("CmdOrCtrl+-"))?;
    let reset_zoom = MenuItem::with_id(app, "reset_zoom", "Reset Zoom", true, Some("CmdOrCtrl+0"))?;

    let pr_reviews = MenuItem::with_id(app, "pr_reviews", "PR Reviews", true, Some("CmdOrCtrl+Shift+P"))?;

    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &toggle_sidebar,
            &pr_reviews,
            &PredefinedMenuItem::separator(app)?,
            &zoom_in,
            &zoom_out,
            &reset_zoom,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, Some("Toggle Full Screen"))?,
        ],
    )?;

    // Session menu
    let rename_session = MenuItem::with_id(app, "rename_session", "Rename Session", true, Some("CmdOrCtrl+I"))?;
    let duplicate_session = MenuItem::with_id(app, "duplicate_session", "Duplicate Session", true, Some("CmdOrCtrl+Shift+D"))?;
    let reset_session_id = MenuItem::with_id(app, "reset_session_id", "Reset Session ID", true, None::<&str>)?;
    let browse_claude_sessions = MenuItem::with_id(app, "browse_claude_sessions", "Browse Claude Sessions...", true, Some("CmdOrCtrl+Shift+R"))?;
    let next_session = MenuItem::with_id(app, "next_session", "Next Session", true, Some("Ctrl+Tab"))?;
    let prev_session = MenuItem::with_id(app, "prev_session", "Previous Session", true, Some("Ctrl+Shift+Tab"))?;

    let session_menu = Submenu::with_items(
        app,
        "Session",
        true,
        &[
            &rename_session,
            &duplicate_session,
            &reset_session_id,
            &PredefinedMenuItem::separator(app)?,
            &browse_claude_sessions,
            &PredefinedMenuItem::separator(app)?,
            &next_session,
            &prev_session,
        ],
    )?;

    // History menu - starts with "No Recently Closed" placeholder
    let no_recent = MenuItem::with_id(app, "no_recent", "No Recently Closed", false, None::<&str>)?;

    let history_menu = Submenu::with_items(
        app,
        "History",
        true,
        &[
            &no_recent,
        ],
    )?;

    // Store history menu for dynamic updates
    *HISTORY_MENU.lock() = Some(history_menu.clone());

    // Window menu
    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some("Minimize"))?,
            &PredefinedMenuItem::maximize(app, Some("Zoom"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, Some("Close Window"))?,
        ],
    )?;

    // Help menu
    let help_about_text = format!("About {}", APP_NAME);
    let about = MenuItem::with_id(app, "about", &help_about_text, true, None::<&str>)?;

    let help_menu = Submenu::with_items(
        app,
        "Help",
        true,
        &[
            &about,
        ],
    )?;

    // Build the menu (app_menu first for macOS standard layout)
    Menu::with_items(
        app,
        &[
            &app_menu,
            &file_menu,
            &edit_menu,
            &view_menu,
            &history_menu,
            &session_menu,
            &window_menu,
            &help_menu,
        ],
    )
}

// ============== Web API ==============

// Port configuration - dev and prod use different ports to avoid conflicts
// Prod: 3847 (fixed, no fallback - it's the primary instance)
// Dev:  3857 (with fallback - in case multiple dev instances)
#[cfg(debug_assertions)]
const WEB_PORT_BASE: u16 = 3857;
#[cfg(not(debug_assertions))]
const WEB_PORT_BASE: u16 = 3847;

#[cfg(debug_assertions)]
const WEB_PORT_MAX_ATTEMPTS: u16 = 10;
#[cfg(not(debug_assertions))]
const WEB_PORT_MAX_ATTEMPTS: u16 = 1; // Prod doesn't fallback - it owns port 3847


// GET / - Serve mobile web client
async fn web_index() -> impl IntoResponse {
    // Find the React app's index.html
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()));

    // Try multiple locations for the mobile-web-dist directory
    let possible_paths = [
        exe_dir.as_ref().map(|d| d.join("mobile-web-dist/index.html")),
        exe_dir.as_ref().map(|d| d.join("../Resources/mobile-web-dist/index.html")),
        Some(std::path::PathBuf::from("mobile-web-dist/index.html")),
    ];

    for path_opt in possible_paths.iter().flatten() {
        if path_opt.exists() {
            if let Ok(contents) = std::fs::read_to_string(path_opt) {
                return axum::response::Html(contents);
            }
        }
    }

    // Error - mobile-web-dist not found
    axum::response::Html(format!(
        r#"<!DOCTYPE html>
<html><head><title>{}</title></head>
<body style="background:#1a1a1a;color:#fff;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="text-align:center">
<h1>Mobile Web Not Found</h1>
<p>The mobile-web-dist directory was not found. Please rebuild the application.</p>
</div></body></html>"#,
        APP_NAME
    ))
}

// Extract auth token from request headers
fn extract_token(headers: &axum::http::HeaderMap) -> Option<String> {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(|s| s.to_string())
}

// Pull a bearer token out of a request, falling back to a `?token=` query
// parameter. The query form exists for WebSocket clients, which cannot set
// headers from a browser. Query strings land in proxy access logs, so prefer
// the header wherever the client can send one.
fn token_from_request(headers: &axum::http::HeaderMap, uri: &axum::http::Uri) -> Option<String> {
    extract_token(headers).or_else(|| {
        uri.query()?
            .split('&')
            .find_map(|kv| kv.strip_prefix("token=").map(|v| v.to_string()))
    })
}

// Is this a token we accept? Either a paired device or same-machine tooling.
fn token_is_authorized(token: &str) -> bool {
    is_valid_token(token) || token == LOCAL_TOKEN.as_str()
}

// Auth gate for every non-public route.
//
// This is a middleware layer rather than a per-handler call on purpose. The
// previous design required each handler to remember to check, and three of them
// didn't: /api/mcp/execute, /api/ws/:session_id and all of /api/search/* shipped
// reachable without credentials. Enforcing it at the router means a new route is
// protected by default and you have to opt out deliberately.
async fn require_auth(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let token = token_from_request(req.headers(), req.uri());

    match token {
        Some(t) if token_is_authorized(&t) => next.run(req).await,
        _ => (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "unauthorized",
                "message": "Device not paired. Request pairing first."
            })),
        )
            .into_response(),
    }
}

// Stricter gate for /api/mcp/*, which executes arbitrary JS in the desktop
// webview. Requires the local token specifically — a paired phone has no reason
// to drive the desktop UI, so a stolen device token shouldn't unlock this.
#[cfg(not(target_os = "ios"))]
async fn require_local_token(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    match token_from_request(req.headers(), req.uri()) {
        Some(t) if t == LOCAL_TOKEN.as_str() => next.run(req).await,
        // 404 rather than 401: no reason to advertise that this route exists.
        _ => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

// POST /api/auth/request-pairing - Request a new pairing code
async fn api_request_pairing(
    _headers: axum::http::HeaderMap,
    body: Option<Json<serde_json::Value>>,
) -> impl IntoResponse {
    let device_name = body
        .and_then(|b| b.get("device_name").and_then(|v| v.as_str()).map(|s| s.to_string()));

    let pairing_id = generate_token();
    let code = generate_pairing_code();

    // Store pairing request
    {
        let mut requests = PAIRING_REQUESTS.lock();
        requests.insert(pairing_id.clone(), PairingRequest {
            code: code.clone(),
            created_at: chrono::Utc::now(),
            device_name: device_name.clone(),
        });
    }


    // Notify desktop app to show the code
    publish("pairing-requested", serde_json::json!({
        "pairing_id": pairing_id,
        "code": code,
        "device_name": device_name,
    }));

    Json(serde_json::json!({
        "pairing_id": pairing_id,
        "expires_in": 300  // 5 minutes
    }))
}

// POST /api/auth/pair - Complete pairing with code
async fn api_pair(
    axum::extract::ConnectInfo(addr): axum::extract::ConnectInfo<SocketAddr>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let pairing_id = body.get("pairing_id").and_then(|v| v.as_str());
    let code = body.get("code").and_then(|v| v.as_str());
    let device_name = body.get("device_name").and_then(|v| v.as_str()).unwrap_or("Mobile Device");

    let (pairing_id, code) = match (pairing_id, code) {
        (Some(p), Some(c)) => (p, c),
        _ => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({
            "error": "missing_fields",
            "message": "pairing_id and code are required"
        }))).into_response(),
    };

    // The code is six digits and lives for five minutes, so an unthrottled
    // caller holding a pairing_id could simply enumerate it.
    let address = addr.ip().to_string();
    if let Err(wait) = PAIR_GUESSES.lock().begin(&address, std::time::Instant::now()) {
        return too_many_guesses(wait);
    }

    // Verify the code
    let valid = {
        let requests = PAIRING_REQUESTS.lock();
        if let Some(request) = requests.get(pairing_id) {
            // Check code matches and hasn't expired (5 min)
            let age = chrono::Utc::now() - request.created_at;
            request.code == code && age.num_seconds() < 300
        } else {
            false
        }
    };

    if !valid {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({
            "error": "invalid_code",
            "message": "Invalid or expired pairing code"
        }))).into_response();
    }

    // Remove the pairing request
    {
        let mut requests = PAIRING_REQUESTS.lock();
        requests.remove(pairing_id);
    }
    PAIR_GUESSES.lock().succeeded(&address);

    // Generate token and store device
    let token = generate_token();
    let device_id = generate_token();
    let now = chrono::Utc::now().to_rfc3339();

    let device = PairedDevice {
        id: device_id,
        name: device_name.to_string(),
        paired_at: now.clone(),
        last_seen: now,
    };

    // Store in memory and database
    {
        let mut devices = PAIRED_DEVICES.lock();
        devices.insert(token.clone(), device.clone());
    }
    let _ = save_paired_device(&token, &device);

    // Notify desktop
    publish("device-paired", serde_json::json!({
        "device": device,
    }));

    Json(serde_json::json!({
        "token": token,
        "device_id": device.id
    })).into_response()
}

// GET /api/auth/pin-status - Check if PIN authentication is available
async fn api_pin_status() -> impl IntoResponse {
    let settings = load_app_settings().unwrap_or_default();
    let pin_configured = settings.remote_pin.is_some();

    Json(serde_json::json!({
        "pin_configured": pin_configured
    }))
}

// POST /api/auth/pin-login - Authenticate with PIN
async fn api_pin_login(
    axum::extract::ConnectInfo(addr): axum::extract::ConnectInfo<SocketAddr>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let pin = match body.get("pin").and_then(|v| v.as_str()) {
        Some(p) => p,
        None => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({
            "error": "missing_pin",
            "message": "PIN is required"
        }))).into_response(),
    };

    let device_name = body.get("device_name").and_then(|v| v.as_str()).unwrap_or("Mobile Device (PIN)");

    let settings = load_app_settings().unwrap_or_default();
    let Some(configured_pin) = settings.remote_pin else {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({
            "error": "pin_not_configured",
            "message": "PIN authentication is not configured"
        }))).into_response();
    };

    let address = addr.ip().to_string();
    if let Err(wait) = PIN_GUESSES.lock().begin(&address, std::time::Instant::now()) {
        return too_many_guesses(wait);
    }

    if !constant_time_eq(configured_pin.as_bytes(), pin.as_bytes()) {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({
            "error": "invalid_pin",
            "message": "Invalid PIN"
        }))).into_response();
    }

    PIN_GUESSES.lock().succeeded(&address);

    // Generate token and store device
    let token = generate_token();
    let device_id = generate_token();
    let now = chrono::Utc::now().to_rfc3339();

    let device = PairedDevice {
        id: device_id,
        name: device_name.to_string(),
        paired_at: now.clone(),
        last_seen: now,
    };

    // Store in memory and database
    {
        let mut devices = PAIRED_DEVICES.lock();
        devices.insert(token.clone(), device.clone());
    }
    let _ = save_paired_device(&token, &device);

    // Notify desktop
    publish("device-paired", serde_json::json!({
        "device": device,
        "method": "pin"
    }));

    Json(serde_json::json!({
        "token": token,
        "device_id": device.id
    })).into_response()
}

// GET /api/auth/check - Check if current token is valid
async fn api_auth_check(
    headers: axum::http::HeaderMap,
) -> impl IntoResponse {
    // Reports only what `require_auth` would actually decide. This used to
    // answer `authenticated: true` whenever no devices were paired, which now
    // would be a lie: the auth layer has no such bypass, so a client told it was
    // authenticated would 401 on its very next request.
    match extract_token(&headers) {
        Some(token) if token_is_authorized(&token) => {
            Json(serde_json::json!({ "authenticated": true })).into_response()
        }
        _ => {
            (StatusCode::UNAUTHORIZED, Json(serde_json::json!({
                "authenticated": false,
                "reason": "invalid_token"
            }))).into_response()
        }
    }
}

// GET /api/search/messages?q=...&session_id=...&role=...&from_ts=...&to_ts=...&limit=...&offset=...
#[derive(serde::Deserialize)]
struct SearchQueryParams {
    q: String,
    session_id: Option<String>,
    role: Option<String>,
    from_ts: Option<i64>,
    to_ts: Option<i64>,
    limit: Option<u32>,
    offset: Option<u32>,
}

async fn api_search_messages(
    _headers: axum::http::HeaderMap,
    axum::extract::Query(params): axum::extract::Query<SearchQueryParams>,
) -> impl IntoResponse {
    // Auth intentionally not enforced here — matches /api/mcp/execute's
    // model so the local MCP bridge (and other local tools) can call this
    // without managing tokens. Server binds 0.0.0.0; if you don't trust
    // your LAN, restrict the listening address to 127.0.0.1.
    match search::search_messages(
        &params.q,
        search::SearchFilters {
            session_id: params.session_id,
            role: params.role,
            from_ts: params.from_ts,
            to_ts: params.to_ts,
            limit: params.limit,
            offset: params.offset,
        },
    ) {
        Ok(hits) => Json(serde_json::json!({ "hits": hits, "count": hits.len() })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({ "error": e })))
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
struct ContextQueryParams {
    message_id: i64,
    before: Option<u32>,
    after: Option<u32>,
}

async fn api_search_context(
    _headers: axum::http::HeaderMap,
    axum::extract::Query(params): axum::extract::Query<ContextQueryParams>,
) -> impl IntoResponse {
    match search::get_message_context(
        params.message_id,
        params.before.unwrap_or(3),
        params.after.unwrap_or(3),
    ) {
        Ok(ctx) => Json(ctx).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": e})))
            .into_response(),
    }
}

async fn api_search_stats(_headers: axum::http::HeaderMap) -> impl IntoResponse {
    Json(search::get_stats()).into_response()
}

async fn api_search_rebuild(_headers: axum::http::HeaderMap) -> impl IntoResponse {
    let stats = search::rebuild_index();
    Json(stats).into_response()
}

// GET /api/sessions - List all sessions with running status
#[cfg(not(target_os = "ios"))]
async fn api_list_sessions(_headers: axum::http::HeaderMap) -> impl IntoResponse {
    match load_sessions() {
        Ok(sessions) => {
            // Check both PTY (shell) and JSON (chat) broadcasters for running status
            let pty_running_ids: std::collections::HashSet<String> = {
                let broadcasters = PTY_BROADCASTERS.lock();
                broadcasters.keys().cloned().collect()
            };
            let json_running_ids: std::collections::HashSet<String> = {
                let broadcasters = JSON_BROADCASTERS.lock();
                broadcasters.keys().cloned().collect()
            };

            // Add running status to each session
            let sessions_with_status: Vec<serde_json::Value> = sessions.iter().map(|s| {
                let is_running = pty_running_ids.contains(&s.id) || json_running_ids.contains(&s.id);
                phone_session_with_status(s, is_running)
            }).collect();

            Json(sessions_with_status).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

// iOS version - no PTY running status
#[cfg(target_os = "ios")]
async fn api_list_sessions(_headers: axum::http::HeaderMap) -> impl IntoResponse {
    match load_sessions() {
        Ok(sessions) => {
            // On iOS, sessions are never running locally
            let sessions_with_status: Vec<serde_json::Value> = sessions.iter().map(|s| {
                phone_session_with_status(s, false)
            }).collect();

            Json(sessions_with_status).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

// POST /api/sessions - Create a new session
async fn api_create_session(
    _headers: axum::http::HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {

    let name = body.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
    let agent_type = body.get("agent_type").and_then(|v| v.as_str()).unwrap_or("claude");
    let custom_command = body.get("custom_command").and_then(|v| v.as_str()).map(|s| s.to_string());
    let working_dir = body.get("working_dir").and_then(|v| v.as_str()).unwrap_or("~/dev/pplsi");
    let env_vars = body.get("env_vars").and_then(|v| {
        if v.is_object() { Some(v.to_string()) } else { v.as_str().map(|s| s.to_string()) }
    });

    // Generate session ID
    let session_id = generate_token();

    // Determine command based on agent type
    let command = match agent_type {
        "claude" => "claude --dangerously-skip-permissions".to_string(),
        "claude-json" => "claude --print --verbose --input-format stream-json --output-format stream-json --dangerously-skip-permissions".to_string(),
        "aider" => "aider".to_string(),
        "shell" => std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string()),
        "custom" => custom_command.clone().unwrap_or_else(|| "/bin/zsh".to_string()),
        _ => "claude --dangerously-skip-permissions".to_string(),
    };

    // Generate auto-name if not provided
    let session_name = name.unwrap_or_else(|| {
        // Get count of existing sessions for auto-numbering
        let count = load_sessions().map(|s| s.len()).unwrap_or(0);
        let agent_label = match agent_type {
            "claude" => "Claude",
            "claude-json" => "Claude Chat",
            "aider" => "Aider",
            "shell" => "Shell",
            "custom" => "Custom",
            _ => "Session",
        };
        format!("{} {}", agent_label, count + 1)
    });

    // Don't pre-generate claude_session_id - it will be captured from Claude's output
    // when the session is first started. Only existing sessions with saved IDs should resume.
    let claude_session_id: Option<String> = None;

    // Calculate sort order (put new sessions at top)
    let min_sort_order = load_sessions()
        .map(|sessions| sessions.iter().map(|s| s.sort_order).min().unwrap_or(0))
        .unwrap_or(0);

    let folder_id = body.get("folder_id").and_then(|v| v.as_str()).map(|s| s.to_string());

    let session = SessionData {
        id: session_id.clone(),
        name: session_name,
        agent_type: agent_type.to_string(),
        command,
        working_dir: working_dir.to_string(),
        created_at: chrono::Utc::now().to_rfc3339(),
        claude_session_id,
        sort_order: min_sort_order - 1,
        folder_id,
        env_vars,
        context_tokens: None,
        cache_expires_at: None,
        cache_ttl_secs: None,
        keepalive_until: None,
        ai_title: None,
        later: None,
    };

    // Save to database
    if let Err(e) = save_session(session.clone()) {
        return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({
            "error": e
        }))).into_response();
    }

    // Notify desktop app about new session
    publish("remote-session-created", serde_json::json!({
        "session": {
            "id": session.id,
            "name": session.name,
            "agent_type": session.agent_type,
            "working_dir": session.working_dir,
        }
    }));

    Json(serde_json::json!({
        "id": session.id,
        "name": session.name,
        "agent_type": session.agent_type,
        "command": session.command,
        "working_dir": session.working_dir,
        "folder_id": session.folder_id,
        "running": false
    })).into_response()
}

// GET /api/sessions/{id}/buffer - Get saved terminal buffer for a session
async fn api_get_buffer(
    _headers: axum::http::HeaderMap,
    Path(session_id): Path<String>,
) -> impl IntoResponse {
    match load_terminal_buffer(session_id) {
        Ok(Some(buffer)) => Json(serde_json::json!({ "buffer": buffer })).into_response(),
        Ok(None) => Json(serde_json::json!({ "buffer": null })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

// POST /api/sessions/{id}/start - Start a session remotely
#[cfg(not(target_os = "ios"))]
async fn api_start_session(
    _headers: axum::http::HeaderMap,
    Path(session_id): Path<String>,
) -> impl IntoResponse {
    // Check if already running (PTY or JSON)
    {
        let pty_broadcasters = PTY_BROADCASTERS.lock();
        if pty_broadcasters.contains_key(&session_id) {
            return Json(serde_json::json!({ "status": "already_running" })).into_response();
        }
    }
    {
        let json_broadcasters = JSON_BROADCASTERS.lock();
        if json_broadcasters.contains_key(&session_id) {
            return Json(serde_json::json!({ "status": "already_running" })).into_response();
        }
    }

    // Get session from database
    let session = match load_sessions() {
        Ok(sessions) => sessions.into_iter().find(|s| s.id == session_id),
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    };

    let Some(session) = session else {
        return (StatusCode::NOT_FOUND, "Session not found").into_response();
    };

    // Check if this is a JSON session (claude-json)
    let is_json_session = session.agent_type == "claude-json";

    if is_json_session {
        // Check if JSON process already running
        {
            let broadcasters = JSON_BROADCASTERS.lock();
            if broadcasters.contains_key(&session_id) {
                return Json(serde_json::json!({ "status": "already_running" })).into_response();
            }
        }

        // Spawn JSON process for chat sessions
        let should_resume = session.claude_session_id.is_some();
        match spawn_json_process(
            session.id.clone(),
            session.command,
            Some(session.working_dir),
            session.claude_session_id,
            Some(should_resume),
            session.env_vars.clone(),
        ) {
            Ok(()) => {
                publish("remote-session-started", session.id.clone());
                Json(serde_json::json!({ "status": "started", "session_id": session.id })).into_response()
            }
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
        }
    } else {
        // Spawn PTY for terminal sessions (use default terminal size, will be resized on connect)
        let should_resume = session.claude_session_id.is_some();
        match spawn_pty(
            session.id.clone(),
            Some(session.command),
            Some(session.working_dir),
            120,  // default cols
            30,   // default rows
            session.claude_session_id,
            Some(should_resume),
            session.env_vars,
        ) {
            Ok(()) => {
                // Notify desktop app that session was started remotely
                publish("remote-session-started", session.id.clone());
                Json(serde_json::json!({ "status": "started", "session_id": session.id })).into_response()
            }
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
        }
    }
}

// iOS version - cannot start PTY sessions locally
#[cfg(target_os = "ios")]
async fn api_start_session(
    _headers: axum::http::HeaderMap,
    Path(_session_id): Path<String>,
) -> impl IntoResponse {
    (StatusCode::NOT_IMPLEMENTED, Json(serde_json::json!({
        "error": "not_supported",
        "message": "PTY sessions cannot be started on iOS. Connect to a desktop Agent Hub instance."
    }))).into_response()
}

// POST /api/webhook/teams - Receive a Teams issue and create a claude-json session
//
// Payload: { "from": "...", "message": "...", "link": "..." }
// Auth:    X-Webhook-Secret header, checked against the `webhook_secret` app
//          setting (falling back to AGENT_HUB_WEBHOOK_SECRET). Fails closed.
#[cfg(not(target_os = "ios"))]
async fn api_webhook_teams(
    headers: axum::http::HeaderMap,
    body: axum::body::Bytes,
) -> impl IntoResponse {
    // Prefer the app setting over the environment variable. A Tauri app launched
    // from Finder or the Dock inherits no shell environment, so the env-var-only
    // version of this check could never fire in a normal install — the secret
    // read as empty and the endpoint accepted anonymous posts. This endpoint
    // spawns a session running with --dangerously-skip-permissions, so it now
    // fails closed when no secret is configured.
    let secret = load_app_settings()
        .ok()
        .and_then(|s| s.webhook_secret)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let env = std::env::var("AGENT_HUB_WEBHOOK_SECRET").unwrap_or_default();
            (!env.is_empty()).then_some(env)
        });

    let Some(secret) = secret else {
        println!("[webhook] Rejected: no webhook secret configured (Settings > Teams Webhook)");
        return (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({
            "error": "not_configured",
            "message": "Webhook secret is not configured on the server."
        }))).into_response();
    };

    let provided = headers
        .get("x-webhook-secret")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !constant_time_eq(provided.as_bytes(), secret.as_bytes()) {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"error": "invalid secret"}))).into_response();
    }

    let payload: serde_json::Value = serde_json::from_slice(&body).unwrap_or(serde_json::json!({}));
    let from_name = payload.get("from").and_then(|v| v.as_str()).unwrap_or("Unknown");
    let message = payload.get("message").and_then(|v| v.as_str()).unwrap_or("").trim();
    let link = payload.get("link").and_then(|v| v.as_str()).unwrap_or("");

    // Thread anchor. Power Automate has to send all three for a threaded reply
    // to be addressable; if any is missing we run the triage and stay silent
    // rather than posting a stray top-level message into the channel.
    //
    // Accepts either flat ids or the `channelIdentity` object passed straight
    // through from the Teams trigger, because which of the two the connector
    // emits depends on the trigger and is easy to get wrong when wiring the
    // flow — and a wrong path here fails silently.
    let nested = |key: &str| -> String {
        payload
            .get("channelIdentity")
            .and_then(|c| c.get(key))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let first_of = |keys: &[&str], fallback: String| -> String {
        keys.iter()
            .find_map(|k| payload.get(*k).and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
            .map(|s| s.to_string())
            .unwrap_or(fallback)
    };
    let team_id = first_of(&["teamId"], nested("teamId"));
    let channel_id = first_of(&["channelId"], nested("channelId"));
    let message_id = first_of(&["messageId", "id"], String::new());

    if message.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "empty message"}))).into_response();
    }

    const TEAMS_SESSION_NAME: &str = "Teams Issues";
    let command = self_launched_claude_command();
    let working_dir = std::env::var("AGENT_HUB_WEBHOOK_WORKDIR").unwrap_or_else(|_| "~/dev/pplsi".to_string());

    // Find or create the persistent Teams Issues session
    let session_id = match load_sessions() {
        Ok(sessions) => sessions.into_iter().find(|s| s.name == TEAMS_SESSION_NAME).map(|s| s.id),
        Err(_) => None,
    };

    let session_id = match session_id {
        Some(id) => id,
        None => {
            let id = generate_token();
            let min_sort_order = load_sessions()
                .map(|sessions| sessions.iter().map(|s| s.sort_order).min().unwrap_or(0))
                .unwrap_or(0);
            let session = SessionData {
                id: id.clone(),
                name: TEAMS_SESSION_NAME.to_string(),
                agent_type: "claude-json".to_string(),
                command: command.clone(),
                working_dir: working_dir.clone(),
                created_at: chrono::Utc::now().to_rfc3339(),
                claude_session_id: None,
                sort_order: min_sort_order - 1,
                folder_id: None,
                env_vars: None,
                context_tokens: None,
                cache_expires_at: None,
                cache_ttl_secs: None,
                keepalive_until: None,
                ai_title: None,
                later: None,
            };
            if let Err(e) = save_session(session.clone()) {
                return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": e}))).into_response();
            }
            publish("remote-session-created", serde_json::json!({
                "session": {
                    "id": session.id,
                    "name": session.name,
                    "agent_type": session.agent_type,
                    "working_dir": session.working_dir,
                }
            }));
            id
        }
    };

    // Start the process if not already running
    let is_running = { JSON_BROADCASTERS.lock().contains_key(&session_id) };
    if !is_running {
        if let Err(e) = spawn_json_process(session_id.clone(), command, Some(working_dir), None, Some(false), None) {
            return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": e}))).into_response();
        }
        publish("remote-session-started", session_id.clone());
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }

    let link_line = if link.is_empty() { String::new() } else { format!("\nLink: {}", link) };

    // Tell the session how to reply, but only when a reply is actually
    // deliverable: all three ids present and a flow URL configured. The block
    // carries no credential — /api/teams/reply is gated on the local token,
    // which the session reads from its 0600 file, and the flow URL never
    // leaves this process.
    let reply_configured = load_app_settings()
        .ok()
        .and_then(|s| s.teams_reply_url)
        .is_some_and(|u| !u.is_empty());
    let have_thread = !team_id.is_empty() && !channel_id.is_empty() && !message_id.is_empty();
    let reply_block = if reply_configured && have_thread {
        let port = { (*WEB_SERVER_PORT.lock()).unwrap_or(WEB_PORT_BASE) };
        format!(
            "\n\nReply-To-Teams: POST http://127.0.0.1:{}/api/teams/reply\n\
             Reply-Auth: Bearer token in {}\n\
             Reply-Body: {{\"teamId\":\"{}\",\"channelId\":\"{}\",\"messageId\":\"{}\",\"text\":\"<your summary>\"}}",
            port,
            local_token_path().display(),
            team_id,
            channel_id,
            message_id
        )
    } else {
        String::new()
    };

    // Immediate receipt ack, so the thread doesn't sit silent for the minutes
    // the research actually takes. Spawned rather than awaited: Flow A's HTTP
    // action gets its 200 back without waiting on Power Automate round-tripping.
    if reply_configured && have_thread {
        let (t, c, m) = (team_id.clone(), channel_id.clone(), message_id.clone());
        tokio::spawn(async move {
            let ack = "Got it — looking into this now. I'll reply here with what I find.";
            if let Err(e) = forward_teams_reply(&t, &c, &m, ack).await {
                let why = match e {
                    TeamsReplyError::NotConfigured => "no reply URL configured".to_string(),
                    TeamsReplyError::Flow { status, detail } => format!("flow {}: {}", status, detail),
                    TeamsReplyError::Request(msg) => msg,
                };
                eprintln!("[webhook] receipt ack failed for message {}: {}", m, why);
            }
        });
    }

    let text = format!(
        "/process-teams-issue\n\nFrom: {}{}{}\n---\n{}",
        from_name, link_line, reply_block, message
    );
    let prompt = serde_json::json!({
        "type": "user",
        "message": { "role": "user", "content": text }
    }).to_string() + "\n";

    if let Err(e) = write_to_process(session_id.clone(), prompt) {
        eprintln!("[webhook] write_to_process failed for {}: {}", session_id, e);
    }

    Json(serde_json::json!({"status": "ok", "session_id": session_id})).into_response()
}

// POST /api/teams/reply - Post a threaded reply back into a Teams channel
//
// Payload: { "teamId": "...", "channelId": "...", "messageId": "...", "text": "..." }
// Auth:    the local token (require_local_token layer), same gate as /api/mcp/*.
//
// Forwards to the Power Automate "When an HTTP request is received" flow held in
// the `teams_reply_url` setting. The session calling this never sees that URL —
// it carries a SAS token, and anything handed to a session is persisted to the
// message DB and rendered in the UI.
#[cfg(not(target_os = "ios"))]
async fn api_teams_reply(body: axum::body::Bytes) -> impl IntoResponse {
    let payload: serde_json::Value = serde_json::from_slice(&body).unwrap_or(serde_json::json!({}));
    let field = |k: &str| payload.get(k).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let (team_id, channel_id, message_id, text) =
        (field("teamId"), field("channelId"), field("messageId"), field("text"));

    if team_id.is_empty() || channel_id.is_empty() || message_id.is_empty() || text.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({
            "error": "missing_fields",
            "message": "teamId, channelId, messageId and text are all required."
        }))).into_response();
    }

    match forward_teams_reply(&team_id, &channel_id, &message_id, &text).await {
        Ok(()) => Json(serde_json::json!({"status": "ok"})).into_response(),
        Err(TeamsReplyError::NotConfigured) => {
            println!("[teams-reply] Rejected: no reply URL configured (Settings > Teams Webhook)");
            (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({
                "error": "not_configured",
                "message": "Teams reply URL is not configured on the server."
            }))).into_response()
        }
        // Surface the flow's own status so a misconfigured Flow B is
        // debuggable from the session transcript rather than failing silently.
        Err(TeamsReplyError::Flow { status, detail }) => {
            (StatusCode::BAD_GATEWAY, Json(serde_json::json!({
                "error": "flow_error",
                "status": status,
                "detail": detail,
            }))).into_response()
        }
        Err(TeamsReplyError::Request(message)) => {
            (StatusCode::BAD_GATEWAY, Json(serde_json::json!({
                "error": "request_failed",
                "message": message,
            }))).into_response()
        }
    }
}

#[cfg(not(target_os = "ios"))]
enum TeamsReplyError {
    NotConfigured,
    Flow { status: u16, detail: String },
    Request(String),
}

/// POST a threaded reply to the configured Power Automate flow.
///
/// Shared by /api/teams/reply (the session's own summary at the end of triage)
/// and the webhook handler's immediate receipt acknowledgement. The ack is sent
/// from here rather than from the skill on purpose: it fires before the session
/// process has even spawned, costs no tokens, and cannot be skipped or reordered
/// by the model the way a prompt instruction can.
#[cfg(not(target_os = "ios"))]
async fn forward_teams_reply(
    team_id: &str,
    channel_id: &str,
    message_id: &str,
    text: &str,
) -> Result<(), TeamsReplyError> {
    let flow_url = load_app_settings()
        .ok()
        .and_then(|s| s.teams_reply_url)
        .filter(|u| !u.is_empty())
        .ok_or(TeamsReplyError::NotConfigured)?;

    let resp = reqwest::Client::new()
        .post(&flow_url)
        .json(&serde_json::json!({
            "teamId": team_id,
            "channelId": channel_id,
            "messageId": message_id,
            "text": text,
        }))
        .send()
        .await;

    match resp {
        Ok(r) if r.status().is_success() => Ok(()),
        Ok(r) => {
            let status = r.status().as_u16();
            let detail = r.text().await.unwrap_or_default();
            eprintln!("[teams-reply] flow returned {}: {}", status, detail);
            Err(TeamsReplyError::Flow { status, detail })
        }
        Err(e) => {
            eprintln!("[teams-reply] request failed: {}", e);
            Err(TeamsReplyError::Request(e.to_string()))
        }
    }
}

// POST /api/sessions/{id}/interrupt - Interrupt a running session
#[cfg(not(target_os = "ios"))]
async fn api_interrupt_session(
    _headers: axum::http::HeaderMap,
    Path(session_id): Path<String>,
) -> impl IntoResponse {

    // Check if it's a JSON session
    let is_json = {
        let json_broadcasters = JSON_BROADCASTERS.lock();
        json_broadcasters.contains_key(&session_id)
    };

    if is_json {
        return match interrupt_json_process(session_id) {
            Ok(()) => Json(serde_json::json!({ "status": "interrupted" })).into_response(),
            Err(e) => (StatusCode::NOT_FOUND, e).into_response(),
        };
    }

    // Check if it's a PTY session
    let is_pty = {
        let pty_broadcasters = PTY_BROADCASTERS.lock();
        pty_broadcasters.contains_key(&session_id)
    };

    if is_pty {
        // Send Ctrl+C to PTY
        let sessions = PTY_SESSIONS.lock();
        if let Some(session) = sessions.get(&session_id) {
            let mut session = session.lock();
            // Send ETX (Ctrl+C)
            let _ = session.writer.write_all(&[0x03]);
            let _ = session.writer.flush();
            return Json(serde_json::json!({ "status": "interrupted" })).into_response();
        }
        return (StatusCode::NOT_FOUND, "PTY session not found").into_response();
    }

    (StatusCode::NOT_FOUND, "Session not running").into_response()
}

// iOS version
#[cfg(target_os = "ios")]
async fn api_interrupt_session(
    _headers: axum::http::HeaderMap,
    Path(_session_id): Path<String>,
) -> impl IntoResponse {
    (StatusCode::NOT_IMPLEMENTED, Json(serde_json::json!({
        "error": "not_supported",
        "message": "Cannot interrupt sessions on iOS."
    }))).into_response()
}

// ============== Scheduler ==============

#[cfg(not(target_os = "ios"))]
fn fire_job(job: &ScheduledJob) {
    let command = self_launched_claude_command();
    let working_dir = std::env::var("AGENT_HUB_WEBHOOK_WORKDIR").unwrap_or_else(|_| "~/dev/pplsi".to_string());
    let session_name = format!("[Scheduled] {}", job.name);

    // Find or create dedicated session
    let session_id = match load_sessions() {
        Ok(sessions) => sessions.into_iter().find(|s| s.name == session_name).map(|s| s.id),
        Err(_) => None,
    };

    let session_id = match session_id {
        Some(id) => id,
        None => {
            let id = generate_token();
            let min_sort_order = load_sessions()
                .map(|sessions| sessions.iter().map(|s| s.sort_order).min().unwrap_or(0))
                .unwrap_or(0);
            let session = SessionData {
                id: id.clone(),
                name: session_name.clone(),
                agent_type: "claude-json".to_string(),
                command: command.clone(),
                working_dir: working_dir.clone(),
                created_at: chrono::Utc::now().to_rfc3339(),
                claude_session_id: None,
                sort_order: min_sort_order - 1,
                folder_id: None,
                env_vars: None,
                context_tokens: None,
                cache_expires_at: None,
                cache_ttl_secs: None,
                keepalive_until: None,
                ai_title: None,
                later: None,
            };
            if save_session(session.clone()).is_err() { return; }
            publish("remote-session-created", serde_json::json!({
                "session": { "id": &id, "name": &session_name, "agent_type": "claude-json", "working_dir": &working_dir },
                "quiet": true
            }));
            id
        }
    };

    // Every firing gets a fresh Claude session. This used to resume the previous
    // one, which meant the job's context grew without bound - one job climbed
    // from 56k to 116k tokens over three weeks and never reset - and pinned it to
    // whatever model the session was first created with, because --model has no
    // effect on --resume. Continuity comes from the job's notes file instead.
    //
    // A leftover process from the last run is idle, not working: the stream-json
    // process stays alive waiting on stdin long after its run finished. Killing
    // it is what makes the next run start clean.
    let is_running = { JSON_BROADCASTERS.lock().contains_key(&session_id) };
    if is_running {
        let _ = kill_json_process(session_id.clone());
        std::thread::sleep(std::time::Duration::from_millis(800));
    }
    if spawn_json_process(session_id.clone(), command, Some(working_dir), None, Some(false), None).is_err() {
        return;
    }
    // The quiet variant: a job must not take over whatever the user is looking at
    publish("pr-session-started", session_id.clone());
    std::thread::sleep(std::time::Duration::from_secs(2));

    // Send prompt as stream-json, framed with whatever the last run chose to keep
    let memory_path = job_memory_path(&job.id);
    let memory = std::fs::read_to_string(&memory_path).unwrap_or_default();
    let prompt = build_scheduled_prompt(&job.prompt, &memory_path.to_string_lossy(), &memory);
    let prompt_json = serde_json::json!({
        "type": "user",
        "message": { "role": "user", "content": prompt }
    }).to_string() + "\n";

    if let Err(e) = write_to_process(session_id.clone(), prompt_json) {
        eprintln!("[scheduler] write_to_process failed for job '{}': {}", job.name, e);
    }

    // Update last_run_at and next_run_at
    let mut updated = job.clone();
    updated.last_run_at = Some(chrono::Utc::now().to_rfc3339());
    updated.next_run_at = next_run_for_expr(&job.cron_expr).unwrap_or_else(|_| {
        (chrono::Utc::now() + chrono::Duration::hours(24)).to_rfc3339()
    });
    let _ = save_scheduled_job(&updated);
}

#[cfg(not(target_os = "ios"))]
fn start_scheduler() {
    std::thread::spawn(|| {
        // Wait 30s before first check so app finishes initializing
        std::thread::sleep(std::time::Duration::from_secs(30));
        loop {
            let now = chrono::Utc::now();
            if let Ok(jobs) = load_scheduled_jobs() {
                for job in jobs {
                    if !job.enabled { continue; }
                    let due = chrono::DateTime::parse_from_rfc3339(&job.next_run_at)
                        .map(|t| t.with_timezone(&chrono::Utc))
                        .map(|t| t <= now)
                        .unwrap_or(false);
                    if due {
                        let job_clone = job.clone();
                        std::thread::spawn(move || fire_job(&job_clone));
                    }
                }
            }
            std::thread::sleep(std::time::Duration::from_secs(60));
        }
    });
}

// ============================================
// Schedule HTTP API handlers
// ============================================

async fn api_list_schedules(_headers: axum::http::HeaderMap) -> impl IntoResponse {
    match load_scheduled_jobs() {
        Ok(jobs) => Json(serde_json::json!(jobs)).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": e}))).into_response(),
    }
}

async fn api_create_schedule(_headers: axum::http::HeaderMap, Json(body): Json<serde_json::Value>) -> impl IntoResponse {
    let name = match body.get("name").and_then(|v| v.as_str()) {
        Some(n) => n.to_string(),
        None => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "name required"}))).into_response(),
    };
    let cron_expr = match body.get("cron_expr").and_then(|v| v.as_str()) {
        Some(c) => c.to_string(),
        None => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "cron_expr required"}))).into_response(),
    };
    let prompt = match body.get("prompt").and_then(|v| v.as_str()) {
        Some(p) => p.to_string(),
        None => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "prompt required"}))).into_response(),
    };
    let next_run_at = match next_run_for_expr(&cron_expr) {
        Ok(t) => t,
        Err(e) => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": e}))).into_response(),
    };
    let job = ScheduledJob { id: generate_token(), name, cron_expr, prompt, enabled: true, last_run_at: None, next_run_at, created_at: chrono::Utc::now().to_rfc3339() };
    match save_scheduled_job(&job) {
        Ok(()) => Json(serde_json::json!(job)).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": e}))).into_response(),
    }
}

async fn api_update_schedule(_headers: axum::http::HeaderMap, Path(id): Path<String>, Json(body): Json<serde_json::Value>) -> impl IntoResponse {
    let name = body.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
    let cron_expr = body.get("cron_expr").and_then(|v| v.as_str()).map(|s| s.to_string());
    let prompt = body.get("prompt").and_then(|v| v.as_str()).map(|s| s.to_string());
    let enabled = body.get("enabled").and_then(|v| v.as_bool());
    match update_scheduled_job(id, name, cron_expr, prompt, enabled) {
        Ok(job) => Json(serde_json::json!(job)).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": e}))).into_response(),
    }
}

async fn api_delete_schedule(_headers: axum::http::HeaderMap, Path(id): Path<String>) -> impl IntoResponse {
    match delete_scheduled_job(id) {
        Ok(()) => Json(serde_json::json!({"status": "ok"})).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": e}))).into_response(),
    }
}

// POST /api/mcp/execute - Execute JS in the webview and return result
// This allows external MCP bridges to control the UI via HTTP
#[cfg(not(target_os = "ios"))]
async fn api_mcp_execute(
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let code = match body.get("code").and_then(|v| v.as_str()) {
        Some(c) => c.to_string(),
        None => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({
            "error": "missing_code",
            "message": "Request body must contain 'code' field with JS to execute"
        }))).into_response(),
    };

    let timeout_ms = body.get("timeout_ms")
        .and_then(|v| v.as_u64())
        .unwrap_or(5000);

    // Which window runs it: the main window unless a pop-out is named
    let target_window = body.get("window")
        .and_then(|v| v.as_str())
        .unwrap_or("main")
        .to_string();

    // Generate unique request ID
    let request_id = uuid::Uuid::new_v4().to_string();

    // Register the pending request
    {
        let mut results = MCP_HTTP_RESULTS.lock();
        results.insert(request_id.clone(), None);
    }

    // Emit event to frontend to execute the JS
    let app_opt = APP_HANDLE.lock().clone();
    if let Some(app) = app_opt {
        if app.get_webview_window(&target_window).is_none() {
            let labels: Vec<String> = app.webview_windows().keys().cloned().collect();
            return (StatusCode::NOT_FOUND, Json(serde_json::json!({
                "error": "window_not_found",
                "message": format!("No window '{}'; open windows: {}", target_window, labels.join(", "))
            }))).into_response();
        }
        // JS listeners default to "any target", so a targeted emit still
        // reaches every window; the label in the payload is what they filter on
        publish("mcp-execute", serde_json::json!({
            "request_id": request_id,
            "code": code,
            "window": target_window
        }));
    } else {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({
            "error": "app_not_ready",
            "message": "App handle not available"
        }))).into_response();
    }

    // Poll for result with timeout
    let start = std::time::Instant::now();
    let timeout = std::time::Duration::from_millis(timeout_ms);

    loop {
        {
            let mut results = MCP_HTTP_RESULTS.lock();
            if let Some(result_opt) = results.get(&request_id) {
                if let Some(result) = result_opt {
                    let result = result.clone();
                    results.remove(&request_id);
                    return Json(serde_json::json!({
                        "success": true,
                        "result": result
                    })).into_response();
                }
            }
        }

        if start.elapsed() > timeout {
            // Clean up and return timeout
            let mut results = MCP_HTTP_RESULTS.lock();
            results.remove(&request_id);
            return (StatusCode::GATEWAY_TIMEOUT, Json(serde_json::json!({
                "error": "timeout",
                "message": format!("JS execution timed out after {}ms", timeout_ms)
            }))).into_response();
        }

        // Sleep briefly before polling again
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

// POST /api/mcp/result - Frontend calls this to return JS execution result
#[cfg(not(target_os = "ios"))]
async fn api_mcp_result(
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let request_id = match body.get("request_id").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return (StatusCode::BAD_REQUEST, "missing request_id").into_response(),
    };

    let result = body.get("result")
        .map(|v| if v.is_string() { v.as_str().unwrap().to_string() } else { v.to_string() })
        .unwrap_or_else(|| "null".to_string());

    let mut results = MCP_HTTP_RESULTS.lock();
    if results.contains_key(&request_id) {
        results.insert(request_id, Some(result));
        Json(serde_json::json!({ "success": true })).into_response()
    } else {
        (StatusCode::NOT_FOUND, "request not found").into_response()
    }
}

// WebSocket handler for PTY and JSON streaming
#[cfg(not(target_os = "ios"))]
async fn ws_handler(
    Path(session_id): Path<String>,
    uri: axum::http::Uri,
    headers: axum::http::HeaderMap,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    let token = token_from_request(&headers, &uri).unwrap_or_default();
    ws.on_upgrade(move |socket| handle_ws(socket, session_id, token))
}

#[cfg(not(target_os = "ios"))]
async fn handle_ws(socket: WebSocket, session_id: String, token: String) {
    use tokio::time::{interval, Duration};

    let (mut sender, mut receiver) = socket.split();
    let session_id_clone = session_id.clone();

    // Check if this is a JSON session or PTY session
    let is_json_session = {
        let processes = JSON_PROCESSES.lock();
        processes.contains_key(&session_id)
    };

    if is_json_session {
        // Handle JSON session
        let rx = {
            let broadcasters = JSON_BROADCASTERS.lock();
            broadcasters.get(&session_id).map(|tx| tx.subscribe())
        };

        let Some(mut rx) = rx else {
            let _ = sender.send(Message::Text("JSON session not found or not running".into())).await;
            return;
        };

        // Subscribe to status updates for all sessions
        let mut status_rx = STATUS_BROADCASTER.subscribe();

        // Spawn task to forward JSON output and status updates to WebSocket with keepalive pings
        let mut send_task = tokio::spawn(async move {
            let mut ping_interval = interval(Duration::from_secs(30));
            loop {
                tokio::select! {
                    result = rx.recv() => {
                        match result {
                            Ok(data) => {
                                if sender.send(Message::Text(data)).await.is_err() {
                                    break;
                                }
                            }
                            Err(_) => {
                                break;
                            }
                        }
                    }
                    // Forward session status changes to client
                    result = status_rx.recv() => {
                        if let Ok(status_msg) = result {
                            if sender.send(Message::Text(status_msg)).await.is_err() {
                                break;
                            }
                        }
                    }
                    _ = ping_interval.tick() => {
                        // Send WebSocket ping to keep connection alive
                        if sender.send(Message::Ping(vec![])).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        // Handle incoming messages from WebSocket (user input for JSON process)
        let mut recv_task = tokio::spawn(async move {
            while let Some(Ok(msg)) = receiver.next().await {
                match msg {
                    Message::Text(text) => {
                        // For JSON sessions, forward text directly to stdin
                        let _ = write_to_process(session_id_clone.clone(), text.clone());

                        // Also broadcast the user message so other clients (mobile web) can see it
                        if let Some(tx) = {
                            let broadcasters = JSON_BROADCASTERS.lock();
                            broadcasters.get(&session_id_clone).cloned()
                        } {
                            let _ = tx.send(text.clone());
                        }

                        // Emit Tauri event so desktop frontend can see user messages from mobile
                        // Use same event name as process output so frontend handles it consistently
                        publish("json-process-output", serde_json::json!({
                            "session_id": session_id_clone.clone(),
                            "data": text,
                        }));
                    }
                    Message::Pong(_) => {
                        // Pong received, connection is alive
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        });

        tokio::select! {
            _ = &mut send_task => {},
            _ = &mut recv_task => {},
            _ = token_removed(token) => {},
        }
        send_task.abort();
        recv_task.abort();
    } else {
        // Handle PTY session (existing logic)
        let rx = {
            let broadcasters = PTY_BROADCASTERS.lock();
            broadcasters.get(&session_id).map(|tx| tx.subscribe())
        };

        let Some(mut rx) = rx else {
            let _ = sender.send(Message::Text("Session not found or not running".into())).await;
            return;
        };

        // Subscribe to status updates for all sessions
        let mut status_rx = STATUS_BROADCASTER.subscribe();

        // Spawn task to forward PTY output and status updates to WebSocket with keepalive pings
        let mut send_task = tokio::spawn(async move {
            let mut ping_interval = interval(Duration::from_secs(30));
            loop {
                tokio::select! {
                    result = rx.recv() => {
                        match result {
                            Ok(data) => {
                                if sender.send(Message::Binary(data)).await.is_err() {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    // Forward session status/events to client
                    result = status_rx.recv() => {
                        if let Ok(status_msg) = result {
                            if sender.send(Message::Text(status_msg)).await.is_err() {
                                break;
                            }
                        }
                    }
                    _ = ping_interval.tick() => {
                        // Send WebSocket ping to keep connection alive
                        if sender.send(Message::Ping(vec![])).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        // Handle incoming messages from WebSocket (user input)
        let mut recv_task = tokio::spawn(async move {
            while let Some(Ok(msg)) = receiver.next().await {
                match msg {
                    Message::Text(text) => {
                        // Check if it's a control message (JSON)
                        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                            if json.get("type").and_then(|v| v.as_str()) == Some("resize") {
                                if let (Some(cols), Some(rows)) = (
                                    json.get("cols").and_then(|v| v.as_u64()),
                                    json.get("rows").and_then(|v| v.as_u64()),
                                ) {
                                    let _ = resize_pty(session_id_clone.clone(), cols as u16, rows as u16);
                                }
                            }
                        } else {
                            // Regular text input
                            let _ = write_pty(session_id_clone.clone(), text);
                        }
                    }
                    Message::Binary(data) => {
                        if let Ok(text) = String::from_utf8(data) {
                            let _ = write_pty(session_id_clone.clone(), text);
                        }
                    }
                    Message::Pong(_) => {
                        // Pong received, connection is alive
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        });

        // Wait for either task to finish
        tokio::select! {
            _ = &mut send_task => {},
            _ = &mut recv_task => {},
            _ = token_removed(token) => {},
        }
        send_task.abort();
        recv_task.abort();
    }

    // Mobile client disconnected - notify desktop to restore its size
    publish("remote-client-disconnected", session_id);
}

// iOS stub - WebSocket not supported without PTY
#[cfg(target_os = "ios")]
async fn ws_handler(
    Path(_session_id): Path<String>,
    _ws: WebSocketUpgrade,
) -> impl IntoResponse {
    (StatusCode::NOT_IMPLEMENTED, "WebSocket PTY streaming not supported on iOS")
}

// Status-only WebSocket for receiving session events (start/stop, create/update/delete)
// This allows mobile clients to receive updates without being connected to a specific session
#[cfg(not(target_os = "ios"))]
async fn ws_status_handler(
    uri: axum::http::Uri,
    headers: axum::http::HeaderMap,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    let token = token_from_request(&headers, &uri).unwrap_or_default();
    ws.on_upgrade(move |socket| handle_ws_status(socket, token))
}

#[cfg(not(target_os = "ios"))]
async fn handle_ws_status(socket: WebSocket, token: String) {
    use tokio::time::{interval, Duration};

    let (mut sender, mut receiver) = socket.split();
    let mut status_rx = STATUS_BROADCASTER.subscribe();

    // Spawn task to forward status updates to WebSocket with keepalive pings
    let send_task = tokio::spawn(async move {
        let mut ping_interval = interval(Duration::from_secs(30));
        loop {
            tokio::select! {
                result = status_rx.recv() => {
                    if let Ok(status_msg) = result {
                        if sender.send(Message::Text(status_msg)).await.is_err() {
                            break;
                        }
                    }
                }
                _ = ping_interval.tick() => {
                    if sender.send(Message::Ping(vec![])).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    // Handle incoming messages (mainly pongs, but could be used for commands later)
    let removed = token_removed(token);
    tokio::pin!(removed);
    loop {
        let msg = tokio::select! {
            msg = receiver.next() => msg,
            _ = &mut removed => break,
        };
        let Some(msg) = msg else { break };
        match msg {
            Ok(Message::Close(_)) => break,
            Err(_) => break,
            _ => {} // Ignore other messages
        }
    }

    send_task.abort();
}

// iOS stub for status WebSocket
#[cfg(target_os = "ios")]
async fn ws_status_handler(_ws: WebSocketUpgrade) -> impl IntoResponse {
    (StatusCode::NOT_IMPLEMENTED, "Status WebSocket not supported on iOS")
}

// Mobile WebSocket handler - multiplexed connection with auth and subscriptions
#[cfg(not(target_os = "ios"))]
async fn ws_mobile_handler(ws: WebSocketUpgrade) -> impl IntoResponse {
    ws.on_upgrade(handle_ws_mobile)
}

#[cfg(not(target_os = "ios"))]
fn mobile_auth_error() -> String {
    serde_json::json!({ "type": "auth_error", "message": "Invalid token" }).to_string()
}

#[cfg(not(target_os = "ios"))]
fn mobile_session_list() -> String {
    let mut running: std::collections::HashSet<String> = JSON_BROADCASTERS.lock().keys().cloned().collect();
    running.extend(PTY_SESSIONS.lock().keys().cloned());
    let sessions: Vec<_> = load_sessions().unwrap_or_default().iter()
        .map(|s| phone_session_with_status(s, running.contains(&s.id)))
        .collect();
    let folders: Vec<_> = load_folders().unwrap_or_default().into_iter().map(|f| {
        serde_json::json!({
            "id": f.id,
            "name": f.name,
            "sort_order": f.sort_order,
            "collapsed": f.collapsed,
        })
    }).collect();
    let settings = load_app_settings().unwrap_or_default();
    serde_json::json!({
        "type": "session_list",
        "sessions": sessions,
        "folders": folders,
        "settings": {
            "show_active_sessions_group": settings.show_active_sessions_group
        }
    }).to_string()
}

/// The first message must be `auth` with a paired device's token.
#[cfg(not(target_os = "ios"))]
async fn mobile_sign_in(receiver: &mut futures::stream::SplitStream<WebSocket>) -> Option<String> {
    while let Some(Ok(msg)) = receiver.next().await {
        match msg {
            Message::Text(text) => {
                let json: serde_json::Value = serde_json::from_str(&text).ok()?;
                let token = json.get("token")?.as_str()?;
                return (json.get("type")?.as_str()? == "auth" && is_valid_token(token))
                    .then(|| token.to_string());
            }
            Message::Ping(_) | Message::Pong(_) => {}
            _ => return None,
        }
    }
    None
}

#[cfg(not(target_os = "ios"))]
async fn handle_ws_mobile(socket: WebSocket) {
    use tokio::time::{interval, timeout, Duration};

    let (mut sender, mut receiver) = socket.split();

    // Nothing is sent, and the client isn't registered, until it has signed in
    let Ok(waiting) = MOBILE_WAITING.clone().try_acquire_owned() else {
        let _ = timeout(Duration::from_secs(1), sender.send(Message::Close(None))).await;
        return;
    };
    let token = match timeout(MOBILE_AUTH_TIMEOUT, mobile_sign_in(&mut receiver)).await {
        Ok(Some(token)) => token,
        failed => {
            // Only a refused token is an auth_error: phones sign out on it, and
            // one that was merely slow should reconnect instead
            let _ = timeout(Duration::from_secs(1), async {
                if failed.is_ok() {
                    let _ = sender.send(Message::Text(mobile_auth_error())).await;
                }
                let _ = sender.send(Message::Close(None)).await;
            }).await;
            return;
        }
    };
    drop(waiting);

    let client_id = generate_token();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let _ = tx.send(serde_json::json!({ "type": "auth_success" }).to_string());
    // Registered before the list is read, so no change falls between the two
    MOBILE_CLIENTS.lock().insert(client_id.clone(), MobileClient {
        sender: tx.clone(),
        subscribed_sessions: std::collections::HashSet::new(),
    });
    let _ = tx.send(mobile_session_list());
    let client_id_for_cleanup = client_id.clone();

    // Spawn task to forward messages from channel to WebSocket
    let mut send_task = tokio::spawn(async move {
        let mut ping_interval = interval(Duration::from_secs(30));
        loop {
            tokio::select! {
                msg = rx.recv() => {
                    match msg {
                        Some(text) => {
                            if sender.send(Message::Text(text)).await.is_err() {
                                break;
                            }
                        }
                        None => {
                            let _ = sender.send(Message::Close(None)).await;
                            break;
                        }
                    }
                }
                _ = ping_interval.tick() => {
                    if sender.send(Message::Ping(vec![])).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    // Handle incoming messages
    let removed = token_removed(token);
    tokio::pin!(removed);
    loop {
        let msg = tokio::select! {
            msg = receiver.next() => msg,
            _ = &mut removed => {
                let _ = tx.send(mobile_auth_error());
                break;
            }
        };
        let Some(msg) = msg else { break };
        match msg {
            Ok(Message::Text(text)) => {
                // Parse JSON message
                let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
                    let _ = tx.send(serde_json::json!({
                        "type": "error",
                        "message": "Invalid JSON"
                    }).to_string());
                    continue;
                };

                let msg_type = json.get("type").and_then(|v| v.as_str()).unwrap_or("");

                match msg_type {
                    "subscribe" => {
                        let session_id = json.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                        if session_id.is_empty() {
                            let _ = tx.send(serde_json::json!({
                                "type": "error",
                                "message": "sessionId required"
                            }).to_string());
                            continue;
                        }

                        // Add subscription
                        {
                            let mut clients = MOBILE_CLIENTS.lock();
                            if let Some(client) = clients.get_mut(&client_id) {
                                client.subscribed_sessions.insert(session_id.to_string());
                            }
                        }

                        // Send chat history for this session
                        if let Some(history) = get_session_history(session_id) {
                            let _ = tx.send(serde_json::json!({
                                "type": "chat_history",
                                "sessionId": session_id,
                                "messages": history
                            }).to_string());
                        }

                        // Send current session status
                        let is_running = {
                            let json_broadcasters = JSON_BROADCASTERS.lock();
                            json_broadcasters.contains_key(session_id)
                        };
                        let is_processing = is_running
                            && TURN_STATE.lock().get(session_id).map_or(false, |t| t.busy);
                        let _ = tx.send(serde_json::json!({
                            "type": "session_status",
                            "sessionId": session_id,
                            "status": {
                                "running": is_running,
                                "isProcessing": is_processing
                            }
                        }).to_string());
                    }

                    "unsubscribe" => {
                        let session_id = json.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                        {
                            let mut clients = MOBILE_CLIENTS.lock();
                            if let Some(client) = clients.get_mut(&client_id) {
                                client.subscribed_sessions.remove(session_id);
                            }
                        }
                    }

                    "send_message" => {
                        let session_id = json.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                        let content = json.get("content");

                        if session_id.is_empty() || content.is_none() {
                            let _ = tx.send(serde_json::json!({
                                "type": "error",
                                "message": "sessionId and content required"
                            }).to_string());
                            continue;
                        }

                        // Convert content to string for the process
                        // If content is already a string (pre-formatted JSON from mobile), use it directly
                        // Otherwise serialize it as JSON
                        let content_str = match content.unwrap() {
                            serde_json::Value::String(s) => s.clone(),
                            other => other.to_string(),
                        };

                        // Track user message in backend-side buffer and persist to DB
                        // This ensures mobile messages survive even if desktop doesn't have the session open.
                        // Sent mid-turn it is only queued: persisted once the CLI takes it in.
                        if let Ok(msg_value) = serde_json::from_str::<serde_json::Value>(&content_str) {
                            let busy = TURN_STATE.lock().get(session_id).map_or(false, |t| t.busy);
                            match msg_value.get("uuid").and_then(|u| u.as_str()).map(str::to_string) {
                                Some(uuid) if busy => {
                                    PENDING_DELIVERY.lock()
                                        .entry(session_id.to_string()).or_default()
                                        .insert(uuid, msg_value);
                                }
                                _ => {
                                    append_session_message(session_id, msg_value);
                                    save_session_messages_to_db(session_id);
                                }
                            }
                        }

                        // Write to the session's process (ensure trailing newline)
                        let write_str = if content_str.ends_with('\n') {
                            content_str.clone()
                        } else {
                            content_str.clone() + "\n"
                        };
                        let _ = write_to_process(session_id.to_string(), write_str);

                        // Broadcast to other clients watching this session
                        if let Some(broadcaster) = {
                            let broadcasters = JSON_BROADCASTERS.lock();
                            broadcasters.get(session_id).cloned()
                        } {
                            let _ = broadcaster.send(content_str.clone());
                        }

                        // Emit pre-parsed Tauri event so desktop sees mobile messages
                        // Use json-process-message (not json-process-output) so the desktop
                        // handles it correctly even without a trailing newline
                        if let Ok(parsed) = serde_json::from_str::<ClaudeJsonMessage>(&content_str) {
                            publish("json-process-message", serde_json::json!({
                                "session_id": session_id,
                                "message": parsed,
                            }));
                        } else if let Ok(raw) = serde_json::from_str::<serde_json::Value>(&content_str) {
                            // Plain-string content, which ClaudeJsonMessage doesn't model:
                            // still a message, and the desktop's queue tracking needs it here
                            publish("json-process-message", serde_json::json!({
                                "session_id": session_id,
                                "message": raw,
                            }));
                        } else {
                            // Fallback: emit as raw output with trailing newline
                            publish("json-process-output", serde_json::json!({
                                "session_id": session_id,
                                "data": content_str.clone() + "\n",
                            }));
                        }
                    }

                    // A stream-json control request (side_question, get_context_usage,
                    // cancel_async_message, ...). The CLI's control_response reaches
                    // every subscriber; the request_id sent back here pairs them up.
                    "control_request" => {
                        let session_id = json.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let client_ref = json.get("ref").cloned().unwrap_or(serde_json::Value::Null);
                        let request = json.get("request").cloned().unwrap_or(serde_json::Value::Null);
                        let reply = match send_control_request(session_id.clone(), request) {
                            Ok(request_id) => serde_json::json!({
                                "type": "control_request_sent",
                                "sessionId": session_id,
                                "ref": client_ref,
                                "requestId": request_id,
                            }),
                            Err(error) => serde_json::json!({
                                "type": "control_request_failed",
                                "sessionId": session_id,
                                "ref": client_ref,
                                "error": error,
                            }),
                        };
                        let _ = tx.send(reply.to_string());
                    }

                    "interrupt" => {
                        let session_id = json.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                        if !session_id.is_empty() {
                            let _ = interrupt_json_process(session_id.to_string());
                        }
                    }

                    _ => {
                        let _ = tx.send(serde_json::json!({
                            "type": "error",
                            "message": format!("Unknown message type: {}", msg_type)
                        }).to_string());
                    }
                }
            }
            Ok(Message::Pong(_)) => {
                // Connection alive
            }
            Ok(Message::Close(_)) => break,
            Err(_) => break,
            _ => {}
        }
    }

    // Cleanup. Dropping both senders lets the task deliver what is queued, then close.
    MOBILE_CLIENTS.lock().remove(&client_id_for_cleanup);
    drop(tx);
    if timeout(Duration::from_secs(2), &mut send_task).await.is_err() {
        send_task.abort();
    }
}

// iOS stub for mobile WebSocket
#[cfg(target_os = "ios")]
async fn ws_mobile_handler(_ws: WebSocketUpgrade) -> impl IntoResponse {
    (StatusCode::NOT_IMPLEMENTED, "Mobile WebSocket not supported on iOS")
}

#[cfg(not(target_os = "ios"))]
fn start_web_server() {
    // Load paired devices from database
    load_paired_devices();

    // Create the local API token file now rather than on the first authenticated
    // request, so same-machine tooling can read it before it needs to call us.
    Lazy::force(&LOCAL_TOKEN);
    println!("Local API token: {}", local_token_path().display());

    // Spawn web server in a dedicated thread with its own tokio runtime
    // This avoids issues with Tauri's runtime not being ready during setup
    thread::spawn(|| {
        let rt = tokio::runtime::Runtime::new().expect("Failed to create tokio runtime for web server");
        rt.block_on(async {
            // Find mobile-web-dist directory for serving static assets
            let exe_dir = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|p| p.to_path_buf()));

            let mobile_web_dir = [
                exe_dir.as_ref().map(|d| d.join("mobile-web-dist")),
                exe_dir.as_ref().map(|d| d.join("../Resources/mobile-web-dist")),
                Some(std::path::PathBuf::from("mobile-web-dist")),
            ]
            .into_iter()
            .flatten()
            .find(|p| p.exists())
            .unwrap_or_else(|| std::path::PathBuf::from("mobile-web-dist"));

            // Routes reachable without a device token. Everything here either
            // needs to be open to bootstrap pairing, or carries its own
            // credential check. Adding to this list is the only way to expose a
            // route publicly, which is the point — see `require_auth`.
            let public = Router::new()
                .route("/", get(web_index))
                // Serve static assets from mobile-web-dist
                .nest_service("/assets", ServeDir::new(mobile_web_dir.join("assets")))
                // Auth endpoints: these mint tokens, so they cannot require one
                .route("/api/auth/check", get(api_auth_check))
                .route("/api/auth/request-pairing", axum::routing::post(api_request_pairing))
                .route("/api/auth/pair", axum::routing::post(api_pair))
                .route("/api/auth/pin-status", get(api_pin_status))
                .route("/api/auth/pin-login", axum::routing::post(api_pin_login))
                // Authenticates with its own shared secret (X-Webhook-Secret)
                .route("/api/webhook/teams", axum::routing::post(api_webhook_teams))
                // Authenticates with the X-Hub-Signature-256 HMAC (pr-reviews.json secret)
                .route("/api/webhook/github", axum::routing::post(pr_review::api_webhook_github))
                // Authenticates in-band: the client's first frame must be `auth`
                .route("/api/ws/mobile", get(ws_mobile_handler))
                // Native apps: signs in the same way
                .route("/api/ws/client", get(client_api::ws_handler));

            // Executes arbitrary JS in the desktop webview. Same-machine callers
            // only, and they must hold the local token.
            let local_only = Router::new()
                .route("/api/mcp/execute", axum::routing::post(api_mcp_execute))
                .route("/api/mcp/result", axum::routing::post(api_mcp_result))
                // Holds the Power Automate reply URL on this side of the
                // boundary, so a webhook session can post into a Teams thread
                // without ever being handed that credential.
                .route("/api/teams/reply", axum::routing::post(api_teams_reply))
                // PR reviews: list, sync from GitHub, add by link, start, ignore
                .route("/api/prs", get(pr_review::api_list))
                .route("/api/prs/sync", axum::routing::post(pr_review::api_sync))
                .route("/api/prs/add", axum::routing::post(pr_review::api_add))
                .route("/api/prs/start", axum::routing::post(pr_review::api_start))
                .route("/api/prs/ignore", axum::routing::post(pr_review::api_ignore))
                .route("/api/prs/watch-check", axum::routing::post(pr_review::api_watch_check))
                .layer(axum::middleware::from_fn(require_local_token));

            // Everything else. The auth layer applies to the whole sub-router,
            // so a route added here is protected without the author doing
            // anything. /api/ws/:session_id in particular writes straight to a
            // session's stdin, which for a PTY session is a shell.
            let protected = Router::new()
                .route("/api/sessions", get(api_list_sessions).post(api_create_session))
                .route("/api/sessions/:session_id/buffer", get(api_get_buffer))
                .route("/api/sessions/:session_id/start", axum::routing::post(api_start_session))
                .route("/api/sessions/:session_id/interrupt", axum::routing::post(api_interrupt_session))
                .route("/api/ws/:session_id", get(ws_handler))
                .route("/api/ws/status", get(ws_status_handler))
                // Search reads indexed transcript content — every prompt and
                // response ever run through this app.
                .route("/api/search/messages", get(api_search_messages))
                .route("/api/search/context", get(api_search_context))
                .route("/api/search/stats", get(api_search_stats))
                .route("/api/search/rebuild", axum::routing::post(api_search_rebuild))
                .route("/api/schedules", get(api_list_schedules).post(api_create_schedule))
                .route("/api/schedules/:id", axum::routing::patch(api_update_schedule).delete(api_delete_schedule))
                .layer(axum::middleware::from_fn(require_auth));

            let app = public
                .merge(local_only)
                .merge(protected)
                .layer(CorsLayer::permissive());

            // Try ports starting from WEB_PORT_BASE until we find one available
            let mut listener = None;
            let mut bound_port = WEB_PORT_BASE;

            for port_offset in 0..WEB_PORT_MAX_ATTEMPTS {
                let port = WEB_PORT_BASE + port_offset;
                let addr = SocketAddr::from(([0, 0, 0, 0], port));

                match tokio::net::TcpListener::bind(addr).await {
                    Ok(l) => {
                        bound_port = port;
                        listener = Some(l);
                        break;
                    }
                    Err(e) => {
                        println!("Port {} unavailable ({}), trying next...", port, e);
                    }
                }
            }

            let listener = listener.expect(&format!(
                "Failed to bind to any port in range {}-{}",
                WEB_PORT_BASE,
                WEB_PORT_BASE + WEB_PORT_MAX_ATTEMPTS - 1
            ));

            // Store the bound port for other parts of the app to access
            {
                let mut port_guard = WEB_SERVER_PORT.lock();
                *port_guard = Some(bound_port);
            }

            // Notify the app about the bound port
            publish("web-server-started", serde_json::json!({
                "port": bound_port
            }));

            println!("Web server listening on http://0.0.0.0:{}", bound_port);
            axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
        });
    });
}

// iOS version of web server - same functionality but no PTY routes will work
// The iOS app is intended to be a remote client connecting to a desktop instance,
// but we still run the server for potential local testing/development
#[cfg(target_os = "ios")]
fn start_web_server() {
    // Load paired devices from database
    load_paired_devices();

    // Create the local API token file now rather than on the first authenticated
    // request, so same-machine tooling can read it before it needs to call us.
    Lazy::force(&LOCAL_TOKEN);
    println!("Local API token: {}", local_token_path().display());

    // Spawn web server in a dedicated thread with its own tokio runtime
    thread::spawn(|| {
        let rt = tokio::runtime::Runtime::new().expect("Failed to create tokio runtime for web server");
        rt.block_on(async {
            // Find mobile-web-dist directory for serving static assets
            let exe_dir = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|p| p.to_path_buf()));

            let mobile_web_dir = [
                exe_dir.as_ref().map(|d| d.join("mobile-web-dist")),
                exe_dir.as_ref().map(|d| d.join("../Resources/mobile-web-dist")),
                Some(std::path::PathBuf::from("mobile-web-dist")),
            ]
            .into_iter()
            .flatten()
            .find(|p| p.exists())
            .unwrap_or_else(|| std::path::PathBuf::from("mobile-web-dist"));

            // See the desktop router for why this is split: public routes are an
            // explicit opt-out list, everything else is authenticated by layer.
            let public = Router::new()
                .route("/", get(web_index))
                // Serve static assets from mobile-web-dist
                .nest_service("/assets", tower_http::services::ServeDir::new(mobile_web_dir.join("assets")))
                // Auth endpoints: these mint tokens, so they cannot require one
                .route("/api/auth/check", get(api_auth_check))
                .route("/api/auth/request-pairing", axum::routing::post(api_request_pairing))
                .route("/api/auth/pair", axum::routing::post(api_pair))
                .route("/api/auth/pin-status", get(api_pin_status))
                .route("/api/auth/pin-login", axum::routing::post(api_pin_login))
                // Authenticates in-band: the client's first frame must be `auth`
                .route("/api/ws/mobile", get(ws_mobile_handler));

            // Protected endpoints - PTY start and WebSocket will return errors on iOS
            let protected = Router::new()
                .route("/api/sessions", get(api_list_sessions).post(api_create_session))
                .route("/api/sessions/:session_id/buffer", get(api_get_buffer))
                .route("/api/sessions/:session_id/start", axum::routing::post(api_start_session))
                .route("/api/sessions/:session_id/interrupt", axum::routing::post(api_interrupt_session))
                .route("/api/ws/:session_id", get(ws_handler))
                .route("/api/ws/status", get(ws_status_handler))
                .route("/api/search/messages", get(api_search_messages))
                .route("/api/search/context", get(api_search_context))
                .route("/api/search/stats", get(api_search_stats))
                .route("/api/search/rebuild", axum::routing::post(api_search_rebuild))
                .route("/api/schedules", get(api_list_schedules).post(api_create_schedule))
                .route("/api/schedules/:id", axum::routing::patch(api_update_schedule).delete(api_delete_schedule))
                .layer(axum::middleware::from_fn(require_auth));

            let app = public.merge(protected).layer(CorsLayer::permissive());

            // Try ports starting from WEB_PORT_BASE until we find one available
            let mut listener = None;
            let mut bound_port = WEB_PORT_BASE;

            for port_offset in 0..WEB_PORT_MAX_ATTEMPTS {
                let port = WEB_PORT_BASE + port_offset;
                let addr = SocketAddr::from(([0, 0, 0, 0], port));

                match tokio::net::TcpListener::bind(addr).await {
                    Ok(l) => {
                        bound_port = port;
                        listener = Some(l);
                        break;
                    }
                    Err(e) => {
                        println!("Port {} unavailable ({}), trying next...", port, e);
                    }
                }
            }

            let listener = listener.expect(&format!(
                "Failed to bind to any port in range {}-{}",
                WEB_PORT_BASE,
                WEB_PORT_BASE + WEB_PORT_MAX_ATTEMPTS - 1
            ));

            // Store the bound port for other parts of the app to access
            {
                let mut port_guard = WEB_SERVER_PORT.lock();
                *port_guard = Some(bound_port);
            }

            // Notify the app about the bound port
            publish("web-server-started", serde_json::json!({
                "port": bound_port
            }));

            println!("Web server listening on http://0.0.0.0:{}", bound_port);
            axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
        });
    });
}

// ============== End Web API ==============

// Desktop setup with menus
#[cfg(not(target_os = "ios"))]
fn setup_app(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // Set window title (different for dev vs prod)
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_title(APP_NAME);
    }

    // Create and set the menu
    let menu = create_menu(app.handle())?;
    app.set_menu(menu)?;

    // Handle menu events
    app.on_menu_event(|app, event| {
        let id = event.id().as_ref();
        match id {
            "new_session" => {
                let _ = emit_menu(app, "new_session");
            }
            "close_session" => {
                let _ = emit_menu(app, "close_session");
            }
            "settings" => {
                let _ = emit_menu(app, "settings");
            }
            "toggle_sidebar" => {
                let _ = emit_menu(app, "toggle_sidebar");
            }
            // Sessions keep running, unlike Quit
            "restart_app" => kept::restart_app(app.clone()),
            "pr_reviews" => {
                if let Err(e) = pr_review::open_pr_window(app.clone()) {
                    eprintln!("[pr] {}", e);
                }
            }
            "zoom_in" => {
                let _ = emit_menu(app, "zoom_in");
            }
            "zoom_out" => {
                let _ = emit_menu(app, "zoom_out");
            }
            "reset_zoom" => {
                let _ = emit_menu(app, "reset_zoom");
            }
            "rename_session" => {
                let _ = emit_menu(app, "rename_session");
            }
            "duplicate_session" => {
                let _ = emit_menu(app, "duplicate_session");
            }
            "reset_session_id" => {
                let _ = emit_menu(app, "reset_session_id");
            }
            "browse_claude_sessions" => {
                let _ = emit_menu(app, "browse_claude_sessions");
            }
            "next_session" => {
                let _ = emit_menu(app, "next_session");
            }
            "prev_session" => {
                let _ = emit_menu(app, "prev_session");
            }
            "about" => {
                let _ = emit_menu(app, "about");
            }
            _ => {
                // Handle recently closed items (recent_0, recent_1, etc.)
                if id.starts_with("recent_") {
                    let _ = emit_menu(app, id);
                }
            }
        }
    });

    // Initialize shared database connection and run migrations
    run_db_migrations();

    // Store AppHandle for web server to use
    {
        let mut handle = APP_HANDLE.lock();
        *handle = Some(app.handle().clone());
    }
    let handle = app.handle().clone();
    events::set_sink(move |name, payload| {
        let _ = handle.emit(name, payload);
    });

    // Pick up sessions that kept running while the app was away. Before
    // anything can start a session or show one.
    kept::adopt();

    // Start web server for remote access
    start_web_server();

    // Start cron scheduler for scheduled jobs
    start_scheduler();

    // Poll GitHub for James's own PRs in repos without our webhook
    pr_review::start_watcher();

    // Keepalive pings and idle compaction (not in the webview: see the sweeper)
    start_cache_sweeper();

    // Clean up orphaned processes from previous app instance
    // We can't reattach to them (no stdin/stdout handles), so kill them
    std::thread::spawn(|| {
        cleanup_orphaned_processes();
    });

    // Search index: one-time backfill of ~/.claude/projects/**/*.jsonl on
    // first install, then a cheap incremental rescan every startup to catch
    // up files modified while the app was closed (e.g. claude CLI run
    // directly between sessions, or app crashed mid-turn).
    std::thread::spawn(|| {
        search::backfill_if_needed();
        search::incremental_rescan();
    });

    // Start MCP server if --mcp flag was passed
    if MCP_MODE.load(std::sync::atomic::Ordering::Relaxed) {
        let app_handle = app.handle().clone();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Runtime::new().expect("Failed to create tokio runtime for MCP");
            rt.block_on(async {
                if let Err(e) = mcp::start_mcp_server(app_handle).await {
                    eprintln!("MCP server error: {}", e);
                }
            });
        });
    }

    Ok(())
}

// iOS setup without menus
#[cfg(target_os = "ios")]
fn setup_app(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // Initialize shared database connection and run migrations
    run_db_migrations();

    // Store AppHandle for web server to use
    {
        let mut handle = APP_HANDLE.lock();
        *handle = Some(app.handle().clone());
    }
    let handle = app.handle().clone();
    events::set_sink(move |name, payload| {
        let _ = handle.emit(name, payload);
    });

    // Start web server for remote access
    start_web_server();

    Ok(())
}

// Desktop version with full PTY support
#[cfg(not(target_os = "ios"))]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Check for --mcp flag to enable MCP server mode
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|arg| arg == "--mcp") {
        MCP_MODE.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            setup_app(app)
        })
        .invoke_handler(tauri::generate_handler![
            spawn_pty,
            write_pty,
            resize_pty,
            kill_pty,
            spawn_json_process,
            write_to_process,
            list_paired_devices,
            remove_paired_device,
            list_scheduled_jobs,
            create_scheduled_job,
            update_scheduled_job,
            delete_scheduled_job,
            interrupt_json_process,
            list_running_sessions,
            kept::json_session_state,
            lifecycle::update_session,
            lifecycle::close_session,
            kept::restart_app,
            send_control_request,
            kill_json_process,
            load_sessions,
            save_session,
            update_session_cache_state,
            clear_session_cache_state,
            set_session_keepalive,
            set_session_later,
            delete_session,
            update_session_claude_id,
            get_home_dir,
            list_claude_sessions,
            load_claude_session_history,
            scan_task_notifications,
            update_session_orders,
            get_recently_closed,
            delete_recently_closed,
            update_history_menu,
            save_terminal_buffer,
            append_chat_message,
            flush_chat_messages,
            load_terminal_buffer,
            delete_terminal_buffer,
            save_window_state,
            load_window_state,
            save_app_settings,
            load_app_settings,
            read_image_file,
            existing_paths,
            open_local_path,
            reveal_local_path,
            read_text_file,
            find_latest_plan_file,
            get_web_server_port,
            get_local_api_token,
            get_local_ips,
            mcp_callback,
            load_folders,
            save_folder,
            delete_folder,
            update_folder_orders,
            toggle_folder_collapsed,
            rebuild_search_index,
            get_search_index_stats,
            search_messages,
            get_message_context,
            list_orphan_jsonls,
            import_orphan_jsonls,
            propose_session_jsonl_reconciliation,
            apply_session_jsonl_reconciliation,
            fetch_claude_usage_limits,
            open_session_window,
            save_popout_state,
            list_popouts,
            pr_review::pr_list,
            pr_review::pr_sync,
            pr_review::pr_add,
            pr_review::pr_start,
            pr_review::pr_set_ignored,
            pr_review::pr_watch_poke,
            pr_review::pr_watch_get,
            pr_review::pr_watch_set,
            pr_review::pr_details,
            pr_review::open_pr_window,
            pr_review::save_pr_window_state,
            pr_review::pr_window_was_open
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                let label = window.label().to_string();
                if label == "main" {
                    // The pop-outs belong to the main window; without this the
                    // app would linger with only a pop-out open.
                    close_all_popouts(window.app_handle());
                } else if label == pr_review::PR_WINDOW_LABEL {
                    if !EXITING.load(std::sync::atomic::Ordering::Relaxed) {
                        pr_review::set_pr_window_open(false);
                    }
                } else if let Some(session_id) = label.strip_prefix(POPOUT_LABEL_PREFIX) {
                    if !EXITING.load(std::sync::atomic::Ordering::Relaxed) {
                        forget_popout(session_id);
                        publish("popout-closed", session_id);
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            if let tauri::RunEvent::ExitRequested { code, .. } = &event {
                EXITING.store(true, std::sync::atomic::Ordering::Relaxed);
                if *code == Some(tauri::RESTART_EXIT_CODE) {
                    kept::set_restarting();
                }
            }
            if let tauri::RunEvent::Exit = event {
                kept::on_exit();
                // Kill the JSON processes that are ours; the keeper sees to its own
                let mut processes = JSON_PROCESSES.lock();
                processes.retain(|_, p| !p.kept);
                if processes.is_empty() {
                    return;
                }
                for (session_id, process) in processes.iter() {
                    println!("Cleaning up process for session {}", session_id);
                    unsafe {
                        libc::kill(process.child_id as i32, libc::SIGTERM);
                    }
                }
                // Give processes a moment to terminate, then force kill
                std::thread::sleep(std::time::Duration::from_millis(200));
                for (_session_id, process) in processes.iter() {
                    unsafe {
                        libc::kill(process.child_id as i32, libc::SIGKILL);
                    }
                }
            }
        });
}

// iOS version without PTY commands (PTY not supported on iOS)
#[cfg(target_os = "ios")]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            setup_app(app)
        })
        .invoke_handler(tauri::generate_handler![
            // PTY commands not available on iOS:
            // spawn_pty, write_pty, resize_pty, kill_pty
            load_sessions,
            save_session,
            update_session_cache_state,
            clear_session_cache_state,
            set_session_keepalive,
            set_session_later,
            list_paired_devices,
            remove_paired_device,
            list_scheduled_jobs,
            create_scheduled_job,
            update_scheduled_job,
            delete_scheduled_job,
            delete_session,
            update_session_claude_id,
            list_claude_sessions,
            load_claude_session_history,
            scan_task_notifications,
            update_session_orders,
            get_recently_closed,
            delete_recently_closed,
            update_history_menu,
            save_terminal_buffer,
            append_chat_message,
            flush_chat_messages,
            load_terminal_buffer,
            delete_terminal_buffer,
            save_window_state,
            load_window_state,
            save_app_settings,
            load_app_settings,
            read_image_file,
            existing_paths,
            open_local_path,
            reveal_local_path,
            read_text_file,
            find_latest_plan_file,
            get_web_server_port,
            get_local_api_token,
            get_local_ips,
            load_folders,
            save_folder,
            delete_folder,
            update_folder_orders,
            toggle_folder_collapsed,
            rebuild_search_index,
            get_search_index_stats,
            search_messages,
            get_message_context,
            list_orphan_jsonls,
            import_orphan_jsonls,
            propose_session_jsonl_reconciliation,
            apply_session_jsonl_reconciliation,
            fetch_claude_usage_limits
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(all(test, not(target_os = "ios")))]
mod tests {
    use super::*;

    #[test]
    fn history_chunks_read_back_after_the_buffer() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('a'), ('b');").unwrap();
        conn.execute_batch(HISTORY_CHUNKS_SCHEMA).unwrap();
        let msg = |i: usize| serde_json::json!({ "type": "user", "result": format!("línea {}\n\"q\" ]", i) });
        let all: Vec<_> = (0..6).map(msg).collect();
        append_history_chunk(&conn, "a", &all[2..5]).unwrap();
        append_history_chunk(&conn, "b", &[msg(99)]).unwrap();
        append_history_chunk(&conn, "a", &all[5..]).unwrap();
        let lines = || load_history_chunks(&conn, "a").unwrap();

        let array = join_history(Some(serde_json::to_string(&all[..2]).unwrap()), lines()).unwrap();
        assert_eq!(serde_json::from_str::<Vec<serde_json::Value>>(&array).unwrap(), all);
        let json_lines = format!("{}\n{}\n", all[0], all[1]);
        assert_eq!(parse_buffer_to_messages(&join_history(Some(json_lines), lines()).unwrap()), all);
        for empty in [None, Some(String::new()), Some("[]".to_string())] {
            let text = join_history(empty, lines()).unwrap();
            assert_eq!(serde_json::from_str::<Vec<serde_json::Value>>(&text).unwrap(), all[2..]);
        }
        assert_eq!(join_history(Some("x".into()), String::new()).as_deref(), Some("x"));

        conn.execute("DELETE FROM sessions WHERE id = 'a'", []).unwrap();
        assert_eq!(lines(), "");
    }

    #[test]
    fn guesses_run_out_per_address_and_overall() {
        let start = std::time::Instant::now();
        let mut l = GuessLimiter::default();
        for _ in 0..GUESSES_PER_ADDRESS {
            assert!(l.begin("proxy", start).is_ok());
        }
        assert!(l.begin("proxy", start).is_err());
        assert!(l.begin("home", start).is_ok(), "one address can't lock out another");
        assert!(l.begin("proxy", start + GUESS_WINDOW).is_ok());

        let mut l = GuessLimiter::default();
        for i in 0..GUESSES_OVERALL {
            assert!(l.begin(&i.to_string(), start).is_ok());
        }
        assert!(l.begin("another", start).is_err());
        l.succeeded("3");
        assert!(l.begin("another", start).is_ok());
    }

    #[test]
    fn phones_never_get_launch_details() {
        let session: SessionData = serde_json::from_value(serde_json::json!({
            "id": "a", "name": "n", "agent_type": "claude-json", "command": "SECRET",
            "working_dir": "/w", "created_at": "t", "claude_session_id": "SECRET",
            "sort_order": 0, "env_vars": "SECRET",
        })).unwrap();
        let sent = phone_session_with_status(&session, true).to_string();
        assert!(!sent.contains("SECRET") && sent.contains("\"running\":true"));
    }

    fn register(session_id: &str, child_id: u32) {
        let (tx, _rx) = tokio::sync::mpsc::channel::<String>(1);
        JSON_PROCESSES
            .lock()
            .insert(session_id.to_string(), JsonProcess { stdin: tx, child_id, kept: false });
    }

    /// The teardown guard behind "Send failed: Process not found". A restart
    /// registers the replacement under the same session id, so the old
    /// process's exit thread must not clean up on its behalf.
    #[test]
    fn exiting_process_cleans_up_its_own_slot() {
        let sid = "sess-owns-own-slot";
        register(sid, 1234);
        assert!(owns_session_slot(sid, 1234));
        JSON_PROCESSES.lock().remove(sid);
    }

    #[test]
    fn exiting_process_leaves_a_replacements_slot_alone() {
        let sid = "sess-replaced";
        register(sid, 5678); // replacement spawned during the restart
        assert!(
            !owns_session_slot(sid, 1234),
            "old child 1234 must not tear down replacement 5678's handle"
        );
        JSON_PROCESSES.lock().remove(sid);
    }

    /// Two processes on one conversation is how a session ended up talking to a
    /// stale copy of itself.
    #[test]
    fn a_running_session_cannot_be_spawned_twice() {
        let sid = "sess-spawn-twice";
        let first = SpawnClaim::take(sid).expect("nothing running yet");
        assert!(SpawnClaim::take(sid).is_none(), "a spawn is already under way");
        drop(first);
        register(sid, std::process::id());
        assert!(SpawnClaim::take(sid).is_none(), "its process is alive");

        let mut child = std::process::Command::new("true").spawn().unwrap();
        let dead = child.id();
        child.wait().unwrap();
        register(sid, dead);
        assert!(SpawnClaim::take(sid).is_some(), "an exited process must not block a restart");
        JSON_PROCESSES.lock().remove(sid);
    }

    /// kill_json_process removes the entry itself, so an absent slot still
    /// needs the rest of the teardown (broadcasters, buffers, PID, status).
    #[test]
    fn absent_slot_still_cleans_up() {
        assert!(owns_session_slot("sess-never-registered", 1234));
    }

    /// The job's own prompt has to come first and survive intact - the
    /// carry-over framing is an addition to it, never a replacement.
    #[test]
    fn scheduled_prompt_leads_with_the_job_prompt() {
        let out = build_scheduled_prompt("Scan prod quarantines", "/tmp/j.md", "");
        assert!(out.starts_with("Scan prod quarantines"), "got: {out}");
        assert!(out.contains("/tmp/j.md"));
    }

    /// A first run must say so rather than presenting an empty notes section,
    /// which reads as "there is nothing to report" instead of "no history yet".
    #[test]
    fn scheduled_prompt_marks_an_empty_memory() {
        let out = build_scheduled_prompt("go", "/tmp/j.md", "   \n  ");
        assert!(out.contains("first run"), "got: {out}");
    }

    #[test]
    fn scheduled_prompt_includes_saved_notes() {
        let out = build_scheduled_prompt("go", "/tmp/j.md", "last id seen: 4182\n");
        assert!(out.contains("last id seen: 4182"));
        assert!(!out.contains("first run"));
    }

    #[test]
    fn string_and_block_content_both_parse_and_round_trip() {
        for content in [
            serde_json::json!("This session is being continued"),
            serde_json::json!([{ "type": "text", "text": "hi" }]),
        ] {
            let line = serde_json::json!({
                "type": "user", "isSynthetic": true,
                "message": { "role": "user", "content": content },
            }).to_string();
            let parsed = parse_claude_json(&line).expect("should parse");
            assert_eq!(serde_json::to_value(&parsed).unwrap()["message"]["content"], content);
        }
    }

    #[test]
    fn queued_and_image_messages_in_claudes_files_are_messages() {
        let queued = |mode: &str| serde_json::json!({
            "type": "attachment", "uuid": "x", "timestamp": "2026-12-30T17:07:52.239Z",
            "attachment": { "type": "queued_command", "commandMode": mode, "prompt": "Also this", "source_uuid": "u1" }
        });
        let m = message_taken_mid_turn(&queued("prompt")).unwrap();
        assert_eq!((&m["type"], &m["uuid"], &m["result"]), (&"user".into(), &"u1".into(), &"Also this".into()));
        assert_eq!(m["received_at"], 1798650472239i64);
        assert!(message_taken_mid_turn(&queued("task-notification")).is_none());

        let image = serde_json::json!({ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "AA" } });
        let m = with_images_as_typed(serde_json::json!({
            "type": "user", "uuid": "u2", "message": { "content": [image, { "type": "text", "text": "What is this?" }] }
        }));
        assert_eq!((&m["uuid"], &m["result"], &m["images"][0]["base64Data"]), (&"u2".into(), &"What is this?".into(), &"AA".into()));
        // A tool's answer can hold an image too; nobody typed that
        let tool = serde_json::json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "content": [image] }] } });
        assert_eq!(with_images_as_typed(tool.clone()), tool);
    }

    #[test]
    fn stream_protocol_lines_are_routed_not_rendered() {
        // The replay echo duplicates a message the frontend already shows,
        // so letting it through would render a second bubble
        let replay = r#"{"type":"user","message":{"role":"user","content":"btw"},"uuid":"u1","isReplay":true}"#;
        let (event, payload) = stream_protocol_event(replay).unwrap();
        assert_eq!(event, "json-user-replayed");
        assert_eq!(payload["uuid"], "u1");

        let lifecycle = r#"{"type":"command_lifecycle","command_uuid":"u1","state":"started","uuid":"x"}"#;
        let (event, payload) = stream_protocol_event(lifecycle).unwrap();
        assert_eq!(event, "json-command-lifecycle");
        assert_eq!(payload["command_uuid"], "u1");
        assert_eq!(payload["state"], "started");

        let sugg = r#"{"type":"prompt_suggestion","suggestion":"quick example?","uuid":"x"}"#;
        let (event, payload) = stream_protocol_event(sugg).unwrap();
        assert_eq!(event, "json-prompt-suggestion");
        assert_eq!(payload["suggestion"], "quick example?");

        let ctrl = r#"{"type":"control_response","response":{"subtype":"success","request_id":"btw-1"}}"#;
        let (event, payload) = stream_protocol_event(ctrl).unwrap();
        assert_eq!(event, "json-control-response");
        assert_eq!(payload["response"]["request_id"], "btw-1");

        // Conversation lines pass through, including a tool result that
        // merely mentions the marker text
        assert!(stream_protocol_event(r#"{"type":"assistant","message":{"content":[]}}"#).is_none());
        assert!(stream_protocol_event(r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"\"isReplay\":true"}]}}"#).is_none());
    }
}
