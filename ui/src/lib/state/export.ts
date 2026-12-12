// Export a conversation as Markdown or a standalone HTML page: your
// messages and the agent's final reply of each turn. Tool calls, thinking
// and the in-between narration are left out.
import { toast } from "svelte-sonner";
import { call, inTauri } from "$lib/ipc";
import type { Block, Item } from "$lib/types";
import type { Conversation } from "./conversations.svelte";
import { showError } from "./sessions";
import { pathActions } from "./open";

export type ExportFormat = "md" | "html";

type UserItem = Extract<Item, { kind: "user" }>;
type Entry = { role: "user" | "agent"; blocks: Block[]; attachments?: string[] };

/** Each prompt, then the last top-level reply before the next prompt. */
export function exportEntries(items: Item[]): Entry[] {
	const out: Entry[] = [];
	let reply: Block[] | null = null;
	const flush = () => {
		if (reply?.length) out.push({ role: "agent", blocks: reply });
		reply = null;
	};
	for (const it of items) {
		if (it.kind === "user") {
			flush();
			const u = it as UserItem;
			out.push({ role: "user", blocks: u.blocks, attachments: u.attachments.map((a) => a.name) });
		} else if (it.kind === "assistant" && !it.parent && it.blocks.length) reply = it.blocks;
	}
	flush();
	return out;
}

// ---- HTML to Markdown (the blocks only carry rendered HTML) ----

function inline(n: Node): string {
	if (n.nodeType === Node.TEXT_NODE) return (n.textContent ?? "").replace(/\s+/g, " ");
	if (!(n instanceof HTMLElement)) return "";
	const kids = () => Array.from(n.childNodes).map(inline).join("");
	switch (n.tagName) {
		case "STRONG":
		case "B":
			return `**${kids().trim()}**`;
		case "EM":
		case "I":
			return `*${kids().trim()}*`;
		case "DEL":
		case "S":
			return `~~${kids()}~~`;
		case "CODE": {
			const t = n.textContent ?? "";
			const fence = t.includes("`") ? "``" : "`";
			return `${fence}${t}${fence}`;
		}
		case "A": {
			const href = n.getAttribute("href") ?? "";
			const text = kids().trim();
			return href && href !== text ? `[${text}](${href})` : text || href;
		}
		case "IMG":
			return `![${n.getAttribute("alt") ?? ""}](${n.getAttribute("src") ?? ""})`;
		case "BR":
			return "  \n";
		default:
			return kids();
	}
}

function block(n: Node, depth = 0): string {
	if (n.nodeType === Node.TEXT_NODE) return (n.textContent ?? "").trim();
	if (!(n instanceof HTMLElement)) return "";
	const children = (d = depth) =>
		Array.from(n.childNodes)
			.map((c) => block(c, d))
			.filter(Boolean)
			.join("\n\n");
	const tag = n.tagName;
	if (/^H[1-6]$/.test(tag)) return `${"#".repeat(Number(tag[1]))} ${inline(n).trim()}`;
	switch (tag) {
		case "P":
			return inline(n).trim();
		case "PRE": {
			const code = n.querySelector("code");
			const lang = (code?.className.match(/language-([\w+-]+)/) ?? [])[1] ?? n.dataset.lang ?? "";
			const text = (code ?? n).textContent?.replace(/\n$/, "") ?? "";
			const fence = text.includes("```") ? "````" : "```";
			return `${fence}${lang}\n${text}\n${fence}`;
		}
		case "BLOCKQUOTE":
			return children()
				.split("\n")
				.map((l) => `> ${l}`.trimEnd())
				.join("\n");
		case "UL":
		case "OL": {
			const ordered = tag === "OL";
			let i = Number(n.getAttribute("start") ?? 1);
			return Array.from(n.children)
				.filter((c) => c.tagName === "LI")
				.map((li) => {
					const mark = ordered ? `${i++}.` : "-";
					const box = li.querySelector(":scope > input[type=checkbox]") as HTMLInputElement | null;
					const parts: string[] = [];
					let text = "";
					for (const c of Array.from(li.childNodes)) {
						if (c instanceof HTMLElement && (c.tagName === "UL" || c.tagName === "OL" || c.tagName === "PRE" || c.tagName === "P")) {
							if (text.trim()) parts.push(text.trim());
							text = "";
							parts.push(block(c, depth + 1));
						} else text += inline(c);
					}
					if (text.trim()) parts.push(text.trim());
					const pad = " ".repeat(mark.length + 1);
					const head = `${mark} ${box ? (box.checked ? "[x] " : "[ ] ") : ""}`;
					return head + parts.join("\n").split("\n").join(`\n${pad}`);
				})
				.join("\n");
		}
		case "TABLE": {
			const rows = Array.from(n.querySelectorAll("tr")).map((tr) =>
				Array.from(tr.children).map((c) => inline(c).trim().replace(/\|/g, "\\|")),
			);
			if (!rows.length) return "";
			const w = Math.max(...rows.map((r) => r.length));
			const line = (r: string[]) => `| ${Array.from({ length: w }, (_, i) => r[i] ?? "").join(" | ")} |`;
			return [line(rows[0]), `|${" --- |".repeat(w)}`, ...rows.slice(1).map(line)].join("\n");
		}
		case "HR":
			return "---";
		case "DIV":
		case "SECTION":
		case "ARTICLE":
		case "DETAILS":
		case "FIGURE":
			return children();
		default:
			return inline(n).trim();
	}
}

export function htmlToMarkdown(html: string): string {
	const div = document.createElement("div");
	div.innerHTML = html;
	return Array.from(div.childNodes)
		.map((c) => block(c))
		.filter(Boolean)
		.join("\n\n");
}

// ---- Files ----

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function toMarkdown(conv: Conversation, entries: Entry[], agent: string): string {
	const parts = [`# ${conv.title || "Conversation"}`, `${agent} · \`${conv.cwd}\` · ${new Date().toLocaleString()}`];
	for (const e of entries) {
		parts.push(`## ${e.role === "user" ? "You" : agent}`);
		parts.push(e.blocks.map((b) => htmlToMarkdown(b.html)).join("\n\n"));
		if (e.attachments?.length) parts.push(`*Attachments: ${e.attachments.join(", ")}*`);
	}
	return parts.join("\n\n") + "\n";
}

function toHtml(conv: Conversation, entries: Entry[], agent: string): string {
	const body = entries
		.map((e) => {
			const blocks = e.blocks.map((b) => `<div class="block" dir="${b.dir === "rtl" ? "rtl" : "ltr"}">${b.html}</div>`).join("\n");
			const att = e.attachments?.length ? `<p class="att">Attachments: ${esc(e.attachments.join(", "))}</p>` : "";
			return `<section class="msg ${e.role}"><div class="who">${e.role === "user" ? "You" : esc(agent)}</div>${blocks}${att}</section>`;
		})
		.join("\n");
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(conv.title || "Conversation")}</title>
<style>
:root { color-scheme: light dark; --bg: #fff; --fg: #1a1a1a; --muted: #6b6b6b; --line: #e6e6e6; --bubble: #f3f3f1; --code: #f6f6f4; --link: #2563eb; }
@media (prefers-color-scheme: dark) { :root { --bg: #141414; --fg: #ececec; --muted: #9a9a9a; --line: #2a2a2a; --bubble: #232323; --code: #1d1d1d; --link: #7aa7ff; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.75 Inter, "Estedad", Vazirmatn, Tahoma, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 780px; margin: 0 auto; padding: 40px 20px 80px; }
header h1 { font-size: 22px; margin: 0 0 4px; }
header p { color: var(--muted); margin: 0 0 32px; font-size: 13px; }
.msg { margin: 0 0 28px; }
.who { color: var(--muted); font-size: 12px; font-weight: 600; margin-bottom: 6px; }
.msg.user { background: var(--bubble); border-radius: 16px; padding: 12px 16px; }
.block > :first-child { margin-top: 0; } .block > :last-child { margin-bottom: 0; }
.block + .block { margin-top: 12px; }
a { color: var(--link); }
code { font: 13px/1.6 ui-monospace, "SF Mono", Menlo, Consolas, monospace; background: var(--code); border-radius: 4px; padding: 1px 4px; }
pre { direction: ltr; text-align: left; background: var(--code); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; overflow: auto; }
pre code { background: none; padding: 0; }
table { border-collapse: collapse; } th, td { border: 1px solid var(--line); padding: 4px 8px; }
blockquote { margin: 0; padding-inline-start: 12px; border-inline-start: 3px solid var(--line); color: var(--muted); }
img { max-width: 100%; }
.att { color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<main>
<header><h1 dir="auto">${esc(conv.title || "Conversation")}</h1><p>${esc(agent)} · <span dir="ltr">${esc(conv.cwd)}</span> · ${esc(new Date().toLocaleString())}</p></header>
${body}
</main>
</body>
</html>
`;
}

function fileName(conv: Conversation, ext: ExportFormat): string {
	const base = (conv.title || "conversation")
		.replace(/[\\/:*?"<>|\n\r\t]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
	return `${base || "conversation"}.${ext}`;
}

export async function exportConversation(conv: Conversation, format: ExportFormat) {
	const entries = exportEntries(conv.items);
	if (!entries.length) {
		toast("Nothing to export yet", { description: "Send a message first." });
		return;
	}
	const agent = conv.provider === "codex" ? "Codex" : "Claude";
	const content = format === "md" ? toMarkdown(conv, entries, agent) : toHtml(conv, entries, agent);
	const name = fileName(conv, format);
	if (!inTauri) {
		const url = URL.createObjectURL(new Blob([content], { type: format === "md" ? "text/markdown" : "text/html" }));
		const a = Object.assign(document.createElement("a"), { href: url, download: name });
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
		return;
	}
	try {
		const path = await call<string | null>("save_text_file", { name, content, ext: format });
		if (!path) return;
		toast("Conversation exported", {
			description: name,
			action: { label: "Open", onClick: () => void pathActions.system({ abs: path, dir: false }) },
		});
	} catch (e) {
		showError("Could not export the conversation", e);
	}
}
