//! A conversation as a person reads it.
//!
//! The raw stream is one line per content block, tool result and bookkeeping
//! note. This turns it into entries: what was said, notices, and the steps in
//! between folded into one "12 tool calls" entry. Clients draw entries as they
//! come, so what is shown is decided here and nowhere else.
//!
//! An entry's id comes from its position in the history, which only ever grows:
//! it is stable across restarts, and a change to the last entry replaces it.
//! The desktop still has its own copy of these rules (`messageAltitude` in
//! src/main.ts); change both.

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    User,
    Assistant,
    /// Tool calls and subagents, folded together
    Activity,
    /// From the app or the CLI rather than either side of the conversation
    Notice,
    Error,
    /// What a compaction handed on: long, and nobody typed it
    Summary,
}

#[derive(Debug, Clone, Serialize)]
pub struct Entry {
    pub id: u64,
    pub kind: Kind,
    /// Epoch ms, when known
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    /// Markdown from the assistant, plain text otherwise
    #[serde(skip_serializing_if = "String::is_empty")]
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uuid: Option<String>,
    /// Fetched one by one, by entry id and position
    #[serde(skip_serializing_if = "is_zero")]
    pub images: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<Activity>,
    /// Last history position that is part of this entry
    #[serde(skip)]
    last: usize,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Activity {
    /// Nothing readable has followed yet
    pub open: bool,
    pub calls: usize,
    pub errors: usize,
    pub files: usize,
    pub subagents: usize,
    pub tools: BTreeMap<String, usize>,
    /// The latest step in a few words
    pub latest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub until: Option<i64>,
    #[serde(skip)]
    edited: HashSet<String>,
    #[serde(skip)]
    runs: HashSet<String>,
}

#[derive(Default)]
pub struct Transcript {
    pub entries: Vec<Entry>,
    seen: HashSet<String>,
    count: usize,
}

impl Transcript {
    pub fn build(messages: &[Value]) -> Self {
        let mut t = Transcript::default();
        for m in messages {
            t.push(m);
        }
        t
    }

    /// Take in the next message; returns the entries that are new or changed.
    pub fn push(&mut self, m: &Value) -> Vec<Entry> {
        let at = self.count;
        self.count += 1;
        // A message can be reported twice, by the window it was typed in and by
        // the process. Content blocks of one answer have uuids of their own.
        if let Some(uuid) = m["uuid"].as_str() {
            if !self.seen.insert(uuid.to_string()) {
                return Vec::new();
            }
        }
        let first = self.entries.len();
        let mut changed = Vec::new();
        self.read(at, m, &mut changed);
        if self.entries.len() > first {
            // Something new came after an open activity
            if let Some(i) = first.checked_sub(1) {
                if let Some(a) = self.entries[i].activity.as_mut().filter(|a| a.open) {
                    a.open = false;
                    changed.insert(0, i);
                }
            }
        }
        changed.dedup();
        changed.into_iter().map(|i| self.entries[i].clone()).collect()
    }

    fn read(&mut self, at: usize, m: &Value, changed: &mut Vec<usize>) {
        match m["type"].as_str().unwrap_or_default() {
            "user" => self.read_user(at, m, changed),
            "assistant" => self.read_assistant(at, m, changed),
            "result" if m["is_error"] == true => {
                let text = m["result"].as_str().unwrap_or_default();
                self.add(at, 0, Kind::Error, text, m, changed);
            }
            "system" => {
                let text = m["result"].as_str().unwrap_or_default().trim_matches(|c| c == '-' || c == ' ');
                match m["subtype"].as_str().unwrap_or_default() {
                    "init" | "status" => {}
                    "compact_boundary" => self.add(at, 0, Kind::Notice, "Conversation compacted", m, changed),
                    "error" => self.add(at, 0, Kind::Error, text, m, changed),
                    _ => self.add(at, 0, Kind::Notice, text, m, changed),
                }
            }
            _ => {}
        }
    }

    fn read_user(&mut self, at: usize, m: &Value, changed: &mut Vec<usize>) {
        let content = &m["message"]["content"];
        if let Some(text) = m["result"].as_str().or(content.as_str()) {
            // Claude being told about its own background work; nobody typed it
            if text.starts_with("<task-notification>") {
                return;
            }
            let kind = if m["result"].is_null() && is_summary(text) { Kind::Summary } else { Kind::User };
            let images = m["images"].as_array().map_or(0, Vec::len);
            if text.trim().is_empty() && images > 0 {
                self.entries.push(entry(at, 0, kind, "", m, images));
                changed.push(self.entries.len() - 1);
            } else {
                self.add(at, 0, kind, text, m, changed);
                if let Some(e) = self.entries.last_mut().filter(|e| e.id == id(at, 0)) {
                    e.images = images;
                }
            }
            return;
        }
        // Tool results: only that one failed is worth saying here
        let failed = content.as_array().into_iter().flatten().filter(|b| b["type"] == "tool_result" && b["is_error"] == true).count();
        if let Some(e) = self.entries.last_mut() {
            if let Some(a) = e.activity.as_mut().filter(|a| a.open) {
                e.last = at;
                a.until = when(m).or(a.until);
                if failed > 0 {
                    a.errors += failed;
                    changed.push(self.entries.len() - 1);
                }
            }
        }
    }

    fn read_assistant(&mut self, at: usize, m: &Value, changed: &mut Vec<usize>) {
        let blocks = m["message"]["content"].as_array().map(Vec::as_slice).unwrap_or_default();
        let run = m["parent_tool_use_id"].as_str();
        if run.is_none() {
            let mut text: Vec<String> = Vec::new();
            let mut images = 0;
            for b in blocks {
                match b["type"].as_str().unwrap_or_default() {
                    "text" => text.extend(b["text"].as_str().filter(|t| !t.trim().is_empty()).map(str::to_string)),
                    "image" => images += 1,
                    "tool_use" => text.extend(question(b)),
                    _ => {}
                }
            }
            if !text.is_empty() || images > 0 {
                self.entries.push(entry(at, 0, Kind::Assistant, &text.join("\n\n"), m, images));
                changed.push(self.entries.len() - 1);
            }
        }
        let calls: Vec<&Value> = blocks
            .iter()
            .filter(|b| b["type"] == "tool_use" && b["name"] != "TodoWrite" && question(b).is_none())
            .collect();
        if calls.is_empty() && run.is_none() {
            return;
        }
        if !self.entries.last().is_some_and(|e| e.activity.as_ref().is_some_and(|a| a.open)) {
            let mut e = entry(at, 1, Kind::Activity, "", m, 0);
            e.uuid = None;
            e.activity = Some(Activity { open: true, ..Default::default() });
            self.entries.push(e);
        }
        let i = self.entries.len() - 1;
        let e = &mut self.entries[i];
        e.last = at;
        let Some(a) = e.activity.as_mut() else { return };
        a.until = when(m).or(a.until);
        if let Some(run) = run {
            a.runs.insert(run.to_string());
            a.subagents = a.runs.len();
        }
        for b in calls {
            let name = b["name"].as_str().unwrap_or("tool");
            a.calls += 1;
            *a.tools.entry(short_name(name).to_string()).or_default() += 1;
            a.latest = describe(b);
            if run.is_none() && matches!(name, "Edit" | "Write" | "NotebookEdit") {
                let path = b["input"]["file_path"].as_str().or(b["input"]["notebook_path"].as_str());
                a.edited.extend(path.map(str::to_string));
                a.files = a.edited.len();
            }
        }
        changed.push(i);
    }

    fn add(&mut self, at: usize, part: u64, kind: Kind, text: &str, m: &Value, changed: &mut Vec<usize>) {
        if text.trim().is_empty() {
            return;
        }
        self.entries.push(entry(at, part, kind, text, m, 0));
        changed.push(self.entries.len() - 1);
    }

    /// Up to `limit` entries before entry `before` (or the newest), and whether
    /// there are more before those.
    pub fn page(&self, before: Option<u64>, limit: usize) -> (&[Entry], bool) {
        let end = before.map_or(self.entries.len(), |id| self.entries.partition_point(|e| e.id < id));
        let start = end.saturating_sub(limit);
        (&self.entries[start..end], start > 0)
    }

    /// The entry made from message `uuid`, with `margin` on either side.
    pub fn around(&self, uuid: &str, margin: usize) -> Option<(u64, &[Entry])> {
        let i = self.entries.iter().rposition(|e| e.uuid.as_deref() == Some(uuid))?;
        let end = (i + margin + 1).min(self.entries.len());
        Some((self.entries[i].id, &self.entries[i.saturating_sub(margin)..end]))
    }

    /// History positions entry `id` was made from.
    pub fn range(&self, id: u64) -> Option<std::ops::RangeInclusive<usize>> {
        let e = &self.entries[self.entries.binary_search_by_key(&id, |e| e.id).ok()?];
        Some((id / 2) as usize..=e.last)
    }
}

fn id(at: usize, part: u64) -> u64 {
    at as u64 * 2 + part
}

fn entry(at: usize, part: u64, kind: Kind, text: &str, m: &Value, images: usize) -> Entry {
    Entry {
        id: id(at, part),
        kind,
        at: when(m),
        text: text.to_string(),
        uuid: m["uuid"].as_str().map(str::to_string),
        images,
        activity: None,
        last: at,
    }
}

fn when(m: &Value) -> Option<i64> {
    m["received_at"].as_i64().or_else(|| {
        // Records from Claude's own transcript file
        let t = chrono::DateTime::parse_from_rfc3339(m["timestamp"].as_str()?).ok()?;
        Some(t.timestamp_millis())
    })
}

fn is_summary(text: &str) -> bool {
    let text = text.trim_start();
    let text = text
        .strip_prefix("<artifact-content-authored-by-others/>")
        .and_then(|rest| rest.find("This session is being continued").filter(|i| *i < 500).map(|i| &rest[i..]))
        .unwrap_or(text);
    text.starts_with("This session is being continued from a previous conversation")
}

/// Tools that put something to the user are part of the conversation.
fn question(b: &Value) -> Option<String> {
    match b["name"].as_str()? {
        "ExitPlanMode" => Some(b["input"]["plan"].as_str().unwrap_or("Plan ready").to_string()),
        "AskUserQuestion" => {
            let mut out = Vec::new();
            for q in b["input"]["questions"].as_array().into_iter().flatten() {
                out.push(format!("**{}**", q["question"].as_str().unwrap_or("Question")));
                for o in q["options"].as_array().into_iter().flatten() {
                    let detail = o["description"].as_str().map(|d| format!(": {}", d)).unwrap_or_default();
                    out.push(format!("- {}{}", o["label"].as_str().unwrap_or_default(), detail));
                }
            }
            Some(if out.is_empty() { "Claude asked a question".into() } else { out.join("\n") })
        }
        _ => None,
    }
}

/// `mcp__server__tool` is mostly prefix.
fn short_name(name: &str) -> &str {
    if name.starts_with("mcp__") { name.rsplit("__").next().unwrap_or(name) } else { name }
}

/// A tool call in a few words.
fn describe(b: &Value) -> String {
    let input = &b["input"];
    let name = short_name(b["name"].as_str().unwrap_or("tool"));
    let file = |key: &str| input[key].as_str().map(|p| p.rsplit('/').next().unwrap_or(p).to_string());
    let detail = file("file_path")
        .or_else(|| file("notebook_path"))
        .or_else(|| ["description", "command", "pattern", "query", "url", "skill", "prompt"].iter().find_map(|k| input[*k].as_str().map(str::to_string)))
        .unwrap_or_default();
    let detail = clip(detail.lines().next().unwrap_or_default(), 100);
    if detail.is_empty() { name.to_string() } else { format!("{}: {}", name, detail) }
}

fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &text[..i]),
        None => text.to_string(),
    }
}

/// The steps inside an activity entry, for someone who opens it.
pub fn steps(messages: &[Value]) -> Vec<Value> {
    const MAX: usize = 4000;
    let mut steps: Vec<Value> = Vec::new();
    for m in messages {
        for b in m["message"]["content"].as_array().into_iter().flatten() {
            match b["type"].as_str().unwrap_or_default() {
                "tool_use" if b["name"] != "TodoWrite" && question(b).is_none() => {
                    let input = match b["input"]["command"].as_str() {
                        Some(command) => command.to_string(),
                        None => serde_json::to_string_pretty(&b["input"]).unwrap_or_default(),
                    };
                    steps.push(json!({
                        "id": b["id"], "title": describe(b), "input": clip(&input, MAX),
                        "subagent": !m["parent_tool_use_id"].is_null(),
                    }));
                }
                "text" if !m["parent_tool_use_id"].is_null() => {
                    steps.push(json!({ "title": "Subagent", "output": clip(b["text"].as_str().unwrap_or_default(), MAX), "subagent": true }));
                }
                "tool_result" => {
                    let text = match &b["content"] {
                        Value::String(s) => s.clone(),
                        Value::Array(parts) => parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n"),
                        _ => String::new(),
                    };
                    if let Some(step) = steps.iter_mut().find(|s| !s["id"].is_null() && s["id"] == b["tool_use_id"]) {
                        step["output"] = json!(clip(&text, MAX));
                        step["error"] = json!(b["is_error"] == true);
                    }
                }
                _ => {}
            }
        }
    }
    steps
}

/// The `n`th image of a message, as (media type, base64).
pub fn image(m: &Value, n: usize) -> Option<(String, String)> {
    if let Some(img) = m["images"].as_array().and_then(|a| a.get(n)) {
        return Some((img["mediaType"].as_str()?.to_string(), img["base64Data"].as_str()?.to_string()));
    }
    let block = m["message"]["content"].as_array()?.iter().filter(|b| b["type"] == "image").nth(n)?;
    Some((block["source"]["media_type"].as_str()?.to_string(), block["source"]["data"].as_str()?.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(text: &str) -> Value {
        json!({ "type": "assistant", "uuid": text, "message": { "id": "same", "content": [{ "type": "text", "text": text }] } })
    }
    fn used(name: &str, input: Value) -> Value {
        json!({ "type": "assistant", "message": { "id": "same", "content": [{ "type": "tool_use", "id": name, "name": name, "input": input }] } })
    }
    fn result(id: &str, error: bool) -> Value {
        json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": "out", "is_error": error }] } })
    }

    #[test]
    fn steps_fold_into_one_entry_that_closes_when_something_is_said() {
        let mut t = Transcript::default();
        t.push(&json!({ "type": "user", "uuid": "u", "result": "do it", "received_at": 5 }));
        assert_eq!(t.push(&said("On it"))[0].text, "On it");
        let a = t.push(&used("Bash", json!({ "command": "ls -la\npwd" })));
        assert_eq!((a.len(), a[0].activity.as_ref().unwrap().latest.as_str()), (1, "Bash: ls -la"));
        let act = a[0].id;
        assert!(t.push(&result("Bash", false)).is_empty());
        let a = t.push(&used("Edit", json!({ "file_path": "/a/b.rs" })));
        assert_eq!((a[0].id, a[0].activity.as_ref().unwrap().calls, a[0].activity.as_ref().unwrap().files), (act, 2, 1));
        assert_eq!(t.push(&result("Edit", true))[0].activity.as_ref().unwrap().errors, 1);
        // Pieces of one answer share its message id; all are kept
        let a = t.push(&said("Done"));
        assert_eq!((a[0].id, a[0].activity.as_ref().unwrap().open, a[1].text.as_str()), (act, false, "Done"));
        assert_eq!(t.entries.len(), 4);
        assert_eq!(t.range(act), Some(2..=5));
        let (page, more) = t.page(Some(act), 1);
        assert_eq!((page[0].text.as_str(), more), ("On it", true));
        let (id, around) = t.around("On it", 1).unwrap();
        assert_eq!((id, around.len(), t.around("nope", 1).is_none()), (page[0].id, 3, true));
    }

    #[test]
    fn building_from_history_matches_following_it_live() {
        let all = vec![
            json!({ "type": "system", "subtype": "init" }),
            json!({ "type": "user", "uuid": "u", "message": { "content": "hi" } }),
            json!({ "type": "user", "uuid": "u", "result": "hi" }),
            used("Read", json!({ "file_path": "/x/y.txt" })),
            result("Read", false),
            json!({ "type": "assistant", "parent_tool_use_id": "p", "message": { "content": [{ "type": "text", "text": "sub" }] } }),
            said("a"),
            json!({ "type": "result", "is_error": false, "result": "a" }),
            json!({ "type": "system", "subtype": "stopped", "result": "--- Session stopped ---" }),
            json!({ "type": "user", "message": { "content": "<task-notification>\n<task-id>x</task-id>" } }),
            json!({ "type": "user", "message": { "content": "This session is being continued from a previous conversation that" } }),
        ];
        let built = Transcript::build(&all);
        let mut live: BTreeMap<u64, Entry> = BTreeMap::new();
        let mut t = Transcript::default();
        for m in &all {
            live.extend(t.push(m).into_iter().map(|e| (e.id, e)));
        }
        let shown = |e: &Entry| serde_json::to_value(e).unwrap();
        assert_eq!(built.entries.iter().map(shown).collect::<Vec<_>>(), live.values().map(shown).collect::<Vec<_>>());
        let kinds: Vec<Kind> = built.entries.iter().map(|e| e.kind.clone()).collect();
        assert_eq!(kinds, [Kind::User, Kind::Activity, Kind::Assistant, Kind::Notice, Kind::Summary]);
        assert_eq!(built.entries[3].text, "Session stopped");
        assert_eq!(steps(&all[3..=5]).len(), 2);
        assert_eq!(steps(&all[3..=5])[0]["output"], "out");
    }

    #[test]
    fn a_question_is_said_rather_than_folded() {
        let t = Transcript::build(&[used("AskUserQuestion", json!({ "questions": [{ "question": "Which?", "options": [{ "label": "A", "description": "first" }] }] }))]);
        assert_eq!((t.entries.len(), t.entries[0].text.as_str()), (1, "**Which?**\n- A: first"));
    }
}
