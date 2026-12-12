//! Streaming throughput bench: replays a generated session through the
//! Claude translator, the host snapshot and the event batching, the way the
//! host does it, and reports time and bytes sent to the app.
//!
//!   node scripts/perf/gen-fixture.mjs --turns 20
//!   cargo test -p glaude --profile perf --lib perf_bench -- --ignored --nocapture
//!
//! `GLAUDE_PERF_FIXTURE` picks another file. With `GLAUDE_PERF_DUMP=1` the
//! batches the app would get are written next to the fixture as
//! `batches.jsonl` (one JSON array per line) for the UI replay
//! (`scripts/perf/ui-bench.mjs`).

use std::io::Write;
use std::time::Instant;

use glaude_claude::translate::Translator;
use glaude_core::model::ConvEvent;
use serde_json::Value;

use crate::host::state::Snapshot;
use crate::sink::push_merged;

/// Stream lines per host flush: the CLI sends a delta every few ms and the
/// host flushes every 24 ms.
const LINES_PER_FLUSH: usize = 5;
/// Pause between stream lines, like a live CLI (`GLAUDE_PERF_LINE_MS`); the
/// render throttle depends on wall time. Not counted in the CPU times.
const LINE_MS: u64 = 5;

#[test]
#[ignore]
fn perf_bench() {
    let path = std::env::var("GLAUDE_PERF_FIXTURE").unwrap_or_else(|_| {
        format!(
            "{}/../scripts/perf/out/long.ndjson",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let Ok(text) = std::fs::read_to_string(&path) else {
        eprintln!("no fixture at {path}: run node scripts/perf/gen-fixture.mjs");
        return;
    };
    let lines: Vec<Value> = text
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();

    let dump_path = std::path::Path::new(&path).with_file_name("batches.jsonl");
    let mut dump = std::env::var_os("GLAUDE_PERF_DUMP")
        .map(|_| std::io::BufWriter::new(std::fs::File::create(&dump_path).unwrap()));

    let mut t = Translator::new("/tmp/fixproj");
    let mut snap = Snapshot::default();
    let mut pending: Vec<ConvEvent> = Vec::new();
    let (mut raw_events, mut sent_events, mut batches, mut bytes) =
        (0usize, 0usize, 0usize, 0usize);
    let mut translate_time = std::time::Duration::ZERO;

    let line_ms: u64 = std::env::var("GLAUDE_PERF_LINE_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(LINE_MS);
    let mut slept = std::time::Duration::ZERO;
    let start = Instant::now();
    for (i, v) in lines.iter().enumerate() {
        if line_ms > 0 && v.get("type").and_then(Value::as_str) == Some("stream_event") {
            let t0 = Instant::now();
            std::thread::sleep(std::time::Duration::from_millis(line_ms));
            slept += t0.elapsed();
        }
        let t0 = Instant::now();
        let out = t.feed(v);
        translate_time += t0.elapsed();
        for e in out.events {
            raw_events += 1;
            snap.apply(&e);
            push_merged(&mut pending, e);
        }
        if ((i + 1) % LINES_PER_FLUSH == 0 || i + 1 == lines.len()) && !pending.is_empty() {
            let batch = std::mem::take(&mut pending);
            sent_events += batch.len();
            batches += 1;
            bytes += serde_json::to_vec(&serde_json::json!({"conv": "c", "events": batch}))
                .unwrap()
                .len();
            if let Some(d) = dump.as_mut() {
                serde_json::to_writer(&mut *d, &batch).unwrap();
                d.write_all(b"\n").unwrap();
            }
        }
    }
    let total = start.elapsed() - slept;

    eprintln!("fixture:          {path}");
    eprintln!("stream lines:     {}", lines.len());
    eprintln!("cpu time:         {total:.2?} (stream paced {line_ms} ms/line)");
    eprintln!("  translate+render {translate_time:.2?}");
    eprintln!("events raw:       {raw_events}");
    eprintln!("events sent:      {sent_events} in {batches} batches");
    eprintln!("bytes to app:     {:.1} MB", bytes as f64 / 1_048_576.0);
    eprintln!(
        "snapshot:         {:.1} MB",
        snap.size_bytes() as f64 / 1_048_576.0
    );
}
