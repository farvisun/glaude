#!/usr/bin/env node
// Stand-in for the `claude` CLI that replays a generated session
// (scripts/perf/gen-fixture.mjs) over stream-json, for performance runs of
// the real app without spending tokens:
//
//   CLAUDE_BIN=$PWD/scripts/perf/fake-claude.mjs npm run tauri dev
//
// Each prompt plays the next FAKE_CLAUDE_TURNS turns (default 1) of the
// fixture, one stream line every FAKE_CLAUDE_LINE_MS ms (default 4).
// FAKE_CLAUDE_FIXTURE picks another file.
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = process.env.FAKE_CLAUDE_FIXTURE || `${here}/out/long.ndjson`;
const TURNS = Number(process.env.FAKE_CLAUDE_TURNS || 1);
const LINE_MS = Number(process.env.FAKE_CLAUDE_LINE_MS || 4);

const lines = readFileSync(FIXTURE, "utf8").split("\n").filter(Boolean);
const isPrompt = (l) => l.startsWith('{"type":"user"') && l.includes('"type":"text"');
const header = [];
const turns = [];
for (const l of lines) {
	if (isPrompt(l)) turns.push([l]);
	else if (turns.length) turns.at(-1).push(l);
	else header.push(l);
}

let next = 0;
let playing = false;
let stop = false;
const out = (l) => process.stdout.write(l + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function play(prompt) {
	playing = true;
	stop = false;
	for (let n = 0; n < TURNS && !stop; n++) {
		const turn = turns[next++ % turns.length];
		for (const [i, l] of turn.entries()) {
			if (stop) break;
			// Echo what the user typed instead of the fixture's prompt.
			if (i === 0 && prompt) {
				const v = JSON.parse(l);
				v.message.content = [{ type: "text", text: prompt }];
				out(JSON.stringify(v));
				continue;
			}
			out(l);
			if (LINE_MS > 0 && l.startsWith('{"type":"stream_event"')) await sleep(LINE_MS);
		}
		prompt = null;
	}
	playing = false;
	if (closed) process.exit(0);
}

for (const l of header) out(l);

const rl = createInterface({ input: process.stdin });
rl.on("line", (raw) => {
	let v;
	try {
		v = JSON.parse(raw);
	} catch {
		return;
	}
	if (v.type === "control_request") {
		if (v.request?.subtype === "interrupt") stop = true;
		out(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: v.request_id, response: {} } }));
	} else if (v.type === "user" && !playing) {
		const c = v.message?.content;
		const text = typeof c === "string" ? c : Array.isArray(c) ? c.find((p) => p.type === "text")?.text : null;
		void play(text ?? null);
	}
});
let closed = false;
rl.on("close", () => {
	closed = true;
	if (!playing) process.exit(0);
});
