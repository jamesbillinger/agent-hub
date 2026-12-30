//! The API native apps use: one WebSocket, `/api/ws/client`.
//!
//! The client signs in with a paired device's token, gets the session list
//! ready to show, and opens the sessions it is looking at. From then on it is
//! only sent what changed, already in the form to show (transcript.rs).
//!
//!   client -> app                               app -> client
//!   {type:"auth",token}   first, within 5s      hello {api,version,host}
//!   {type:"open",session,limit?}                sessions {sections,sessions}
//!   {type:"close",session}                      status {session,running,busy}
//!   {type:"earlier",ref,session,before,limit?}  transcript {session,entries,more,..}
//!   {type:"send",ref,session,uuid,text,images}  entries {session,entries}
//!   {type:"interrupt"|"start"|"stop",ref,..}    queue {session,messages}
//!   {type:"unqueue",ref,session,uuid}           reply {ref,ok|error,..}
//!   {type:"steps"|"image",ref,session,entry}    turn_ended {session,name,text,error}
//!   {type:"rename"|"later",ref,session,..}      signed_out
//!   {type:"new",ref,name?,directory,folder?}
//!   {type:"places",ref}
//!   {type:"search",ref,text}
//!   {type:"around",ref,session,uuid}
//!   {type:"push",ref,when,token,topic,team,sandbox}
//!
//! `entries` replaces those with the same id and adds the rest, in id order.
//! What a device is told about a session is listed in `session_card`: never the
//! launch command, environment or Claude conversation id.

use crate::transcript::{self, Transcript};
use crate::*;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::IntoResponse;
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

const API: u32 = 1;
const PAGE: usize = 60;
const MAX_PAGE: usize = 300;
const SILENCE: Duration = Duration::from_secs(60);

struct Client {
    tx: UnboundedSender<String>,
    /// The paired device it signed in as
    device: String,
}

static CLIENTS: Lazy<Mutex<HashMap<u64, Client>>> = Lazy::new(Default::default);
static NEXT_CLIENT: AtomicU64 = AtomicU64::new(1);

/// A session someone is looking at.
struct View {
    transcript: Transcript,
    viewers: HashSet<u64>,
}

/// Locked after SESSION_MESSAGES, before CLIENTS
static VIEWS: Lazy<Mutex<HashMap<String, View>>> = Lazy::new(Default::default);

fn send_all(message: Value) {
    let text = message.to_string();
    for c in CLIENTS.lock().values() {
        let _ = c.tx.send(text.clone());
    }
}

fn send_to(viewers: &HashSet<u64>, message: Value) {
    let text = message.to_string();
    let clients = CLIENTS.lock();
    for id in viewers {
        if let Some(c) = clients.get(id) {
            let _ = c.tx.send(text.clone());
        }
    }
}

// ---------------------------------------------------------------------------
// What clients are told
// ---------------------------------------------------------------------------

/// A message was added to a session's history. Called with SESSION_MESSAGES
/// held, so a view being built can't miss one or get it twice.
pub fn appended(session_id: &str, message: &Value) {
    let mut views = VIEWS.lock();
    let Some(view) = views.get_mut(session_id) else { return };
    let entries = view.transcript.push(message);
    if !entries.is_empty() {
        send_to(&view.viewers, json!({ "type": "entries", "session": session_id, "entries": entries }));
    }
}

/// A session's whole history was stored anew.
pub fn replaced(session_id: &str, messages: &[Value]) {
    let mut views = VIEWS.lock();
    let Some(view) = views.get_mut(session_id) else { return };
    view.transcript = Transcript::build(messages);
    let (entries, more) = view.transcript.page(None, PAGE);
    let (running, busy) = (is_running(session_id), is_busy(session_id));
    send_to(&view.viewers, json!({
        "type": "transcript", "session": session_id, "entries": entries, "more": more, "running": running, "busy": running && busy,
    }));
}

/// A session's process is gone and cleared away.
pub fn process_gone(session_id: &str) {
    if !CLIENTS.lock().is_empty() {
        send_all(status(session_id));
        sessions_changed();
    }
}

/// Everything the windows are told passes here too.
pub fn on_event(name: &str, payload: &Value) {
    if CLIENTS.lock().is_empty() {
        return;
    }
    let session = payload["session_id"].as_str();
    match name {
        "json-process-started" | "session-busy" => {
            if let Some(id) = session {
                send_all(status(id));
            }
            if name != "session-busy" {
                sessions_changed();
            }
        }
        // It stays registered until its history is saved; see `process_gone`
        "json-process-exit" => {
            if let Some(id) = session {
                let replaced = payload["running"] == true;
                let retrying = payload["retrying"] == true;
                send_all(if replaced { status(id) } else {
                    json!({ "type": "status", "session": id, "running": retrying, "busy": false })
                });
            }
        }
        "session-queue" => {
            if let Some(id) = session {
                let views = VIEWS.lock();
                if let Some(view) = views.get(id) {
                    send_to(&view.viewers, queue(id));
                }
            }
        }
        "session-updated" | "sessions-reordered" | "session-closed" | "session-title-updated" | "remote-session-created"
        | "sessions-changed" => sessions_changed(),
        _ => {}
    }
}

/// A turn is over: what a notification would say. `answer` is its last text.
pub fn turn_ended(session_id: &str, answer: &str, error: bool) {
    let connected: Vec<String> = CLIENTS.lock().values().map(|c| c.device.clone()).collect();
    if connected.is_empty() && !push::configured() {
        return;
    }
    let Some(session) = load_sessions().ok().and_then(|l| l.into_iter().find(|s| s.id == session_id)) else { return };
    let text: String = answer.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(300).collect();
    // PR reviews run on their own, and with messages waiting it isn't over
    if !is_pr_review(&session) && kept::queued(session_id).is_empty() {
        push::turn_ended(&session, &text, error, connected);
    }
    send_all(json!({ "type": "turn_ended", "session": session_id, "name": session.name, "text": text, "error": error }));
}

fn status(session_id: &str) -> Value {
    let running = is_running(session_id);
    json!({ "type": "status", "session": session_id, "running": running, "busy": running && is_busy(session_id) })
}

fn is_running(session_id: &str) -> bool {
    JSON_BROADCASTERS.lock().contains_key(session_id) || PTY_SESSIONS.lock().contains_key(session_id)
}

fn is_busy(session_id: &str) -> bool {
    TURN_STATE.lock().get(session_id).is_some_and(|t| t.busy)
}

fn queue(session_id: &str) -> Value {
    let messages: Vec<Value> = kept::queued(session_id)
        .iter()
        .map(|m| json!({ "uuid": m["uuid"], "text": m["result"], "images": m["images"].as_array().map_or(0, Vec::len) }))
        .collect();
    json!({ "type": "queue", "session": session_id, "messages": messages })
}

/// Tell every client the session list changed; several changes at once make one.
fn sessions_changed() {
    static PENDING: AtomicBool = AtomicBool::new(false);
    if PENDING.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_millis(150));
        PENDING.store(false, Ordering::SeqCst);
        send_all(session_list());
    });
}

fn is_pr_review(s: &SessionData) -> bool {
    s.working_dir.contains("/.pr-reviews/")
}

fn session_card(s: &SessionData) -> Value {
    let running = is_running(&s.id);
    let later: Option<Value> = s.later.as_deref().and_then(|l| serde_json::from_str(l).ok());
    json!({
        "id": s.id,
        "name": s.name,
        "subtitle": s.ai_title,
        "folder": s.working_dir.trim_end_matches('/').rsplit('/').next(),
        "chat": s.agent_type == "claude-json",
        "running": running,
        "busy": running && is_busy(&s.id),
        "later": later,
        "context_tokens": s.context_tokens,
    })
}

/// The list as it should be shown: the same groups as the desktop's sidebar.
/// A session can be both under Active and in its folder.
fn session_list() -> Value {
    let mut sessions = load_sessions().unwrap_or_default();
    sessions.sort_by_key(|s| s.sort_order);
    let mut folders = load_folders().unwrap_or_default();
    folders.sort_by_key(|f| f.sort_order);
    let sections = sections(&sessions, &folders, is_running);
    let cards: Vec<Value> = sessions.iter().map(session_card).collect();
    json!({ "type": "sessions", "sections": sections, "sessions": cards })
}

fn sections(sessions: &[SessionData], folders: &[FolderData], running: impl Fn(&str) -> bool) -> Vec<Value> {
    let mut out = Vec::new();
    let mut section = |id: &str, title: &str, collapsed: bool, which: &dyn Fn(&SessionData) -> bool| {
        let ids: Vec<&str> = sessions.iter().filter(|s| which(s)).map(|s| s.id.as_str()).collect();
        if !ids.is_empty() {
            out.push(json!({ "id": id, "title": title, "collapsed": collapsed, "sessions": ids }));
        }
    };
    section("active", "Active", false, &|s| running(&s.id) && s.later.is_none() && !is_pr_review(s));
    section("later", "Later", false, &|s| s.later.is_some());
    let known = |s: &SessionData| s.folder_id.as_ref().is_some_and(|f| folders.iter().any(|k| &k.id == f));
    section("unfiled", "Sessions", false, &|s| s.later.is_none() && !is_pr_review(s) && !known(s));
    for f in folders {
        section(&format!("folder:{}", f.id), &f.name, f.collapsed, &|s| {
            s.later.is_none() && !is_pr_review(s) && s.folder_id.as_deref() == Some(&f.id)
        });
    }
    section("pr-reviews", "PR reviews", true, &|s| s.later.is_none() && is_pr_review(s));
    out
}

// ---------------------------------------------------------------------------
// Looking at a session
// ---------------------------------------------------------------------------

fn open(client: u64, tx: &UnboundedSender<String>, session_id: &str, limit: usize) -> Result<(), String> {
    if !load_sessions()?.iter().any(|s| s.id == session_id && s.agent_type == "claude-json") {
        return Err("No such chat session".into());
    }
    load_history(session_id);
    let messages = SESSION_MESSAGES.lock();
    let mut views = VIEWS.lock();
    let view = views.entry(session_id.to_string()).or_insert_with(|| View {
        transcript: Transcript::build(messages.get(session_id).map(Vec::as_slice).unwrap_or_default()),
        viewers: HashSet::new(),
    });
    view.viewers.insert(client);
    let (entries, more) = view.transcript.page(None, limit);
    let mut reply = json!({ "type": "transcript", "session": session_id, "entries": entries, "more": more });
    drop(messages);
    reply["running"] = json!(is_running(session_id));
    reply["busy"] = json!(is_running(session_id) && is_busy(session_id));
    let _ = tx.send(reply.to_string());
    let _ = tx.send(queue(session_id).to_string());
    Ok(())
}

/// Load a session's history, taking it over from Claude's own files for an
/// imported session that has none here yet.
fn load_history(session_id: &str) {
    ensure_session_messages_loaded(session_id);
    let known = SESSION_MESSAGES.lock().get(session_id).is_some_and(|m| !m.is_empty());
    if known || has_stored_history(session_id) {
        return;
    }
    let Some(history) = get_session_history(session_id) else { return };
    let mut messages = SESSION_MESSAGES.lock();
    let ours = messages.entry(session_id.to_string()).or_default();
    if ours.is_empty() && SESSION_MESSAGES_LOADED.lock().contains(session_id) {
        *ours = history;
        SESSION_MESSAGES_DIRTY.lock().insert(session_id.to_string());
    }
}

/// Also true when it can't be told, or can't be read.
fn has_stored_history(session_id: &str) -> bool {
    DB_CONNECTION
        .lock()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM terminal_buffers WHERE session_id = ?1) OR EXISTS(SELECT 1 FROM history_chunks WHERE session_id = ?1)",
            [session_id],
            |r| r.get(0),
        )
        .unwrap_or(true)
}

fn close(client: u64, session_id: &str) {
    let unused = {
        let mut views = VIEWS.lock();
        let Some(view) = views.get_mut(session_id) else { return };
        view.viewers.remove(&client);
        let unused = view.viewers.is_empty();
        if unused {
            views.remove(session_id);
        }
        unused
    };
    // Loaded only to be looked at: histories run to hundreds of MB
    if unused && !is_running(session_id) {
        unload_session_messages(session_id);
    }
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

fn handle(client: u64, tx: &UnboundedSender<String>, m: &Value) -> Result<Value, String> {
    let text = |key: &str| m[key].as_str().filter(|s| !s.is_empty()).ok_or(format!("{} is missing", key));
    let limit = (m["limit"].as_u64().unwrap_or(PAGE as u64) as usize).clamp(1, MAX_PAGE);
    let session = match m["type"].as_str() {
        Some("new" | "places" | "search" | "push") => "",
        _ => text("session")?,
    };
    match m["type"].as_str().unwrap_or_default() {
        "open" => open(client, tx, session, limit)?,
        "close" => close(client, session),
        "earlier" => {
            let views = VIEWS.lock();
            let view = views.get(session).ok_or("That session isn't open")?;
            let (entries, more) = view.transcript.page(m["before"].as_u64(), limit);
            return Ok(json!({ "entries": entries, "more": more }));
        }
        "steps" => {
            // Freed when the process ended
            load_history(session);
            let messages = SESSION_MESSAGES.lock();
            let range = entry_range(session, m)?;
            let all = messages.get(session).and_then(|all| all.get(range)).ok_or("Not there")?;
            return Ok(json!({ "steps": transcript::steps(all) }));
        }
        "image" => {
            load_history(session);
            let messages = SESSION_MESSAGES.lock();
            let at = *entry_range(session, m)?.start();
            let message = messages.get(session).and_then(|all| all.get(at)).ok_or("Not there")?;
            let (media_type, data) = transcript::image(message, m["index"].as_u64().unwrap_or(0) as usize).ok_or("No such image")?;
            return Ok(json!({ "media_type": media_type, "data": data }));
        }
        "send" => send(session, text("uuid")?, m["text"].as_str().unwrap_or_default(), &m["images"])?,
        "interrupt" => interrupt_json_process(session.to_string())?,
        "start" => start_chat(session)?,
        "stop" => {
            kill_json_process(session.to_string())?;
        }
        "unqueue" => {
            send_control_request(session.to_string(), json!({ "subtype": "cancel_async_message", "message_uuid": text("uuid")? }))?;
        }
        "rename" => {
            let changes = serde_json::Map::from_iter([("name".to_string(), json!(text("name")?.trim()))]);
            lifecycle::update_session(session.to_string(), changes, None)?;
        }
        "later" => {
            let later = m["later"].as_object().map(|l| json!(l).to_string());
            set_session_later(session.to_string(), later)?;
            publish("hub-session-later", json!({ "id": session, "later": m["later"], "from": "client" }));
        }
        "new" => return new_session(m),
        "places" => return Ok(json!({ "places": places(&load_sessions()?) })),
        "search" => return search(text("text")?),
        "around" => {
            let views = VIEWS.lock();
            let view = views.get(session).ok_or("That session isn't open")?;
            let (entry, entries) = view.transcript.around(text("uuid")?, 12).ok_or("That message isn't in the history kept here")?;
            return Ok(json!({ "entry": entry, "entries": entries }));
        }
        "push" => {
            let device = CLIENTS.lock().get(&client).map(|c| c.device.clone()).ok_or("Not signed in")?;
            push::register(&device, m)?;
            return Ok(json!({ "configured": push::configured() }));
        }
        other => return Err(format!("Unknown request: {}", other)),
    }
    Ok(json!({}))
}

fn entry_range(session_id: &str, m: &Value) -> Result<std::ops::RangeInclusive<usize>, String> {
    let entry = m["entry"].as_u64().ok_or("entry is missing")?;
    let views = VIEWS.lock();
    let view = views.get(session_id).ok_or("That session isn't open")?;
    view.transcript.range(entry).ok_or("No such entry".to_string())
}

/// Folders to start a session in: those in use, most recent first.
fn places(sessions: &[SessionData]) -> Vec<String> {
    let mut recent: Vec<&SessionData> = sessions.iter().filter(|s| !is_pr_review(s)).collect();
    recent.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    let mut seen = HashSet::new();
    recent.iter().map(|s| s.working_dir.trim_end_matches('/').to_string()).filter(|d| !d.is_empty() && seen.insert(d.clone())).take(40).collect()
}

fn new_session(m: &Value) -> Result<Value, String> {
    let directory = m["directory"].as_str().map(str::trim).filter(|d| !d.is_empty()).ok_or("directory is missing")?;
    if !std::path::Path::new(shellexpand::tilde(directory).as_ref()).is_dir() {
        return Err(format!("There is no folder {} on the Mac", directory));
    }
    let name = m["name"].as_str().map(str::trim).filter(|n| !n.is_empty());
    let name = name.unwrap_or_else(|| directory.trim_end_matches('/').rsplit('/').next().unwrap_or("Chat"));
    let id = uuid::Uuid::new_v4().to_string();
    let first = load_sessions()?.iter().map(|s| s.sort_order).min().unwrap_or(0);
    let session: SessionData = serde_json::from_value(json!({
        "id": id, "name": name, "agent_type": "claude-json", "command": default_model_claude_command(),
        "working_dir": directory, "created_at": chrono::Utc::now().to_rfc3339(), "claude_session_id": null,
        "sort_order": first - 1, "folder_id": m["folder"],
    }))
    .map_err(|e| e.to_string())?;
    save_session(session)?;
    // Asked for by the person holding the phone: no need to notify them here
    publish("remote-session-created", json!({
        "session": { "id": id, "name": name, "agent_type": "claude-json", "working_dir": directory }, "quiet": true,
    }));
    Ok(json!({ "session": id }))
}

/// Messages containing the words, in sessions that still exist.
fn search(words: &str) -> Result<Value, String> {
    let known: HashMap<String, String> =
        load_sessions()?.into_iter().filter(|s| s.agent_type == "claude-json").map(|s| (s.id, s.name)).collect();
    let filters = search::SearchFilters { session_id: None, role: None, from_ts: None, to_ts: None, limit: Some(100), offset: None };
    let hits: Vec<Value> = search::search_messages(words, filters)?
        .into_iter()
        .filter_map(|h| {
            let name = known.get(&h.session_id)?;
            Some(json!({ "session": h.session_id, "name": name, "uuid": h.uuid, "user": h.role == "user", "at": h.ts, "text": h.snippet }))
        })
        .collect();
    Ok(json!({ "hits": hits }))
}

/// Start a chat session's process unless it's running.
fn start_chat(session_id: &str) -> Result<(), String> {
    if json_process_alive(session_id) {
        return Ok(());
    }
    let s = load_sessions()?.into_iter().find(|s| s.id == session_id).ok_or("No such session")?;
    if s.agent_type != "claude-json" {
        return Err("Not a chat session".into());
    }
    // The Mac's window gives a new session its conversation id before Claude has
    // heard of it: with nothing said yet there is nothing to resume
    load_history(session_id);
    let new = !has_stored_history(session_id) && SESSION_MESSAGES.lock().get(session_id).map_or(true, Vec::is_empty);
    let conversation = s.claude_session_id.filter(|_| !new);
    let resume = conversation.is_some();
    let env = pr_review::session_env(&s.id, s.env_vars.clone());
    spawn_json_process(s.id.clone(), s.command, Some(s.working_dir), conversation, Some(resume), env)?;
    wait_until_running(session_id)?;
    // "pr-" for history's sake: a session started without stealing the window
    publish("pr-session-started", s.id);
    Ok(())
}

/// Send a message typed on a device, starting the session if need be. Sent
/// mid-turn it waits in the CLI's queue and joins the history once read.
fn send(session_id: &str, uuid: &str, text: &str, images: &Value) -> Result<(), String> {
    let images: Vec<Value> = images
        .as_array()
        .into_iter()
        .flatten()
        .map(|i| json!({ "type": "image", "source": { "type": "base64", "media_type": i["media_type"], "data": i["data"] } }))
        .collect();
    if text.trim().is_empty() && images.is_empty() {
        return Err("Nothing to send".into());
    }
    // One at a time per session: the same message can come again on a new
    // connection while the first is still starting the session
    static SENDING: Lazy<Mutex<HashMap<String, Arc<Mutex<()>>>>> = Lazy::new(Default::default);
    let gate = SENDING.lock().entry(session_id.to_string()).or_default().clone();
    let _sending = gate.lock();
    if already_sent(session_id, uuid) {
        return Ok(());
    }
    start_chat(session_id)?;
    let content = if images.is_empty() {
        json!(text)
    } else {
        let mut blocks = images;
        blocks.push(json!({ "type": "text", "text": text }));
        json!(blocks)
    };
    let message = json!({ "type": "user", "uuid": uuid, "message": { "role": "user", "content": content } });
    let typed = kept::as_typed(&message);
    let busy = is_busy(session_id);
    if busy {
        PENDING_DELIVERY.lock().entry(session_id.to_string()).or_default().insert(uuid.to_string(), typed.clone());
    }
    if let Err(e) = write_to_process(session_id.to_string(), message.to_string() + "\n") {
        if let Some(pending) = PENDING_DELIVERY.lock().get_mut(session_id) {
            pending.remove(uuid);
        }
        return Err(e);
    }
    SENT.lock().insert(uuid.to_string());
    if busy {
        // The desktop shows it as queued, from the form it was sent in
        publish("json-process-message", json!({ "session_id": session_id, "message": message }));
    } else {
        lifecycle::post_message(session_id, typed);
        let id = session_id.to_string();
        std::thread::spawn(move || persist_session_messages(&id));
    }
    Ok(())
}

/// Whether a message arrived before, also before the app was restarted.
fn already_sent(session_id: &str, uuid: &str) -> bool {
    if SENT.lock().contains(uuid) || kept::queued(session_id).iter().any(|m| m["uuid"] == uuid) {
        return true;
    }
    load_history(session_id);
    let messages = SESSION_MESSAGES.lock();
    messages.get(session_id).is_some_and(|all| all.iter().rev().take(2000).any(|m| m["uuid"] == uuid))
}

static SENT: Lazy<Mutex<HashSet<String>>> = Lazy::new(Default::default);

// ---------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------

pub async fn ws_handler(ws: WebSocketUpgrade) -> impl IntoResponse {
    // Photos arrive as base64 in one frame
    ws.max_message_size(48 << 20).max_frame_size(48 << 20).on_upgrade(serve)
}

async fn serve(socket: WebSocket) {
    let (mut sender, mut receiver) = socket.split();
    let bye = |text: Option<String>| async move { text };
    let Ok(waiting) = MOBILE_WAITING.clone().try_acquire_owned() else { return };
    let token = match tokio::time::timeout(MOBILE_AUTH_TIMEOUT, mobile_sign_in(&mut receiver)).await {
        Ok(Some(token)) => token,
        failed => {
            // A client forgets its token on this, so not when it was merely slow
            let text = bye(failed.is_ok().then(|| json!({ "type": "signed_out" }).to_string())).await;
            let _ = tokio::time::timeout(Duration::from_secs(1), async {
                if let Some(text) = text {
                    let _ = sender.send(Message::Text(text)).await;
                }
                let _ = sender.send(Message::Close(None)).await;
            })
            .await;
            return;
        }
    };
    drop(waiting);

    let id = NEXT_CLIENT.fetch_add(1, Ordering::Relaxed);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let _ = tx.send(json!({ "type": "hello", "api": API, "version": env!("CARGO_PKG_VERSION"), "host": host_name() }).to_string());
    CLIENTS.lock().insert(id, Client { tx: tx.clone(), device: token.clone() });
    let list = tokio::task::spawn_blocking(session_list).await;
    let _ = tx.send(list.unwrap_or_default().to_string());

    let mut sending = tokio::spawn(async move {
        let mut ping = tokio::time::interval(Duration::from_secs(25));
        loop {
            let message = tokio::select! {
                text = rx.recv() => match text {
                    Some(text) => Message::Text(text),
                    None => break,
                },
                _ = ping.tick() => Message::Ping(vec![]),
            };
            // A phone that went out of range must not pile up output here
            if !matches!(tokio::time::timeout(Duration::from_secs(30), sender.send(message)).await, Ok(Ok(()))) {
                return;
            }
        }
        let _ = sender.send(Message::Close(None)).await;
    });

    // One at a time and in order, away from the async threads
    let (work_tx, work_rx) = std::sync::mpsc::channel::<Value>();
    let replies = tx.clone();
    let working = std::thread::spawn(move || {
        for m in work_rx {
            let result = handle(id, &replies, &m);
            if m["ref"].is_null() && result.is_ok() {
                continue;
            }
            let mut reply = result.unwrap_or_else(|e| json!({ "error": e }));
            reply["type"] = json!("reply");
            reply["ref"] = m["ref"].clone();
            let _ = replies.send(reply.to_string());
        }
        // Gone: stop following what it had open
        let open: Vec<String> = VIEWS.lock().iter().filter(|(_, v)| v.viewers.contains(&id)).map(|(k, _)| k.clone()).collect();
        for session in open {
            close(id, &session);
        }
    });

    let removed = token_removed(token);
    tokio::pin!(removed);
    loop {
        let message = tokio::select! {
            m = receiver.next() => m,
            // Not even an answer to our pings: it went out of range. As long as
            // it counts as connected it gets no notifications.
            _ = tokio::time::sleep(SILENCE) => break,
            _ = &mut removed => {
                let _ = tx.send(json!({ "type": "signed_out" }).to_string());
                break;
            }
            _ = &mut sending => break,
        };
        match message {
            Some(Ok(Message::Text(text))) => {
                if let Ok(m) = serde_json::from_str(&text) {
                    let _ = work_tx.send(m);
                }
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            _ => break,
        }
    }
    CLIENTS.lock().remove(&id);
    drop(work_tx);
    drop(tx);
    let _ = tokio::task::spawn_blocking(move || working.join()).await;
    if !sending.is_finished() && tokio::time::timeout(Duration::from_secs(2), &mut sending).await.is_err() {
        sending.abort();
    }
}

fn host_name() -> String {
    static NAME: Lazy<String> = Lazy::new(|| {
        let out = std::process::Command::new("/usr/sbin/scutil").args(["--get", "ComputerName"]).output();
        out.ok().and_then(|o| String::from_utf8(o.stdout).ok()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| "Mac".into())
    });
    NAME.clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str, dir: &str, folder: Option<&str>, later: Option<&str>) -> SessionData {
        serde_json::from_value(json!({
            "id": id, "name": id, "agent_type": "claude-json", "command": "SECRET", "working_dir": dir,
            "created_at": "t", "claude_session_id": "SECRET", "sort_order": 0, "folder_id": folder,
            "env_vars": "SECRET", "later": later,
        }))
        .unwrap()
    }

    #[test]
    fn pr_reviews_and_set_aside_sessions_stay_out_of_active() {
        let sessions = [
            session("a", "/w", None, None),
            session("pr", "/x/.pr-reviews/r-1", None, None),
            session("l", "/w", Some("f"), Some("{\"at\":1}")),
            session("m", "/w", Some("f"), None),
            session("gone", "/w", Some("deleted"), None),
        ];
        let folders = [FolderData { id: "f".into(), name: "Mail".into(), sort_order: 0, collapsed: true }];
        let got: Vec<(String, bool, Value)> = sections(&sessions, &folders, |id| id != "m")
            .into_iter()
            .map(|s| (s["title"].as_str().unwrap().to_string(), s["collapsed"] == true, s["sessions"].clone()))
            .collect();
        assert_eq!(
            got,
            [
                ("Active".to_string(), false, json!(["a", "gone"])),
                ("Later".to_string(), false, json!(["l"])),
                ("Sessions".to_string(), false, json!(["a", "gone"])),
                ("Mail".to_string(), true, json!(["m"])),
                ("PR reviews".to_string(), true, json!(["pr"])),
            ]
        );
    }

    #[test]
    fn places_are_the_folders_in_use() {
        let sessions = [session("a", "/w/", None, None), session("b", "/x/.pr-reviews/r-1", None, None), session("c", "/w", None, None), session("d", "/v", None, None)];
        assert_eq!(places(&sessions), ["/w", "/v"]);
    }

    #[test]
    fn devices_never_get_launch_details() {
        assert!(!session_card(&session("a", "/w", None, None)).to_string().contains("SECRET"));
    }
}
