//! Where a provider's stream chunks go.
//!
//! A chunk for the reader's own UI goes out on the Tauri event bus, as it
//! always has. A chunk for an in-process caller — `complete_with_failover_cached`
//! and `complete_with_profile`, which turn a stream back into one string for
//! pregloss, sentence translations, weave and every other background job —
//! must not: Tauri's Rust-side listener table is guarded by a `try_lock`, and an
//! emit that finds it held by another thread's emit is parked in a pending
//! queue that only the *next* emit to reach a listener drains. With two
//! streams running at once, a chunk can therefore arrive after later chunks of
//! its own stream, or after the caller has already read its text and stopped
//! listening — a truncated or scrambled answer that parses to nothing, with no
//! error anywhere. (That was the macOS pregloss check's "no glosses":
//! pregloss and sentence translations ask at the same moment.)
//!
//! So an in-process caller registers a collector under its event name, and
//! `emit_chunk` hands that collector each chunk directly, on the streaming
//! task itself: in order, and all of them before the stream returns.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use tauri::{AppHandle, Emitter, Runtime};

use crate::commands::ai::AiStreamChunk;

type Collector = Arc<dyn Fn(&AiStreamChunk) + Send + Sync>;

fn collectors() -> &'static Mutex<HashMap<String, Collector>> {
    static COLLECTORS: OnceLock<Mutex<HashMap<String, Collector>>> = OnceLock::new();
    COLLECTORS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Keeps a collector registered; dropping it unregisters.
#[must_use = "the collector is removed as soon as the guard is dropped"]
pub(crate) struct CollectorGuard {
    event_name: String,
}

impl Drop for CollectorGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = collectors().lock() {
            map.remove(&self.event_name);
        }
    }
}

/// Sends every chunk emitted under `event_name` to `collector` instead of the
/// event bus, until the returned guard is dropped. Event names are expected
/// to be unique per request (they carry a UUID).
pub(crate) fn collect(
    event_name: &str,
    collector: impl Fn(&AiStreamChunk) + Send + Sync + 'static,
) -> CollectorGuard {
    collectors()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .insert(event_name.to_string(), Arc::new(collector));
    CollectorGuard {
        event_name: event_name.to_string(),
    }
}

/// Delivers one chunk: to the in-process collector for `event_name` if there
/// is one, otherwise to the webview over the event bus.
pub(crate) fn emit_chunk<R: Runtime>(app: &AppHandle<R>, event_name: &str, chunk: AiStreamChunk) {
    let collector = collectors()
        .lock()
        .ok()
        .and_then(|map| map.get(event_name).cloned());
    match collector {
        // Called outside the map's lock, so a collector may emit (forward)
        // or register another collector without deadlocking.
        Some(collector) => collector(&chunk),
        None => {
            let _ = app.emit(event_name, chunk);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread;

    fn chunk(delta: String) -> AiStreamChunk {
        AiStreamChunk {
            delta,
            reasoning_delta: None,
            sources: None,
            done: false,
            error: None,
        }
    }

    /// Two streams emitting at the same time — what pregloss and sentence
    /// translations do when a chapter opens — each get every one of their own
    /// chunks, in order, by the time their emitting thread finishes.
    #[test]
    fn concurrent_streams_each_get_every_chunk_in_order() {
        let app = tauri::test::mock_app();
        const STREAMS: usize = 4;
        const CHUNKS: usize = 2_000;
        let outputs: Vec<Arc<Mutex<String>>> = (0..STREAMS)
            .map(|_| Arc::new(Mutex::new(String::new())))
            .collect();
        let names: Vec<String> = (0..STREAMS)
            .map(|stream| format!("chunk-sink-test-{stream}-{}", uuid::Uuid::new_v4()))
            .collect();
        let guards: Vec<CollectorGuard> = names
            .iter()
            .zip(&outputs)
            .map(|(name, output)| {
                let output = Arc::clone(output);
                collect(name, move |chunk| {
                    output.lock().unwrap().push_str(&chunk.delta)
                })
            })
            .collect();
        let expected = |stream: usize| -> String {
            (0..CHUNKS)
                .map(|index| format!("{stream}:{index};"))
                .collect()
        };
        thread::scope(|scope| {
            for (stream, name) in names.iter().enumerate() {
                let handle = app.handle().clone();
                scope.spawn(move || {
                    for index in 0..CHUNKS {
                        emit_chunk(&handle, name, chunk(format!("{stream}:{index};")));
                    }
                });
            }
        });
        for (stream, output) in outputs.iter().enumerate() {
            assert_eq!(*output.lock().unwrap(), expected(stream), "stream {stream}");
        }
        drop(guards);
    }

    #[test]
    fn a_dropped_guard_sends_chunks_back_to_the_event_bus() {
        let app = tauri::test::mock_app();
        let name = format!("chunk-sink-test-{}", uuid::Uuid::new_v4());
        let seen = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&seen);
        let guard = collect(&name, move |_| {
            counter.fetch_add(1, Ordering::SeqCst);
        });
        emit_chunk(app.handle(), &name, chunk("a".into()));
        drop(guard);
        emit_chunk(app.handle(), &name, chunk("b".into()));
        assert_eq!(seen.load(Ordering::SeqCst), 1);
        assert!(!collectors().lock().unwrap().contains_key(&name));
    }
}
