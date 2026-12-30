//! What happens to a session regardless of whether any window is open:
//! changing it, closing it, and recovering when its process can't start.
//!
//! Windows are told through events (`session-updated`, `sessions-reordered`,
//! `session-closed`, and `retrying` on `json-process-exit`) and only redraw.

use crate::*;
use serde_json::{json, Map, Value};
use std::time::{Duration, Instant};

// ---------------------------------------------------------------------------
// Changing a session
// ---------------------------------------------------------------------------

/// Session fields a window may change, by column name.
const EDITABLE: &[&str] = &[
    "name", "agent_type", "command", "working_dir", "claude_session_id", "sort_order", "folder_id", "env_vars",
];

/// Write only the given fields. Two windows each hold a copy of the session;
/// writing whole records would put one's stale fields over the other's changes.
/// `from` is the window that made the change, which doesn't need telling.
#[tauri::command]
pub fn update_session(session_id: String, changes: Map<String, Value>, from: Option<String>) -> Result<(), String> {
    if !store_changes(&DB_CONNECTION.lock(), &session_id, &changes)? {
        return Err("No such session".to_string());
    }
    if changes.is_empty() {
        return Ok(());
    }
    publish("session-updated", json!({ "session_id": session_id, "changes": changes, "from": from }));
    if let Some(session) = find_session(&session_id) {
        broadcast_session_updated(&session);
    }
    Ok(())
}

/// False if there is no such session.
fn store_changes(conn: &Connection, session_id: &str, changes: &Map<String, Value>) -> Result<bool, String> {
    if let Some(name) = changes.keys().find(|k| !EDITABLE.contains(&k.as_str())) {
        return Err(format!("Can't change {}", name));
    }
    let mut set: Vec<String> = Vec::new();
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    for (name, value) in changes {
        values.push(match value {
            Value::Null => rusqlite::types::Value::Null,
            Value::String(s) => s.clone().into(),
            Value::Number(n) => n.as_i64().ok_or("Not a whole number")?.into(),
            _ => return Err(format!("Bad value for {}", name)),
        });
        set.push(format!("{} = ?{}", name, values.len()));
    }
    if set.is_empty() {
        set.push("id = id".to_string());
    }
    values.push(session_id.to_string().into());
    let sql = format!("UPDATE sessions SET {} WHERE id = ?{}", set.join(", "), values.len());
    let rows = conn.execute(&sql, rusqlite::params_from_iter(values)).map_err(|e| e.to_string())?;
    Ok(rows > 0)
}

fn find_session(session_id: &str) -> Option<SessionData> {
    load_sessions().ok()?.into_iter().find(|s| s.id == session_id)
}

/// The Claude conversation a session is on, as reported by the CLI: what a
/// later start resumes.
fn record_conversation(session_id: &str, claude_id: &str) {
    let current: Option<Option<String>> = DB_CONNECTION
        .lock()
        .query_row("SELECT claude_session_id FROM sessions WHERE id = ?1", [session_id], |r| r.get(0))
        .ok();
    if current.is_some_and(|c| c.as_deref() != Some(claude_id)) {
        set_conversation(session_id, Some(claude_id));
    }
}

fn set_conversation(session_id: &str, claude_id: Option<&str>) {
    let changes = Map::from_iter([("claude_session_id".to_string(), json!(claude_id))]);
    if let Err(e) = update_session(session_id.to_string(), changes, None) {
        eprintln!("[lifecycle] {}: {}", session_id, e);
    }
}

// ---------------------------------------------------------------------------
// Closing a session
// ---------------------------------------------------------------------------

/// Stop a session and remove it, leaving an entry under recently closed.
#[tauri::command]
pub fn close_session(session_id: String) -> Result<(), String> {
    if let Some(s) = find_session(&session_id) {
        save_recently_closed(RecentlyClosedData {
            id: s.id,
            name: s.name,
            agent_type: s.agent_type,
            command: s.command,
            working_dir: s.working_dir,
            claude_session_id: s.claude_session_id,
            closed_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        })?;
    }
    RUNS.lock().remove(&session_id);
    PENDING_DELIVERY.lock().remove(&session_id);
    kill_json_process(session_id.clone())?;
    kill_pty(session_id.clone())?;
    forget_session_messages(&session_id);
    delete_session(session_id.clone())?;
    delete_terminal_buffer(session_id.clone())?;
    publish("session-closed", json!({ "session_id": session_id }));
    Ok(())
}

// ---------------------------------------------------------------------------
// Recovering when a process can't start
// ---------------------------------------------------------------------------

/// A process that ends this soon without a word from Claude failed to start.
/// One that sat idle longer and then died is just a stopped session.
const STARTUP: Duration = Duration::from_secs(60);

/// How a session's process was started, to be able to do it again.
#[derive(Clone)]
pub struct Launch {
    pub command: String,
    pub working_dir: Option<String>,
    pub claude_session_id: Option<String>,
    pub resume: bool,
    pub env_vars: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Trouble {
    /// The CLI doesn't have the conversation it was asked to resume
    NoConversation,
    NotLoggedIn,
}

struct Run {
    launch: Launch,
    /// Once it runs
    pid: Option<u32>,
    /// The user pressed Esc: what was written before that is withdrawn
    interrupted: bool,
    at: Instant,
    /// Claude has said something, so the conversation is there
    started: bool,
    trouble: Option<Trouble>,
    /// User messages written before that: lost if it never starts
    unread: Vec<String>,
}

#[derive(PartialEq, Debug)]
enum Verdict {
    /// Nothing to recover from
    Leave,
    Retry,
    StartFresh,
    GiveUp,
}

static RUNS: Lazy<Mutex<HashMap<String, Run>>> = Lazy::new(Default::default);
/// Sessions whose last start failed and was tried again
static RETRIED: Lazy<Mutex<std::collections::HashSet<String>>> = Lazy::new(Default::default);

pub fn launching(session_id: &str, launch: Launch) {
    RUNS.lock().insert(
        session_id.to_string(),
        Run { launch, pid: None, interrupted: false, at: Instant::now(), started: false, trouble: None, unread: Vec::new() },
    );
}

pub fn registered(session_id: &str, pid: u32) {
    if let Some(run) = RUNS.lock().get_mut(session_id) {
        run.pid = Some(pid);
    }
}

pub fn interrupted(session_id: &str) {
    if let Some(run) = RUNS.lock().get_mut(session_id) {
        run.interrupted = true;
        run.unread.clear();
    }
}

/// `data` was written to the session's process.
pub fn wrote(session_id: &str, data: &str) {
    if let Some(run) = RUNS.lock().get_mut(session_id).filter(|r| !r.started) {
        if data.contains("\"type\":\"user\"") {
            run.unread.push(data.to_string());
        }
    }
}

/// The session's process printed `line`, which is `message` if it's JSON.
pub fn heard(session_id: &str, line: &str, message: Option<&ClaudeJsonMessage>) {
    if let Some(m) = message.filter(|m| m.msg_type == "system" && m.subtype.as_deref() == Some("init")) {
        if let Some(id) = m.session_id.as_deref() {
            record_conversation(session_id, id);
        }
    }
    let mut runs = RUNS.lock();
    let Some(run) = runs.get_mut(session_id).filter(|r| !r.started) else { return };
    if claude_spoke(line, message) {
        run.started = true;
        run.unread.clear();
        RETRIED.lock().remove(session_id);
    } else if line.contains("No conversation found with session ID") {
        run.trouble = Some(Trouble::NoConversation);
    } else if line.contains("Not logged in") {
        run.trouble = Some(Trouble::NotLoggedIn);
    }
}

/// A real answer, not one the CLI makes up to report a problem.
fn claude_spoke(line: &str, message: Option<&ClaudeJsonMessage>) -> bool {
    match message.map(|m| m.msg_type.as_str()) {
        Some("assistant") => !line.contains("\"model\":\"<synthetic>\""),
        Some("result") => !line.contains("\"is_error\":true"),
        _ => false,
    }
}

fn judge(run: &Run, code: Option<i32>, retried: bool) -> Verdict {
    if run.started || !run.launch.resume || code == Some(0) || run.trouble == Some(Trouble::NotLoggedIn) {
        return Verdict::Leave;
    }
    if run.trouble == Some(Trouble::NoConversation) {
        return Verdict::StartFresh;
    }
    if run.at.elapsed() > STARTUP || (run.interrupted && run.unread.is_empty()) {
        return Verdict::Leave;
    }
    // Failing twice for no reason we know says nothing about the conversation,
    // so it isn't given up: the next message tries it again
    if retried { Verdict::GiveUp } else { Verdict::Retry }
}

/// The session's current process ended by itself. True if it is being started
/// again, so nobody should report it as stopped.
pub fn ended(session_id: &str, pid: u32, code: Option<i32>) -> bool {
    let run = {
        let mut runs = RUNS.lock();
        // A new start may already have taken over the record
        if runs.get(session_id).and_then(|r| r.pid) != Some(pid) {
            return false;
        }
        runs.remove(session_id)
    };
    let Some(run) = run else { return false };
    if EXITING.load(std::sync::atomic::Ordering::Relaxed) {
        return false;
    }
    let retried = RETRIED.lock().remove(session_id);
    let verdict = judge(&run, code, retried);
    if verdict == Verdict::Leave {
        return false;
    }
    println!("[lifecycle] {} didn't start (exit {:?}): {:?}", session_id, code, verdict);
    let shown = code.map_or("unknown".to_string(), |c| c.to_string());
    let mut launch = run.launch;
    let notice = match verdict {
        Verdict::Retry => {
            RETRIED.lock().insert(session_id.to_string());
            format!("⚠️ Session failed to start (exit code {shown}). Trying again...")
        }
        Verdict::StartFresh => {
            let old = launch.claude_session_id.take().unwrap_or_else(|| "unknown".to_string());
            launch.resume = false;
            set_conversation(session_id, None);
            format!(
                "**⚠️ The previous Claude conversation couldn't be found, so this is a new one.**\n\
                 Claude will NOT remember what is above; it is kept here to read. Any message you just sent is sent again.\n\
                 Previous conversation: `{old}`. It may still exist under another Claude config directory."
            )
        }
        _ => format!(
            "⚠️ Session failed to start twice (exit code {shown}). The conversation is kept: \
             send your message again to retry, or use /reset to start a new one."
        ),
    };
    post_message(session_id, json!({ "type": "system", "result": notice }));
    if verdict == Verdict::GiveUp {
        return false;
    }

    let session_id = session_id.to_string();
    std::thread::spawn(move || {
        // Our caller is still clearing up after the old process
        std::thread::sleep(Duration::from_millis(400));
        let Launch { command, working_dir, claude_session_id, resume, env_vars } = launch;
        if find_session(&session_id).is_none() {
            return;
        }
        let sent = spawn_json_process(session_id.clone(), command, working_dir, claude_session_id, Some(resume), env_vars)
            .and_then(|_| wait_until_running(&session_id))
            .and_then(|_| run.unread.iter().try_for_each(|data| write_to_process(session_id.clone(), data.clone())));
        let Err(e) = sent else { return };
        eprintln!("[lifecycle] {}: {}", session_id, e);
        if !json_process_alive(&session_id) {
            publish("json-process-exit", json!({ "session_id": session_id, "exit_code": code }));
        }
        if !run.unread.is_empty() {
            let notice = "⚠️ Your last message didn't reach Claude. Send it again.";
            post_message(&session_id, json!({ "type": "system", "result": notice }));
        }
    });
    true
}

/// Add a message to a session from here: saved, and shown wherever it's open.
pub fn post_message(session_id: &str, mut message: Value) {
    if message["received_at"].is_null() {
        message["received_at"] = json!(chrono::Utc::now().timestamp_millis());
    }
    append_session_message(session_id, message.clone());
    broadcast_to_session_subscribers(
        session_id,
        &json!({ "type": "chat_message", "sessionId": session_id, "message": message }).to_string(),
    );
    publish("json-process-message", json!({ "session_id": session_id, "message": message }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(resume: bool) -> Run {
        Run {
            launch: Launch {
                command: "claude".into(),
                working_dir: None,
                claude_session_id: Some("c".into()),
                resume,
                env_vars: None,
            },
            pid: None,
            interrupted: false,
            at: Instant::now(),
            started: false,
            trouble: None,
            unread: vec![],
        }
    }

    #[test]
    fn only_a_missing_conversation_starts_over() {
        assert_eq!(judge(&run(true), Some(1), false), Verdict::Retry);
        assert_eq!(judge(&run(true), Some(1), true), Verdict::GiveUp);
        let lost = Run { trouble: Some(Trouble::NoConversation), ..run(true) };
        assert_eq!(judge(&lost, Some(1), false), Verdict::StartFresh);
        let logged_out = Run { trouble: Some(Trouble::NotLoggedIn), ..run(true) };
        assert_eq!(judge(&logged_out, Some(1), false), Verdict::Leave);
        // Worked, then crashed: never a reason to lose the conversation
        let crashed = Run { started: true, ..run(true) };
        assert_eq!(judge(&crashed, Some(1), true), Verdict::Leave);
        assert_eq!(judge(&run(false), Some(1), false), Verdict::Leave);
        assert_eq!(judge(&run(true), Some(0), false), Verdict::Leave);
        // Esc: nothing to try again for, unless something was sent after it
        assert_eq!(judge(&Run { interrupted: true, ..run(true) }, Some(130), false), Verdict::Leave);
        let sent_after = Run { interrupted: true, unread: vec!["x".into()], ..run(true) };
        assert_eq!(judge(&sent_after, Some(130), false), Verdict::Retry);
    }

    #[test]
    fn a_late_exit_leaves_the_next_runs_record_alone() {
        let launch = || run(true).launch;
        launching("late", launch());
        registered("late", 1);
        launching("late", launch());
        assert!(!ended("late", 1, Some(1)));
        registered("late", 2);
        assert!(RUNS.lock().get("late").is_some_and(|r| r.pid == Some(2)));
        RUNS.lock().remove("late");
    }

    #[test]
    fn a_made_up_answer_is_not_claude_speaking() {
        let spoke = |line: &str| claude_spoke(line, parse_claude_json(line).as_ref());
        assert!(spoke(r#"{"type":"assistant","message":{"model":"claude-opus-5-6","role":"assistant","content":[]}}"#));
        assert!(!spoke(r#"{"type":"assistant","message":{"model":"<synthetic>","role":"assistant","content":[]}}"#));
        assert!(!spoke(r#"{"type":"result","subtype":"error_during_execution","is_error":true}"#));
        assert!(!spoke("No conversation found with session ID: x"));
    }

    #[test]
    fn changes_touch_only_the_fields_given() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (id TEXT, name TEXT, command TEXT, folder_id TEXT, sort_order INTEGER);
             INSERT INTO sessions VALUES ('a', 'old', 'cmd', 'f', 1), ('b', 'other', 'cmd', 'f', 2);",
        )
        .unwrap();
        let change = |v: Value| store_changes(&conn, "a", v.as_object().unwrap());
        assert_eq!(change(json!({ "name": "new", "folder_id": null, "sort_order": -3 })), Ok(true));
        let row: (String, String, Option<String>, i64) = conn
            .query_row("SELECT name, command, folder_id, sort_order FROM sessions WHERE id='a'", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .unwrap();
        assert_eq!(row, ("new".into(), "cmd".into(), None, -3));
        let other: String = conn.query_row("SELECT name FROM sessions WHERE id='b'", [], |r| r.get(0)).unwrap();
        assert_eq!(other, "other");
        assert!(change(json!({ "id": "x" })).is_err());
        assert!(change(json!({ "name = 'x' --": "x" })).is_err());
        assert_eq!(store_changes(&conn, "gone", json!({ "name": "x" }).as_object().unwrap()), Ok(false));
    }
}
