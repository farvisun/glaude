# Performance and memory

How to measure Glaude's streaming cost, and what the December 2026 pass
changed.

## Harness (`scripts/perf/`)

| Script | What it does |
| --- | --- |
| `gen-fixture.mjs` | Writes a synthetic Claude stream-json session to `scripts/perf/out/long.ndjson` (`--turns`, `--code-lines`, `--output-kb`). |
| `fake-claude.mjs` | A stand-in `claude` CLI that replays the fixture, for running the real app without spending tokens: `CLAUDE_BIN=$PWD/scripts/perf/fake-claude.mjs`. |
| `src-tauri/src/perf_bench.rs` | Feeds the fixture through the translator, host snapshot and event batching, paced like a live stream. Reports CPU time and bytes sent to the app; `GLAUDE_PERF_DUMP=1` writes the batches for the UI replay. |
| `ui-bench.mjs` | Replays those batches into the browser build (mock backend, Chromium) and reports main-thread time, heap and DOM size. |

```sh
node scripts/perf/gen-fixture.mjs --turns 60 --code-lines 30 --output-kb 8
GLAUDE_PERF_DUMP=1 cargo test -p glaude --profile perf --lib perf_bench -- --ignored --nocapture
(cd ui && bun run dev)        # port 1420
node scripts/perf/ui-bench.mjs after
```

`--profile perf` is release without LTO, so it builds in minutes. The
UI numbers come from Chromium, not the app's WebKit: compare runs with each
other.

## Results

### Host: translate, render, batch

Fixture: 2 turns, 300-line streamed code blocks, 200 KB Bash output, one
stream line every 5 ms.

| | Before | After |
| --- | --- | --- |
| Translate + render CPU | 240 s | 0.64 s |
| Bytes sent to the app | 412 MB | 21.5 MB |
| Events sent | 5,076 | 2,868 |

Before the change, every delta re-parsed, re-highlighted and re-sanitized
the whole open block (O(n²) in its length), and the full block's HTML was
sent once per delta.

### UI: 60-turn replay

| | Before | After |
| --- | --- | --- |
| Main-thread task time | 35.5 s | 27.2 s |
| Script time | 7.2 s | 3.3 s |
| JS heap at end | 53.9 MB | 31.2 MB |
| DOM nodes at end | 75.7k | 25.5k |

## What changed

Rust:
- An open code fence is shown escaped while it streams and is highlighted
  once, when it closes.
- Streamed text renders at most every 33 ms. When the stream pauses, the
  driver flushes what the throttle held back.
- Code HTML goes around the sanitizer, so it is no longer re-parsed by
  ammonia.
- Events are merged per item across the queue: block updates and output
  chunks merge into the latest event for the same item, and the newest
  token count replaces any queued one.
- The host only wakes clients when it has events, and serializes them
  without building a `Value` tree first.
- Memory caps:
  - Streamed output keeps its last 64 KB in the host snapshot and the UI.
  - Finished tools are pruned from the Claude translator after 200, except
    agent tools.
  - Codex forgets commands and file changes once they complete.
- An idle Codex app-server with no open thread stops after 10 minutes.
- The session list is cached by file mtime and size.
- Terminal output is coalesced into fewer, larger messages.
- Task output reads only the file's tail.
- Untracked-file diffs stop at 150 files or the total size limit.

UI:
- A batch of events copies the items array once, not once per event.
- The pending prompt and the running tool are tracked fields, so the
  sidebar, tab strip and tray no longer rescan every conversation on each
  token.
- Unchanged run rows keep their identity, so their cards don't recompute.
- While you follow the newest messages, the message list trims itself back
  to 60 rows. Scrolling up brings older rows back.
- A conversation that is hidden, stopped and idle for the idle timeout
  drops its items. They reload from the transcript when its tab is shown.
- Hidden terminals release their WebGL context.
- Diffs over 400 lines start collapsed. Diff parsing is memoized, and the
  Changes tab skips refreshes that would show the same diff.
- Elapsed times use one shared 1-second clock (the 120 ms ticker is gone).
  The clock stops when the window is hidden.
- CSS animations pause while the window is hidden, and the sidebar session
  list doesn't refresh then.

## Not done (candidates)

- Host snapshot window and paged history (`conv_history_before`): the
  snapshot is freed when an idle conversation is reaped, so its peak is
  bounded by the idle timeout.
- Sending text deltas instead of the whole open block.
- Lazy-loading xterm and splitting the main bundle (1.4 MB).
- Moving the final render and Edit/Write diff previews to `spawn_blocking`.
