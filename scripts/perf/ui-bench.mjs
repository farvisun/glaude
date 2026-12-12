#!/usr/bin/env node
// UI streaming bench: replays the host batches recorded by the Rust bench
// into the browser build (mock backend) and reports main-thread time, heap
// and DOM size, then idle cost after the stream ends.
//
//   node scripts/perf/gen-fixture.mjs --turns 20
//   GLAUDE_PERF_DUMP=1 cargo test -p glaude --profile perf --lib perf_bench -- --ignored --nocapture
//   (cd ui && bun run dev)             # in another terminal
//   (cd ui && node ../scripts/perf/ui-bench.mjs [label])
//
// Uses Chromium for CDP metrics; the app runs on WebKit, so compare runs
// with each other, not with the app.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, "../../ui/package.json"));
const { chromium } = require("playwright");

const label = process.argv[2] ?? "run";
const url = process.env.GLAUDE_UI_URL ?? "http://localhost:1420/";
const batches = resolve(here, "out/batches.jsonl");
if (!existsSync(batches)) {
	console.error(`missing ${batches}: run the Rust bench with GLAUDE_PERF_DUMP=1`);
	process.exit(1);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.route("**/__perf/batches.jsonl", (r) => r.fulfill({ path: batches, contentType: "text/plain" }));

const cdp = await page.context().newCDPSession(page);
await cdp.send("Performance.enable");
const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));

await page.goto(url);
await page.waitForFunction(() => "__demo" in window);
await page.evaluate(async () => {
	const { startConversation } = await import("/src/lib/state/sessions.ts");
	await startConversation({ provider: "claude", account: "default", cwd: "/Users/demo/Projects/glaude", title: "perf" });
});
const box = page.locator("textarea.composer-input");
await box.waitFor();
await page.waitForTimeout(500);
await page.evaluate(() => {
	window.__long = { count: 0, ms: 0 };
	new PerformanceObserver((l) => {
		for (const e of l.getEntries()) {
			window.__long.count++;
			window.__long.ms += e.duration;
		}
	}).observe({ type: "longtask", buffered: false });
});

const before = await metrics();
const t0 = Date.now();
await box.fill("demo replay");
await box.press("Enter");
await page.waitForFunction(() => window.__perf?.done === true, null, { timeout: 30 * 60_000, polling: 1000 });
const wall = Date.now() - t0;
const streamed = await metrics();
const long = await page.evaluate(() => window.__long);

await page.waitForTimeout(1000);
const idle0 = await metrics();
await page.waitForTimeout(10_000);
const idle1 = await metrics();

await cdp.send("HeapProfiler.collectGarbage");
const final = await metrics();
const dom = await page.evaluate(() => document.getElementsByTagName("*").length);
await browser.close();

const d = (a, b, k) => +(b[k] - a[k]).toFixed(3);
const result = {
	label,
	wallSec: +(wall / 1000).toFixed(1),
	stream: {
		taskSec: d(before, streamed, "TaskDuration"),
		scriptSec: d(before, streamed, "ScriptDuration"),
		layoutSec: d(before, streamed, "LayoutDuration"),
		styleSec: d(before, streamed, "RecalcStyleDuration"),
		layouts: d(before, streamed, "LayoutCount"),
		longTasks: long.count,
		longTaskMs: Math.round(long.ms),
	},
	idle10s: { taskMs: Math.round(d(idle0, idle1, "TaskDuration") * 1000), layouts: d(idle0, idle1, "LayoutCount") },
	end: { heapMB: +(final.JSHeapUsedSize / 1048576).toFixed(1), domNodes: dom, cdpNodes: final.Nodes },
	errors: errors.slice(0, 5),
};
mkdirSync(resolve(here, "out"), { recursive: true });
writeFileSync(resolve(here, `out/ui-${label}.json`), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
