#!/usr/bin/env node
// Writes a synthetic Claude Code stream-json session for performance runs:
// long streamed markdown with big code fences, Bash calls with large output
// and Write calls with whole files. Deterministic for a given set of options.
//
//   node scripts/perf/gen-fixture.mjs [--turns 40] [--code-lines 300]
//        [--output-kb 200] [--out scripts/perf/out/long.ndjson]
//
// Each turn starts with a `{"type":"user",...}` echo line, so a replayer can
// split the file into turns at those lines.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
	process.argv
		.slice(2)
		.join(" ")
		.split("--")
		.filter(Boolean)
		.map((kv) => kv.trim().split(/\s+/)),
);
const TURNS = Number(args.turns ?? 40);
const CODE_LINES = Number(args["code-lines"] ?? 300);
const OUTPUT_KB = Number(args["output-kb"] ?? 200);
const OUT = resolve(args.out ?? `${here}/out/long.ndjson`);

const SID = "00000000-perf-4000-8000-000000000001";
const MODEL = "claude-haiku-5-5";
let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
const lines = [];
const emit = (o) => lines.push(JSON.stringify(o));
const stream = (event, msgId, parent = null) =>
	emit({ type: "stream_event", event, session_id: SID, parent_tool_use_id: parent, uuid: uuid(), api_message_id: msgId });

const usage = { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 20000, output_tokens: 400 };

function chunks(text, size = 6) {
	const out = [];
	const cps = Array.from(text);
	for (let i = 0; i < cps.length; i += size) out.push(cps.slice(i, i + size).join(""));
	return out;
}

function code(turn) {
	const out = [];
	for (let i = 0; i < CODE_LINES; i++) {
		if (i % 12 === 0) out.push(`/// Step ${i} of turn ${turn}: keeps the buffer bounded.`);
		else if (i % 12 === 1) out.push(`pub fn step_${turn}_${i}(input: &[u8], limit: usize) -> Result<Vec<u8>, String> {`);
		else if (i % 12 === 11) out.push("}");
		else out.push(`    let v${i} = input.iter().take(limit).map(|b| b.wrapping_add(${i % 7})).collect::<Vec<_>>(); // ${i}`);
	}
	return out.join("\n");
}

function answer(turn) {
	return [
		`## Turn ${turn}: نتیجه‌ی بررسی`,
		"",
		"این پاسخ برای تست کارایی ساخته شده است و شامل متن فارسی، `inline code` و یک بلوک کد بلند است. The renderer has to keep Persian and English runs apart.",
		"",
		"- مورد اول: buffer size",
		"- مورد دوم: **streaming** throughput",
		"- مورد سوم: memory بعد از ۲۰۰ پیام",
		"",
		"```rust",
		code(turn),
		"```",
		"",
		"> نکته: این متن فقط برای اندازه‌گیری است.",
		"",
		"| ستون | value |",
		"| --- | --- |",
		"| a | 1 |",
		"| b | 2 |",
	].join("\n");
}

function bigOutput(turn) {
	const line = (i) => `[turn ${turn}] ${String(i).padStart(6, "0")} compiling crate glaude-perf v0.1.0 (/tmp/fixproj) ... ok\n`;
	let s = "";
	for (let i = 0; s.length < OUTPUT_KB * 1024; i++) s += line(i);
	return s;
}

function textMessage(text, msgId, index = 0) {
	stream({ type: "content_block_start", index, content_block: { type: "text", text: "" } }, msgId);
	for (const c of chunks(text)) stream({ type: "content_block_delta", index, delta: { type: "text_delta", text: c } }, msgId);
	return { type: "text", text };
}

function messageStart(msgId) {
	stream({ type: "message_start", message: { model: MODEL, id: msgId, type: "message", role: "assistant", content: [], stop_reason: null, stop_sequence: null, usage } }, msgId);
}

function assistant(msgId, content) {
	emit({ type: "assistant", message: { model: MODEL, id: msgId, type: "message", role: "assistant", content, stop_reason: null, stop_sequence: null, usage }, parent_tool_use_id: null, session_id: SID, uuid: uuid() });
}

function messageEnd(msgId, stop) {
	stream({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage }, msgId);
	stream({ type: "message_stop" }, msgId);
}

function toolUse(msgId, index, id, name, input) {
	stream({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } }, msgId);
	for (const c of chunks(JSON.stringify(input), 40)) stream({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: c } }, msgId);
	assistant(msgId, [{ type: "tool_use", id, name, input }]);
	stream({ type: "content_block_stop", index }, msgId);
}

function toolResult(id, content) {
	emit({ type: "user", message: { role: "user", content: [{ tool_use_id: id, type: "tool_result", content, is_error: false }] }, parent_tool_use_id: null, session_id: SID, uuid: uuid() });
}

emit({ type: "system", subtype: "init", cwd: "/tmp/fixproj", session_id: SID, model: MODEL, permissionMode: "default", apiKeySource: "none", claude_code_version: "2.1.329", uuid: uuid(), slash_commands: [], tools: ["Bash", "Write", "Read"] });

for (let t = 1; t <= TURNS; t++) {
	emit({ type: "user", message: { role: "user", content: [{ type: "text", text: `Turn ${t}: کد را بررسی کن و خروجی build را نشان بده.` }] }, session_id: SID, parent_tool_use_id: null, uuid: uuid() });
	emit({ type: "system", subtype: "status", status: "requesting", session_id: SID, uuid: uuid() });

	// 1. Bash with a large output.
	const m1 = `msg_perf_${t}_a`;
	messageStart(m1);
	const bashId = `toolu_perf_${t}_bash`;
	toolUse(m1, 0, bashId, "Bash", { command: "cargo build --release 2>&1", description: `Build for turn ${t}` });
	messageEnd(m1, "tool_use");
	toolResult(bashId, bigOutput(t));

	// 2. Write a whole file.
	const m2 = `msg_perf_${t}_b`;
	messageStart(m2);
	const writeId = `toolu_perf_${t}_write`;
	toolUse(m2, 0, writeId, "Write", { file_path: `/tmp/fixproj/src/step_${t}.rs`, content: code(t) });
	messageEnd(m2, "tool_use");
	toolResult(writeId, `File created successfully at: /tmp/fixproj/src/step_${t}.rs`);

	// 3. Long streamed markdown answer with a big code fence.
	const m3 = `msg_perf_${t}_c`;
	messageStart(m3);
	const block = textMessage(answer(t), m3);
	assistant(m3, [block]);
	stream({ type: "content_block_stop", index: 0 }, m3);
	messageEnd(m3, "end_turn");

	emit({ type: "result", subtype: "success", is_error: false, duration_ms: 4000, duration_api_ms: 3500, num_turns: 3, result: "ok", stop_reason: "end_turn", session_id: SID, total_cost_usd: 0.01, usage, uuid: uuid() });
}

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, lines.join("\n") + "\n");
console.log(`${OUT}: ${TURNS} turns, ${lines.length} lines, ${(lines.join("\n").length / 1048576).toFixed(1)} MB`);
