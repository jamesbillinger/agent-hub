//! The one way the backend tells the windows something happened.
//!
//! Backend code calls `publish` and doesn't know who is listening. The app
//! passes events to its windows today; with the backend split out (see
//! docs/backend-split-plan.md) they go to every connected UI instead.

use once_cell::sync::OnceCell;
use serde::Serialize;
use serde_json::Value;

type Sink = Box<dyn Fn(&str, Value) + Send + Sync>;

static SINK: OnceCell<Sink> = OnceCell::new();

/// Set once at startup. Events before that go nowhere.
pub fn set_sink(sink: impl Fn(&str, Value) + Send + Sync + 'static) {
    let _ = SINK.set(Box::new(sink));
}

pub fn publish(name: &str, payload: impl Serialize) {
    let Some(sink) = SINK.get() else { return };
    match serde_json::to_value(payload) {
        Ok(payload) => sink(name, payload),
        Err(e) => eprintln!("[events] {}: {}", name, e),
    }
}
