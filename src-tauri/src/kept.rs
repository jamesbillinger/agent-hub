//! Sessions held by the keeper (keeper.rs), seen from the app: starting them,
//! picking them up again after a restart, and knowing which output is saved.
//!
//! Output is saved exactly once across a restart. Each line has a number, and
//! the last one handled is written to `kept_runs` in the same transaction as
//! the messages it produced. On reconnecting we ask for the lines after that.

use crate::keeper::{nobody_there, Client, Event, Found, SpawnRequest};
use crate::*;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS kept_runs (
        run_key TEXT PRIMARY KEY,
        seq INTEGER NOT NULL
    );";

/// How long startup waits for missed output before showing the window anyway.
const CATCH_UP: Duration = Duration::from_secs(15);
const RETRY_AFTER: Duration = Duration::from_secs(60);

/// The output line a message came from.
#[derive(Clone)]
pub struct Source {
    pub key: String,
    pub seq: u64,
}

struct Progress {
    session_id: String,
    handled: u64,
    saved: u64,
}

static CLIENT: Lazy<Mutex<Option<Arc<Client>>>> = Lazy::new(|| Mutex::new(None));
/// By run key
static PROGRESS: Lazy<Mutex<HashMap<String, Progress>>> = Lazy::new(Default::default);
/// The run each session's current process belongs to
static RUN_OF: Lazy<Mutex<HashMap<String, String>>> = Lazy::new(Default::default);
/// Messages written mid-turn that the CLI hasn't reported taking in, in order
static QUEUED: Lazy<Mutex<HashMap<String, Vec<Value>>>> = Lazy::new(Default::default);
/// The ones among them queued by an earlier run of the app, until a window
/// takes over showing and saving them
static LEFT_QUEUED: Lazy<Mutex<HashMap<String, Vec<Value>>>> = Lazy::new(Default::default);
/// The last note sent per session, to send only changes
static NOTES: Lazy<Mutex<HashMap<String, Value>>> = Lazy::new(Default::default);
static RESTARTING: AtomicBool = AtomicBool::new(false);
/// Quitting or restarting: nothing may be started any more
static LEAVING: AtomicBool = AtomicBool::new(false);
/// Held while connecting; when that last failed
static STARTING: Lazy<Mutex<Option<Instant>>> = Lazy::new(|| Mutex::new(None));

fn data_dir() -> PathBuf {
    get_db_path().parent().map(PathBuf::from).unwrap_or_default()
}

fn current_client() -> Option<Arc<Client>> {
    CLIENT.lock().clone().filter(|c| !c.is_gone())
}

fn client_or_start() -> Result<Arc<Client>, String> {
    // Not the CLIENT lock: sending to a session must not wait for this
    let mut last_failure = STARTING.lock();
    if let Some(client) = current_client() {
        return Ok(client);
    }
    refuse_start()?;
    // Each attempt can take seconds, and every session start would wait
    if last_failure.is_some_and(|t| t.elapsed() < RETRY_AFTER) {
        return Err("the keeper couldn't be started a moment ago".into());
    }
    let (client, found) = Client::connect_or_start(&data_dir()).inspect_err(|_| *last_failure = Some(Instant::now()))?;
    *last_failure = None;
    *CLIENT.lock() = Some(client.clone());
    // Normally none: startup picks up whatever a keeper already had
    pick_up(&client, found, None);
    Ok(client)
}

/// Reasons no session may be started at all, with or without the keeper.
fn refuse_start() -> Result<(), String> {
    if LEAVING.load(Ordering::SeqCst) {
        return Err("Agent Hub is closing".into());
    }
    // Taking the keeper back would cut the other copy off in turn, and running
    // without it could put two Claudes on one conversation
    if CLIENT.lock().as_ref().is_some_and(|c| c.is_replaced()) {
        return Err("Agent Hub was opened a second time and that copy has the sessions now. Use that one, or restart this one.".into());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Which output is saved
// ---------------------------------------------------------------------------

pub fn note_handled(session_id: &str, source: &Source) {
    let mut progress = PROGRESS.lock();
    let p = progress.entry(source.key.clone()).or_insert_with(|| Progress {
        session_id: session_id.to_string(),
        handled: 0,
        saved: 0,
    });
    p.handled = p.handled.max(source.seq);
}

/// Runs of this session with handled output that isn't recorded as saved yet.
pub fn handled(session_id: &str) -> Vec<Source> {
    PROGRESS
        .lock()
        .iter()
        .filter(|(_, p)| p.session_id == session_id && p.handled > p.saved)
        .map(|(key, p)| Source { key: key.clone(), seq: p.handled })
        .collect()
}

pub fn save_progress(conn: &Connection, handled: &[Source]) -> Result<(), String> {
    for source in handled {
        conn.execute(
            "INSERT INTO kept_runs (run_key, seq) VALUES (?1, ?2)
             ON CONFLICT(run_key) DO UPDATE SET seq = excluded.seq",
            params![source.key, source.seq as i64],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The transaction holding `handled` is in: the keeper can let go of those lines.
pub fn saved(handled: &[Source]) {
    for source in handled {
        if let Some(p) = PROGRESS.lock().get_mut(&source.key) {
            p.saved = p.saved.max(source.seq);
        }
        if let Some(client) = current_client() {
            client.ack(&source.key, source.seq);
        }
    }
}

// ---------------------------------------------------------------------------
// What the keeper remembers for us: a turn in progress, queued messages
// ---------------------------------------------------------------------------

/// Called just before the message marks the session busy.
pub fn track_queued(session_id: &str, data: &str) {
    if !TURN_STATE.lock().get(session_id).is_some_and(|t| t.busy) || !data.contains("\"type\":\"user\"") {
        return;
    }
    let Ok(message) = serde_json::from_str::<Value>(data) else { return };
    if message["type"] == "user" && message["uuid"].is_string() {
        QUEUED.lock().entry(session_id.to_string()).or_default().push(message);
        publish("session-queue", json!({ "session_id": session_id }));
    }
}

/// What the CLI hasn't taken in yet, as typed.
pub fn queued(session_id: &str) -> Vec<Value> {
    QUEUED.lock().get(session_id).into_iter().flatten().map(as_typed).collect()
}

pub fn forget_queue(session_id: &str) {
    if QUEUED.lock().remove(session_id).is_some_and(|q| !q.is_empty()) {
        publish("session-queue", json!({ "session_id": session_id }));
    }
}

fn take_by_uuid(from: &Mutex<HashMap<String, Vec<Value>>>, session_id: &str, uuid: &str) -> Option<Value> {
    let mut all = from.lock();
    let list = all.get_mut(session_id)?;
    let i = list.iter().position(|m| m["uuid"] == uuid)?;
    Some(list.remove(i))
}

/// The CLI took in, or cancelled, a queued message.
pub fn settle_queued(session_id: &str, uuid: &str, state: &str) {
    if !matches!(state, "started" | "completed" | "cancelled") {
        return;
    }
    let ours = take_by_uuid(&QUEUED, session_id, uuid).is_some();
    // No window knows about it, so saving and showing it falls to us
    if let Some(message) = take_by_uuid(&LEFT_QUEUED, session_id, uuid).filter(|_| state != "cancelled") {
        let shown = as_typed(&message);
        lifecycle::post_message(session_id, shown);
        // The keeper is about to be told it is dealt with
        persist_session_messages(session_id);
    }
    if ours {
        update_note(session_id);
        publish("session-queue", json!({ "session_id": session_id }));
    }
}

/// A message as sent to the CLI, in the form the app shows and saves for
/// something typed here.
pub fn as_typed(sent: &Value) -> Value {
    let content = &sent["message"]["content"];
    let (mut text, mut images) = (Vec::new(), Vec::new());
    if let Some(s) = content.as_str() {
        text.push(s);
    }
    for block in content.as_array().into_iter().flatten() {
        if let Some(s) = block["text"].as_str() {
            text.push(s);
        } else if block["type"] == "image" {
            images.push(json!({ "mediaType": block["source"]["media_type"], "base64Data": block["source"]["data"] }));
        }
    }
    let mut typed = json!({
        "type": "user",
        "uuid": sent["uuid"],
        "result": text.join("\n"),
        "received_at": chrono::Utc::now().timestamp_millis(),
    });
    if !images.is_empty() {
        typed["images"] = json!(images);
    }
    typed
}

/// Tell the keeper where this session stands, if that changed.
pub fn update_note(session_id: &str) {
    let Some(key) = RUN_OF.lock().get(session_id).cloned() else { return };
    // Held until sent, so an older note can't arrive after a newer one
    let mut notes = NOTES.lock();
    let turn = TURN_STATE.lock().get(session_id).copied().unwrap_or_default();
    let queued = QUEUED.lock().get(session_id).cloned().unwrap_or_default();
    let note = json!({ "busy": turn.busy, "queued": queued });
    if notes.get(session_id) == Some(&note) {
        return;
    }
    if let Some(client) = current_client() {
        client.note(&key, note.clone());
    }
    notes.insert(session_id.to_string(), note);
}

/// What a window opening on a running session can't see in its history.
/// `take_queued` hands over the messages still queued from before a restart:
/// whoever takes them saves each one when the CLI reports taking it in.
#[tauri::command]
pub fn json_session_state(session_id: String, take_queued: bool) -> Value {
    let busy = TURN_STATE.lock().get(&session_id).is_some_and(|t| t.busy) && json_process_alive(&session_id);
    let queued: Vec<Value> = {
        let mut left = LEFT_QUEUED.lock();
        let list = if take_queued { left.remove(&session_id) } else { left.get(&session_id).cloned() };
        list.unwrap_or_default().iter().map(as_typed).collect()
    };
    json!({ "busy": busy, "queued": queued })
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/// Whether to start a chat session through the keeper: the setting is on and
/// one can be reached. An error means not to start it at all.
pub fn available() -> Result<bool, String> {
    refuse_start()?;
    if !load_app_settings().map(|s| s.keep_sessions_enabled).unwrap_or(true) {
        return Ok(false);
    }
    if let Err(e) = client_or_start() {
        eprintln!("[keeper] {}; this session will stop with the app", e);
        refuse_start()?;
        return Ok(false);
    }
    Ok(true)
}

/// Start `program` through the keeper, with our environment plus `env`
/// (None removes a variable).
pub fn spawn(
    session_id: &str,
    program: String,
    args: Vec<String>,
    cwd: String,
    env: &[(String, Option<String>)],
) -> Result<(), String> {
    let client = client_or_start()?;
    let mut full: HashMap<String, String> = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect();
    for (name, value) in env {
        match value {
            Some(v) => full.insert(name.clone(), v.clone()),
            None => full.remove(name),
        };
    }
    let key = uuid::Uuid::new_v4().to_string();
    let (pid, events) = client.spawn(SpawnRequest {
        key: key.clone(),
        program,
        args,
        cwd,
        env: full,
        meta: json!({ "session_id": session_id, "started": chrono::Utc::now().timestamp_millis() }),
    })?;
    // Whatever its previous process still had queued went with that one
    report_left_queued(session_id);
    forget_queue(session_id);
    follow(client, session_id.to_string(), key, pid, events, None);
    Ok(())
}

/// Register the process and handle its output on a thread of its own.
fn follow(
    client: Arc<Client>,
    session_id: String,
    key: String,
    pid: u32,
    events: mpsc::Receiver<Event>,
    caught_up: Option<mpsc::Sender<()>>,
) {
    let (stdin_tx, mut stdin_rx) = tokio::sync::mpsc::channel::<String>(100);
    {
        let (client, key) = (client.clone(), key.clone());
        std::thread::spawn(move || {
            while let Some(data) = stdin_rx.blocking_recv() {
                if !client.write(&key, &data) {
                    break;
                }
            }
        });
    }
    RUN_OF.lock().insert(session_id.clone(), key.clone());
    NOTES.lock().remove(&session_id);
    let (broadcaster, _) = broadcast::channel::<String>(256);
    register_json_process(&session_id, pid, stdin_tx, broadcaster.clone(), true);

    std::thread::spawn(move || {
        let mut caught_up = caught_up;
        for event in events {
            let code = match event {
                Event::Line { seq, ts, err, data } => {
                    let source = Source { key: key.clone(), seq };
                    handle_json_line(&session_id, data, ts, err, &broadcaster, Some(&source));
                    note_handled(&session_id, &source);
                    if !err {
                        update_note(&session_id);
                    }
                    continue;
                }
                Event::CaughtUp => {
                    drop(caught_up.take());
                    continue;
                }
                Event::Exit(code) => code,
                Event::Replaced => {
                    let_go(&session_id, pid, &key);
                    break;
                }
                Event::Lost => {
                    eprintln!("[keeper] lost; stopping {}", session_id);
                    unsafe { libc::kill(pid as i32, libc::SIGTERM) };
                    None
                }
            };
            report_left_queued(&session_id);
            let current = {
                let mut runs = RUN_OF.lock();
                let current = runs.get(&session_id) == Some(&key);
                if current {
                    runs.remove(&session_id);
                }
                current
            };
            if current {
                forget_queue(&session_id);
            }
            finish_json_process(&session_id, pid, Ok(code));
            client.forget(&key);
            PROGRESS.lock().remove(&key);
            let _ = DB_CONNECTION.lock().execute("DELETE FROM kept_runs WHERE run_key = ?1", [&key]);
            break;
        }
    });
}

/// Another copy of the app has this session now. Save nothing more: what isn't
/// saved yet is replayed to that copy, which saves it.
fn let_go(session_id: &str, pid: u32, key: &str) {
    PROGRESS.lock().remove(key);
    if !owns_session_slot(session_id, pid) {
        return;
    }
    RUN_OF.lock().remove(session_id);
    QUEUED.lock().remove(session_id);
    LEFT_QUEUED.lock().remove(session_id);
    forget_session_messages(session_id);
    JSON_PROCESSES.lock().remove(session_id);
    JSON_BROADCASTERS.lock().remove(session_id);
    publish("json-process-error", json!({
        "session_id": session_id,
        "error": "Another copy of Agent Hub took over this session",
    }));
    publish("json-process-exit", json!({ "session_id": session_id, "exit_code": null }));
    broadcast_session_status(session_id, false);
}

/// The process ended before taking these in, and no window has them to put
/// back in its message box.
fn report_left_queued(session_id: &str) {
    for message in LEFT_QUEUED.lock().remove(session_id).unwrap_or_default() {
        let text = as_typed(&message)["result"].as_str().unwrap_or_default().to_string();
        append_session_message(
            session_id,
            json!({ "type": "system", "result": format!("A queued message was never delivered:\n\n{}", text) }),
        );
    }
}

/// Pick up the sessions an earlier run of the app left with the keeper. Blocks
/// until their missed output is handled and saved, so the window that loads
/// next finds complete histories.
pub fn adopt() {
    let mut tries = 0;
    let (client, found) = loop {
        match Client::connect(&data_dir()) {
            Ok(connected) => break connected,
            Err(e) if nobody_there(&e) => {
                let _ = DB_CONNECTION.lock().execute("DELETE FROM kept_runs", []);
                return;
            }
            Err(e) => {
                tries += 1;
                eprintln!("[keeper] can't connect: {}", e);
                if tries == 3 {
                    return;
                }
            }
        }
    };
    *CLIENT.lock() = Some(client.clone());
    let (caught_tx, caught) = mpsc::channel::<()>();
    let sessions = pick_up(&client, found, Some(caught_tx));

    // Every run holds a sender until it has caught up, so this ends when all have
    let until = Instant::now() + CATCH_UP;
    while let Err(mpsc::RecvTimeoutError::Timeout) = caught.recv_timeout(Duration::from_millis(100)) {
        if Instant::now() > until {
            eprintln!("[keeper] still catching up; carrying on");
            break;
        }
    }
    for session_id in sessions {
        persist_session_messages(&session_id);
    }
}

/// Follow the runs a keeper already had. Returns their sessions.
fn pick_up(client: &Arc<Client>, mut found: Vec<Found>, caught_up: Option<mpsc::Sender<()>>) -> Vec<String> {
    // None if it can't be read: better to keep a session too many
    let known: Option<HashSet<String>> = {
        let conn = DB_CONNECTION.lock();
        let ids = conn
            .prepare("SELECT id FROM sessions")
            .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect());
        ids.ok()
    };
    // A session restarted just before we went away can have two; the newest wins
    found.sort_by_key(|r| r.meta["started"].as_i64());

    let mut sessions = Vec::new();
    let mut keys = Vec::new();
    for Found { key, pid, meta, note, exited } in found {
        let session_id = meta["session_id"].as_str().unwrap_or_default().to_string();
        // Deleted, or already running again without the keeper
        let running = !sessions.contains(&session_id) && json_process_alive(&session_id);
        if running || known.as_ref().is_some_and(|k| !k.contains(&session_id)) {
            client.kill(&key);
            client.forget(&key);
            continue;
        }
        let after = DB_CONNECTION
            .lock()
            .query_row("SELECT seq FROM kept_runs WHERE run_key = ?1", [&key], |r| r.get::<_, i64>(0))
            .unwrap_or(0) as u64;
        println!("[keeper] {} {} (pid {}) after line {}", if exited { "finished" } else { "picked up" }, session_id, pid, after);
        PROGRESS.lock().insert(key.clone(), Progress { session_id: session_id.clone(), handled: after, saved: after });
        let queued: Vec<Value> = note["queued"].as_array().cloned().unwrap_or_default();
        if !queued.is_empty() {
            QUEUED.lock().insert(session_id.clone(), queued.clone());
            LEFT_QUEUED.lock().insert(session_id.clone(), queued);
        }
        let events = client.attach(&key, after);
        follow_adopted(&client, &session_id, &key, pid, events, caught_up.clone(), note["busy"] == true);
        sessions.push(session_id);
        keys.push(key);
    }
    {
        let conn = DB_CONNECTION.lock();
        let stale: Vec<String> = conn
            .prepare("SELECT run_key FROM kept_runs")
            .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
            .unwrap_or_default();
        for key in stale.iter().filter(|k| !keys.contains(k)) {
            let _ = conn.execute("DELETE FROM kept_runs WHERE run_key = ?1", [key]);
        }
    }

    sessions
}

#[allow(clippy::too_many_arguments)]
fn follow_adopted(
    client: &Arc<Client>,
    session_id: &str,
    key: &str,
    pid: u32,
    events: mpsc::Receiver<Event>,
    caught_up: Option<mpsc::Sender<()>>,
    busy: bool,
) {
    // Hold the output back until the turn state from before is in place:
    // registering clears it, and the missed lines may change it again
    let (gate_tx, gate) = mpsc::channel::<Event>();
    follow(client.clone(), session_id.to_string(), key.to_string(), pid, gate, caught_up);
    set_busy(session_id, busy);
    std::thread::spawn(move || {
        for event in events {
            if gate_tx.send(event).is_err() {
                break;
            }
        }
    });
}

/// Restart the app, leaving kept sessions running.
#[tauri::command]
pub fn restart_app(app: AppHandle) {
    RESTARTING.store(true, Ordering::SeqCst);
    app.request_restart();
}

pub fn set_restarting() {
    RESTARTING.store(true, Ordering::SeqCst);
}

/// The app is going. Quitting stops the kept sessions; restarting leaves them.
pub fn on_exit() {
    LEAVING.store(true, Ordering::SeqCst);
    // Let a start that is under way get its session into the keeper
    drop(STARTING.try_lock_for(Duration::from_secs(1)));
    let dirty: Vec<String> = SESSION_MESSAGES_DIRTY.lock().iter().cloned().collect();
    for session_id in dirty {
        persist_session_messages(&session_id);
    }
    if RESTARTING.load(Ordering::SeqCst) {
        return;
    }
    let Some(client) = current_client() else { return };
    client.shutdown();
    // Each one's last output is saved as it ends
    let until = Instant::now() + Duration::from_secs(1);
    while Instant::now() < until && JSON_PROCESSES.lock().values().any(|p| p.kept) {
        std::thread::sleep(Duration::from_millis(10));
    }
}
