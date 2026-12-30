//! The one way the backend tells the windows something happened.
//!
//! Backend code calls `publish` and doesn't know who is listening: the app's
//! windows get everything, and client_api.rs passes on what devices need.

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
        Ok(payload) => {
            crate::client_api::on_event(name, &payload);
            sink(name, payload)
        }
        Err(e) => eprintln!("[events] {}: {}", name, e),
    }
}
